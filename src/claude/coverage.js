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

export function coverageLine(status) {
  const failed = Object.entries(SOURCE_LABELS)
    .filter(([source]) => status?.[source] === 'failed')
    .map(([, label]) => label);
  if (!failed.length) return null;
  return `⚠️ Could not check: ${failed.join(', ')}. The answer may be missing something from ${failed.length === 1 ? 'it' : 'them'}.`;
}
