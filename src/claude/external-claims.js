const EXTERNAL_PATTERNS = [
  /\bpast (support )?cases?\b/i,
  /\bcase\s*#?\s*\d{6,}\b/i,
  /\bbased on past support cases\b/i,
  /ServiceTitan has not verified/i,
];

function hostOf(ref) {
  const host = ref?.host || (URL.canParse(ref?.url) ? new URL(ref.url).hostname : '');
  return String(host).toLowerCase().replace(/^www\./, '');
}

// ServiceTitan's own sites are not web claims, and help.servicetitan.com belongs in a draft.
function isServiceTitanHost(host) {
  return host === 'servicetitan.com' || host.endsWith('.servicetitan.com');
}

function mentionsHost(lower, host) {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9.-])(?:www\\.)?${escaped}(?![a-z0-9-])`).test(lower);
}

export function mentionsExternalEvidence(text, webRefs) {
  const value = String(text ?? '');
  if (EXTERNAL_PATTERNS.some((pattern) => pattern.test(value))) return true;
  const lower = value.toLowerCase();
  return (Array.isArray(webRefs) ? webRefs : []).some((ref) => {
    const host = hostOf(ref);
    return host !== '' && !isServiceTitanHost(host) && mentionsHost(lower, host);
  });
}
