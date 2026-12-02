export const FRESH_DAYS = 365;
export const OLD_DAYS = 730;

const DAY_MS = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const NUMERIC = /^-?\d+(\.\d+)?$/;
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2}|GMT|UTC)$/i;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T/;
const YEAR = /\b(?:19|20)\d{2}\b/;
const BAND_RANK = { fresh: 0, aging: 1, old: 2 };

function epochMs(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1e11 ? value : value * 1000;
  }
  if (typeof value !== 'string') return NaN;
  const text = value.trim();
  if (NUMERIC.test(text)) return epochMs(Number(text));
  if (ISO_DAY.test(text)) return dayMs(text);
  // Date.parse turns free text that merely contains a number ("Version 5") into a date.
  if (!YEAR.test(text)) return NaN;
  if (HAS_ZONE.test(text)) return Date.parse(text);
  // Date.parse reads zone-less text such as "June 26, 2026" in local time, which can land on the wrong UTC day.
  return Date.parse(ISO_DATETIME.test(text) ? `${text}Z` : `${text} UTC`);
}

export function toIsoDate(value) {
  const ms = epochMs(value);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  if (Number.isNaN(year) || year < 2000 || year > 9999) return null;
  return date.toISOString().slice(0, 10);
}

export function todayIso(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function dayMs(date) {
  if (typeof date !== 'string' || !ISO_DAY.test(date)) return NaN;
  const ms = Date.parse(date);
  // Date.parse rolls "2026-02-31" over to March 3 instead of rejecting it.
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

function ageDays(date, now) {
  const ms = dayMs(date);
  return Number.isNaN(ms) ? null : (dayMs(todayIso(now)) - ms) / DAY_MS;
}

export function bandOf(date, now = new Date()) {
  const age = ageDays(date, now);
  if (age === null) return 'aging';
  if (age <= FRESH_DAYS) return 'fresh';
  return age <= OLD_DAYS ? 'aging' : 'old';
}

export function sortByBand(items, now = new Date()) {
  return [...items].sort((a, b) => BAND_RANK[bandOf(a.date, now)] - BAND_RANK[bandOf(b.date, now)]);
}

export function shortDate(date) {
  if (Number.isNaN(dayMs(date))) return '';
  return `${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}`;
}

export function assessFreshness(refs, now = new Date()) {
  const dates = refs.map(ref => ref.date).filter(date => !Number.isNaN(dayMs(date)));
  const newest = dates.sort().at(-1) ?? null;
  const age = newest === null ? 0 : ageDays(newest, now);
  const level = age > OLD_DAYS ? 'very-old' : age > FRESH_DAYS ? 'old' : 'ok';
  return { newest, level, dated: dates.length, undated: refs.length - dates.length };
}

export function freshnessLine(f) {
  if (!f || f.level === 'ok') return null;
  const when = shortDate(f.newest);
  const others = f.undated > 0 ? `; ${f.undated} ${f.undated === 1 ? 'other has' : 'others have'} no date` : '';
  if (f.level === 'very-old') {
    return `⚠️ The newest dated source I found is from ${when}, over two years ago${others}. It is probably out of date, so check it before relying on it.`;
  }
  return `⚠️ The newest dated source I found is from ${when}${others}. Check it is still current.`;
}
