import { toIsoDate, sortByBand } from '../claude/freshness.js';
import { cutText } from '../utils/text.js';

const SEARCH_URL = 'https://slack.com/api/search.messages';
const REPLIES_URL = 'https://slack.com/api/conversations.replies';
const TIMEOUT_MS = 8000;
const REPLIES_TIMEOUT_MS = 4000;
const RESULT_COUNT = 10;
const THREADS_READ = 4;
const MAX_REPLIES = 10;
const TITLE_CAP = 200;
const MESSAGE_CAP = 1500;
const REPLY_CAP = 600;

/**
 * Searches Slack messages via the Web API (NOT MCP).
 * Returns { text, refs, blocks } on success, null on missing token, placeholder
 * token, HTTP error, empty results, or any thrown exception. `blocks[i]` is the
 * prompt text for `refs[i]`; `text` is the blocks joined.
 * `onStatus` hears 'skipped' (no usable token) or 'failed' (the search itself failed).
 * Thread replies are read for the first few refs after the freshness sort unless `deep` is false;
 * a thread shared by two of them is read once and its replies sit on the first of the two;
 * a thread that cannot be read leaves that item without replies and never loses the search results.
 *
 * @param {string} query
 * @returns {Promise<{ text: string, refs: Array<{ url: string, channel: string, title: string, is_private: false, date: string | null }>, blocks: string[] } | null>}
 */
export async function searchSlackMessages(query, { signal: externalSignal, deep = true, onStatus } = {}) {
  const token = process.env.SLACK_USER_TOKEN;
  if (!token || token === 'xoxp-replace-me') {
    onStatus?.('skipped');
    return null;
  }

  const localController = new AbortController();
  const signal = externalSignal
    ? AbortSignal.any([localController.signal, externalSignal])
    : localController.signal;

  try {
    const url = new URL(SEARCH_URL);
    url.searchParams.set('query', query);
    // 10 matches: the 1,500-character message cap and the research budget keep the prompt bounded.
    url.searchParams.set('count', String(RESULT_COUNT));

    let data;
    const timer = setTimeout(() => localController.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${token}` },
        signal,
      });

      if (!res.ok) {
        console.warn('[slack-search] HTTP error:', res.status);
        onStatus?.('failed');
        return null;
      }

      data = await res.json();
    } finally {
      clearTimeout(timer);
    }

    if (data.ok === false) {
      console.warn('[slack-search] Slack error:', data.error);
      onStatus?.('failed');
      return null;
    }

    const matches = data.messages?.matches ?? [];
    if (matches.length === 0) return null;

    const entries = matches.flatMap((m) => {
      const channel = m.channel;
      // Only a channel Slack marks public can be shown. Private channels, DMs,
      // and anything without that flag are locked: the reader cannot open them.
      if (!channel || channel.is_private !== false || channel.is_im || channel.is_mpim || channel.is_group || !channel.name || !m.permalink) {
        return [];
      }
      return [{
        match: m,
        date: toIsoDate(m.ts),
        message: cutText(m.text, MESSAGE_CAP),
        replies: [],
      }];
    });

    if (entries.length === 0) return null;

    const sorted = sortByBand(entries);
    if (deep) {
      const slots = sorted.slice(0, THREADS_READ);
      const threadKeys = slots.map((entry) => threadKeyOf(entry.match));
      // Two matches in one thread read it once; only the first in sorted order shows the replies.
      const firstOf = threadKeys.map((key, i) => (key === null ? i : threadKeys.indexOf(key)));
      const reads = await Promise.all(slots.map((entry, i) => (firstOf[i] === i ? readReplies(entry.match, token, externalSignal) : null)));
      slots.forEach((entry, i) => {
        const replies = reads[firstOf[i]];
        if (firstOf[i] === i) entry.replies = replies;
        const newest = replies.map((reply) => reply.date).filter(Boolean).sort().at(-1);
        if (newest && (!entry.date || newest > entry.date)) entry.date = newest;
      });
    }

    const refs = sorted.map(({ match: m, date }) => ({
      url: m.permalink,
      channel: `#${m.channel.name}`,
      title: cutText(m.text, TITLE_CAP),
      is_private: false,
      date,
    }));
    const blocks = sorted.map(({ match: m, date, message, replies }, i) => {
      const replyLines = replies.length > 0
        ? `\n   Replies:${replies.map((reply) => `\n   - ${reply.text}`).join('')}`
        : '';
      return `${i + 1}. [#${m.channel.name}] [${date ?? 'date unknown'}] ${message}${replyLines}\n   ${m.permalink}`;
    });

    return { text: blocks.join('\n\n'), refs, blocks };
  } catch (err) {
    if (localController.signal.aborted) {
      console.warn('[slack-search] timed out after 8s');
    } else if (externalSignal?.aborted) {
      console.warn('[slack-search] aborted by pipeline budget');
    } else {
      console.warn('[slack-search] error:', err.message);
    }
    onStatus?.('failed');
    return null;
  }
}

function threadOf(match) {
  const channelId = match.channel.id;
  const threadTs = match.thread_ts
    || new URL(match.permalink).searchParams.get('thread_ts')
    || match.ts;
  return { channelId, threadTs };
}

function threadKeyOf(match) {
  try {
    const { channelId, threadTs } = threadOf(match);
    return channelId && threadTs ? `${channelId}/${threadTs}` : null;
  } catch {
    return null;
  }
}

async function readReplies(match, token, externalSignal) {
  try {
    const { channelId, threadTs } = threadOf(match);
    if (!channelId || !threadTs) return [];

    const url = new URL(REPLIES_URL);
    url.searchParams.set('channel', channelId);
    url.searchParams.set('ts', threadTs);
    url.searchParams.set('limit', String(MAX_REPLIES + 1));

    const timeout = AbortSignal.timeout(REPLIES_TIMEOUT_MS);
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      signal: externalSignal ? AbortSignal.any([timeout, externalSignal]) : timeout,
    });
    if (!res.ok) {
      console.warn('[slack-search] thread HTTP error:', res.status);
      return [];
    }

    const data = await res.json();
    if (data.ok === false || !Array.isArray(data.messages)) {
      console.warn('[slack-search] thread not read:', data.error ?? 'no messages');
      return [];
    }

    // The first message is the thread root, which the search match already carries.
    return data.messages
      .slice(1, MAX_REPLIES + 1)
      .filter((reply) => typeof reply?.text === 'string' && reply.text.length > 0)
      .map((reply) => ({ text: cutText(reply.text, REPLY_CAP), date: toIsoDate(reply.ts) }));
  } catch (err) {
    console.warn('[slack-search] thread read failed:', err.message);
    return [];
  }
}
