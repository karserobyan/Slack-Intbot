import 'dotenv/config';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPipeline } from '../src/claude/pipeline.js';
import { buildResponseBlocks } from '../src/slack/blocks.js';
import { _setKnowledgeFileForTest } from '../src/slack/knowledge.js';
import { _setKnowledgeWriterDefaultFileForTest } from '../src/slack/knowledge-writer.js';
import { _setFeedbackStorageForTest } from '../src/slack/feedback.js';

// Runs each question through the current pipeline and then through the investigator, against the live
// gateway and live searches, and prints the Slack card each one would post. Nothing is posted to Slack.
// Team knowledge, feedback and the knowledge writer are pointed at an empty temp folder so data/ is neither
// read nor written; both modes see the same (empty) team knowledge.
const DEFAULT_QUESTIONS = [
  'How do I set up the American Home Shield (AHS) integration with ServiceTitan?',
  'Is Zapier having an outage? Our zaps stopped firing overnight.',
  'How do I map custom fields from ServiceTitan to a Zapier zap?',
];

// Usage: node scripts/compare-investigator.js [--mode=both|current|investigator] [--repeat=N] ["question" ...]
const flags = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.startsWith('--')).map((arg) => arg.slice(2).split('=')));
const given = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const questions = given.length ? given : DEFAULT_QUESTIONS;
const modes = { both: [false, true], current: [false], investigator: [true] }[flags.mode ?? 'both'] ?? [false, true];
const repeat = Math.max(1, parseInt(flags.repeat ?? '1', 10) || 1);
const scratch = await mkdtemp(join(tmpdir(), 'intbot-compare-'));
_setKnowledgeFileForTest(join(scratch, 'knowledge.md'));
_setKnowledgeWriterDefaultFileForTest(join(scratch, 'knowledge-writer.md'));
_setFeedbackStorageForTest({ dir: scratch });

const C = { reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', cyan: '\x1b[36m', yellow: '\x1b[33m' };

const realInfo = console.info;
const realWarn = console.warn;

function cardText(answer, question) {
  const blocks = buildResponseBlocks({ ...answer, _originalQuery: question });
  return blocks
    .map((block) => {
      if (block.type === 'header') return `# ${block.text.text}`;
      if (block.type === 'section') return block.text.text;
      if (block.type === 'context') return block.elements.map((el) => el.text).join(' ');
      if (block.type === 'actions') return `[${block.elements.map((el) => el.text?.text ?? el.action_id).join(' | ')}]`;
      return null;
    })
    .filter(Boolean)
    .join('\n\n');
}

async function run(question, investigator) {
  if (investigator) process.env.INTBOT_INVESTIGATOR = 'on';
  else delete process.env.INTBOT_INVESTIGATOR;
  const lines = [];
  console.info = (...args) => { const line = args.map(String).join(' '); if (/^\[(pipeline|search)\]/.test(line)) lines.push(line); };
  console.warn = (...args) => { const line = args.map(String).join(' '); if (/^\[(pipeline|search|investigator)\]/.test(line)) lines.push(line); };
  const started = Date.now();
  try {
    const answer = await runPipeline({ rawQuery: question, allowClarify: false });
    return { answer, ms: Date.now() - started, lines };
  } catch (err) {
    return { error: err, ms: Date.now() - started, lines };
  } finally {
    console.info = realInfo;
    console.warn = realWarn;
    delete process.env.INTBOT_INVESTIGATOR;
  }
}

try {
  for (const question of questions) {
    console.log(`\n${C.bold}${C.cyan}══ ${question}${C.reset}`);
    for (const investigator of modes.flatMap((mode) => Array(repeat).fill(mode))) {
      const label = investigator ? 'INVESTIGATOR' : 'CURRENT PIPELINE';
      const { answer, error, ms, lines } = await run(question, investigator);
      console.log(`\n${C.bold}${C.yellow}── ${label}${C.reset} ${C.dim}${(ms / 1000).toFixed(1)}s${C.reset}`);
      for (const line of lines) console.log(`${C.dim}${line}${C.reset}`);
      if (error) {
        console.log(`FAILED: ${error.pipelineTimedOut ? 'hit the 60 s cap' : error.message}`);
        continue;
      }
      const coverage = (answer._coverage ?? []).map((row) => `${row.source}=${row.status}(${row.count})`).join(' ');
      console.log(`confidence=${answer.confidence} intent=${answer._intent} style=${answer._style ?? 'card'} steps=${answer.steps?.length ?? 0}`);
      console.log(`coverage: ${coverage}`);
      console.log(`\n${cardText(answer, question)}`);
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
