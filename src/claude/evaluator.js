import Anthropic from '@anthropic-ai/sdk';
import { EVALUATOR_PROMPT } from './prompts/evaluator.js';
import { anthropicClientOptions, HAIKU_MODEL, reasoningOptions } from './anthropic-config.js';
import { todayIso } from './freshness.js';
import { cutText } from '../utils/text.js';

const MODEL = HAIKU_MODEL;
const TIMEOUT_MS = 15000;

let anthropic = null;

function getAnthropicClient() {
  if (!anthropic) {
    anthropic = new Anthropic(anthropicClientOptions());
  }
  return anthropic;
}

const VIEW_ORDER = ['slack', 'confluence', 'jira', 'kb', 'cases', 'web'];
const ITEM_CHARS = 400;
const TITLE_CHARS = 200;

const collapse = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

const cutLine = (text, max) => cutText(collapse(text), max).trimEnd();

const withoutUrlLine = (block) => block.replace(/\n[ \t]*https?:\/\/\S+\s*$/, '');

// A block's header tokens: [channel], [date], [Confluence], (host).
const TOKEN = /(?:\[[^\]]*\]|\([^)]*\))\s*/y;
const LEADING_TOKENS = /^(?:(?:\[[^\]]*\]|\([^)]*\))\s*)*/;
const DATE_TOKEN = /\[(?:\d{4}-\d{2}-\d{2}|date unknown)\]\s*/;

function withoutLeadingDate(text) {
  const lead = text.match(LEADING_TOKENS)[0];
  return lead.replace(DATE_TOKEN, '') + text.slice(lead.length);
}

function withoutOwnTitle(text, title) {
  let at = 0;
  for (;;) {
    if (text.startsWith(title, at)) return text.slice(0, at) + withoutLeadingDate(text.slice(at + title.length).trimStart());
    TOKEN.lastIndex = at;
    const next = TOKEN.exec(text);
    if (!next) return text;
    at += next[0].length;
  }
}

// The line prefix already carries the title and the date, so the 400 characters go to new text.
function bodyOf(block, title) {
  const text = withoutLeadingDate(collapse(withoutUrlLine(block)).replace(/^\d+\.\s+/, ''));
  return title ? withoutOwnTitle(text, title) : text;
}

function viewStatus(result, status) {
  if (status) return status;
  if (!result) return 'skipped';
  return result.refs?.length || result.text ? 'ok' : 'empty';
}

function itemLine(ref, block) {
  const ownTitle = cutLine(ref?.title, TITLE_CHARS);
  const body = cutLine(typeof block === 'string' ? bodyOf(block, ownTitle) : ref?.excerpt || ref?.snippet, ITEM_CHARS);
  return `- ${ownTitle || 'Untitled'} [${ref?.date || 'date unknown'}]${body && ` — ${body}`}`;
}

// A skipped source prints nothing, so "was not searched" never reads as "searched and empty".
export function condensedView(searchResults, status = {}) {
  const sections = [];
  for (const name of VIEW_ORDER) {
    const result = searchResults?.[name] ?? null;
    const state = viewStatus(result, status[name]);
    if (state === 'skipped') continue;
    const refs = Array.isArray(result?.refs) ? result.refs : [];
    let lines;
    if (state === 'empty') lines = ['(no results)'];
    else if (!refs.length && !result?.text) lines = [state === 'failed' ? '(search failed)' : '(no results)'];
    else {
      lines = refs.length ? refs.map((ref, i) => itemLine(ref, result.blocks?.[i])) : [cutLine(result.text, ITEM_CHARS)];
      if (result.header) lines.unshift(cutLine(result.header, ITEM_CHARS));
      if (state === 'failed') lines.unshift('(a search failed; partial results below)');
    }
    sections.push([`${name.toUpperCase()} [${state}]`, ...lines].join('\n'));
  }
  return sections.join('\n\n');
}

export async function runEvaluator({ cleanedQuestion, searchResults, originalPlan, status = {}, signal: externalSignal }) {
  const userContent = `Today: ${todayIso()}\n\nCleaned question: ${cleanedQuestion}\n\nOriginal plan: ${JSON.stringify(originalPlan)}\n\nRound 1 results:\n${condensedView(searchResults, status)}`.toWellFormed();

  const localController = new AbortController();
  const timer = setTimeout(() => localController.abort(), TIMEOUT_MS);
  const signal = externalSignal
    ? AbortSignal.any([localController.signal, externalSignal])
    : localController.signal;

  try {
    const response = await getAnthropicClient().messages.create({
      model: MODEL,
      max_tokens: 2048,
      ...reasoningOptions(),
      system: EVALUATOR_PROMPT,
      messages: [{ role: 'user', content: userContent }],
    }, { signal });

    const text = response.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim();
    try {
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) throw new Error('No JSON in Evaluator response');
      return JSON.parse(match[0]);
    } catch (err) {
      if (response.stop_reason === 'max_tokens') throw new Error('output truncated at max_tokens');
      throw err;
    }
  } catch (err) {
    console.warn('[evaluator] failed, assuming sufficient:', err.message);
    return { sufficient: true, rationale: 'evaluator failed; skipping refinement', refined_plan: null };
  } finally {
    clearTimeout(timer);
  }
}
