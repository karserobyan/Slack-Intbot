/**
 * Open-web search: the web_search tool through the ServiceTitan AI Gateway with no domain lock.
 *
 * Returns { text, refs, blocks, header? } (blocks[i] is the prompt text for refs[i]; header is the
 * model's written findings), or null on a switch-off, a missing key, a failed search or no usable result.
 * Refs come only from the tool's structured results, never from URLs in the model's text, and findings
 * with no ref are dropped: they would be the model's memory presented as web evidence. One errored search
 * next to a good result keeps the result. The query is sanitised before it leaves, and everything that
 * comes back is third-party text to be treated as data.
 * `onStatus` hears 'skipped' (switched off, no API key or nothing left to search for) or 'failed' (the
 * request failed, or no usable result came back because a search errored, the model never searched, or the
 * turn paused). An empty result list is no results, with no status.
 */

import { messagesUrl, HAIKU_MODEL, reasoningOptions } from './anthropic-config.js';
import { toIsoDate } from './freshness.js';
import { cutText } from '../utils/text.js';
import { stripIdentifiers, stripLongDigitRuns } from '../utils/scrub.js';

export const WEB_TIMEOUT_MS = 20000;
export const WEB_MAX_SEARCHES = 3;

const MAX_REFS = 10;
const MAX_QUERY_WORDS = 12;
const MAX_QUERY_CHARS = 500;
const QUOTE_MAX = 300;
const TITLE_MAX = 200;
const MIN_REDACT_LENGTH = 3;
const FINDINGS_HEADER = 'Findings written by a search assistant from these pages; they may be wrong:';
const SYSTEM_PROMPT = 'Always use the web_search tool before answering. Write short, factual findings, each attributed to the page it came from. Use sources from the last 12 months. Give a page\'s publication date when the page states one. Do not speculate.';

export function webSearchEnabled(env = process.env) {
  return String(env.WEB_SEARCH_ENABLED ?? '').trim().toLowerCase() !== 'false';
}

function redactNames(text, redact) {
  const names = redact.map(name => String(name ?? '').normalize('NFKC').trim()).filter(name => name.length >= MIN_REDACT_LENGTH);
  if (!names.length) return text;
  const pattern = names
    .sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return text.replace(new RegExp(pattern, 'gi'), ' ');
}

// Emails, URLs, keys, addresses and phone numbers go before the redact strings: a redact string
// that cut into one of them would leave the rest of it behind, unrecognisable to these patterns.
// The cap comes first so a huge query never reaches the patterns.
export function sanitizeWebQuery(query, { redact = [] } = {}) {
  const text = stripIdentifiers(cutText(query, MAX_QUERY_CHARS).toWellFormed().normalize('NFKC'));
  return stripLongDigitRuns(redactNames(text, redact))
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MAX_QUERY_WORDS)
    .join(' ');
}

function parseHttps(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

// A title or quote that holds the ref's own url would put it in the block twice.
function withoutUrl(text, url, host) {
  let result = text;
  while (result.includes(url)) result = result.split(url).join(host);
  return result;
}

function quotesByUrl(content) {
  const quotes = new Map();
  for (const block of content) {
    if (block?.type !== 'text' || !Array.isArray(block.citations)) continue;
    for (const citation of block.citations) {
      const url = parseHttps(citation?.url)?.href;
      const quote = oneLine(citation?.cited_text);
      if (url && quote && !quotes.has(url)) quotes.set(url, quote);
    }
  }
  return quotes;
}

function refsFrom(toolResults) {
  const refs = [];
  const seen = new Set();
  for (const result of toolResults.flatMap(block => (Array.isArray(block.content) ? block.content : []))) {
    if (result?.type !== 'web_search_result') continue;
    const parsed = parseHttps(result.url);
    if (!parsed || seen.has(parsed.href)) continue;
    seen.add(parsed.href);
    refs.push({
      type: 'web',
      url: parsed.href,
      title: (typeof result.title === 'string' && cutText(withoutUrl(oneLine(result.title), parsed.href, parsed.hostname), TITLE_MAX).trimEnd()) || parsed.hostname,
      host: parsed.hostname,
      date: toIsoDate(result.page_age),
    });
    if (refs.length === MAX_REFS) break;
  }
  return refs;
}

export async function searchWeb(query, { signal: externalSignal, onStatus, redact = [] } = {}) {
  if (!webSearchEnabled()) {
    onStatus?.('skipped');
    return null;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.warn('[web-search] ANTHROPIC_API_KEY not set — skipping web search');
    onStatus?.('skipped');
    return null;
  }

  const searchQuery = sanitizeWebQuery(query, { redact });
  if (!searchQuery) {
    console.warn('[web-search] nothing left of the query after sanitising — skipping web search');
    onStatus?.('skipped');
    return null;
  }

  const body = {
    model: HAIKU_MODEL,
    max_tokens: 2500,
    ...reasoningOptions(),
    system: SYSTEM_PROMPT,
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: WEB_MAX_SEARCHES }],
    messages: [{ role: 'user', content: searchQuery }],
  };

  let data;
  const localAbort = new AbortController();
  const timer = setTimeout(() => localAbort.abort(), WEB_TIMEOUT_MS);
  try {
    const response = await fetch(messagesUrl(), {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: externalSignal ? AbortSignal.any([localAbort.signal, externalSignal]) : localAbort.signal,
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      console.warn(`[web-search] Anthropic API returned ${response.status} — skipping web search`, cutText(errText, 200));
      onStatus?.('failed');
      return null;
    }
    data = await response.json();
  } catch (err) {
    console.warn('[web-search] Fetch failed:', err.name === 'AbortError' ? `timed out or aborted (limit ${WEB_TIMEOUT_MS / 1000}s)` : err.message);
    onStatus?.('failed');
    return null;
  } finally {
    clearTimeout(timer);
  }

  const content = data?.content;
  if (!Array.isArray(content)) {
    console.warn('[web-search] reply has no content list');
    onStatus?.('failed');
    return null;
  }

  const toolResults = content.filter(block => block?.type === 'web_search_tool_result');
  const refs = refsFrom(toolResults);
  if (!refs.length) {
    const errored = toolResults.find(block => !Array.isArray(block.content));
    if (errored) {
      console.warn('[web-search] a search came back as an error:', cutText(JSON.stringify(errored.content), 200));
      onStatus?.('failed');
    } else if (!toolResults.length || data.stop_reason === 'pause_turn') {
      // The search is not forced, so a reply with no result list means the web was never searched.
      console.warn('[web-search] the reply has no completed search');
      onStatus?.('failed');
    }
    return null;
  }

  const findings = content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
    .trim();

  const quotes = quotesByUrl(content);
  const blocks = refs.map((ref) => {
    const quote = cutText(withoutUrl(quotes.get(ref.url) ?? '', ref.url, ref.host), QUOTE_MAX);
    return [
      `${ref.title} (${ref.host}) [${ref.date ?? 'date unknown'}]`,
      quote && `   cited: "${quote}"`,
      `   ${ref.url}`,
    ].filter(Boolean).join('\n');
  });
  const header = findings ? `${FINDINGS_HEADER}\n${findings}` : undefined;

  return { text: [header, ...blocks].filter(Boolean).join('\n\n'), refs, blocks, ...(header && { header }) };
}
