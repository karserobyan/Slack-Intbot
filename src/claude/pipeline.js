import { runInterpreter } from './interpreter.js';
import { executeSearchPlanDetailed, ensureSourceCoverage } from './search-executor.js';
import { runEvaluator } from './evaluator.js';
import { runResolver, runReply } from './answerer.js';
import { customerWasMentioned, RETIRED_ROLE_FIELDS } from './answer-schema.js';
import { getKnowledge } from '../slack/knowledge.js';
import { getRelevantFeedback } from '../slack/feedback.js';
import { appendKbArticle } from '../slack/knowledge-writer.js';
import { listPostableChannels, settleInvolvement } from '../slack/handoff-channels.js';
import { applyGrounding, evidenceWords } from './grounding.js';
import { SOURCE_CAPS, mergeSearchResults, applyResearchBudget, refKey } from './research.js';
import { assessFreshness } from './freshness.js';
import { describeCoverage, applyEvidenceCaps } from './coverage.js';
import { mentionsExternalEvidence } from './external-claims.js';
import { runInvestigator, investigatorEnabled } from './investigator.js';

const HARD_CAP_MS = 60000;
const ROUND2_LATEST_START_MS = 25000;
const RETRY_LATEST_START_MS = 40000;
const INVESTIGATOR_DEADLINE_MS = 36000;
const ROUND2_SOURCES = new Set(['slack', 'confluence', 'jira', 'kb', 'cases']);
const ROUND2_MAX_SOURCES = 3;
const KB_AUTO_SAVE_MAX = 5;
const GENERIC_CLARIFYING_QUESTION = 'Could you add a bit more detail about which integration this is and what you are seeing?';

const FALLBACK_REASON = 'Not enough detail to answer yet. Name the integration and what you are seeing.';

function sanitize(str) {
  return String(str ?? '')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-*>]+/gm, '')
    .trim()
    .slice(0, 300);
}

async function buildFeedbackContext(rawQuery) {
  try {
    const corrections = await getRelevantFeedback(rawQuery);
    if (corrections.length === 0) return '';
    const lines = corrections.map(c =>
      `- Query: "${sanitize(c.query)}" → Bot was wrong (${c.feedbackType}). Correct answer: ${sanitize(c.correction)}`,
    );
    return `\n\nIMPORTANT — Past corrections from agents (use these to avoid repeating mistakes):\n${lines.join('\n')}`;
  } catch {
    return '';
  }
}

const listOf = (value) => (Array.isArray(value) ? value : []);
const urlOf = (ref) => ref.url;
const caseNumberOf = (ref) => String(ref.caseNumber ?? '');

function unionRefs(existing, incoming, keyOf = refKey) {
  const out = [...listOf(existing)];
  const seen = new Set(out.filter(Boolean).map(keyOf).filter(Boolean));
  for (const ref of incoming ?? []) {
    if (!ref) continue;
    const key = keyOf(ref);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

export function mergeFoundRefs(answer, searchResults) {
  answer.slack_refs = unionRefs(answer.slack_refs, searchResults?.slack?.refs);
  answer.atlassian_refs = unionRefs(answer.atlassian_refs, [
    ...(searchResults?.confluence?.refs ?? []),
    ...(searchResults?.jira?.refs ?? []),
  ]);
  answer.kb_refs = unionRefs(answer.kb_refs, searchResults?.kb?.refs);
  answer.web_refs = unionRefs(answer.web_refs, searchResults?.web?.refs, urlOf);
  answer.case_refs = unionRefs(answer.case_refs, searchResults?.cases?.refs, caseNumberOf);
  return answer;
}

function foundRefs(searchResults, names, keyOf) {
  const found = new Map();
  for (const name of names) {
    for (const ref of searchResults?.[name]?.refs ?? []) {
      const key = ref && keyOf(ref);
      if (key && !found.has(key)) found.set(key, ref);
    }
  }
  return found;
}

const DATED_REF_FIELDS = { slack_refs: ['slack'], atlassian_refs: ['confluence', 'jira'], kb_refs: ['kb'] };

const isPlainRef = (ref) => ref !== null && typeof ref === 'object' && !Array.isArray(ref);

// A date the model wrote is never trusted: every cited ref takes its date from the ref the search found.
export function attachCitedDates(answer, searchResults) {
  for (const [field, names] of Object.entries(DATED_REF_FIELDS)) {
    if (!Array.isArray(answer[field])) continue;
    const found = foundRefs(searchResults, names, urlOf);
    answer[field] = answer[field].filter(isPlainRef).map((ref) => {
      const rest = { ...ref };
      delete rest.date;
      const date = found.get(ref.url)?.date;
      return date ? { ...rest, date } : rest;
    });
  }
  for (const [field, name, keyOf] of [['web_refs', 'web', urlOf], ['case_refs', 'cases', caseNumberOf]]) {
    if (!Object.hasOwn(answer, field)) continue;
    const found = foundRefs(searchResults, [name], keyOf);
    const kept = new Map();
    for (const ref of listOf(answer[field])) {
      const key = isPlainRef(ref) ? keyOf(ref) : '';
      if (found.has(key) && !kept.has(key)) kept.set(key, found.get(key));
    }
    answer[field] = [...kept.values()];
  }
  return answer;
}

function citedRefs(answer) {
  return ['slack_refs', 'atlassian_refs', 'kb_refs', 'web_refs', 'case_refs']
    .flatMap((field) => listOf(answer[field]))
    .filter((ref) => ref && typeof ref === 'object');
}

// Round 1 that found something stays ok: the refinement is an extra search, not a re-check.
// A failed source stays failed unless round 2 found results: the original query was never answered.
export function mergeRoundStatus(first, second) {
  if (second === 'skipped' || first === 'ok') return first;
  if (first === 'failed' && second !== 'ok') return 'failed';
  return second;
}

function foldRound(searchResults, status, round) {
  for (const name of Object.keys(round.results)) {
    if (round.results[name]) {
      searchResults[name] = mergeSearchResults(searchResults[name], round.results[name], { cap: SOURCE_CAPS[name] });
    }
    status[name] = mergeRoundStatus(status[name], round.status[name] ?? 'skipped');
  }
}

function round2Plan(refinedPlan) {
  const names = new Set();
  const sources = [];
  for (const source of listOf(refinedPlan?.sources)) {
    if (!ROUND2_SOURCES.has(source?.name) || names.has(source.name)) continue;
    names.add(source.name);
    sources.push(source);
    if (sources.length === ROUND2_MAX_SOURCES) break;
  }
  return sources.length ? { ...refinedPlan, sources } : null;
}

function withWebRedaction(plan, tenantId) {
  const redact = [String(tenantId ?? '').trim()].filter(Boolean);
  return {
    ...plan,
    sources: plan.sources.map((source) => (source.name === 'web' ? { ...source, redact } : source)),
  };
}

function stripRetiredAndNonModelFields(resolver) {
  delete resolver.clarifying_question;
  delete resolver.is_accounting_topic;
  delete resolver.customer_message;
  for (const key of RETIRED_ROLE_FIELDS) delete resolver[key];
}

function applyCappedFallback(answer) {
  const missingCore = !answer.issue_title || (!(answer.steps?.length) && !String(answer.diagnosis ?? '').trim());
  if (!missingCore) return;

  console.info('[pipeline] resolver missing required fields on a capped follow-up — coercing to best-effort/escalate');
  answer.issue_title = 'Not enough detail to resolve';
  answer.confidence = 'low';
  answer.diagnosis = FALLBACK_REASON;
  answer.steps = [{ num: 1, title: 'Add the missing detail', detail: FALLBACK_REASON, tag: 'escalate' }];
  answer.involvement = {
    needed: true,
    who: 'engineering',
    reason: FALLBACK_REASON,
    channel: null,
  };
  if (!Array.isArray(answer.slack_refs)) answer.slack_refs = [];
  if (!Array.isArray(answer.atlassian_refs)) answer.atlassian_refs = [];
  if (!Array.isArray(answer.kb_refs)) answer.kb_refs = [];
  if (!Array.isArray(answer.sources_used)) answer.sources_used = [];
  if (!answer.integration_type) answer.integration_type = 'General';
}

export async function runPipeline({ rawQuery, threadHistory = [], onProgress, allowClarify = true, allowWeb = true, allowCases = true }) {
  const overall = new AbortController();
  const overallTimer = setTimeout(() => overall.abort(), HARD_CAP_MS);
  const signal = overall.signal;

  const t0 = Date.now();
  const timings = {};

  try {
    onProgress?.({ phase: 'stage', stage: 'interpreter' });
    const tInterp = Date.now();
    const interp = await runInterpreter(rawQuery, { threadHistory, signal });
    timings.interpreter = Date.now() - tInterp;

    // Only ask a clarifying question when clarification is still allowed. On a
    // thread follow-up the caller passes allowClarify=false — the bot has already
    // engaged, so re-asking would create the "answer → question → answer →
    // question" loop. Instead we fall through and answer best-effort.
    if (interp.question_confidence === 'low' && allowClarify) {
      console.info(`[pipeline] shortcut=clarifying interpreter=${timings.interpreter}ms total=${Date.now() - t0}ms`);
      return {
        clarifying_question: typeof interp.clarifying_question === 'string' && interp.clarifying_question.trim() ? interp.clarifying_question : GENERIC_CLARIFYING_QUESTION,
        cleaned_question: interp.cleaned_question,
      };
    }

    // A low-confidence interpret leaves search_plan null; when clarification is
    // capped, synthesize a plan from the cleaned/raw question so the answerer
    // still has something to work with (resolve-or-escalate, never loop).
    // Every question still searches Confluence, Jira, Slack, and the help center.
    const searchPlan = ensureSourceCoverage(interp.search_plan ?? {
      sources: [],
      rationale: 'clarification capped — answering with best available context',
    }, interp.cleaned_question || rawQuery);
    if (interp.question_confidence === 'low') {
      console.info(`[pipeline] clarification capped — forcing best-effort answer (interpreter=${timings.interpreter}ms)`);
    }

    onProgress?.({ phase: 'stage', stage: 'search-1' });
    const tSearch1 = Date.now();
    const round1 = await executeSearchPlanDetailed(withWebRedaction(searchPlan, interp.entities?.tenant_id), {
      onProgress, signal, allowWeb, allowCases,
    });
    let searchResults = round1.results;
    const status = round1.status;
    timings.search1 = Date.now() - tSearch1;

    let refined = false;
    if (investigatorEnabled()) {
      onProgress?.({ phase: 'stage', stage: 'investigator' });
      const tInvestigate = Date.now();
      const extra = await runInvestigator({
        cleanedQuestion: interp.cleaned_question,
        searchResults,
        status,
        redact: [String(interp.entities?.tenant_id ?? '').trim()].filter(Boolean),
        signal,
        deadline: t0 + INVESTIGATOR_DEADLINE_MS,
        allowCases,
        onProgress,
      });
      timings.investigator = Date.now() - tInvestigate;
      refined = extra.searches.length > 0;
      foldRound(searchResults, status, extra);
      console.info(`[pipeline] investigator turns=${extra.turns} searches=${extra.searches.length} found=${extra.searches.reduce((sum, item) => sum + item.found, 0)} stopped=${extra.stopped}`);
    } else {
      onProgress?.({ phase: 'stage', stage: 'evaluator' });
      const tEval = Date.now();
      const evaluation = await runEvaluator({
        cleanedQuestion: interp.cleaned_question,
        searchResults,
        originalPlan: searchPlan,
        status,
        signal,
      });
      timings.evaluator = Date.now() - tEval;

      const refinedPlan = evaluation.sufficient ? null : round2Plan(evaluation.refined_plan);
      if (refinedPlan && Date.now() - t0 < ROUND2_LATEST_START_MS) {
        refined = true;
        onProgress?.({ phase: 'stage', stage: 'search-2' });
        const tSearch2 = Date.now();
        const round2 = await executeSearchPlanDetailed(refinedPlan, { onProgress, signal, allowWeb: false, allowCases });
        timings.search2 = Date.now() - tSearch2;
        foldRound(searchResults, status, round2);
      }
    }
    searchResults = applyResearchBudget(searchResults);

    onProgress?.({ phase: 'stage', stage: 'resolver' });
    onProgress?.({ phase: 'writing' });
    const teamKnowledge = await getKnowledge().catch(() => null);
    const feedbackContext = await buildFeedbackContext(rawQuery);

    let handoffChannels = [];
    try {
      handoffChannels = await listPostableChannels({ signal });
    } catch (err) {
      if (signal.aborted) throw err;
      handoffChannels = [];
    }

    const style = investigatorEnabled() ? 'walkthrough' : undefined;
    const resolverArgs = {
      cleanedQuestion: interp.cleaned_question,
      searchResults,
      teamKnowledge,
      feedbackContext,
      threadHistory,
      searchStatus: status,
      style,
      signal,
    };

    const tResolver = Date.now();
    let answer;
    try {
      answer = await runResolver(resolverArgs);
    } catch (err1) {
      const transient = err1.status >= 500 || err1.name === 'AbortError' || err1.code === 'ECONNRESET' || err1.parseFailure === true;
      if (!transient || signal.aborted || Date.now() - t0 >= RETRY_LATEST_START_MS) throw err1;
      console.warn('[pipeline] Resolver first attempt failed, retrying:', err1.message);
      answer = await runResolver(resolverArgs);
    }
    timings.resolver = Date.now() - tResolver;

    stripRetiredAndNonModelFields(answer);

    // Close the clarification loop: allowClarify only gated Intake, but a
    // resolver must never re-ask on a capped follow-up. Strip any clarifying
    // residue (already deleted) and coerce missing required fields to escalate.
    if (!allowClarify) {
      applyCappedFallback(answer);
    }

    attachCitedDates(answer, searchResults);
    answer._freshness = assessFreshness(citedRefs(answer));
    answer._coverage = describeCoverage(status, searchResults);
    // The refs the discarded answer cited no longer describe what the card says.
    if (applyGrounding(answer, evidenceWords(searchResults, teamKnowledge, threadHistory))) {
      answer._freshness = assessFreshness([]);
    }
    applyEvidenceCaps(answer);

    const handoffContext = [rawQuery, interp.cleaned_question, answer.issue_title, answer.diagnosis, answer.integration_type].filter(Boolean).join('\n');
    answer.involvement = await settleInvolvement(answer.involvement, handoffContext, handoffChannels, { signal });

    if (customerWasMentioned(interp)) {
      onProgress?.({ phase: 'stage', stage: 'reply' });
      const tReply = Date.now();
      try {
        const reply = await runReply({
          cleanedQuestion: interp.cleaned_question,
          resolver: answer,
          searchResults,
          signal,
        });
        timings.reply = Date.now() - tReply;
        const draft = reply?.customer_message;
        if (typeof draft === 'string' && draft.trim()) {
          if (mentionsExternalEvidence(draft, answer.web_refs)) {
            console.warn('[pipeline] customer draft dropped: references past cases or web claims');
          } else {
            answer.customer_message = draft;
          }
        }
      } catch (err) {
        timings.reply = Date.now() - tReply;
        if (signal.aborted) throw err;
        console.warn('[pipeline] Reply failed, returning resolver answer without a customer draft:', err.message);
      }
    }

    // Keep every page, ticket, thread, article, web page and case the search actually
    // returned, including when the Resolver already cited one. Auto-save the top help-center
    // articles so the team knowledge file keeps growing; web and cases never go into it.
    mergeFoundRefs(answer, searchResults);
    if (searchResults.kb?.refs?.length > 0) {
      const integration = answer.integration_type || 'General';
      for (const ref of searchResults.kb.refs.slice(0, KB_AUTO_SAVE_MAX)) {
        appendKbArticle(integration, ref.url, ref.title, ref.snippet ?? '').catch((err) => {
          console.warn('[pipeline] KB auto-save failed for', ref.url, ':', err.message);
        });
      }
    }

    answer._cleanedQuestion = interp.cleaned_question;
    answer._intent = interp.intent;
    if (style) answer._style = style;
    const stageStr = Object.entries(timings).map(([k, v]) => `${k}=${v}ms`).join(' ');
    console.info(`[pipeline] ok refined=${refined} ${stageStr} total=${Date.now() - t0}ms`);
    return answer;
  } catch (err) {
    if (signal.aborted) {
      console.error(`[pipeline] aborted after ${Date.now() - t0}ms (60s hard cap)`);
      err.pipelineTimedOut = true;
    }
    throw err;
  } finally {
    clearTimeout(overallTimer);
  }
}
