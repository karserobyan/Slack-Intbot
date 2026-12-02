# IntegrationsBot design history

One paragraph per design document that used to live in `docs/superpowers/`. The documents were removed on 2026-11-30 because the code now answers "does this exist" better than they did: most plans were never ticked off, and many described features that were later removed. What the bot does today is in `docs/functionality-overview.md`; this file is only the record of how it got there.

Every removed document can still be read from commit `68ceadc` (on `main`):

```bash
git show 68ceadc:docs/superpowers/<path>
```

Dates are the dates in the file names (the planned dates). Kept in `docs/superpowers/`: `plans/2026-10-02-no-channel-posts.md`, `plans/2026-11-24-intent-driven-card.md`, `specs/2026-11-24-intent-driven-card-design.md`, `specs/2026-05-19-query-understanding-redesign.md`, `specs/2026-07-09-answer-evidence-knowledge-quality-design.md`, and `specs/2026-04-23-kibana-audit-log-design.md` (the parked audit-log idea), and `plans/2026-12-01-deep-research.md` with `specs/2026-12-01-deep-research-design.md`.

---

## Features that still exist

### 2026-03-17 — Reliability fixes
`plans/2026-03-17-reliability-fixes.md`

A three-tier sweep of fixes to the first version of the bot: the accounting keyword redirect uses word boundaries (so "xero" no longer matches "zero"); the feedback modal survives bad `private_metadata`; the model call has an AbortController timeout (`CLAUDE_TIMEOUT_MS`, default 90 s) and the parser logs the raw reply under `LOG_LEVEL=debug`; the answer cache exposes `deleteCache`; the feedback store serialises writes, keeps an in-memory copy, and caps its size; button `value` fields are kept under Slack's 2,000-character limit; the mention and DM handlers ignore duplicate Socket Mode deliveries. All of this still lives in the current modules.

### 2026-03-18 — Conversation memory
`plans/2026-03-18-conversation-memory.md`

`src/slack/conversation.js` keeps per-thread message history (4 h TTL, 20-message cap, `{ role, content }` messages) so a follow-up in a thread sees what was said. The first mention in a thread produces the structured card and seeds the history; later messages in that thread are follow-ups and get no fresh card. The original separate chat prompt (`queryChat`) was retired with the 2026-05 pipeline; the store itself is unchanged.

### 2026-03-19/20 — Feedback moderation
`plans/2026-03-20-feedback-moderation.md`, `specs/2026-03-19-feedback-moderation-design.md`

Wrong Answer corrections are queued in `data/feedback-pending.json`, posted to a private review channel (`FEEDBACK_REVIEW_CHANNEL_ID`, with `FEEDBACK_CHANNEL` and `FEEDBACK_CHANNEL_ID` kept as legacy aliases) with Approve and Reject buttons, and only approved entries in `data/feedback.json` are given to the answer prompt. A pending entry carries id, timestamp, query, issue title, integration type, feedback type, correction, agent id and name, and the review message ts and channel. The 2026-07-06 hardening later added moderator authorisation (`MODERATOR_USER_IDS`, fail closed) and durable writes.

### 2026-04-07 — Thread continuation
`plans/2026-04-07-thread-continuation.md`, `specs/2026-04-07-thread-continuation-design.md`

The assistant turn stored in history is a readable summary of the structured answer (`summarizeResultForHistory`), not a JSON blob, so follow-ups can refer to earlier steps naturally. Follow-up replies were first rendered through `buildFollowUpBlocks`; today a follow-up answer uses `buildThreadReplyBlocks`, and `buildFollowUpBlocks` renders only the clarifying question.

### 2026-04-08 — Clarifying questions
`plans/2026-04-08-clarifying-questions.md`, `specs/2026-04-08-clarifying-questions-design.md`

Vague questions get one targeted clarifying question instead of a list of generic steps (`clarifying_question`, answered early and never cached). Since the 2026-05 pipeline the Interpreter emits it (`question_confidence: low`) and the Resolver is told not to; since 2026-11-30 the pipeline substitutes a generic question when the Interpreter gives none. The card clean-up in the same plan was overtaken by later card redesigns.

### 2026-04-16/17 — Near-term improvements
`plans/2026-04-17-near-term-improvements.md`, `specs/2026-04-16-near-term-improvements-design.md`

(1) A clarifying-question stub is never cached (it used to render as "undefined"). (2) Confidence, integration, and source counts are logged per answer. (3) The accounting keyword check runs before anything expensive. (4) `help` posts a help card (`buildHelpBlocks`). The original role-gated "full reference" companion card was left unused when role modes were removed, and its builder (`buildHelpDetailBlocks`) was deleted on 2026-11-30.

### 2026-04-20 — Sources and search
`plans/2026-04-20-sources-and-search.md`, `specs/2026-04-20-sources-and-search-design.md`

A Sources button opens a modal grouping the references the answer used (Slack, Atlassian, help center). Help-center lookup started as Google Custom Search (`GOOGLE_CSE_API_KEY`, `GOOGLE_CSE_ID`) and moved to the `web_search` tool restricted to help.servicetitan.com on 2026-05-26, which removed the separate Google dependency; the Google variables are dead. Since 2026-05 the Interpreter's plan decides the queries, and every plan is topped up to search all four sources. Today the button value holds at most 3 refs per type (see `docs/functionality-overview.md` §7).

### 2026-04-22 — Knowledge lifecycle
`plans/2026-04-22-knowledge-lifecycle.md`, `specs/2026-04-22-knowledge-lifecycle-design.md`

`data/knowledge.md` grows by itself: help-center hits are appended as `[kb, date] title — url — snippet` under the answer's integration heading (deduplicated by URL; the snippet is now always empty), and strong bot answers are nominated to the review channel for a moderator to approve into `[auto, date]` entries. The planned "answer straight from knowledge.md without searching" fast lookup (`queryWithKnowledge`) was never kept; the whole file is given to the Resolver prompt instead.

### 2026-04-29 — DM thread-per-session flow
`plans/2026-04-29-dm-interaction-flow.md`, `specs/2026-04-29-dm-interaction-flow-design.md`

Opening the bot's Home posts a standing welcome card once; each "New chat" press posts a session card, and the conversation happens in that card's thread, so the DM stays a stack of session cards. This replaced the flat DM handler and the parked routing-buttons module, which was deleted.

### 2026-05-06 — Live search progress
`plans/2026-05-06-live-search-progress.md`, `specs/2026-05-06-live-search-progress-design.md`

The placeholder message is edited in place (at most once a second) to show which sources are being searched and how many results came back. It was first built on SDK stream events; it is now fed by the pipeline's `onProgress` callbacks.

### 2026-05-19 — Pipeline redesign (plan)
`plans/2026-05-19-query-understanding-redesign.md` (the spec of the same name is kept)

Replaced the single MCP-driven model call with a fixed pipeline: Interpreter (cleans the question, extracts entities, plans per-source searches, may ask one clarifying question) → parallel Search Executor (Confluence, Jira, Slack Web API, help center; no MCP) → Evaluator (one refinement round at most) → answer stage, under a 60 s AbortController cap, with a two-key cache (raw and cleaned question). It was rolled out behind `NEW_PIPELINE` (default off, then on), and the flag was deleted on 2026-09-28 together with `query.js`, `queryChat`, and the CSA/Specialist prompts. The answer stage later split into Resolver and a conditional Reply.

### 2026-07-06 — Production hardening, phase 1
`plans/2026-07-06-production-hardening-phase-1.md`, `specs/2026-07-06-production-hardening-phase-1-design.md`, `execution-log/2026-07-06-production-hardening.md`

Tests went from 525 to 617. Approve and Reject require a Slack user in `MODERATOR_USER_IDS` and fail closed; feedback and nomination writes report failure instead of pretending success; every model-supplied string rendered into Slack goes through `escapeMrkdwn`, and only HTTPS links on allowlisted hosts are linked; source sensitivity is decided in code (`src/slack/source-policy.js`), not by the model; the mention handler catches errors at the event boundary; auto-answer's Slack setup (`message.channels`, `channels:read`, `channels:history`, bot membership) is documented and checked once at startup.

### 2026-07-09 to 07-20 — Answer-evidence quality shadow layer
`plans/2026-07-09-answer-evidence-quality-shadow-mode.md`, `plans/2026-07-14-privacy-safe-step-coverage-instrumentation.md`, `plans/2026-07-15-shadow-claim-level-nomination-policy.md`, `execution-log/2026-07-09-answer-evidence-knowledge-quality.md` (the design spec is kept)

PR 1 (#34), PR 1.1 (#35), and PR 2 of the quality layer. A metadata-only, fail-open recorder in `src/quality/*` maps each delivered answer to an evidence contract (source scoring, privacy-clamped, hostnames and reason codes allowlisted, integration type hashed) and writes bounded JSONL (`data/quality-shadow.jsonl`, 2000 records / 14 days / 5 MB) plus an audit log. PR 1.1 added count-only step coverage derived from the stored evidence; PR 2 added an in-memory claim-level nomination policy whose only stored output is a count summary (`duplicateCheck: deferred`). Nothing changes what users see, and all of it is off unless `QUALITY_LAYER_ENABLED=true`. A controlled validation (10 synthetic cases) found that the policy would have judged 14 of 22 candidate claims eligible before the duplicate check, against 7 whole-answer nominations under the live rule. Tests went from 617 to 1042. PR 3 to 6 of the design (claim-level review cards, unified review store, safe knowledge writes, answer UX redesign) were never started.

### 2026-12-01 — Deep research
`plans/2026-12-01-deep-research.md`, `specs/2026-12-01-deep-research-design.md` (both kept)

The owner said the bot "does not check all the nuances" (the example: American Home Shield can be connected to ServiceTitan through Dispatch.me), asked for "the best quality answer, where everything is considered" and later "I need perfect answers, with all the caveats, and all the nooks and crannies checked", and wanted newer information to lead and old information flagged. Built on branch `feature/deep-research` (not merged to `main`). The Resolver now reads content, not titles: Slack thread replies, help-center article text, Jira descriptions, with 10 Slack results, 8 each from Confluence, Jira and the help center, 8 past cases shown, and for the open web up to 3 searches and 10 results, inside a 150,000-character budget. Intake writes alias queries and names the third parties. Two sources were added: the open web (the gateway `web_search` tool with no domain lock, a sanitised query, `WEB_SEARCH_ENABLED=false` to turn it off) and past support cases (Snowflake SQL API, scrubbed text, no link, dark until `CASES_ENABLED` and the four `SNOWFLAKE_*` settings are set). Every reference carries a date read from its source, results are sorted newer first, and the card warns when the newest source the answer cites is over a year old. Each source ends as ok, empty, failed or skipped: a failed source shows a could-not-check line, the Sources popup gains a "What was checked" section, and confidence is capped at medium for old evidence, a failed source, or web-only or cases-only evidence. Round 2 now merges into round 1 and starts only under 25 s; a Resolver retry only under 40 s. On 2026-12-02 every model call also got a reasoning-effort setting (`INTBOT_EFFORT`, default `low`) and larger `max_tokens`, because adaptive-thinking tokens count against the limit and large prompts could cut answers off. Still open: the gateway owner's and the data owner's approval for open-web search and for sending case text to the gateway, the first check against a real Snowflake, and the merge. Behaviour: `docs/functionality-overview.md` §5 to §7 and §16.

---

## Removed designs

These described features that no longer exist in the code. One line each.

| Document | What it was | What happened |
|---|---|---|
| `plans/2026-03-18-bot-side-search.md` | Bot-side Slack and Confluence keyword search in `src/search/*` | Replaced within days by MCP; `src/search/` deleted 2026-04-02 |
| `plans/2026-03-20-mcp-integration.md`, `specs/2026-03-19-mcp-integration-design.md` | Search through Anthropic MCP servers (Atlassian, Slack) | Replaced by Atlassian REST and Slack Web API `search.messages` |
| `plans/2026-03-20-role-based-responses.md`, `specs/2026-03-19-role-based-responses-design.md` | CSA vs Specialist answers from the Slack profile title | Removed 2026-09-28; one audience now |
| `plans/2026-04-01-channel-recommendation.md`, `specs/2026-04-01-channel-recommendation-design.md` | CSA-only `channel_recommendation` field | Retired field; replaced by the live channel chooser (2026-10-02) |
| `plans/2026-04-10-guided-diagnostic-questions.md`, `specs/2026-04-10-guided-diagnostic-questions-design.md` | Yes/no diagnostic loop through a chat prompt | Removed with the 2026-05 pipeline |
| `plans/2026-04-15-findings-summary.md`, `specs/2026-04-15-findings-summary-design.md` | "Bottom line" `findings_summary` field; drop the customer email | Retired field; customer text returned later as the optional Reply stage |
| `plans/2026-04-22-response-redesign.md`, `specs/2026-04-22-response-redesign-design.md` | BLUF card with a routing banner and role-tailored talk track | Superseded by later card designs; only the step colour dots survive |
| `plans/2026-04-23-kibana-audit-log.md` | Routing buttons, audit modal, Elasticsearch MCP timeline | Code removed 2026-05-19; parked (the spec is kept as the parked-idea record) |
| `plans/2026-04-27-codebase-polish.md` | One-off refactor sweep | Done |
| `plans/2026-04-28-response-ux-redesign.md`, `specs/2026-04-28-response-ux-redesign.md` | Compact info line; diagnosis moved into the Sources modal | Info line gone; the Sources modal still shows the diagnosis as "Root Cause" |
| `plans/2026-05-05-response-experience.md`, `specs/2026-05-05-response-experience-design.md` | Diagnosis line and source chips, channel-post modal, chat resolution card | Never live; its leftovers (`buildChatResolutionBlocks`, `modal.js`, `copy_channel_post`) were deleted on 2026-11-30 |
