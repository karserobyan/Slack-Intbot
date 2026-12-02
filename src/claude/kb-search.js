/**
 * Help center search: the web_search tool through the ServiceTitan AI Gateway,
 * scoped to help.servicetitan.com. Returns public, customer-shareable KB URLs.
 *
 * Returns { text, refs, blocks } (blocks[i] is the prompt text for refs[i]), or null on a
 * missing key, a failed search or no results. A hit on the site's home page is not an article and is dropped.
 * Refs are sorted fresh first by the tool's page_age.
 * Unless `deep` is false, the top few articles are also read from their .md form on
 * help.servicetitan.com: its front matter `updated` date replaces page_age and its text goes into the
 * block. An article that cannot be read leaves its ref with the title only.
 * `onStatus` hears 'skipped' (no API key) or 'failed' (the search itself failed, including a reply with no
 * result list or an error object in its place). An empty result list is no results, with no status.
 */

import { messagesUrl, HAIKU_MODEL, reasoningOptions } from './anthropic-config.js';
import { toIsoDate, sortByBand } from './freshness.js';
import { cutText } from '../utils/text.js';

const KB_DOMAIN = 'help.servicetitan.com';
const MODEL = HAIKU_MODEL;
// Top-8 relevance-ranked hits. Titles are cheap; the article text read for the top 4 is what
// costs prompt tokens and time, and the research budget trims the rest. Revisit only with
// evidence from the [search] logs (a known article missing from answers), not by guessing;
// raising it trades latency/cost for recall.
const MAX_RESULTS = 8;
const ARTICLES_READ = 4;
const ARTICLE_TIMEOUT_MS = 4000;
const ARTICLE_MAX = 6000;
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const LEADING_QUOTE = /^(?:[ \t]*>[^\n]*(?:\n|$))+/;
const BOILERPLATE = /llms\.txt|Documentation Index/;
const UPDATED_KEY = 'updated:';

// A loop, not /\/+$/: that pattern is quadratic on a long run of slashes that does not end the text.
function stripEnd(text, chars) {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end--;
  return text.slice(0, end);
}

function trimBlanks(text) {
  let start = 0;
  while (start < text.length && (text[start] === ' ' || text[start] === '\t')) start++;
  return stripEnd(text.slice(start), ' \t');
}

// The search can return the site's home page, titled just "ServiceTitan"; it is not an article.
function isSiteRoot(url) {
  try {
    return stripEnd(new URL(url).pathname, '/') === '';
  } catch {
    return false;
  }
}

function markdownUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname !== KB_DOMAIN || u.port || u.username || u.password) return null;
  // A hit can read /docs/page&gsessionid=..., a query string glued to the path with no "?". The page still loads, but that address has no .md form.
  const glued = u.pathname.indexOf('&');
  const path = stripEnd(stripEnd(glued === -1 ? u.pathname : u.pathname.slice(0, glued), '/').replace(/\.md$/, ''), '/');
  // With no path the address would read https://help.servicetitan.com.md, another host.
  return path ? `${u.origin}${path}.md` : null;
}

function updatedDate(frontMatter) {
  const line = frontMatter.split(/[\n\r\u2028\u2029]/).find((l) => l.length > UPDATED_KEY.length && l.startsWith(UPDATED_KEY));
  return line === undefined ? undefined : trimBlanks(line.slice(UPDATED_KEY.length)).replace(/^["']|["']$/g, '');
}

function parseArticle(text) {
  const front = FRONT_MATTER.exec(text);
  if (!front) return null;
  const updated = updatedDate(front[1]);
  const body = text.slice(front[0].length).trimStart();
  // The article opens with a documentation-index blockquote that would only dilute the text.
  const quote = LEADING_QUOTE.exec(body)?.[0];
  const article = quote && BOILERPLATE.test(quote) ? body.slice(quote.length) : body;
  return { date: toIsoDate(updated), text: cutText(article.replace(/\s+/g, ' ').trim(), ARTICLE_MAX) };
}

async function readArticle(url, externalSignal) {
  const mdUrl = markdownUrl(url);
  if (!mdUrl) return null;
  try {
    const timeout = AbortSignal.timeout(ARTICLE_TIMEOUT_MS);
    const res = await fetch(mdUrl, {
      redirect: 'manual',
      signal: externalSignal ? AbortSignal.any([timeout, externalSignal]) : timeout,
    });
    if (!res.ok) {
      console.warn(`[kb-search] article HTTP ${res.status} for ${mdUrl}`);
      return null;
    }
    return parseArticle(await res.text());
  } catch (err) {
    console.warn(`[kb-search] article not read (${mdUrl}):`, err.message);
    return null;
  }
}

export async function searchKnowledgeBase(query, { signal: externalSignal, deep = true, onStatus } = {}) {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    console.warn('[kb-search] ANTHROPIC_API_KEY not set — skipping KB search');
    onStatus?.('skipped');
    return null;
  }

  const body = {
    model: MODEL,
    max_tokens: 2048,
    ...reasoningOptions(),
    tools: [{
      type: 'web_search_20250305',
      name: 'web_search',
      allowed_domains: [KB_DOMAIN],
      max_uses: 1,
    }],
    tool_choice: { type: 'any' },
    messages: [{ role: 'user', content: query }],
  };

  let data;
  try {
    const localAbort = new AbortController();
    const timer = setTimeout(() => localAbort.abort(), 15_000);
    const signal = externalSignal
      ? AbortSignal.any([localAbort.signal, externalSignal])
      : localAbort.signal;
    let response;
    try {
      response = await fetch(messagesUrl(), {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      console.warn(`[kb-search] Anthropic API returned ${response.status} — skipping KB search`, errText.slice(0, 200));
      onStatus?.('failed');
      return null;
    }
    data = await response.json();
  } catch (err) {
    console.warn('[kb-search] Fetch failed:', err.name === 'AbortError' ? 'timed out after 15s' : err.message);
    onStatus?.('failed');
    return null;
  }

  try {
    const toolResult = (data?.content ?? []).find((b) => b.type === 'web_search_tool_result');
    // tool_choice forces the search, so a missing result or an error object is a failed search, not no results.
    if (!Array.isArray(toolResult?.content)) {
      console.warn('[kb-search] the search returned no result list');
      onStatus?.('failed');
      return null;
    }
    const results = toolResult.content;
    const webResults = results.filter((r) => r?.type === 'web_search_result' && !isSiteRoot(r.url));

    if (webResults.length === 0) {
      return null;
    }

    const refs = sortByBand(webResults.slice(0, MAX_RESULTS).map((r) => ({
      url: r.url ?? '',
      title: r.title ?? '',
      snippet: '',
      date: toIsoDate(r.page_age),
    })));

    const bodies = refs.map(() => '');
    if (deep) {
      const articles = await Promise.all(refs.slice(0, ARTICLES_READ).map((ref) => readArticle(ref.url, externalSignal)));
      articles.forEach((article, i) => {
        if (!article) return;
        bodies[i] = article.text;
        if (article.date) refs[i].date = article.date;
      });
    }

    const blocks = refs.map((ref, i) => [
      `${i + 1}. ${ref.title} [${ref.date ?? 'date unknown'}]`,
      bodies[i] && `   ${bodies[i]}`,
      `   ${ref.url}`,
    ].filter(Boolean).join('\n'));

    return { text: blocks.join('\n\n'), refs, blocks };
  } catch (err) {
    console.warn('[kb-search] Failed to parse search results:', err.message);
    onStatus?.('failed');
    return null;
  }
}
