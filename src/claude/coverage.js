export const SOURCE_LABELS = {
  slack: 'Slack',
  confluence: 'Confluence',
  jira: 'Jira',
  kb: 'Help center',
  web: 'Open web',
  cases: 'Past cases',
};

export const SOURCE_SCOPES = {
  slack: 'public channels only',
  confluence: 'Internal Product Documentation space only',
  jira: 'Jira issues',
  kb: 'help.servicetitan.com',
  web: 'open web, up to 3 searches',
  cases: 'support cases since January 2024',
};

export function describeCoverage(status, searchResults) {
  return Object.entries(SOURCE_LABELS).map(([source, label]) => {
    const result = searchResults?.[source];
    return {
      source,
      label,
      status: status?.[source] ?? 'skipped',
      count: result?.refs?.length ?? 0,
      scope: SOURCE_SCOPES[source],
      ...(source === 'cases' && Number.isInteger(result?.total) && { total: result.total }),
    };
  });
}

const listOf = value => (Array.isArray(value) ? value : []);

// Runs before mergeFoundRefs, so web-only and cases-only judge what the Resolver cited, not everything found.
export function applyEvidenceCaps(answer) {
  if (answer.confidence !== 'high') return answer;
  const internal = listOf(answer.slack_refs).length + listOf(answer.atlassian_refs).length + listOf(answer.kb_refs).length;
  const web = listOf(answer.web_refs).length;
  const cases = listOf(answer.case_refs).length;
  const stale = Boolean(answer._freshness) && answer._freshness.level !== 'ok';
  const failed = listOf(answer._coverage).some(row => row?.status === 'failed');
  const webOnly = web > 0 && internal + cases === 0;
  const casesOnly = cases > 0 && internal + web === 0;
  if (stale || failed || webOnly || casesOnly) answer.confidence = 'medium';
  return answer;
}

export function coverageLine(status) {
  const failed = Object.entries(SOURCE_LABELS)
    .filter(([source]) => status?.[source] === 'failed')
    .map(([, label]) => label);
  if (!failed.length) return null;
  return `⚠️ Could not check: ${failed.join(', ')}. The answer may be missing something from ${failed.length === 1 ? 'it' : 'them'}.`;
}
