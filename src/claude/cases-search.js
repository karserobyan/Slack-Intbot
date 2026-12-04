/**
 * Past support cases: the warehouse copy of Salesforce cases in Snowflake, read through the SQL API.
 *
 * Returns { text, refs, blocks, header, total } (blocks[i] is the prompt text for refs[i]), or null when
 * the source is off, nothing matched or the query failed. Off unless casesEnabled(): every setting present
 * and the account URL on snowflakecomputing.com over https, so the token can only go to Snowflake.
 * Only ten columns are selected (no contact, account, tenant, agent, description or comment text), every
 * search term is a bound parameter, and subject, issue and resolution are scrubbed before they leave this
 * file. Refs carry no url (a Salesforce link works only for licensed users) and are marked sensitive.
 * Nothing logged here holds the token, a bound term or case text.
 * `onStatus` hears 'skipped' (off, or no usable search term) or 'failed'.
 */

import { toIsoDate, sortByBand } from './freshness.js';
import { cutText } from '../utils/text.js';
import { stripIdentifiers, stripLongDigitRuns } from '../utils/scrub.js';

export const CASES_TIMEOUT_MS = 6000;

const MAX_ROWS = 20;
const MAX_REFS = 8;
const MAX_TERMS = 5;
const MIN_TERM_LENGTH = 3;
const TEXT_MAX = 600;
const LABEL_MAX = 80;
const CASE_NUMBER_MAX = 32;
const TITLE_MAX = 160;
const HOST_SUFFIX = '.snowflakecomputing.com';

const SELECT_LIST = "CASE_NUMBER, COMPONENT, SUBCOMPONENT, STATUS, TO_VARCHAR(COALESCE(SOLVED_DATE, CASE_DATE), 'YYYY-MM-DD') AS CASE_WHEN, SUBJECT, ISSUE_INFORMATION_C, RESOLUTION_C, JIRA_BUG_KEY, COUNT(*) OVER () AS TOTAL";
const MATCH_COLUMNS = ['SUBJECT', 'ISSUE_INFORMATION_C', 'RESOLUTION_C', 'CASE_DESCRIPTION'];
// Snowflake LIKE has no default escape character, and in a SQL string literal '\\' is one backslash.
const TERM_MATCH = `(${MATCH_COLUMNS.map(column => String.raw`${column} ILIKE ? ESCAPE '\\'`).join(' OR ')})`;
// A short term (AHS, ACH, sage) hit inside other words, as in each, teach or message: on the live view ACH matched
// 250k cases by substring and 20k as a word start. It must start a word; an end is left open so synced and APIs still match.
// REGEXP_LIKE must match the whole value, hence the .* ends; the flags are case-insensitive and dot-matches-newline.
const WORD_START_MATCH = `(${MATCH_COLUMNS.map(column => `REGEXP_LIKE(${column}, ?, 'is')`).join(' OR ')})`;
const SHORT_TERM_MAX = 4;

const TERM_EDGES = /^["'“”‘’`,;]+|["'“”‘’`,;]+$/g;
const LIKE_SPECIALS = /[\\%_]/g;
const ALPHANUMERIC = /^[A-Za-z0-9]+$/;
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d{1,6}$/;

function accountOrigin(value) {
  try {
    const url = new URL(value);
    const onSnowflake = url.hostname.length > HOST_SUFFIX.length && url.hostname.endsWith(HOST_SUFFIX);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && onSnowflake ? url.origin : null;
  } catch {
    return null;
  }
}

function casesConfig(env) {
  if (env.CASES_ENABLED !== 'true') return null;
  const [accountUrl, token, warehouse, role] = ['SNOWFLAKE_ACCOUNT_URL', 'SNOWFLAKE_TOKEN', 'SNOWFLAKE_WAREHOUSE', 'SNOWFLAKE_ROLE']
    .map(name => String(env[name] ?? '').trim());
  if (!accountUrl || !token || !warehouse || !role) return null;
  const origin = accountOrigin(accountUrl);
  return origin && { origin, token, warehouse, role };
}

export function casesEnabled(env = process.env) {
  return casesConfig(env) !== null;
}

export function scrubCaseText(text, max = TEXT_MAX) {
  if (typeof text !== 'string') return '';
  return cutText(
    stripLongDigitRuns(stripIdentifiers(text.toWellFormed().normalize('NFKC')))
      .replace(/\s+/g, ' ')
      .trim(),
    max,
  );
}

export function buildCasesStatement(query) {
  const terms = String(query ?? '')
    .split(/\s+/)
    .map(term => term.replace(TERM_EDGES, ''))
    .filter(term => term.length >= MIN_TERM_LENGTH)
    .slice(0, MAX_TERMS);

  const isShort = term => term.length <= SHORT_TERM_MAX && ALPHANUMERIC.test(term);
  const bindings = {};
  let position = 0;
  for (const term of terms) {
    const value = isShort(term) ? String.raw`.*\b${term}.*` : `%${term.replace(LIKE_SPECIALS, '\\$&')}%`;
    for (let i = 0; i < MATCH_COLUMNS.length; i++) bindings[++position] = { type: 'TEXT', value };
  }

  const statement = [
    `SELECT ${SELECT_LIST}`,
    'FROM DSV_WAREHOUSE.POST_SALES.VW_SUPPORT_CASES',
    `WHERE ${['NOT COALESCE(IS_DELETED, FALSE)', ...terms.map(term => (isShort(term) ? WORD_START_MATCH : TERM_MATCH))].join(' AND ')}`,
    'ORDER BY CASE_WHEN DESC NULLS LAST',
    `LIMIT ${MAX_ROWS}`,
  ].join(' ');
  return { statement, bindings };
}

function rowsFrom(data) {
  const columns = data?.resultSetMetaData?.rowType;
  const rows = data?.data;
  if (!Array.isArray(columns) || !columns.every(column => typeof column?.name === 'string')) return null;
  if (!Array.isArray(rows) || !rows.every(row => Array.isArray(row) && row.every(cell => cell === null || typeof cell === 'string'))) return null;
  return rows.map(row => Object.fromEntries(columns.map((column, i) => [column.name, row[i] ?? null])));
}

function caseNumberOf(row) {
  return cutText(typeof row.CASE_NUMBER === 'string' ? row.CASE_NUMBER.toWellFormed().replace(/\s+/g, ' ').trim() : '', CASE_NUMBER_MAX);
}

function describeCase(row, date, position) {
  const caseNumber = caseNumberOf(row);
  const component = scrubCaseText(row.COMPONENT, LABEL_MAX);
  const subcomponent = scrubCaseText(row.SUBCOMPONENT, LABEL_MAX);
  const status = scrubCaseText(row.STATUS, LABEL_MAX);
  const jiraKey = typeof row.JIRA_BUG_KEY === 'string' && JIRA_KEY.test(row.JIRA_BUG_KEY.trim()) ? row.JIRA_BUG_KEY.trim() : null;
  const where = [component, subcomponent].filter(Boolean).join(' › ');

  const ref = {
    type: 'case',
    caseNumber,
    title: cutText(`Case ${caseNumber}${where && ` · ${where}`}`, TITLE_MAX).trimEnd(),
    component,
    subcomponent,
    status,
    date,
    jiraKey,
    // Case text is internal: it must never be shown to a reader or reach the customer draft.
    sensitive: true,
  };

  const subject = scrubCaseText(row.SUBJECT);
  const issue = scrubCaseText(row.ISSUE_INFORMATION_C);
  const resolution = scrubCaseText(row.RESOLUTION_C);
  const block = [
    [`${position}. Case ${caseNumber} [${date ?? 'date unknown'}]`, where, status && `— ${status}`].filter(Boolean).join(' '),
    subject && `   Subject: ${subject}`,
    issue && `   Issue: ${issue}`,
    resolution && `   Resolution: ${resolution}`,
    jiraKey && `   Jira: ${jiraKey}`,
  ].filter(Boolean).join('\n');

  return { ref, block };
}

export async function searchCases(query, { signal: externalSignal, onStatus } = {}) {
  const config = casesConfig(process.env);
  if (!config) {
    onStatus?.('skipped');
    return null;
  }

  const { statement, bindings } = buildCasesStatement(query);
  if (!Object.keys(bindings).length) {
    onStatus?.('skipped');
    return null;
  }

  let data;
  const localAbort = new AbortController();
  const timer = setTimeout(() => localAbort.abort(), CASES_TIMEOUT_MS);
  try {
    const response = await fetch(`${config.origin}/api/v2/statements`, {
      method: 'POST',
      // A redirect is never followed, so the token cannot travel to another host.
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'X-Snowflake-Authorization-Token-Type': 'PROGRAMMATIC_ACCESS_TOKEN',
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'IntegrationsBot',
      },
      body: JSON.stringify({ statement, timeout: CASES_TIMEOUT_MS / 1000, warehouse: config.warehouse, role: config.role, bindings }),
      signal: externalSignal ? AbortSignal.any([localAbort.signal, externalSignal]) : localAbort.signal,
    });
    // 202 means the statement is still running: its rows are not in this reply.
    if (response.status !== 200) {
      console.warn(`[cases-search] Snowflake returned HTTP ${response.status}`);
      onStatus?.('failed');
      return null;
    }
    data = await response.json();
  } catch {
    console.warn('[cases-search] request failed or timed out');
    onStatus?.('failed');
    return null;
  } finally {
    clearTimeout(timer);
  }

  const resultRows = rowsFrom(data);
  if (!resultRows) {
    console.warn('[cases-search] reply was not a result set');
    onStatus?.('failed');
    return null;
  }
  // A case with no number cannot be cited, and a ref with no key is dropped when results are merged.
  const rows = resultRows.filter(row => caseNumberOf(row) !== '');
  if (!rows.length) return null;

  const total = Number(rows[0].TOTAL);
  const matches = Number.isInteger(total) && total >= rows.length ? total : rows.length;
  const shown = sortByBand(rows.map(row => ({ row, date: toIsoDate(row.CASE_WHEN) }))).slice(0, MAX_REFS);
  const cases = shown.map(({ row, date }, i) => describeCase(row, date, i + 1));
  const refs = cases.map(item => item.ref);
  const blocks = cases.map(item => item.block);
  const header = `Matches: ${matches} past cases in total; the newest ${refs.length} are shown.`;

  return { text: [header, ...blocks].join('\n\n'), refs, blocks, header, total: matches };
}
