import Anthropic from '@anthropic-ai/sdk';
import { EVALUATOR_PROMPT } from './prompts/evaluator.js';
import { anthropicClientOptions, HAIKU_MODEL } from './anthropic-config.js';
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

const oneLine = (text) => cutText(String(text ?? '').replace(/\s+/g, ' ').trim(), ITEM_CHARS).trimEnd();

const withoutUrlLine = (block) => block.replace(/\n[ \t]*https?:\/\/\S+\s*$/, '');

function viewStatus(result, status) {
  if (status) return status;
  if (!result) return 'skipped';
  return result.refs?.length || result.text ? 'ok' : 'empty';
}

function itemLine(ref, block) {
  const title = String(ref?.title ?? '').replace(/\s+/g, ' ').trim() || 'Untitled';
  const body = oneLine(typeof block === 'string' ? withoutUrlLine(block) : ref?.excerpt || ref?.snippet);
  return `- ${title} [${ref?.date || 'date unknown'}]${body && ` — ${body}`}`;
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
    if (state === 'failed') lines = ['(search failed)'];
    else if (state === 'empty' || (!refs.length && !result?.text)) lines = ['(no results)'];
    else {
      lines = refs.length ? refs.map((ref, i) => itemLine(ref, result.blocks?.[i])) : [oneLine(result.text)];
      if (result.header) lines.unshift(oneLine(result.header));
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
      max_tokens: 1024,
      system: EVALUATOR_PROMPT,
      messages: [{ role: 'user', content: userContent }],
    }, { signal });

    const text = response.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim();
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('No JSON in Evaluator response');
    return JSON.parse(match[0]);
  } catch (err) {
    console.warn('[evaluator] failed, assuming sufficient:', err.message);
    return { sufficient: true, rationale: 'evaluator failed; skipping refinement', refined_plan: null };
  } finally {
    clearTimeout(timer);
  }
}
