import Anthropic from '@anthropic-ai/sdk';
import { INVESTIGATOR_PROMPT } from './prompts/investigator.js';
import { anthropicClientOptions, answerModel, reasoningOptions } from './anthropic-config.js';
import { executeSearchPlanDetailed } from './search-executor.js';
import { condensedView } from './evaluator.js';
import { mergeSearchResults, refKey, SOURCE_CAPS } from './research.js';
import { sanitizeWebQuery } from './web-search.js';
import { todayIso } from './freshness.js';

export const INVESTIGATOR_MAX_TURNS = 4;
export const INVESTIGATOR_MAX_SEARCHES = 6;
export const INVESTIGATOR_MAX_CALLS_PER_TURN = 3;
export const INVESTIGATOR_TURN_TIMEOUT_MS = 15000;

const MAX_TOKENS = 2048;
const QUERY_MAX_CHARS = 200;
const SOURCE_NAMES = ['kb', 'confluence', 'jira', 'slack', 'web', 'cases'];

const TOOL_SOURCES = {
  search_slack: 'slack',
  search_confluence: 'confluence',
  search_jira: 'jira',
  search_help_center: 'kb',
  search_past_cases: 'cases',
};

const TOOL_DESCRIPTIONS = {
  search_slack: 'Search public Slack channels. Good for how people handled this before and for recent reports. Use a few distinctive keywords.',
  search_confluence: 'Search the Internal Product Documentation Confluence space for pages and setup guides. Use a few distinctive keywords.',
  search_jira: 'Search Jira issues for known bugs, tickets and fixes. Use a few distinctive keywords, or an error message.',
  search_help_center: 'Search the ServiceTitan help center (help.servicetitan.com) for official articles. Use a short phrase.',
  search_past_cases: 'Search past support cases for similar problems. Use a few distinctive keywords.',
};

export function investigatorEnabled(env = process.env) {
  return ['on', 'true', '1'].includes(String(env.INTBOT_INVESTIGATOR ?? '').trim().toLowerCase());
}

export function investigatorTools({ allowCases = true } = {}) {
  return Object.entries(TOOL_SOURCES)
    .filter(([, source]) => source !== 'cases' || allowCases)
    .map(([name]) => ({
      name,
      description: TOOL_DESCRIPTIONS[name],
      input_schema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Short keyword query, no names, emails, numbers or IDs.' } },
        required: ['query'],
      },
    }));
}

let anthropic = null;

function getAnthropicClient() {
  if (!anthropic) anthropic = new Anthropic(anthropicClientOptions());
  return anthropic;
}

const refKeysOf = (result) => new Set((result?.refs ?? []).map((ref) => ref && refKey(ref)).filter(Boolean));

const toolError = (id, message) => ({ type: 'tool_result', tool_use_id: id, content: message, is_error: true });
const toolOk = (id, content) => ({ type: 'tool_result', tool_use_id: id, content });

/**
 * Investigator stage: a bounded tool-use loop that stands in for the Evaluator and its single refinement
 * round. The model reads what round 1 found and asks for more searches; every search goes through the same
 * source functions as round 1, so dates, source statuses, refs, caps and the web-query sanitiser all apply.
 *
 * Returns what the loop added, in the shape executeSearchPlanDetailed returns, so the pipeline folds it in
 * the way it folds round 2: `results[name]` is a search result or null, `status[name]` is present only when
 * an extra search found something (a failed or empty extra search never changes a source round 1 checked).
 * `searches` logs each search that ran; `stopped` is done, turns, deadline or error. A model error ends the
 * loop quietly with what it has; only the caller's own abort rethrows.
 *
 * @param {object} args
 * @param {string} args.cleanedQuestion
 * @param {object} args.searchResults - round 1 results, never changed
 * @param {Record<string, string>} args.status - round 1 statuses, never changed
 * @param {string[]} [args.redact] - names to strip from help-center queries
 * @param {AbortSignal} [args.signal] - the pipeline's hard cap
 * @param {number} args.deadline - epoch ms after which no turn and no search starts
 * @param {boolean} [args.allowCases]
 * @param {Function} [args.onProgress]
 * @param {() => number} [args.now]
 */
export async function runInvestigator({
  cleanedQuestion,
  searchResults,
  status,
  redact = [],
  signal,
  deadline,
  allowCases = true,
  onProgress,
  now = Date.now,
}) {
  const results = Object.fromEntries(SOURCE_NAMES.map((name) => [name, null]));
  const statusOut = {};
  const searches = [];
  const seen = new Map(SOURCE_NAMES.map((name) => [name, refKeysOf(searchResults?.[name])]));
  const asked = new Set();
  const tools = investigatorTools({ allowCases });
  const offered = new Set(tools.map((tool) => tool.name));
  const messages = [{
    role: 'user',
    content: `Today: ${todayIso()}\n\nCleaned question: ${cleanedQuestion}\n\nWhat the first searches found:\n${condensedView(searchResults, status)}`.toWellFormed(),
  }];

  let turns = 0;
  let stopped = 'done';

  const within = (limitMs) => AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(Math.max(1, limitMs))]);

  async function search(source, query) {
    const plan = { sources: [{ name: source, priority: 'high', query }] };
    const run = await executeSearchPlanDetailed(plan, {
      onProgress,
      signal: within(deadline - now()),
      allowWeb: false,
      allowCases,
    });
    return { value: run.results[source], state: run.status[source] };
  }

  for (;;) {
    if (turns >= INVESTIGATOR_MAX_TURNS) { stopped = 'turns'; break; }
    if (now() >= deadline) { stopped = 'deadline'; break; }

    let response;
    try {
      response = await getAnthropicClient().messages.create({
        model: answerModel(),
        max_tokens: MAX_TOKENS,
        ...reasoningOptions(),
        system: INVESTIGATOR_PROMPT,
        tools,
        messages,
      }, { signal: within(Math.min(INVESTIGATOR_TURN_TIMEOUT_MS, deadline - now())) });
    } catch (err) {
      if (signal?.aborted) throw err;
      console.warn('[investigator] model turn failed, going on with what was found:', err?.name);
      stopped = 'error';
      break;
    }
    turns++;

    const calls = response.content.filter((block) => block.type === 'tool_use');
    if (response.stop_reason !== 'tool_use' || calls.length === 0) break;
    if (turns >= INVESTIGATOR_MAX_TURNS) { stopped = 'turns'; break; }
    if (now() >= deadline) { stopped = 'deadline'; break; }

    messages.push({ role: 'assistant', content: response.content });

    const planned = [];
    const verdicts = calls.map((call) => {
      const source = offered.has(call.name) ? TOOL_SOURCES[call.name] : null;
      if (!source) return { error: `unknown tool: ${call.name}` };
      const raw = typeof call.input?.query === 'string' ? call.input.query.replace(/\s+/g, ' ').trim() : '';
      if (!raw) return { error: 'query is required: one short keyword string' };
      const key = `${source}:${raw.toLowerCase()}`;
      if (asked.has(key)) return { error: 'already searched: this query was already run' };
      if (planned.length >= INVESTIGATOR_MAX_CALLS_PER_TURN) return { error: `too many searches in one turn (${INVESTIGATOR_MAX_CALLS_PER_TURN} at most)` };
      if (searches.length + planned.length >= INVESTIGATOR_MAX_SEARCHES) return { error: `search limit reached (${INVESTIGATOR_MAX_SEARCHES} in all)` };
      const query = source === 'kb' ? sanitizeWebQuery(raw.slice(0, QUERY_MAX_CHARS), { redact }) : raw.slice(0, QUERY_MAX_CHARS);
      if (!query) return { error: 'query is empty once personal details are removed' };
      asked.add(key);
      const entry = { call, source, query };
      planned.push(entry);
      return { entry };
    });

    const outcomes = new Map(await Promise.all(planned.map(async (entry) => [entry, await search(entry.source, entry.query)])));

    const toolResults = calls.map((call, i) => {
      const verdict = verdicts[i];
      if (verdict.error) return toolError(call.id, verdict.error);
      const { source, query } = verdict.entry;
      const { value, state } = outcomes.get(verdict.entry);
      const refs = value?.refs ?? [];
      const known = seen.get(source);
      const fresh = refs.map((ref, index) => ({ ref, block: value.blocks?.[index] })).filter(({ ref }) => {
        const key = ref && refKey(ref);
        if (!key || known.has(key)) return false;
        known.add(key);
        return true;
      });
      searches.push({ tool: call.name, query, found: fresh.length, status: state });
      if (refs.length) {
        results[source] = mergeSearchResults(results[source], value, { cap: SOURCE_CAPS[source] });
        if (state === 'ok') statusOut[source] = 'ok';
      }
      if (fresh.length) {
        return toolOk(call.id, condensedView({ [source]: { refs: fresh.map(({ ref }) => ref), blocks: fresh.map(({ block }) => block) } }, { [source]: 'ok' }));
      }
      if (refs.length) return toolOk(call.id, `${source.toUpperCase()} [ok]\n(nothing new: every result was already seen)`);
      return toolOk(call.id, state === 'failed'
        ? `${source.toUpperCase()} [failed]\n(search failed)`
        : `${source.toUpperCase()} [empty]\n(no results)`);
    });

    messages.push({ role: 'user', content: toolResults });
  }

  return { results, status: statusOut, searches, turns, stopped };
}
