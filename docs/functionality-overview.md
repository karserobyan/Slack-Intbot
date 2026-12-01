# IntegrationsBot — Functionality Overview

_Last surveyed: 2026-11-30_

The single behaviour reference: what the bot does today, with the limits, caches, data files, and Slack interactions. Setup, environment variables, tests, and the CLI are in the [README](../README.md). Rules for editing the code are in `.cursor/skills/integrationsbot/SKILL.md`.

IntegrationsBot is an internal Slack bot for ServiceTitan integrations support people who own the case. It answers in the thread or DM where someone asked by running one pipeline (Intake → Research → Resolver → handoff channel → optional Reply) over Confluence, Jira, public Slack history, and the ServiceTitan help center. The Resolver also reads `data/knowledge.md` and approved Wrong Answer corrections. The answer is a Block Kit card whose layout follows the kind of question.

## Quick facts

- **Entry points:** `src/index.js` (startup, button and modal handlers), `src/handlers/mention.js` (`handleQuery`, shared by mentions and DMs), `src/handlers/dm.js`, `src/handlers/auto-answer.js`
- **Models:** every call goes through the AI Gateway with model aliases set in `src/claude/anthropic-config.js`: `integrationsbot-internal/chat-model` (or `INTBOT_MODEL`) for the Resolver and Reply, `integrationsbot-internal/chat-model-fast` for Intake, the evaluator, the handoff choice, and help-center search
- **Stack:** Node.js ESM (20.3+), `@slack/bolt` v4, `@anthropic-ai/sdk`, dotenv
- **One process, in-memory state:** answer cache, card store, thread history, rate limits, and the handoff channel list live in memory and are lost on restart. Durable state is in `data/` (§11)

---

## 1. Entry points

### Channel mentions
- **Trigger:** `app_mention`. Mentions in a DM channel are ignored here (the DM handler takes them).
- **Duplicate guard:** an event id seen in the last 60 s is skipped (Socket Mode can deliver twice).
- **Failure:** an unexpected error posts "Something went wrong. Please try again." in the thread.

### Direct messages (`src/handlers/dm.js`)
- `app_home_opened` → posts the welcome card in the DM, once per user per bot process.
- `new_chat` button → posts a fresh session card.
- `start_chat_thread` button → posts "What integration issue are you working on? 👇" in that card's thread (once per card).
- A top-level DM starts a new conversation; a reply in a DM thread continues that thread. Both call `handleQuery` with `isDm: true`.

### Auto-answer channel watcher (owner's personal feature, `src/handlers/auto-answer.js`)
- Registered only when `AUTO_ANSWER_ENABLED=true` and both `AUTO_ANSWER_SOURCE_CHANNEL` and `AUTO_ANSWER_TARGET_CHANNEL` are set.
- Reads new top-level, non-bot posts in the source channel (thread replies and edits are skipped), runs the pipeline, and posts a compact draft into the target channel. It never posts into the source thread.
- Posts shorter than 8 characters (after trimming) are skipped (auto-answer.js:7, 34). The watcher applies no rate limit and no answer cache: every qualifying post runs the pipeline.
- After a draft is posted, it seeds thread history for both the source post and the draft (auto-answer.js:106-111). A later @mention in either thread is therefore a follow-up: a "Replying…" chat reply, not a new card.
- In the target channel it also posts a short notice when the pipeline fails or wants a clarifying question. Accounting topics are skipped silently.
- At startup it checks once that the bot is a member of the source channel and logs a warning if not.

---

## 2. Fast paths (no model call)

`handleQuery` checks these in this order and stops at the first match:

1. **Empty question** (only the mention): a greeting with an example, in channels only. Silent in DMs.
2. **Rate limit:** at most `RATE_LIMIT_MAX` (5) questions per user per `RATE_LIMIT_WINDOW_MS` (60 s). Over the limit, the bot posts "You're sending requests too quickly. Please wait Ns" in the thread.
3. **Accounting redirect:** a keyword match (`isAccountingTopic` in `src/utils/accounting-filter.js`: QuickBooks, Sage Intacct, NetSuite, Xero, Viewpoint Vista, "accounts payable", "general ledger", and others) posts a redirect to `#ask-partner-enabled-accounting-integrations` in the thread.
4. **`help`:** posts the help card (`buildHelpBlocks`) as a normal message in the thread, in channels and DMs alike. One card for everyone.

---

## 3. Answer cache (`src/slack/cache.js`)

- In memory, at most 50 entries, oldest evicted first (FIFO: a hit does not move an entry).
- TTL `CACHE_TTL_MS` (1 hour). Expired entries are pruned every 15 minutes.
- Key: the question lowercased with whitespace collapsed. A pipeline answer is stored under the raw question **and** Intake's cleaned question.
- Stored only for a first answer (not a follow-up, not a clarifying question) whose run took at least `CACHE_MIN_MS` (30 s). Fast answers are never cached.
- A cache hit posts the card immediately, gets its own card id, and seeds thread history, but it is not nominated and gets no quality shadow record.
- Approving a Wrong Answer correction deletes only the raw-question key.

---

## 4. Thread history, follow-ups, and progress

### Thread history (`src/slack/conversation.js`)
- Keyed by thread timestamp. At most 20 messages per thread (oldest dropped). TTL `CONVERSATION_TTL_MS` (4 hours), reset on every append. Pruned every 15 minutes.
- The first answer, a cache hit, and a clarifying question all seed the history, so the next message in that thread is a follow-up.

### Follow-ups
- A message in a thread with live history runs the pipeline with that history and `allowClarify: false` (it answers best effort instead of asking again).
- The placeholder is "Replying…". The answer is one chat reply (`buildThreadReplyBlocks`): the diagnosis written as a reply, with the sources it names linked. No header, steps, draft, or buttons.
- Follow-ups are not cached, get no card id, and are not nominated.

### Progress placeholder
- A first answer starts with "⚙️ Looking into this…" and rows for Help center, Confluence, and Jira, plus a status line. Slack search shows in the status line ("Now: searching Slack for …"), and "Now: writing answer…" when the Resolver starts.
- The pipeline reports each source starting and finishing; the placeholder is edited in place at most once a second. Nothing is streamed from the model.

---

## 5. Research (search)

- **Plan:** Intake plans per-source queries. `ensureSourceCoverage` adds any of Confluence, Jira, Slack, and the help center that Intake left out, so every question searches all four. The four run in parallel; a failed or empty source returns nothing and does not fail the run.
- **Evaluator:** may return a refined plan once; for each source that returns results in that second round, those results replace the first round's.
- **Slack:** Web API `search.messages` with `SLACK_USER_TOKEN`, top 5 matches, 8 s timeout. Only messages from channels Slack marks public are kept; private channels, DMs, and group DMs are dropped. Without a user token Slack search is off.
- **Confluence:** REST search limited to the Internal Product Documentation space (`IPD`), top 5 pages, 15 s timeout. A page from another space is dropped. Each page body is then read (`rest/api/content/{id}?expand=body.storage`, up to 16,000 characters) and given to the Resolver; if that read fails, the 300-character search excerpt is used instead, silently.
- **Jira:** REST enhanced search (`rest/api/3/search/jql`, `text ~ "…"`, newest first), top 5 issues, 8 s timeout.
- **Help center:** the `web_search` tool through the AI Gateway, restricted to `help.servicetitan.com`, one search, top 5 results, 15 s timeout. Its refs carry no snippet.
- **Atlassian auth:** Basic auth with `ATLASSIAN_EMAIL` and the per-app token (or `ATLASSIAN_API_TOKEN`). A token starting with `ATATT` is called through `api.atlassian.com` with the site cloud id.
- **Also given to the Resolver:** the whole of `data/knowledge.md` as `[TEAM KNOWLEDGE]`, and up to 5 approved Wrong Answer corrections whose words overlap the question.

---

## 6. Pipeline (`src/claude/pipeline.js`)

`runPipeline({ rawQuery, threadHistory, onProgress, allowClarify })`. One `AbortController` covers the whole run with a fixed 60 s cap (`HARD_CAP_MS`); when it fires, the placeholder becomes the "❌ Something went wrong" card (notification text: "This question took longer than 60 seconds. Try a more specific question.")

1. **Intake** (`runInterpreter`, 15 s): cleaned question, intent, entities, search plan, and `question_confidence`. When confidence is `low` and `allowClarify` is true, the pipeline stops and returns a clarifying question; if Intake gave none (or not a non-empty string), it uses a generic one ("Could you add a bit more detail about which integration this is and what you are seeing?"). When Intake itself fails (both attempts fail, or the run is aborted during Intake), it returns its own fallback, so the question users see is Intake's text: "I had trouble understanding the question — can you rephrase it with the integration name and what specifically is going wrong?" (interpreter.js:17-24, 60-73). On a follow-up a low-confidence question is answered best effort instead.
2. **Research** and the **evaluator** (15 s), as in §5.
3. **Resolver** (`runResolver`, `CLAUDE_TIMEOUT_MS`, default 90 s, so in practice the 60 s cap): diagnosis, steps, confidence, involvement. Retried once on a transient error (5xx, abort, connection reset, unparseable reply) if the cap has not fired. Retired and non-model fields are stripped.
4. **Capped follow-up fallback:** on a follow-up, a Resolver answer with no issue title, or with neither steps nor a diagnosis, becomes "Not enough detail to resolve" with one escalate step.
5. **Grounding** (`applyGrounding`): a diagnosis whose words are not covered by the research, `knowledge.md`, the thread history, or a short built-in list of common terms, or that hedges ("likely", "probably", "may be", "could be"), is replaced by "Root cause unclear — no direct match found. Escalate for investigation." with one handoff step and engineering involvement. Otherwise, steps not covered by that same evidence are dropped.
6. **Handoff channel** (`settleInvolvement`, 15 s): only when involvement is needed and the channel list is not empty. One model call reads the issue against the channel list and names one listed channel, or up to 3 suggestions, or nothing. Names not on the list are dropped. A failure leaves both empty and does not fail the run.
7. **Reply** (`runReply`): only when Intake set `entities.customer_mentioned`. Adds `customer_message`. If Reply fails before the cap, the Resolver answer is returned without it; if the cap has fired, the request fails.
8. **Finish:** every ref the searches returned is merged onto the answer by URL; each help-center ref is appended to `data/knowledge.md` (§8); Intake's intent is attached as `_intent`.

### Handoff channel list (`src/slack/handoff-channels.js`)
- `conversations.list` with `types=public_channel,private_channel`, non-archived, up to 10 pages of 200, with `SLACK_USER_TOKEN`, or the bot token when the user token is unset or still the placeholder `xoxp-replace-me` (handoff-channels.js:115-117). A complete list is cached for 5 minutes.
- No channel names are stored in the bot.
- The list includes every private channel the token can see, so the chooser can name one on the card. This is what the code does today; whether it should is an open decision.

### Answer fields

`src/claude/answer-schema.js` is the field contract. Shape of a delivered answer:

```json
{
  "issue_title": "string",
  "integration_type": "string",
  "confidence": "high | medium | low",
  "diagnosis": "string",
  "steps": [
    { "num": 1, "title": "string", "detail": "string", "tag": "action | backend | verify | escalate" }
  ],
  "involvement": {
    "needed": true,
    "who": "engineering | partner | leads",
    "reason": "string",
    "channel": "#name or null",
    "suggestions": ["#a", "#b"]
  },
  "slack_refs":     [ { "url": "...", "channel": "#name", "title": "message text, up to 200 chars" } ],
  "atlassian_refs": [ { "type": "confluence | jira", "url": "...", "title": "..." } ],
  "kb_refs":        [ { "url": "...", "title": "...", "snippet": "" } ],
  "sources_used": ["slack", "confluence", "jira", "kb"],
  "customer_message": "only when a customer was mentioned"
}
```

When `involvement.needed` is false, `who` and `channel` are null and `suggestions` is empty. A clarifying stop returns `{ "clarifying_question": "...", "cleaned_question": "..." }` instead. Accounting is a keyword gate before the pipeline, not a model field.

---

## 7. The card and its buttons

### Layout (`buildResponseBlocks` in `src/slack/blocks.js`, `src/slack/answer-layout.js`)
Every layout opens with a header: the confidence icon and the issue title.
- **Guide** (`how-to`, `integration-setup`): **Start here**, one guide link, but only when the research text itself quotes that article's title as whole words (help-center refs are checked first, then Confluence; titles of one word are ignored as too generic, since a help-center hit titled just "Servicetitan" would match nearly every answer; there is no "first hit" fallback, because the first hit is not necessarily about the question). Then **Answer**, the research text cut to at most 3 sentences, always keeping the sentence that links a source, then at most 5 one-line steps. With no quoted guide the card is just Answer and Steps.
- **Answer** (`policy`, `troubleshooting`): **Answer**, the research text cut to at most 3 sentences, always keeping the sentence that links a source, then at most 3 one-line steps.
- **Full layout** (no intent, or `unclear`): **Research** (the diagnosis with the sources it names linked), **What to do** with every step (cap 20), and, when another team is needed, the channel line and the draft inline.
- One-line steps keep their colour dot (blue action, orange backend, green verify, red escalate), the bold number and title, and about the first 140 characters of the detail.
- **Channel line** (when another team is needed): "This belongs in #channel", or "Could go to #a, #b, or #c", or "Someone else needs to take this (who)".
- **No match:** when grounding replaced the diagnosis, the card says "No direct match found.", shows no steps, and the draft is the question.
- **`Sources:` line** (compact layouts only): when refs exist but nothing on the card links one, up to 3 links are added, help-center refs first, then Atlassian, then Slack. The link label is the ref's title, so a Slack ref shows up to 200 characters of the message text.
- Links are rendered only for `https` URLs on `servicetitan.slack.com`, `servicetitan.atlassian.net`, and `help.servicetitan.com`; anything else shows as plain text. Model text is escaped with `escapeMrkdwn`.

### Buttons
- **Compact layouts, in order:** 📋 Full steps (both compact layouts: only when something was cut: the answer was cut to 3 sentences or hit the section length limit, steps were dropped, or a step detail was shortened), 📝 Draft (when another team is needed), 🔍 Sources (when any refs exist), 👎 Wrong Answer, 💬 New chat (DMs only).
- **Full layout:** 👎 Wrong Answer, 🔍 Sources, 💬 New chat (DMs only).
- **🔍 Sources** carries its data in the button value, which Slack caps at 2,000 characters: at most 3 refs per type (falling back to 2, then 1, if it does not fit), each URL cut to 150 characters, title to 60, and the diagnosis to 300. The modal shows the diagnosis as "Root Cause", then the Slack (public only), Atlassian, and help-center refs from that value. Refs beyond those, and text beyond those lengths, are not shown, and a URL cut at 150 characters can be a broken link.
- **👎 Wrong Answer** carries the question (up to 400 characters), issue title, and integration type, shortened further when needed so the value stays under Slack's limit.
- **Full steps and Draft** open modals (`src/slack/card-modals.js`) from the card store.

### Card store (`src/slack/card-store.js`)
- Each Guide or Answer card (cache hits included) gets a random 12-hex id when it is rendered, and its view is kept in memory for `CARD_TTL_MS` (24 hours), at most 300 cards, oldest dropped first. A restart clears it.
- Asking again, or a cache replay, makes a new card with a new id. Full-layout cards have no Full steps or Draft buttons and are not stored.
- An expired or unknown id opens "Answer expired", asking the person to ask again. The store is independent of the answer cache and `CACHE_MIN_MS`.

---

## 8. Feedback, nominations, and the knowledge file

### Wrong Answer feedback (`src/slack/feedback.js`, `feedback-submission.js`, `review-actions.js`)
1. 👎 Wrong Answer opens a modal: what was wrong (wrong answer, partially correct, outdated, wrong integration) and the correction.
2. The submission is saved to `data/feedback-pending.json` (at most 200 pending; oldest dropped) and a review card with Approve and Reject is posted to the review channel (`FEEDBACK_REVIEW_CHANNEL_ID`). The submitter gets a DM confirming it was sent for review. With no review channel set, the record is saved but no card is posted; at startup the bot retries posting cards for saved records that have a review channel but no card.
3. **Approve** moves the record to `data/feedback.json` (at most 500; oldest dropped), deletes the raw-question cache key, updates the review card, and DMs the submitter. From then on it can be given to the Resolver (§5).
4. **Reject** deletes the pending record, updates the review card, and DMs the submitter.

### Knowledge nominations (`src/slack/nominations.js`)
- **Which answers:** only a first, uncached, non-clarifying pipeline answer whose run took at least `KNOWLEDGE_MIN_MS` (30 s), that has Slack or Atlassian refs (help-center refs do not count), that has steps, and that does not need another team.
- The nomination card (proposed `[auto]` entry) is posted to the review channel; with no review channel set, nothing is nominated. Pending nominations are kept in `data/nominations-pending.json` with no size cap. Nothing about a nomination appears on the user's card.
- **Approve** appends an `[auto, date]` entry to `data/knowledge.md` (skipped as a duplicate when the same title already exists in that exact section), posts "✅ Knowledge entry approved and saved" to the review channel, and updates the card. **Reject** discards it.

### Who may approve
Approve and Reject (feedback and nominations) work only for Slack users listed in `MODERATOR_USER_IDS`. When it is unset, every click is refused with an ephemeral "You are not authorized…" message and nothing changes.

### `data/knowledge.md` (`src/slack/knowledge.js`, `knowledge-writer.js`)
- **Format:** one `## <integration>` section per integration type, with entries `- [kb, YYYY-MM-DD] title — url — ` (help-center hits; the snippet is always empty) and `- [auto, YYYY-MM-DD] issue title: step; step. Confirmed in …` (approved nominations).
- **Who writes it:**
  - **`[kb]` auto-save, unreviewed:** at the end of every pipeline run that has help-center refs (mentions, DMs, follow-ups, auto-answer, and the CLI), each new URL is appended under the answer's `integration_type` section. No moderator sees it, no time gate applies, and no Slack alert is sent. The only check is that the URL is not already anywhere in the file.
  - **`[auto]` entries:** only from approved nominations.
- **Sections:** the heading must match the integration name exactly; otherwise a new section is added at the end. Model text written into the file is kept on one line and cannot start with `#`, so it cannot create a heading.
- **Reads:** loaded on the first Resolver run, then cached for 5 minutes. The whole file is given to every Resolver call, so it adds prompt tokens as it grows; a warning is logged on each reload while it is over 20 KB.
- Writes are serialised and atomic (temp file, then rename).

---

## 9. Health, startup, and monitoring

- **No health endpoint.** `src/index.js` has a `GET /health` block, but it registers through `app.receiver?.router`, and Bolt's default HTTP receiver has no `router`, so the route is never registered; in Socket Mode there is no HTTP server at all.
- **Startup:** exits if `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, or `ANTHROPIC_API_KEY` is missing; logs whether a review channel is set; creates `data/`; retries review cards for stuck pending feedback; logs whether Slack search and Atlassian credentials are present. It does not check channel membership or token validity (only the auto-answer source-channel check in §1 does).
- **Pruning:** every 15 minutes, expired cache entries and thread histories are removed.
- **Shutdown:** on SIGTERM or SIGINT the process waits 10 s, then exits.
- **Logs:** `[pipeline]` lines carry per-stage timings and the 60 s abort; `[search]` lines carry per-source timings; `[query]` and `[cache]` lines carry confidence, sources, and hit rate. `scripts/watch-pipeline.js` summarises them live.

### Quality shadow layer (`src/quality/*`)
- **Off unless `QUALITY_LAYER_ENABLED=true`.** When off, nothing is recorded.
- When on (and `QUALITY_LAYER_SHADOW_MODE` is not `false`), each first pipeline answer gets a metadata-only evidence record in `data/quality-shadow.jsonl` plus an event in `data/quality-audit.jsonl`. Retention: `QUALITY_SHADOW_MAX_RECORDS` (2000), `QUALITY_SHADOW_MAX_AGE_DAYS` (14), `QUALITY_SHADOW_MAX_BYTES` (5 MB).
- `QUALITY_NOMINATION_POLICY_ENABLED=true` (with `QUALITY_LAYER_SHADOW_MODE=true` written out) adds a claim-level nomination summary to the record.
- Fail-open: a recording failure is logged and changes nothing the user sees. It does not replace the live nomination flow.

---

## 10. CLI and tests

- **CLI** (`npm run cli`, `cli.js`): runs the real pipeline in a terminal and uses the real `data/` folder. See the README for its commands and cautions.
- **Tests** (`npm test`, `test.js`): plain `assert`, hermetic against `.env` and `data/`. See the README.

---

## 11. Data files (`data/`, git-ignored, relative to the working directory)

| File | Written by | Read by | Limits |
|---|---|---|---|
| `feedback-pending.json` | Wrong Answer submissions, CLI `/wrong` | Approve/Reject, startup retry | 200 records |
| `feedback.json` | Approve | Resolver prompt (relevant corrections), CLI `/feedback` | 500 records |
| `nominations-pending.json` | Nominations | Approve/Reject | none |
| `knowledge.md` | `[kb]` auto-save, approved nominations | Every Resolver call | warning above 20 KB |
| `quality-shadow.jsonl` | Quality layer (when on) | — | 2000 records / 14 days / 5 MB |
| `quality-audit.jsonl` | Quality layer (when on) | — | — |

Writes to the JSON files and `knowledge.md` are atomic (temp file, then rename).

---

## 12. Environment variables

See the [README environment table](../README.md#environment-variables).

---

## 13. The query flow (`handleQuery` in `src/handlers/mention.js`)

1. Strip the bot mention from the text.
2. Empty → greeting (channels only), stop.
3. Rate limit → "too quickly" message, stop.
4. Accounting keyword → redirect, stop.
5. `help` → help card, stop.
6. Thread has history → follow-up: "Replying…" placeholder, pipeline with `allowClarify: false`, chat reply, history appended, stop.
7. Cache hit → card (new card id), history seeded, stop.
8. Post the "⚙️ Looking into this…" placeholder and run the pipeline.
9. Clarifying question → replace the placeholder with it, seed history, stop.
10. Attach a card id (Guide and Answer layouts), replace the placeholder with the card, seed history.
11. Cache the answer if the run took at least `CACHE_MIN_MS`.
12. Record the quality shadow entry (no-op unless enabled).
13. Nominate for the knowledge base if it qualifies.

A pipeline error or the 60 s cap replaces the placeholder with an error card.

---

## 14. Data flow at a glance

```
User question
   │
   ▼
[empty / rate limit / accounting / help] ── early exit
   │
   ▼
Thread has history? ── follow-up pipeline → chat reply
   │
   ▼
Cache hit? ── card from cache
   │
   ▼
runPipeline (60 s cap):
   ├─ Intake — plan, intent, or a clarifying question
   ├─ Research — Confluence, Jira, Slack, help center in parallel; evaluator, one refine
   ├─ Resolver — diagnosis, steps, involvement; grounding check
   ├─ Handoff channel — when another team is needed
   ├─ Reply — customer_message only when a customer was mentioned
   └─ refs merged; help-center hits appended to knowledge.md
   │
   ▼
Card (layout from the intent) → history → cache (if slow enough) → quality shadow → nomination (if eligible)
```

---

## 15. Search backends

- **Slack:** Web API `search.messages` with the user token (`src/slack/search-client.js`). No MCP.
- **Atlassian:** REST with Basic auth (`src/claude/atlassian-search.js`): Confluence search in the IPD space plus a page-body read per hit, and Jira enhanced search.
- **Help center:** Messages API `web_search_20250305` tool through the AI Gateway, restricted to `help.servicetitan.com` (`src/claude/kb-search.js`). No separate API key.

---

## Summary in one paragraph

IntegrationsBot is a single-process Node ESM Slack bot. Mentions and DMs go through one handler that handles the fast paths (empty, rate limit, accounting redirect, help), follow-ups, and the answer cache before running the pipeline: Intake, parallel Research over Confluence, Jira, Slack, and the help center with one optional refinement, the Resolver with a grounding check, a handoff-channel choice when another team is needed, and a customer Reply only when a customer was mentioned, all under a 60 s cap. The card's layout follows the kind of question, and its buttons open the full steps, the handoff draft, the sources, and the Wrong Answer form. Wrong Answer corrections and knowledge nominations need a moderator listed in `MODERATOR_USER_IDS`; help-center hits are added to `data/knowledge.md` without review.
