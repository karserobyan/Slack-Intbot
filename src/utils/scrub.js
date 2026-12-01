/**
 * Removes personal and secret-looking pieces from text that is about to reach a model or a search
 * engine. Callers normalise the text first (NFKC), so these patterns only see one spelling of a
 * digit or letter. Each removed piece becomes a single space; callers collapse whitespace.
 * A person's name inside free text survives: that is for the prompt rules to handle, not a pattern.
 */

// A match may only start at the start of a token (after whitespace, an at sign, a comma or a semicolon).
// Starting at every position made the scan quadratic on a long run with no spaces, and capping the
// local part left the front of a long address readable. A comma or semicolon ends an address, so two
// addresses joined by one are both removed whole.
const EMAILS = /(?<![^\s@,;])[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+/g;
const URLS = /\b(?:https?:\/\/|www\.)\S+/gi;
const KEY_SHAPED = /[\w-]{24,}/g;
const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`\\b(?:${OCTET}\\.){3}${OCTET}\\b`, 'g');
const CARDS = /\b\d{4}(?:[ -]?\d{4}){3}\b/g;
const AMEX = /\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b/g;
const SSNS = /\b\d{3}[ -]\d{2}[ -]\d{4}\b/g;
const PHONES = /\+\d[\d\s().-]{6,}\d|(?:\(\d{3}\)|\b\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const LONG_DIGITS = /\p{Nd}{6,}/gu;

// Emails, urls and keys go before the shorter patterns: a pattern that cut into one of them would
// leave the rest of it behind, unrecognisable to the others.
export function stripIdentifiers(text) {
  return text
    .replace(EMAILS, ' ')
    .replace(URLS, ' ')
    .replace(KEY_SHAPED, token => (/\d/.test(token) ? ' ' : token))
    .replace(IPV4, ' ')
    .replace(CARDS, ' ')
    .replace(AMEX, ' ')
    .replace(SSNS, ' ')
    .replace(PHONES, ' ');
}

export function stripLongDigitRuns(text) {
  return text.replace(LONG_DIGITS, ' ');
}
