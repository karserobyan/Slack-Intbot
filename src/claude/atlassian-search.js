import 'dotenv/config';
import { toIsoDate, sortByBand } from './freshness.js';
import { cutText } from '../utils/text.js';

const TIMEOUT_MS = 8000;
const CONFLUENCE_TIMEOUT_MS = 15000;
const CONFLUENCE_SPACE_KEY = 'IPD';
const CONFLUENCE_RESULTS = 8;
const JIRA_RESULTS = 8;
const JIRA_DESCRIPTIONS = 3;
const PAGE_TEXT_MAX = 16000;
const EXCERPT_MAX = 300;
const DESCRIPTION_MAX = 1200;
const API_GATEWAY = 'https://api.atlassian.com';
let missingAuthWarned = false;
let cloudIdCache = null;

export function clearAtlassianCloudId() {
  cloudIdCache = null;
}

export function isScopedAtlassianToken(token) {
  return String(token ?? '').startsWith('ATATT');
}

function siteBase() {
  return (process.env.ATLASSIAN_BASE_URL ?? 'https://servicetitan.atlassian.net').replace(/\/$/, '');
}

function credentials(product) {
  const email = process.env.ATLASSIAN_EMAIL;
  const token = (product === 'confluence'
    ? process.env.ATLASSIAN_CONFLUENCE_API_TOKEN
    : process.env.ATLASSIAN_JIRA_API_TOKEN) || process.env.ATLASSIAN_API_TOKEN;
  if (!email || !token) {
    if (!missingAuthWarned) {
      missingAuthWarned = true;
      console.warn('[atlassian] Atlassian credentials missing: ATLASSIAN_EMAIL or the Confluence/Jira API token. The affected search is off.');
    }
    return null;
  }
  return {
    token,
    header: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64'),
  };
}

async function cloudId(signal) {
  const configured = process.env.ATLASSIAN_CLOUD_ID?.trim();
  if (configured) return configured;
  if (cloudIdCache) return cloudIdCache;
  const res = await fetch(`${siteBase()}/_edge/tenant_info`, {
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`tenant info HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  if (!data.cloudId) throw new Error('tenant info has no cloudId');
  cloudIdCache = data.cloudId;
  return cloudIdCache;
}

export async function atlassianResourceUrl(product, token, path, signal) {
  const resource = String(path ?? '').replace(/^\//, '');
  if (!isScopedAtlassianToken(token)) {
    const root = product === 'confluence' ? `${siteBase()}/wiki` : siteBase();
    return `${root}/${resource}`;
  }
  const id = await cloudId(signal);
  const root = product === 'confluence'
    ? `${API_GATEWAY}/ex/confluence/${id}/wiki`
    : `${API_GATEWAY}/ex/jira/${id}`;
  return `${root}/${resource}`;
}

function searchPhrase(query) {
  return String(query ?? '')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1)
    .slice(0, 8)
    .join(' ');
}

function escapeQuery(str) {
  return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function confluenceSpaceKey(url) {
  const match = String(url ?? '').match(/\/spaces\/([^/]+)\//i);
  return match ? decodeURIComponent(match[1]) : '';
}

function stripHtml(html) {
  return (html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

// Real descriptions nest a handful of levels; a deeper tree would overflow the stack and discard the whole Jira result.
const ADF_MAX_DEPTH = 100;

export function adfToText(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > ADF_MAX_DEPTH) return '';
  if (typeof node.text === 'string') return node.text;
  if (node.type === 'hardBreak') return ' ';
  if (!Array.isArray(node.content)) return '';
  const inline = node.type === 'paragraph' || node.type === 'heading';
  return node.content.map((child) => adfToText(child, depth + 1)).filter(Boolean).join(inline ? '' : ' ');
}

function descriptionText(description) {
  const text = typeof description === 'string' ? description : adfToText(description);
  return cutText(text.replace(/\s+/g, ' ').trim(), DESCRIPTION_MAX);
}

function blockOf(header, body, url) {
  return [header, body && `   ${body}`, `   ${url}`].filter(Boolean).join('\n');
}

function pageIdFromUrl(url) {
  const text = String(url ?? '');
  return text.match(/\/pages\/(\d+)\b/i)?.[1] || text.match(/[?&]pageId=(\d+)/i)?.[1] || '';
}

async function readConfluencePage(id, creds, signal) {
  const url = await atlassianResourceUrl('confluence', creds.token, `rest/api/content/${id}?expand=body.storage`, signal);
  const res = await fetch(url, {
    headers: { Authorization: creds.header, Accept: 'application/json' },
    signal,
  });
  if (!res.ok) return '';
  const data = await res.json();
  const text = stripHtml(data?.body?.storage?.value ?? '');
  if (!text) return '';
  return text.length > PAGE_TEXT_MAX ? `${cutText(text, PAGE_TEXT_MAX)}…` : text;
}

/**
 * Searches the Confluence IPD space. Returns { text, refs, blocks } (`blocks[i]` is the prompt text for `refs[i]`),
 * `{ text: null, refs: [] }` when nothing matches, or null when the search is off or fails.
 * `onStatus` hears 'skipped' (no credentials) or 'failed' (the search itself failed).
 * Page bodies are read unless `deep` is false; a body that cannot be read leaves that page on its excerpt.
 */
export async function searchConfluence(query, { signal: externalSignal, deep = true, onStatus } = {}) {
  const creds = credentials('confluence');
  if (!creds) {
    onStatus?.('skipped');
    return null;
  }

  const localController = new AbortController();
  const timer = setTimeout(() => localController.abort(), CONFLUENCE_TIMEOUT_MS);
  const signal = externalSignal
    ? AbortSignal.any([localController.signal, externalSignal])
    : localController.signal;

  try {
    const phrase = searchPhrase(query);
    if (!phrase) return { text: null, refs: [] };
    const cql = `space = "${CONFLUENCE_SPACE_KEY}" AND type = page AND text ~ "${escapeQuery(phrase)}"`;
    const url = await atlassianResourceUrl('confluence', creds.token, `rest/api/search?${new URLSearchParams({ cql, limit: String(CONFLUENCE_RESULTS), expand: 'content.version' })}`, signal);

    const res = await fetch(url, {
      headers: { Authorization: creds.header, Accept: 'application/json' },
      signal,
    });

    if (!res.ok) {
      const body = await res.text();
      console.warn(`[atlassian] Confluence search HTTP ${res.status}: ${body.slice(0, 200)}`);
      onStatus?.('failed');
      return null;
    }

    const data = await res.json();
    const results = data.results ?? [];
    if (results.length === 0) return { text: null, refs: [] };

    const base = siteBase();
    const found = results.map(r => {
      const raw = r.url || r.content?._links?.webui || '';
      let pageUrl = '';
      if (/^https?:\/\//i.test(raw)) pageUrl = raw;
      else if (raw) {
        const path = raw.startsWith('/wiki') ? raw : `/wiki${raw.startsWith('/') ? raw : `/${raw}`}`;
        pageUrl = `${base}${path}`;
      } else if (r.content?.id) {
        pageUrl = `${base}/wiki/pages/viewpage.action?pageId=${r.content.id}`;
      }
      const title = String(r.content?.title || r.title || 'Untitled').replace(/@@@hl@@@|@@@endhl@@@/g, '').trim();
      return {
        id: String(r.content?.id ?? '') || pageIdFromUrl(pageUrl),
        type: 'confluence',
        title,
        url: pageUrl,
        excerpt: cutText(stripHtml(r.excerpt ?? ''), EXCERPT_MAX),
        date: toIsoDate(r.lastModified) ?? toIsoDate(r.content?.version?.when),
      };
    }).filter(page => page.url && confluenceSpaceKey(page.url).toUpperCase() === CONFLUENCE_SPACE_KEY);
    if (!found.length) return { text: null, refs: [] };

    const pages = sortByBand(found);
    const bodies = await Promise.all(pages.map(async (page) => {
      if (!deep || !page.id) return '';
      try {
        return await readConfluencePage(page.id, creds, signal);
      } catch {
        return '';
      }
    }));
    const refs = pages.map(({ id, ...ref }) => ref);
    const blocks = refs.map((ref, index) => blockOf(
      `[Confluence] ${ref.title} [${ref.date ?? 'date unknown'}]`,
      bodies[index] || ref.excerpt,
      ref.url,
    ));
    return { text: blocks.join('\n\n'), refs, blocks };
  } catch (err) {
    if (localController.signal.aborted) {
      console.warn('[atlassian] Confluence search timed out');
    } else if (externalSignal?.aborted) {
      console.warn('[atlassian] Confluence search aborted by pipeline budget');
    } else {
      console.warn('[atlassian] Confluence search error:', err.message);
    }
    onStatus?.('failed');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Searches Jira issues. Returns { text, refs, blocks } (`blocks[i]` is the prompt text for `refs[i]`),
 * `{ text: null, refs: [] }` when nothing matches, or null when the search is off or fails.
 * `onStatus` hears 'skipped' (no credentials) or 'failed' (the search itself failed).
 * The first few issues after the freshness sort carry their description unless `deep` is false.
 */
export async function searchJira(query, { signal: externalSignal, deep = true, onStatus } = {}) {
  const creds = credentials('jira');
  if (!creds) {
    onStatus?.('skipped');
    return null;
  }

  const localController = new AbortController();
  const timer = setTimeout(() => localController.abort(), TIMEOUT_MS);
  const signal = externalSignal
    ? AbortSignal.any([localController.signal, externalSignal])
    : localController.signal;

  try {
    const phrase = searchPhrase(query);
    if (!phrase) return { text: null, refs: [] };
    const jql = `text ~ "${escapeQuery(phrase)}" ORDER BY updated DESC`;
    const url = await atlassianResourceUrl('jira', creds.token, 'rest/api/3/search/jql', signal);

    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: creds.header, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jql,
        maxResults: JIRA_RESULTS,
        fields: ['summary', 'status', 'updated', 'resolution', 'description'],
      }),
      signal,
    });

    if (!res.ok) {
      const body = await res.text();
      console.warn(`[atlassian] Jira search HTTP ${res.status}: ${body.slice(0, 200)}`);
      onStatus?.('failed');
      return null;
    }

    const data = await res.json();
    const issues = data.issues ?? [];
    if (issues.length === 0) return { text: null, refs: [] };

    const sorted = sortByBand(issues.map(i => ({
      type: 'jira',
      title: `${i.key} — ${i.fields?.summary ?? ''}`,
      url: `${siteBase()}/browse/${i.key}`,
      status: i.fields?.status?.name ?? '',
      resolution: i.fields?.resolution?.name ?? '',
      date: toIsoDate(i.fields?.updated),
      description: i.fields?.description,
    })));

    const refs = sorted.map(({ description, ...ref }) => ref);
    const blocks = sorted.map(({ description, ...ref }, index) => {
      const state = [ref.status, ref.resolution].filter(Boolean).join(', ');
      const body = deep && index < JIRA_DESCRIPTIONS ? descriptionText(description) : '';
      return blockOf(`[Jira] ${ref.title} [${state}] [${ref.date ?? 'date unknown'}]`, body, ref.url);
    });
    return { text: blocks.join('\n\n'), refs, blocks };
  } catch (err) {
    if (localController.signal.aborted) {
      console.warn('[atlassian] Jira search timed out');
    } else if (externalSignal?.aborted) {
      console.warn('[atlassian] Jira search aborted by pipeline budget');
    } else {
      console.warn('[atlassian] Jira search error:', err.message);
    }
    onStatus?.('failed');
    return null;
  } finally {
    clearTimeout(timer);
  }
}
