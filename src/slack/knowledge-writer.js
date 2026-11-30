/**
 * Knowledge base writer.
 * Appends entries to data/knowledge.md with deduplication.
 *
 * Entry types:
 *   [kb, YYYY-MM-DD]   — auto-saved KB article from kb-search (web_search through the AI Gateway)
 *   [auto, YYYY-MM-DD] — moderator-approved bot response nomination
 *
 * All writes serialised via _writeQueue to prevent concurrent write races.
 * Slack alert sent to the configured feedback channel only when a Slack client is
 * passed (nomination approvals); pipeline KB auto-saves pass none and never alert.
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { clearKnowledgeCache } from './knowledge.js';
import { getFeedbackChannelId } from '../utils/feedback-channel.js';

const DATA_DIR = join(process.cwd(), 'data');
const DEFAULT_KB_FILE = join(DATA_DIR, 'knowledge.md');

let _writeQueue = Promise.resolve();
let _failWritesForTest = false;
let _defaultFileOverrideForTest = null;

export function _setKnowledgeWriterFailureForTest(shouldFail) {
  _failWritesForTest = shouldFail;
}

export function _setKnowledgeWriterDefaultFileForTest(filePath) {
  _defaultFileOverrideForTest = filePath;
}

function defaultKbFile() {
  return _defaultFileOverrideForTest ?? DEFAULT_KB_FILE;
}

async function readKb(filePath = DEFAULT_KB_FILE) {
  try {
    return await readFile(filePath, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return ''; // first run — no KB yet
    // Unreadable for any other reason: abort rather than treat as empty, which
    // would let the next append rewrite a near-empty file and wipe the KB.
    console.error(`[knowledge-writer] Failed to read ${filePath} (${err.code ?? err.name}): ${err.message}. Aborting write to avoid clobbering.`);
    throw err;
  }
}

// Atomic write (temp + rename) so a crash mid-write can't truncate knowledge.md.
async function writeKb(content, filePath = DEFAULT_KB_FILE) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmp, content, 'utf-8');
  await rename(tmp, filePath);
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

// Model text must stay on one line and must not start with '#', or it could
// forge a section header in knowledge.md.
function oneLine(value) {
  return String(value ?? '').replace(/\s*[\r\n]+\s*/g, ' ');
}

function entryField(value) {
  return oneLine(value).replace(/^\s*#+\s*/, '');
}

function findSection(content, integration) {
  const header = new RegExp(`(?:^|\\n)## ${escapeRegex(integration)}(?=\\r?\\n|$)`).exec(content);
  if (!header) return null;
  const start = header.index + header[0].length;
  const next = content.indexOf('\n## ', start);
  return { start, end: next === -1 ? content.length : next };
}

function insertUnderSection(content, integration, line) {
  const section = findSection(content, integration);
  if (section) {
    const before = content.slice(0, section.end).trimEnd();
    const after = content.slice(section.end);
    return `${before}\n${line}${after}`;
  }

  const trimmed = content.trimEnd();
  return `${trimmed}\n\n## ${integration}\n\n${line}\n`;
}

/**
 * Returns true if the given URL already appears anywhere in the KB file.
 */
export async function hasKbUrl(url, filePath = defaultKbFile()) {
  return (await readKb(filePath)).includes(url);
}

/**
 * Returns true if an entry with the given issue title already exists
 * under the integration's section.
 */
export async function hasIssueTitle(integration, title, filePath = defaultKbFile()) {
  const content = await readKb(filePath);
  const section = findSection(content, entryField(integration));
  if (!section) return false;
  const entry = new RegExp(`^- \\[(?:auto|kb), [^\\]]*\\] ${escapeRegex(entryField(title))}(?::| — |$)`);
  return content.slice(section.start, section.end).split('\n').some((line) => entry.test(line));
}

/**
 * Appends a KB article entry. Deduplicates by URL.
 * @param {string} integration
 * @param {string} url
 * @param {string} title
 * @param {string} snippet
 * @param {string} [filePath]
 * @param {object} [client] - Slack WebClient for alert
 * @returns {Promise<boolean>} true if written, false if skipped
 */
export async function appendKbArticle(integration, url, title, snippet, filePath = defaultKbFile(), client = null) {
  return new Promise((resolve) => {
    _writeQueue = _writeQueue
      .then(async () => {
        if (_failWritesForTest) throw new Error('knowledge writer failure injected for test');
        const safeUrl = oneLine(url);
        if (await hasKbUrl(safeUrl, filePath)) { resolve(false); return; }
        const line = `- [kb, ${today()}] ${entryField(title)} — ${safeUrl} — ${entryField(snippet)}`;
        await writeKb(insertUnderSection(await readKb(filePath), entryField(integration), line), filePath);
        resolve(true);
        clearKnowledgeCache();
        if (client && getFeedbackChannelId()) {
          await client.chat.postMessage({
            channel: getFeedbackChannelId(),
            text: `📚 KB article auto-saved to knowledge.md: ${integration} — ${title}`,
          }).catch((err) => console.warn('[knowledge-writer] Slack alert failed:', err.message));
        }
      })
      .catch((err) => {
        console.error('[knowledge-writer] appendKbArticle failed:', err.message);
        resolve(false);
        if (client && getFeedbackChannelId()) {
          client.chat.postMessage({
            channel: getFeedbackChannelId(),
            text: `⚠️ knowledge.md write failed: ${integration} — ${title}. ${err.message}`,
          }).catch(() => {});
        }
      });
  });
}

function appendBotResponseWithStatusInternal(integration, issueTitle, steps, refs, filePath, client, resolve) {
  _writeQueue = _writeQueue
    .then(async () => {
      if (_failWritesForTest) throw new Error('knowledge writer failure injected for test');
      if (await hasIssueTitle(integration, issueTitle, filePath)) {
        resolve({ status: 'duplicate' });
        return;
      }
      const refsText = refs.length > 0 ? ` Confirmed in ${refs.map(oneLine).join(' + ')}.` : '';
      const line = `- [auto, ${today()}] ${entryField(issueTitle)}: ${steps.map(entryField).join('; ')}.${refsText}`;
      await writeKb(insertUnderSection(await readKb(filePath), entryField(integration), line), filePath);
      resolve({ status: 'written' });
      clearKnowledgeCache();
      if (client && getFeedbackChannelId()) {
        await client.chat.postMessage({
          channel: getFeedbackChannelId(),
          text: `✅ Knowledge entry approved and saved: ${integration} — ${issueTitle}`,
        }).catch((err) => console.warn('[knowledge-writer] Slack alert failed:', err.message));
      }
    })
    .catch((err) => {
      console.error('[knowledge-writer] appendBotResponse failed:', err.message);
      resolve({ status: 'failed', error: err.message });
      if (client && getFeedbackChannelId()) {
        client.chat.postMessage({
          channel: getFeedbackChannelId(),
          text: `⚠️ knowledge.md write failed: ${integration} — ${issueTitle}. ${err.message}`,
        }).catch(() => {});
      }
    });
}

export async function appendBotResponseWithStatus(integration, issueTitle, steps, refs, filePath = defaultKbFile(), client = null) {
  return new Promise((resolve) => {
    appendBotResponseWithStatusInternal(integration, issueTitle, steps, refs, filePath, client, resolve);
  });
}

/**
 * Appends an approved bot-response entry. Deduplicates by issue title within section.
 * @param {string} integration
 * @param {string} issueTitle
 * @param {string[]} steps
 * @param {string[]} refs
 * @param {string} [filePath]
 * @param {object} [client] - Slack WebClient for alert
 * @returns {Promise<boolean>} true if written, false if skipped
 */
export async function appendBotResponse(integration, issueTitle, steps, refs, filePath = defaultKbFile(), client = null) {
  return new Promise((resolve) => {
    appendBotResponseWithStatusInternal(integration, issueTitle, steps, refs, filePath, client, (result) => {
      resolve(result.status === 'written');
    });
  });
}
