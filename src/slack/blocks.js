import { UNGROUNDED_DIAGNOSIS, UNGROUNDED_STEP } from '../claude/grounding.js';
import { ACCOUNTING_REDIRECT_CHANNEL } from '../utils/accounting-filter.js';
import { cutText } from '../utils/text.js';
import { freshnessLine, shortDate } from '../claude/freshness.js';
import { coverageLine, SOURCE_LABELS } from '../claude/coverage.js';
import { escapeMrkdwn, safeSlackLink, webLink } from './mrkdwn.js';
import { layoutFor, pickGuide, trimToSentences, oneLineStep, walkthroughDetail } from './answer-layout.js';

const TAG_CIRCLE = {
  action:   '🔵',
  backend:  '🟠',
  verify:   '🟢',
  escalate: '🔴',
};

const CONFIDENCE_META = {
  high:   { icon: '🟢', label: 'High'   },
  medium: { icon: '🟡', label: 'Medium' },
  low:    { icon: '🔴', label: 'Low'    },
};

// Slack hard limits: section text ≤ 3000 chars, header plain_text ≤ 150.
// LLM-derived fields (issue_title, customer_message, diagnosis, step.detail) have
// no enforced upstream cap, so clamp defensively at render time — an over-long
// field would otherwise make chat.postMessage reject the whole payload with
// `invalid_blocks`, leaving the user with a stuck "thinking…" message.
const SECTION_MAX = 2900; // headroom under 3000 for surrounding markdown
const HEADER_MAX = 140;   // headroom under 150
function clamp(str, max = SECTION_MAX) {
  const s = String(str ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// toWellFormed: encodeURIComponent throws on a lone surrogate.
function encodeActionText(value) {
  return encodeURIComponent(String(value ?? '').toWellFormed());
}

function isLockedSlackRef(ref) {
  return ref?.is_private === true || ref?.is_im === true || ref?.is_mpim === true || ref?.is_group === true;
}

function visibleSlackRefs(refs) {
  return (refs ?? []).filter((ref) => ref?.url && !isLockedSlackRef(ref));
}

function cleanLabel(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function isLabelChar(ch) {
  return /[A-Za-z0-9_#-]/.test(ch ?? '');
}

const refList = (refs) => (Array.isArray(refs) ? refs : []);

function isSiteRoot(url) {
  try {
    return /^\/*$/.test(new URL(String(url)).pathname);
  } catch {
    return false;
  }
}

// A hit on a site's home page titled with the brand name is not an article: linking it would turn every
// "ServiceTitan" in the answer into a link to the home page.
function isArticleRef(ref) {
  return !isSiteRoot(ref?.url) && cleanLabel(ref?.title).toLowerCase() !== 'servicetitan';
}

function articleRefs(refs) {
  return refList(refs).filter(isArticleRef);
}

// Same rule as pickGuide: a page titled just "Zapier" would turn every "Zapier" in the answer into a link.
function isSpecificTitle(title) {
  return title.includes(' ');
}

function citationTargets(slackRefs, atlassianRefs, kbRefs) {
  const targets = [];
  const seenChannels = new Set();
  for (const ref of visibleSlackRefs(slackRefs)) {
    const channel = cleanLabel(ref.channel);
    const key = channel || ref.url;
    if (!channel || seenChannels.has(key)) continue;
    seenChannels.add(key);
    targets.push({ label: channel, url: ref.url });
  }
  for (const ref of articleRefs(atlassianRefs)) {
    if (!ref?.url) continue;
    const title = cleanLabel(ref.title);
    if (ref.type === 'jira') {
      const key = title.match(/^([A-Z][A-Z0-9]+-\d+)/)?.[1];
      if (title) targets.push({ label: title, url: ref.url });
      if (key) targets.push({ label: key, url: ref.url });
    } else if (isSpecificTitle(title)) {
      targets.push({ label: title, url: ref.url });
    }
  }
  for (const ref of articleRefs(kbRefs)) {
    if (!ref?.url) continue;
    const title = cleanLabel(ref.title);
    if (isSpecificTitle(title)) targets.push({ label: title, url: ref.url });
  }
  targets.sort((a, b) => b.label.length - a.label.length);
  const seen = new Set();
  return targets.filter((target) => {
    if (target.label.length < 3 || seen.has(target.label)) return false;
    seen.add(target.label);
    return true;
  });
}

function replaceBounded(text, label, replacement) {
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const at = text.indexOf(label, cursor);
    if (at === -1) return out + text.slice(cursor);
    const before = at > 0 ? text[at - 1] : '';
    const after = text[at + label.length] ?? '';
    if (isLabelChar(before) || isLabelChar(after)) {
      out += text.slice(cursor, at + 1);
      cursor = at + 1;
      continue;
    }
    out += text.slice(cursor, at) + replacement;
    cursor = at + label.length;
  }
  return out;
}

function linkifyCitations(text, slackRefs, atlassianRefs, kbRefs) {
  let linked = escapeMrkdwn(text);
  for (const target of citationTargets(slackRefs, atlassianRefs, kbRefs)) {
    const label = escapeMrkdwn(target.label);
    const replacement = safeSlackLink(target.url, target.label);
    if (!label || label === replacement) continue;
    const parts = linked.split(/(<https?:\/\/[^|>]+\|[^>]*>)/g);
    for (let i = 0; i < parts.length; i += 2) {
      parts[i] = replaceBounded(parts[i], label, replacement);
    }
    linked = parts.join('');
  }
  return linked;
}

function researchSummaryText(diagnosis, slackRefs, atlassianRefs, kbRefs) {
  const text = String(diagnosis ?? '').trim();
  if (!text) return '';
  return clamp(`*Research*\n${linkifyCitations(text, slackRefs, atlassianRefs, kbRefs)}`);
}

function isHonestHandoff(data) {
  const steps = data?.steps ?? [];
  return String(data?.diagnosis ?? '').trim() === UNGROUNDED_DIAGNOSIS
    && steps.length === 1
    && String(steps[0]?.detail ?? '').trim() === UNGROUNDED_STEP;
}

function contextBlock(text) {
  return { type: 'context', elements: [{ type: 'mrkdwn', text: escapeMrkdwn(text) }] };
}

// Both lines are code-owned: they read _freshness and _coverage only, never the merged refs (which include
// uncited ones) and never model text.
export function noticeBlocks(data) {
  const freshness = data?._freshness;
  const stale = ['old', 'very-old'].includes(freshness?.level) && shortDate(freshness.newest);
  const lines = [stale ? freshnessLine(freshness) : null];
  if (Array.isArray(data?._coverage)) {
    lines.push(coverageLine(Object.fromEntries(data._coverage.map((row) => [row?.source, row?.status]))));
  }
  return lines.filter(Boolean).map(contextBlock);
}

// Grounding replaces a nothing-found diagnosis with fixed text, so what was searched comes from the coverage rows.
function searchedBlocks(data) {
  if (!isHonestHandoff(data) || !Array.isArray(data._coverage)) return [];
  const searched = [];
  for (const row of data._coverage) {
    if (row?.status !== 'ok' && row?.status !== 'empty') continue;
    const label = cleanLabel(row.label) || SOURCE_LABELS[row.source];
    if (label) searched.push(`${label} (${row.count ?? 0})`);
  }
  if (!searched.length) return [];
  return [contextBlock(`Searched: ${searched.join(', ')} · nothing relevant found`)];
}

function answerNotices(data) {
  return [...searchedBlocks(data), ...noticeBlocks(data)];
}

// The model chooses step.num and reads attacker-writable Slack text, so it is escaped like any model text.
function stepNum(step, index) {
  const num = step.num == null || step.num === '' ? index + 1 : step.num;
  return escapeMrkdwn(String(num));
}

function handoffDraftText(data) {
  if (isHonestHandoff(data)) {
    const question = String(data._originalQuery ?? data.issue_title ?? '').trim();
    if (!question) return '';
    return clamp(`*Draft*\n${escapeMrkdwn(question)}`);
  }
  const parts = [];
  const diagnosis = String(data.diagnosis ?? '').trim();
  if (diagnosis) parts.push(escapeMrkdwn(diagnosis));
  const stepLines = (data.steps ?? []).slice(0, 20).map((step, i) => {
    const title = escapeMrkdwn(String(step.title ?? '').trim());
    const detail = escapeMrkdwn(String(step.detail ?? '').trim());
    if (!title && !detail) return '';
    const head = [`${stepNum(step, i)}.`, title].filter(Boolean).join(' ');
    return detail ? (head ? `${head} — ${detail}` : detail) : head;
  }).filter(Boolean);
  if (stepLines.length) parts.push(stepLines.join('\n'));
  const customer = String(data.customer_message ?? '').trim();
  if (customer) parts.push(escapeMrkdwn(customer));
  if (!parts.length) return '';
  return clamp(`*Draft*\n${parts.join('\n\n')}`);
}

const SOURCES_VALUE_MAX = 1990;
const BUTTON_URL_MAX = 150;

// Builds the Sources button JSON value, fitting as many refs as possible within
// Slack's 2000-char button value limit. Tries 3 entries per type, falls back to 2 or 1; at each size the
// web and case refs shrink first, so they never cost the older types an entry. With a stored card the
// modal reads the full refs from the store, so this value is what is left once that card has expired.
function _buildSourcesButtonValue(data, slack_refs, atlassian_refs, kb_refs) {
  const capRef = (ref) => ({
    url:   (ref.url   ?? '').slice(0, BUTTON_URL_MAX),
    title: (ref.title ?? '').slice(0, 60),
    ...(ref.channel ? { channel: ref.channel.slice(0, 40) } : {}),
    ...(ref.type    ? { type:    ref.type }                 : {}),
    ...(ref.snippet ? { snippet: ref.snippet.slice(0, 80) } : {}),
  });
  // A cut third-party URL would be a dead link, so a web URL that does not fit is left out, never cut.
  const webRefs = refList(data.web_refs)
    .filter((ref) => typeof ref?.url === 'string' && ref.url.length <= BUTTON_URL_MAX)
    .map((ref) => ({
      url: ref.url,
      title: cutText(cleanLabel(ref.title), 60),
      ...(shortDate(ref.date) ? { date: ref.date } : {}),
    }));
  // Case text is internal: only what the modal row shows.
  const caseRefs = refList(data.case_refs)
    .filter((ref) => cleanLabel(ref?.caseNumber))
    .map((ref) => ({
      caseNumber: cutText(cleanLabel(ref.caseNumber), 20),
      ...(cleanLabel(ref.component) ? { component: cutText(cleanLabel(ref.component), 40) } : {}),
      ...(cleanLabel(ref.subcomponent) ? { subcomponent: cutText(cleanLabel(ref.subcomponent), 40) } : {}),
      ...(cleanLabel(ref.status) ? { status: cutText(cleanLabel(ref.status), 20) } : {}),
      ...(shortDate(ref.date) ? { date: ref.date } : {}),
    }));
  const id = typeof data._cardId === 'string' ? data._cardId : null;
  const diagStr = data.diagnosis ? String(data.diagnosis).slice(0, 300) : null;
  const encode = (perType, extra) => {
    const web = webRefs.slice(0, extra);
    const cases = caseRefs.slice(0, extra);
    return JSON.stringify({
      ...(id && { id }),
      diagnosis:      diagStr,
      slack_refs:     slack_refs.slice(0, perType).map(capRef),
      atlassian_refs: atlassian_refs.slice(0, perType).map(capRef),
      kb_refs:        kb_refs.slice(0, perType).map(capRef),
      ...((id || web.length) && { web_refs: web }),
      ...((id || cases.length) && { case_refs: cases }),
    });
  };
  for (let perType = 3; perType >= 1; perType--) {
    for (let extra = perType; extra >= 0; extra--) {
      const v = encode(perType, extra);
      if (v.length <= SOURCES_VALUE_MAX) return v;
    }
  }
  return encode(0, 0);
}

export function buildThreadReplyBlocks(data) {
  const reply = String(data?.diagnosis ?? '').trim() || String(data?.issue_title ?? '').trim() || 'I need a bit more detail to answer that.';
  const text = linkifyCitations(reply, data?.slack_refs ?? [], data?.atlassian_refs ?? [], data?.kb_refs ?? []);
  return [{
    type: 'section',
    text: { type: 'mrkdwn', text: clamp(text) },
  }, ...answerNotices(data)];
}

function buildStepBlocks(steps) {
  return steps.map((step, i) => {
    const circle = TAG_CIRCLE[step.tag] ?? '⚪';
    const prefix = `${circle} *${stepNum(step, i)}. ${clamp(escapeMrkdwn(step.title), 200)}*\n`;
    const detailRaw = escapeMrkdwn(step.detail);
    const budget = 2900 - prefix.length;
    const detail = detailRaw.length > budget ? `${detailRaw.slice(0, budget - 1)}…` : detailRaw;
    return {
      type: 'section',
      text: { type: 'mrkdwn', text: `${prefix}${detail}` },
    };
  });
}

function handoffContextBlock(involvement) {
  const who = escapeMrkdwn(involvement.who ?? 'another team');
  const channel = escapeMrkdwn(involvement.channel ?? '');
  const suggestions = (involvement.suggestions ?? []).slice(0, 3).map((name) => escapeMrkdwn(name)).filter(Boolean);
  const handoff = channel
    ? `This belongs in ${channel}`
    : suggestions.length
      ? `Could go to ${suggestions.length === 1 ? suggestions[0] : `${suggestions.slice(0, -1).join(', ')}, or ${suggestions[suggestions.length - 1]}`}`
      : `Someone else needs to take this${who ? ` (${who})` : ''}`;
  return {
    type: 'context',
    elements: [{ type: 'mrkdwn', text: handoff }],
  };
}

/**
 * Builds the Block Kit payload for a successful (non-accounting) response.
 * Stays well under Slack's 50-block limit by capping steps and refs.
 *
 * @param {object} data - Parsed Claude response
 * @param {{ isDm?: boolean }} [options]
 * @returns {Array} Slack blocks array
 */
export function buildResponseBlocks(data, { isDm = false } = {}) {
  const blocks = [];
  const conf = CONFIDENCE_META[data.confidence] ?? CONFIDENCE_META.medium;

  const slackRefs     = visibleSlackRefs(data.slack_refs);
  const atlassianRefs = data.atlassian_refs ?? [];
  const kbRefs        = data.kb_refs        ?? [];

  // 1. Header
  blocks.push({
    type: 'header',
    text: { type: 'plain_text', text: clamp(`${conf.icon} ${data.issue_title ?? 'Integration Issue'}`, HEADER_MAX), emoji: true },
  });
  blocks.push({ type: 'divider' });

  const layout = layoutFor(data._intent);
  if (layout !== 'legacy') {
    blocks.push(...buildCompactBody(data, layout, { slackRefs, atlassianRefs, kbRefs, isDm }));
    return blocks;
  }

  // 2. Research summary
  const honestHandoff = isHonestHandoff(data);
  const summary = honestHandoff
    ? '*Research*\nNo direct match found.'
    : researchSummaryText(data.diagnosis, slackRefs, atlassianRefs, kbRefs);
  if (summary) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: summary },
    });
  }
  blocks.push(...answerNotices(data));

  // 3. Steps
  const steps = honestHandoff ? [] : (data.steps ?? []).slice(0, 20);
  if (steps.length > 0) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: '*What to do*' },
    });
    blocks.push(...buildStepBlocks(steps));
  }

  // 4. Involvement
  const involvement = data.involvement;
  if (involvement?.needed) {
    blocks.push(handoffContextBlock(involvement));
    const draft = handoffDraftText(data);
    if (draft) {
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: draft },
      });
    }
  }

  // 5. Action buttons
  const actionElements = [wrongAnswerButton(data)];
  const sources = sourcesButton(data, slackRefs, atlassianRefs, kbRefs);
  if (sources) actionElements.push(sources);
  if (isDm) actionElements.push(newChatButton());

  blocks.push({ type: 'actions', elements: actionElements });
  blocks.push({ type: 'divider' });

  return blocks;
}

const COMPACT_LAYOUT = {
  guide:  { heading: '*Steps*',      maxSteps: 5 },
  answer: { heading: '*Next steps*', maxSteps: 3 },
};
const WALKTHROUGH_LAYOUT = { heading: '*Walkthrough*', maxSteps: 6 };
const COMPACT_TITLE_MAX = 120;

function compactStepLine(step, index) {
  const title = String(step.title ?? '').trim();
  const num = stepNum(step, index);
  const head = title
    ? `*${num}. ${escapeMrkdwn(clamp(title, COMPACT_TITLE_MAX))}*`
    : `*${num}.*`;
  const line = oneLineStep(step);
  return `${TAG_CIRCLE[step.tag] ?? '⚪'} ${head}${line ? ` — ${escapeMrkdwn(line)}` : ''}`;
}

function isStepCut(step) {
  return oneLineStep(step) !== String(step.detail ?? '').trim()
    || String(step.title ?? '').trim().length > COMPACT_TITLE_MAX;
}

function walkthroughStepLine(step, index) {
  const title = String(step.title ?? '').trim();
  const num = stepNum(step, index);
  const head = title
    ? `*${num}. ${escapeMrkdwn(clamp(title, COMPACT_TITLE_MAX))}*`
    : `*${num}.*`;
  const detail = walkthroughDetail(step);
  return `${TAG_CIRCLE[step.tag] ?? '⚪'} ${head}${detail ? `\n${escapeMrkdwn(detail)}` : ''}`;
}

function isWalkthroughStepCut(step) {
  return walkthroughDetail(step) !== String(step.detail ?? '').trim()
    || String(step.title ?? '').trim().length > COMPACT_TITLE_MAX;
}

function walkthroughSections(heading, steps) {
  const sections = [];
  let current = null;
  steps.forEach((step, index) => {
    const line = walkthroughStepLine(step, index);
    if (current === null) current = `${heading}\n${line}`;
    else if (`${current}\n\n${line}`.length > SECTION_MAX) {
      sections.push(current);
      current = line;
    } else current = `${current}\n\n${line}`;
  });
  if (current !== null) sections.push(current);
  return sections.map((text) => clamp(text));
}

function sourcesFallbackBlock(slackRefs, atlassianRefs, kbRefs) {
  const links = [...articleRefs(kbRefs), ...articleRefs(atlassianRefs), ...slackRefs]
    .map((ref) => safeSlackLink(ref?.url, cleanLabel(ref?.title) || cleanLabel(ref?.channel) || 'Source'))
    .filter((link) => link.startsWith('<http'))
    .slice(0, 3);
  if (!links.length) return null;
  return { type: 'context', elements: [{ type: 'mrkdwn', text: `Sources: ${links.join(' · ')}` }] };
}

function modalButton(text, actionId, value) {
  return { type: 'button', text: { type: 'plain_text', text, emoji: true }, action_id: actionId, value };
}

function buildCompactBody(data, layout, { slackRefs, atlassianRefs, kbRefs, isDm }) {
  const blocks = [];
  const section = (text) => blocks.push({ type: 'section', text: { type: 'mrkdwn', text } });
  const walkthrough = data._style === 'walkthrough';
  const { heading, maxSteps } = walkthrough ? WALKTHROUGH_LAYOUT : COMPACT_LAYOUT[layout];
  const honestHandoff = isHonestHandoff(data);
  const diagnosis = String(data.diagnosis ?? '').trim();
  const allSteps = honestHandoff
    ? []
    : (data.steps ?? []).filter((step) => String(step?.title ?? '').trim() || String(step?.detail ?? '').trim());
  const steps = allSteps.slice(0, maxSteps);
  let expandable = allSteps.length > maxSteps || steps.some(walkthrough ? isWalkthroughStepCut : isStepCut);

  if (honestHandoff) {
    section('*Answer*\nNo direct match found.');
  } else {
    if (layout === 'guide') {
      const guide = pickGuide({ ...data, kb_refs: articleRefs(data.kb_refs), atlassian_refs: articleRefs(data.atlassian_refs) });
      if (guide) section(`*Start here*\n${safeSlackLink(guide.url, guide.title)}`);
    }
    if (diagnosis) {
      const cites = (sentence) => linkifyCitations(sentence, slackRefs, atlassianRefs, kbRefs).includes('<http');
      const lead = trimToSentences(diagnosis, 4, { keepLast: true, keep: cites });
      const text = `*Answer*\n${linkifyCitations(lead, slackRefs, atlassianRefs, kbRefs)}`;
      if (lead !== diagnosis || text.length > SECTION_MAX) expandable = true;
      section(clamp(text));
    }
  }

  blocks.push(...answerNotices(data));

  if (steps.length && walkthrough) walkthroughSections(heading, steps).forEach(section);
  else if (steps.length) section(clamp([heading, ...steps.map(compactStepLine)].join('\n')));

  if (data.involvement?.needed) blocks.push(handoffContextBlock(data.involvement));

  const shownText = blocks.filter((b) => b.type === 'section').map((b) => b.text.text).join('\n');
  // Only our own links start with '<http': escapeMrkdwn turns a model-written '<http' into '&lt;http'.
  if (!shownText.includes('<http')) {
    const fallback = sourcesFallbackBlock(slackRefs, atlassianRefs, kbRefs);
    if (fallback) blocks.push(fallback);
  }

  const actionElements = [];
  if (data._cardId) {
    const value = JSON.stringify({ id: data._cardId });
    if (expandable) actionElements.push(modalButton('📋 Full steps', 'view_full_steps_modal', value));
    if (data.involvement?.needed && handoffDraftText(data)) actionElements.push(modalButton('📝 Draft', 'view_draft_modal', value));
  }
  const sources = sourcesButton(data, slackRefs, atlassianRefs, kbRefs);
  if (sources) actionElements.push(sources);
  actionElements.push(wrongAnswerButton(data));
  if (isDm) actionElements.push(newChatButton());

  blocks.push({ type: 'actions', elements: actionElements });
  blocks.push({ type: 'divider' });
  return blocks;
}

// Slack caps a button value at 2,000 chars; percent-encoding can grow a
// non-ASCII character to 9-12 chars, so trim the fields until the value fits.
const WRONG_ANSWER_VALUE_MAX = 1990;

// Drops a trailing high surrogate left by the cut, so it is not encoded as U+FFFD.
function sliceText(value, end) {
  const s = String(value ?? '').slice(0, end);
  return /[\uD800-\uDBFF]$/.test(s) ? s.slice(0, -1) : s;
}

function wrongAnswerValue(data) {
  const fields = {
    query: sliceText(data._originalQuery, 400),
    issueTitle: sliceText(data.issue_title, 100),
    integrationType: sliceText(data.integration_type, 50),
  };
  const encode = () => JSON.stringify({
    query: encodeActionText(fields.query),
    issueTitle: encodeActionText(fields.issueTitle),
    integrationType: encodeActionText(fields.integrationType),
  });
  let value = encode();
  for (const key of ['query', 'issueTitle', 'integrationType']) {
    while (value.length > WRONG_ANSWER_VALUE_MAX && fields[key]) {
      const drop = Math.max(1, Math.floor((value.length - WRONG_ANSWER_VALUE_MAX) / 9));
      fields[key] = sliceText(fields[key], fields[key].length - drop);
      value = encode();
    }
  }
  return value;
}

function wrongAnswerButton(data) {
  return {
    type: 'button',
    text: { type: 'plain_text', text: '👎 Wrong Answer', emoji: true },
    action_id: 'wrong_answer_modal',
    style: 'danger',
    value: wrongAnswerValue(data),
  };
}

function sourcesButton(data, slackRefs, atlassianRefs, kbRefs) {
  const total = slackRefs.length + atlassianRefs.length + kbRefs.length
    + refList(data.web_refs).length + refList(data.case_refs).length;
  if (total === 0) return null;
  return {
    type: 'button',
    text: { type: 'plain_text', text: '🔍 Sources', emoji: true },
    action_id: 'view_sources_modal',
    value: _buildSourcesButtonValue(data, slackRefs, atlassianRefs, kbRefs),
  };
}

function newChatButton() {
  return {
    type: 'button',
    text: { type: 'plain_text', text: '💬 New chat', emoji: true },
    action_id: 'new_chat',
    value: 'new_chat',
  };
}

export function buildWelcomeCard() {
  return [
    { type: 'divider' },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: "*👋 Welcome to IntBot!*\nI diagnose integration issues and walk you through step-by-step fixes. Start a chat when you're ready." },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: '💬 New chat', emoji: true },
          action_id: 'new_chat',
          style: 'primary',
          value: 'new_chat',
        },
      ],
    },
  ];
}

export function buildSessionCard() {
  return [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '*🟢 Integration chat*\nReady when you are.' },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: '💬 Ask an integration question', emoji: true },
          action_id: 'start_chat_thread',
          value: 'start_chat_thread',
        },
      ],
    },
  ];
}

/**
 * Builds Block Kit blocks for the accounting topic redirect.
 */
export function buildAccountingRedirectBlocks(query) {
  const q = String(query ?? '');
  const preview = q.slice(0, 200);
  const safePreview = escapeMrkdwn(`${preview}${q.length > 200 ? '…' : ''}`);
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*⚠️ This question is outside this team's scope.*\n\nIt looks like your question is about an *accounting integration* (e.g. QuickBooks, Sage Intacct, NetSuite, Xero, or similar). Accounting integrations are handled by a different team.\n\nPlease post your question in ${ACCOUNTING_REDIRECT_CHANNEL} and tag the accounting integrations team there. They'll be able to help you out!\n\n_Original question: "${safePreview}"_`,
      },
    },
    {
      type: 'context',
      elements: [
        { type: 'mrkdwn', text: '_IntegrationsBot • Accounting integrations out of scope_' },
      ],
    },
  ];
}

/**
 * Builds a "thinking…" placeholder block shown while Claude is working.
 */
export function buildThinkingBlocks(_query, { followUp = false } = {}) {
  if (followUp) {
    return [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: 'Replying…' },
      },
    ];
  }
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: '*⚙️ Looking into this…*\n○ Help center\n○ Confluence\n○ Jira',
      },
    },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '_Searching Confluence, Jira, Slack, and the help center_' }],
    },
  ];
}

/**
 * Builds an error block for unexpected failures.
 */
export function buildErrorBlocks(query) {
  const q = String(query ?? '');
  const preview = q.slice(0, 120);
  const safePreview = escapeMrkdwn(`${preview}${q.length > 120 ? '…' : ''}`);
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*❌ Something went wrong*\n\nI wasn't able to answer that. Please try again.\n\n_Question: "${safePreview}"_`,
      },
    },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '_IntegrationsBot • Please try again_' }],
    },
  ];
}

/**
 * Builds the modal for "Wrong Answer" feedback.
 *
 * @param {object} context - { query, issueTitle, integrationType }
 * @returns {object} Slack view payload
 */
export function buildFeedbackModal(context) {
  return {
    type: 'modal',
    callback_id: 'feedback_submission',
    title: { type: 'plain_text', text: '👎 Report Wrong Answer', emoji: true },
    submit: { type: 'plain_text', text: 'Submit Feedback', emoji: true },
    close: { type: 'plain_text', text: 'Cancel', emoji: true },
    private_metadata: JSON.stringify(context),
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Original query:*\n>${escapeMrkdwn(context.query || 'N/A')}\n\n*Bot answered:*\n>${escapeMrkdwn(context.issueTitle || 'N/A')} (${escapeMrkdwn(context.integrationType || 'N/A')})`,
        },
      },
      { type: 'divider' },
      {
        type: 'input',
        block_id: 'feedback_type_block',
        label: { type: 'plain_text', text: 'What was wrong?', emoji: true },
        element: {
          type: 'static_select',
          action_id: 'feedback_type_select',
          placeholder: { type: 'plain_text', text: 'Select an option', emoji: true },
          options: [
            { text: { type: 'plain_text', text: 'Completely wrong answer', emoji: true }, value: 'wrong_answer' },
            { text: { type: 'plain_text', text: 'Partially correct but missing key steps', emoji: true }, value: 'partially_correct' },
            { text: { type: 'plain_text', text: 'Outdated information', emoji: true }, value: 'outdated' },
            { text: { type: 'plain_text', text: 'Wrong integration identified', emoji: true }, value: 'wrong_integration' },
          ],
        },
      },
      {
        type: 'input',
        block_id: 'correction_block',
        label: { type: 'plain_text', text: 'What is the correct answer / what should the bot have said?', emoji: true },
        element: {
          type: 'plain_text_input',
          action_id: 'correction_input',
          multiline: true,
          placeholder: {
            type: 'plain_text',
            text: 'e.g. "The actual fix is to go to Settings > Integrations > ... and toggle XYZ. The bot missed the step where you need to..."',
            emoji: false,
          },
        },
      },
    ],
  };
}

/**
 * Builds the clarifying-question card: a context label + the escaped question.
 *
 * @param {string} text - The interpreter's clarifying question
 * @returns {Array} Slack blocks array
 */
export function buildFollowUpBlocks(text, { label = 'Follow-up' } = {}) {
  return [
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `_${label}_` }],
    },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: clamp(escapeMrkdwn(text)) },
    },
  ];
}

/**
 * Builds the public help response when an agent asks "@bot help".
 * @returns {Array} Slack blocks array
 */
export function buildHelpBlocks() {
  return [
    {
      type: 'header',
      text: { type: 'plain_text', text: '🤖 IntegrationsBot — Help', emoji: true },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: '*What I do*\nI answer integration questions from Confluence, Jira, public Slack channels, and the help center. The first reply is the answer, with links you can open. Ask again in the same thread and I continue that conversation.',
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: '*Integrations I cover*\nZapier · Angi / Angi Leads · Reserve with Google (RwG) · ServiceChannel · Thumbtack · Procore · Chat-to-Text widget · and others',
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*What I can't help with*\nAccounting integrations (QuickBooks, NetSuite, Sage Intacct, Xero, etc.) — those go to ${ACCOUNTING_REDIRECT_CHANNEL}.`,
      },
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: '*Example queries*\n• _"Customer\'s Zapier integration shows no API access on their tenant"_\n• _"Angi leads stopped syncing after the tenant migration"_\n• _"Procore job cost export failing for one specific job type"_',
      },
    },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: '_IntegrationsBot · Tag me or DM me with a question_' }],
    },
  ];
}

const MODAL_GROUP_MAX = 10;
const MODAL_ATLASSIAN_MAX = 12;
// A link longer than this is shown as its title alone, so a web URL is whole or absent, never cut by clamp.
const WEB_LINK_MAX = 2000;
const WEB_TITLE_MAX = 120;
const WEB_HOST_MAX = 100;

function dateSuffix(ref) {
  const date = shortDate(ref?.date);
  return date ? ` · ${date}` : '';
}

function hostOf(ref) {
  if (typeof ref?.host === 'string' && ref.host) return ref.host;
  try {
    return new URL(String(ref?.url)).hostname;
  } catch {
    return '';
  }
}

function webRow(ref) {
  const host = cutText(hostOf(ref), WEB_HOST_MAX);
  const label = cutText(cleanLabel(ref?.title), WEB_TITLE_MAX) || host || 'Web page';
  let link = webLink(ref?.url, label);
  if (link.length > WEB_LINK_MAX) link = escapeMrkdwn(label);
  return `• ${link}${host ? ` · ${escapeMrkdwn(host)}` : ''}${dateSuffix(ref)}`;
}

// Case text is internal and carries no link: only the number, where it was filed, when and its status.
function caseRow(ref) {
  const number = cutText(cleanLabel(ref?.caseNumber), 20);
  if (!number) return null;
  const where = [ref.component, ref.subcomponent].map((part) => cutText(cleanLabel(part), 80)).filter(Boolean).join(' › ');
  const parts = [`Case ${number}`, where, shortDate(ref.date), cutText(cleanLabel(ref.status), 40)].filter(Boolean);
  return `• ${escapeMrkdwn(parts.join(' · '))}`;
}

function coverageRow(row) {
  const label = cleanLabel(row?.label) || SOURCE_LABELS[row?.source];
  if (!label) return null;
  const scope = cleanLabel(row.scope);
  const inScope = scope ? ` (${scope})` : '';
  const count = row.count ?? 0;
  if (row.status === 'ok') {
    const found = row.source === 'cases' && Number.isInteger(row.total) ? `${count} shown of ${row.total} matches` : `${count} found`;
    return `${label} — ${found}${inScope}`;
  }
  if (row.status === 'empty') return `${label} — nothing found${inScope}`;
  if (row.status === 'failed') return `${label} — could not be checked`;
  if (row.status === 'skipped') return `${label} — ${row.source === 'cases' ? 'not configured' : 'not searched'}`;
  return null;
}

function coverageSectionText(coverage) {
  if (!Array.isArray(coverage)) return null;
  const rows = coverage.map(coverageRow).filter(Boolean);
  if (!rows.length) return null;
  return clamp(`*✅ What was checked*\n${rows.map((row) => `• ${escapeMrkdwn(row)}`).join('\n')}`);
}

/**
 * Builds the Sources modal shown when an agent clicks 🔍 Sources.
 * Groups refs by type: Slack, Atlassian (Confluence + Jira), Knowledge Base, Open web, Past cases,
 * then what was checked. At most 10 refs per group (12 for Atlassian) keeps it under Slack's 100 blocks.
 *
 * @param {object} data - { diagnosis, slack_refs, atlassian_refs, kb_refs, web_refs, case_refs, _coverage }
 * @returns {object} Slack modal view payload
 */
export function buildSourcesModal({
  diagnosis = null,
  slack_refs = [],
  atlassian_refs = [],
  kb_refs = [],
  web_refs = [],
  case_refs = [],
  _coverage = null,
} = {}) {
  const blocks = [];

  if (diagnosis) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: clamp(`*🔍 Root Cause*\n${escapeMrkdwn(diagnosis)}`) },
    });
    blocks.push({ type: 'divider' });
  }

  const group = (header, rows) => {
    if (rows.length === 0) return;
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*${header} (${rows.length})*` } });
    for (const row of rows) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: clamp(row) } });
  };

  group('💬 Slack', visibleSlackRefs(refList(slack_refs)).slice(0, MODAL_GROUP_MAX).map((ref) => {
    const channel = ref.channel ? ` · ${escapeMrkdwn(ref.channel)}` : '';
    return `• ${safeSlackLink(ref.url, ref.title)}${channel}${dateSuffix(ref)}`;
  }));
  group('📄 Atlassian', refList(atlassian_refs).slice(0, MODAL_ATLASSIAN_MAX)
    .map((ref) => `• ${safeSlackLink(ref.url, ref.title)}${dateSuffix(ref)}`));
  group('📚 Knowledge Base', refList(kb_refs).slice(0, MODAL_GROUP_MAX)
    .map((ref) => `• ${safeSlackLink(ref.url, ref.title)}${dateSuffix(ref)}`));
  group('🌐 Open web', refList(web_refs).slice(0, MODAL_GROUP_MAX).map(webRow));
  group('🗂 Past cases', refList(case_refs).map(caseRow).filter(Boolean).slice(0, MODAL_GROUP_MAX));

  if (blocks.length === 0) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: 'No specific sources were found for this answer.' },
    });
  }

  const checked = coverageSectionText(_coverage);
  if (checked) {
    blocks.push({ type: 'divider' });
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: checked } });
  }

  return {
    type: 'modal',
    callback_id: 'sources_view',
    title: { type: 'plain_text', text: '🔍 Diagnosis & Sources', emoji: true },
    close: { type: 'plain_text', text: 'Close', emoji: true },
    blocks,
  };
}

function cardModal(callbackId, title, blocks) {
  return {
    type: 'modal',
    callback_id: callbackId,
    title: { type: 'plain_text', text: title, emoji: true },
    close: { type: 'plain_text', text: 'Close', emoji: true },
    blocks,
  };
}

function textSection(text) {
  return { type: 'section', text: { type: 'mrkdwn', text } };
}

export function buildFullStepsModal(data) {
  const blocks = [];
  if (isHonestHandoff(data)) {
    blocks.push(textSection('*Research*\nNo direct match found.'));
  } else {
    const summary = researchSummaryText(data.diagnosis, visibleSlackRefs(data.slack_refs), data.atlassian_refs ?? [], data.kb_refs ?? []);
    if (summary) blocks.push(textSection(summary));
    const steps = (data.steps ?? []).slice(0, 20);
    if (steps.length > 0) {
      blocks.push(textSection('*What to do*'));
      blocks.push(...buildStepBlocks(steps));
    }
  }
  if (blocks.length === 0) blocks.push(textSection('Nothing more to show for this answer.'));
  return cardModal('full_steps_view', 'Full steps', blocks);
}

export function buildDraftModal(data) {
  const draft = handoffDraftText(data).replace(/^\*Draft\*\n/, '');
  return cardModal('draft_view', 'Handoff draft', [textSection(draft || 'Nothing to draft for this answer.')]);
}

export function buildExpiredModal() {
  return cardModal('answer_expired_view', 'Answer expired', [
    textSection('This answer is no longer stored (it expired, or the bot restarted). Ask again to get a fresh one.'),
  ]);
}

/**
 * Compact block-kit for the auto-answer drafts channel.
 * Layout: link to original + author → question → research summary → numbered steps →
 * confidence. Stays well under Slack's 50-block limit even with the maximum 8 steps.
 */
export function buildAutoAnswerBlocks({ originalUrl, sourceChannelId, originalUserId, query, result }) {
  const blocks = [];
  const conf = CONFIDENCE_META[result.confidence] ?? CONFIDENCE_META.medium;

  const headerParts = ['🔔 New post'];
  if (sourceChannelId) headerParts.push(`in <#${sourceChannelId}>`);
  if (originalUserId) headerParts.push(`by <@${originalUserId}>`);
  if (originalUrl) headerParts.push(`· ${safeSlackLink(originalUrl, 'View original')}`);
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: headerParts.join(' ') }],
  });

  const qTrim = query.length > 300 ? `${query.slice(0, 300)}…` : query;
  blocks.push({
    type: 'section',
    text: { type: 'mrkdwn', text: `*${escapeMrkdwn(result.issue_title ?? 'New question')}*\n_"${escapeMrkdwn(qTrim)}"_` },
  });

  const honestHandoff = isHonestHandoff(result);
  const summary = honestHandoff
    ? '*Research*\nNo direct match found.'
    : researchSummaryText(result.diagnosis, result.slack_refs ?? [], result.atlassian_refs ?? [], result.kb_refs ?? []);
  if (summary) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: summary },
    });
  }
  blocks.push(...answerNotices(result));

  const steps = honestHandoff ? [] : (Array.isArray(result.steps) ? result.steps.slice(0, 8) : []);
  if (steps.length > 0) {
    blocks.push({ type: 'divider' });
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: '*What to do*' },
    });
    for (const step of steps) {
      const circle = TAG_CIRCLE[step.tag] ?? '⚪';
      const num = step.num ? `${escapeMrkdwn(String(step.num))}. ` : '';
      const title = step.title ? `*${num}${escapeMrkdwn(step.title)}*` : `*${num}${escapeMrkdwn(step.tag ?? 'step')}*`;
      const detail = step.detail ? `\n${escapeMrkdwn(step.detail)}` : '';
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: clamp(`${circle} ${title}${detail}`) },
      });
    }
  }

  blocks.push({
    type: 'context',
    elements: [{
      type: 'mrkdwn',
      text: `${conf.icon} ${conf.label} confidence`,
    }],
  });

  return blocks;
}

const TOOL_LABEL = { kb: 'Help center', confluence: 'Confluence', jira: 'Jira', web: 'Open web', cases: 'Past cases' };
const KNOWN_TOOLS = ['kb', 'confluence', 'jira', 'web', 'cases'];
// A switched-off web or cases source never starts, so its row appears only once an event for it arrives.
const OPTIONAL_TOOLS = new Set(['web', 'cases']);
const DEFAULT_STATUS = '_Searching Confluence, Jira, Slack, and the help center_';

function truncateQuery(q, max = 60) {
  if (!q) return '';
  const s = String(q).trim();
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

export function buildProgressBlocks(query, steps, { followUp = false } = {}) {
  if (followUp) {
    return [{ type: 'section', text: { type: 'mrkdwn', text: 'Replying…' } }];
  }
  const toolStatus = {};
  let slackSearching = false;
  let isWriting = false;

  for (const step of steps) {
    const tool = (step.tool ?? '').toLowerCase();
    if (step.phase === 'writing') {
      isWriting = true;
    } else if (step.phase === 'tool_start') {
      if (tool === 'slack') slackSearching = true;
      else toolStatus[tool] = { phase: 'searching' };
    } else if (step.phase === 'tool_done') {
      if (tool === 'slack') slackSearching = false;
      else toolStatus[tool] = { phase: 'done', count: step.count };
    }
  }

  const lines = ['*⚙️ Looking into this…*'];

  for (const tool of KNOWN_TOOLS) {
    const label = TOOL_LABEL[tool];
    const status = toolStatus[tool];
    if (!status) {
      if (!OPTIONAL_TOOLS.has(tool)) lines.push(`○ ${label}`);
    } else if (status.phase === 'searching') {
      lines.push(`⟳ ${label}  _searching…_`);
    } else {
      if (status.count === null) {
        lines.push(`✓ ${label}`);
      } else if (status.count === 0) {
        lines.push(`–  ${label}  · no results`);
      } else {
        const countLabel = status.count === 1 ? '1 result' : `${status.count} results`;
        lines.push(`✓ ${label}  · ${countLabel}`);
      }
    }
  }

  let statusLine = DEFAULT_STATUS;
  if (isWriting) {
    statusLine = '_Now: writing answer…_';
  } else if (slackSearching) {
    const q = escapeMrkdwn(truncateQuery(query));
    statusLine = q ? `_Now: searching Slack for "${q}"_` : '_Now: searching Slack…_';
  }

  return [
    { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: statusLine }] },
  ];
}
