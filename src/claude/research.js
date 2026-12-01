import { sortByBand } from './freshness.js';
import { cutText } from '../utils/text.js';

export const RESEARCH_BUDGET_CHARS = 150000;
export const SOURCE_CAPS = { slack: 10, confluence: 8, jira: 8, kb: 8, web: 10, cases: 8 };

const STUB_CHARS = 400;

export function refKey(ref) {
  return ref.url || ref.caseNumber || '';
}

export function buildText(result) {
  return [result.header, ...result.blocks].filter(Boolean).join('\n\n');
}

export function mergeSearchResults(first, second, { cap }) {
  if (!first && !second) return null;
  const seen = new Set();
  const pairs = [];
  for (const result of [first, second]) {
    if (!result) continue;
    result.refs.forEach((ref, i) => {
      const key = refKey(ref);
      if (!key || seen.has(key)) return;
      seen.add(key);
      pairs.push({ ref, block: result.blocks[i], date: ref.date });
    });
  }
  const kept = sortByBand(pairs).slice(0, cap);
  const header = first?.header || second?.header;
  const merged = {
    ...(first ?? second),
    refs: kept.map(pair => pair.ref),
    blocks: kept.map(pair => pair.block),
    ...(header && { header }),
  };
  return { ...merged, text: buildText(merged) };
}

function stubOf(block, ref) {
  return cutText(block, STUB_CHARS) + (ref.url ? `\n   ${ref.url}` : '');
}

function lastCuttable(entry) {
  for (let i = entry.blocks.length - 1; i > 0; i--) {
    if (stubOf(entry.blocks[i], entry.refs[i]).length < entry.blocks[i].length) return i;
  }
  return -1;
}

// A result's text can be stale or missing; the blocks are what the prompt is built from.
function sizeOf(result) {
  return Array.isArray(result.blocks) ? buildText(result).length : (result.text?.length ?? 0);
}

export function applyResearchBudget(searchResults, maxChars = RESEARCH_BUDGET_CHARS) {
  const trimmable = new Map();
  let total = 0;
  for (const [name, result] of Object.entries(searchResults)) {
    if (!result) continue;
    const size = sizeOf(result);
    total += size;
    if (name !== 'web' && result.blocks?.length) {
      trimmable.set(name, { result, refs: result.refs, blocks: [...result.blocks], size, text: result.text });
    }
  }

  const trimmed = new Set();
  while (total > maxChars) {
    let pick = null;
    for (const [name, entry] of trimmable) {
      const index = lastCuttable(entry);
      if (index > 0 && (!pick || entry.size > pick.entry.size)) pick = { name, entry, index };
    }
    if (!pick) break;
    const { name, entry, index } = pick;
    entry.blocks[index] = stubOf(entry.blocks[index], entry.refs[index]);
    entry.text = buildText({ header: entry.result.header, blocks: entry.blocks });
    total += entry.text.length - entry.size;
    entry.size = entry.text.length;
    trimmed.add(name);
  }

  const budgeted = { ...searchResults };
  for (const name of trimmed) {
    const { result, blocks, text } = trimmable.get(name);
    budgeted[name] = { ...result, blocks, text };
  }
  return budgeted;
}
