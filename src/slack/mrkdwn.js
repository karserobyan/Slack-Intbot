const ALLOWED_LINK_HOSTS = new Set([
  'servicetitan.slack.com',
  'servicetitan.atlassian.net',
  'help.servicetitan.com',
]);

export function escapeMrkdwn(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function safeSlackLink(url, label) {
  const safeLabel = escapeMrkdwn(label);
  try {
    const parsed = new URL(String(url ?? ''));
    if (parsed.protocol !== 'https:' || !ALLOWED_LINK_HOSTS.has(parsed.hostname)) return safeLabel;
    return `<${parsed.href}|${safeLabel}>`;
  } catch {
    return safeLabel;
  }
}

const IPV4_HOST = /^\d{1,3}(?:\.\d{1,3}){3}$/;

// Web links come from a third-party search tool, not an allowlist, so only a public https page is linked.
export function webLink(url, label) {
  const safeLabel = escapeMrkdwn(label);
  const text = String(url ?? '');
  if (/[\s<>]/.test(text)) return safeLabel;
  try {
    const parsed = new URL(text);
    const host = parsed.hostname.replace(/\.$/, '');
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return safeLabel;
    if (!host.includes('.') || host.startsWith('[') || IPV4_HOST.test(host)) return safeLabel;
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return safeLabel;
    return `<${parsed.href.replaceAll('|', '%7C')}|${safeLabel}>`;
  } catch {
    return safeLabel;
  }
}
