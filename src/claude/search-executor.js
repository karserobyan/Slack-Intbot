import { searchKnowledgeBase } from './kb-search.js';
import { searchConfluence, searchJira } from './atlassian-search.js';
import { searchSlackMessages } from '../slack/search-client.js';
import { searchWeb, webSearchEnabled } from './web-search.js';
import { searchCases, casesEnabled } from './cases-search.js';
import { mergeSearchResults, SOURCE_CAPS } from './research.js';

const REQUIRED_SOURCES = ['confluence', 'jira', 'slack', 'kb'];

function keywordQuery(query) {
  const words = String(query ?? '')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1)
    .slice(0, 8);
  return words.join(' ') || 'integration';
}

export function ensureSourceCoverage(plan, query) {
  const sources = Array.isArray(plan?.sources) ? plan.sources.map((source) => ({ ...source })) : [];
  const keyword = keywordQuery(query);
  for (const name of REQUIRED_SOURCES) {
    if (!sources.some((source) => source.name === name)) {
      sources.push({ name, priority: 'high', query: keyword });
    }
  }
  return {
    sources,
    rationale: plan?.rationale ?? 'Confluence, Jira, Slack, and the help center are always searched',
  };
}

const SOURCE_FUNCS = {
  kb: searchKnowledgeBase,
  confluence: searchConfluence,
  jira: searchJira,
  slack: searchSlackMessages,
  web: searchWeb,
  cases: searchCases,
};

const ALT_QUERY_SOURCES = new Set(['slack', 'confluence', 'jira', 'cases']);

export function _setSourceFuncForTest(name, fn) {
  SOURCE_FUNCS[name] = fn;
}

const refCount = (result) => result?.refs?.length ?? 0;

function hasAltQuery(source) {
  return ALT_QUERY_SOURCES.has(source.name)
    && typeof source.alt_query === 'string'
    && source.alt_query.trim() !== ''
    && source.alt_query.trim() !== String(source.query ?? '').trim();
}

// `call` runs inside the try so a throw before any promise exists is a failure like any other.
// Only the error's name is logged: its message can hold a request URL with the query terms.
async function attempt(name, call) {
  let reported = null;
  try {
    const value = await call((status) => { reported = status; });
    return { value: value ?? null, reported };
  } catch (err) {
    console.warn(`[search] ${name} threw`, err?.name);
    return { value: null, reported: 'failed' };
  }
}

async function runSource(source, fn, signal) {
  const primary = attempt(source.name, (onStatus) => fn(source.query, {
    signal,
    onStatus,
    ...(source.name === 'web' && { redact: source.redact }),
  }));
  const alt = hasAltQuery(source)
    ? attempt(source.name, (onStatus) => fn(source.alt_query, { signal, deep: false, onStatus }))
    : null;
  const [first, second] = await Promise.all([primary, alt]);

  const value = second?.value && refCount(first.value) + refCount(second.value) > 0
    ? mergeSearchResults(first.value, second.value, { cap: SOURCE_CAPS[source.name] })
    : first.value;
  let status = first.reported ?? (refCount(first.value) > 0 ? 'ok' : 'empty');
  if (status !== 'ok' && refCount(second?.value) > 0 && refCount(value) > 0) status = 'ok';
  return { value, status };
}

const STATUS_RANK = { skipped: 0, empty: 1, ok: 2 };

// A failure is never outranked: the answer may be missing something from that source.
function foldStatus(earlier, later) {
  if (earlier === 'failed' || later === 'failed') return 'failed';
  return STATUS_RANK[earlier] >= STATUS_RANK[later] ? earlier : later;
}

function foldResults(earlier, later, name) {
  if (!later) return earlier;
  if (!earlier) return later;
  if (refCount(earlier) + refCount(later) === 0) return earlier;
  return mergeSearchResults(earlier, later, { cap: SOURCE_CAPS[name] });
}

/**
 * Runs every source in the plan in parallel. `results[name]` is `{ ...result, priority }` when the
 * source returned anything (an empty Confluence or Jira result included), else null. `status[name]`
 * is 'ok' (at least one ref), 'empty', 'failed' (the function said so, threw or rejected) or
 * 'skipped' (not in the plan, switched off, or not configured); a switched-off web or cases is never
 * called, so no request leaves. A different `alt_query` (slack, confluence, jira, cases) is also
 * searched, without deep reads, and merged after the primary results; only the primary call sets
 * the status, except that an alt that found results makes a failed, empty or skipped primary ok.
 * A source listed more than once folds into one outcome: results merge (earlier first, capped), and
 * the status is failed if any entry failed, else ok, else empty, else skipped.
 */
export async function executeSearchPlanDetailed(plan, { onProgress, signal, allowWeb = true, allowCases = true } = {}) {
  const switchedOff = (name) => (name === 'web' && !(allowWeb && webSearchEnabled()))
    || (name === 'cases' && !(allowCases && casesEnabled()));

  // Per-source timing: search1 dominates pipeline latency, so log which source
  // is slow (kb vs confluence vs jira vs slack vs web) instead of one opaque aggregate.
  const timings = [];

  const outcomes = await Promise.all((plan?.sources ?? []).map(async (source) => {
    if (!Object.hasOwn(SOURCE_FUNCS, source.name)) return null;
    if (switchedOff(source.name)) {
      timings.push(`${source.name}=skipped`);
      return { source, value: null, status: 'skipped' };
    }
    const t0 = Date.now();
    onProgress?.({ phase: 'tool_start', tool: source.name });
    const { value, status } = await runSource(source, SOURCE_FUNCS[source.name], signal);
    timings.push(`${source.name}=${Date.now() - t0}ms(refs=${refCount(value)}${status === 'ok' ? '' : ` ${status}`})`);
    onProgress?.({ phase: 'tool_done', tool: source.name, count: refCount(value) });
    return { source, value, status };
  }));

  if (timings.length > 0) console.info(`[search] ${timings.join(' ')}`);

  const results = { kb: null, confluence: null, jira: null, slack: null, web: null, cases: null };
  const status = { kb: 'skipped', confluence: 'skipped', jira: 'skipped', slack: 'skipped', web: 'skipped', cases: 'skipped' };
  for (const outcome of outcomes) {
    if (!outcome) continue;
    const { source, value } = outcome;
    results[source.name] = foldResults(results[source.name], value && { ...value, priority: source.priority }, source.name);
    status[source.name] = foldStatus(status[source.name], outcome.status);
  }
  return { results, status };
}

export async function executeSearchPlan(plan, options) {
  return (await executeSearchPlanDetailed(plan, options)).results;
}
