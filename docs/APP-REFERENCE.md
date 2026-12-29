# IntegrationsBot — App Reference

_Written 2026-11-30, after the tidy-up (branch `chore/tidy-up`). Updated 2026-12-01 and 2026-12-02 (the reasoning budget) for the deep-research work, merged to `main` on 2026-12-02 (PR #67): the new-module rows, the rows for the search, pipeline, card and Sources popup code, and the environment, external-service and how-to tables describe it._

The "everything that exists" map: every feature, every tracked file, every environment variable, every data file and every outside service, with where it lives in the code. It is an index, not the behaviour reference: for exact behaviour (texts, caps, ordering) follow the links into [docs/functionality-overview.md](functionality-overview.md) ("overview §N" below). Setup and the full environment table with descriptions are in the [README](../README.md). The tidy-up itself, and the decisions still open, are in [docs/TIDY-UP-NOTES.md](TIDY-UP-NOTES.md).

The `(:N)` test-heading lines were recounted on 2026-12-01. The `file:line` source references in rows written on 2026-11-30 were not, except the ones rechecked on 2026-12-02 (the pipeline stage table in §2.2, the environment table in §5, and the `pipeline.js` references in rows 3.7 and 3.11 and in the §9 limits table), so in the files the deep-research work changed (`pipeline.js`, `blocks.js`, `search-executor.js`, `mention.js` and others) the rest have drifted; find the function by name. Rows added on 2026-12-01 name functions and test headings instead. Anything not read directly from the code is marked _(inferred)_.

---

## 1. Overview

- **What it is.** An internal Slack bot for ServiceTitan integrations support. Someone `@IntegrationsBot`s it in a channel or sends it a DM; it searches Confluence (IPD space), Jira, public Slack history, the ServiceTitan help center, the open web and (when configured) past support cases, then posts one answer card in the same thread: what is going on, the steps, and, when another team should take it, which channel and a draft to paste there. Accounting questions are redirected by keyword.
- **Who uses it.** Support people who own a case (any role; the prompts no longer address CSA or Specialist roles). Moderators listed in `MODERATOR_USER_IDS` approve Wrong Answer corrections and knowledge nominations in a review channel. The owner also runs a personal auto-answer watcher (§3.13).
- **Where it runs.** One Node.js process (Node 20.3+, `package.json` `engines`), started with `npm start` from the repository root. Today it runs locally in Socket Mode (stated by the owner; the repository has no deploy configuration). State that must survive a restart is in `data/` (§6); everything else is in memory.
- **What it is built on.** `@slack/bolt` 4 (installed 4.7.3), `@anthropic-ai/sdk` 0.39 pointed at the ServiceTitan AI Gateway, `dotenv`. No database, no web framework, no test framework.

---

## 2. Request flow, end to end

### 2.1 From Slack event to pipeline (`src/handlers/mention.js` `handleQuery`, :166)

| Step | What happens | Where |
|---|---|---|
| Entry | `app_mention` in a channel (DM channels skipped, 60 s duplicate-event guard), or a DM message (`app.message`, `isDm: true`) | mention.js:357-391, dm.js:63 |
| 1 | Strip `<@U…>` mentions. Empty → greeting (channels) or silence (DMs) | mention.js:162-173 |
| 2 | Per-user rate limit (5 per 60 s by default). Applies to everything below, `help` included | mention.js:176-184, rate-limiter.js:7-8 |
| 3 | Accounting keyword → redirect card, no model call | mention.js:187-195, accounting-filter.js |
| 4 | Exactly `help` → help card | mention.js:198-206 |
| 5 | Thread already has history → follow-up: "Replying…" placeholder, pipeline with `allowClarify: false`, short chat reply | mention.js:209-260 |
| 6 | Answer cache hit → card at once (new card id), history seeded | mention.js:263-283 |
| 7 | "⚙️ Looking into this…" placeholder, edited at most once a second with search progress | mention.js:286-302, 133-158 |
| 8 | `runPipeline` (below) | mention.js:306 |
| 9 | Clarifying question, or the card, replaces the placeholder; history seeded | mention.js:52-106 |
| 10 | Cache write (only if the run took ≥ `CACHE_MIN_MS` and no source failed: `isCacheable`), quality shadow record (no-op unless enabled), knowledge nomination (if eligible) | mention.js:337-354 |

A pipeline error or the 60 s cap turns the placeholder into the error card (mention.js:310-321). Details: overview §2, §3, §4, §13.

### 2.2 The pipeline (`src/claude/pipeline.js` `runPipeline`)

One `AbortController` covers the whole run with a fixed **60 s cap** (`HARD_CAP_MS` in pipeline.js). Each stage also has its own timer; whichever fires first wins, so no stage can run past 60 s in total.

| # | Stage | Code | Model alias | Own timeout | On failure |
|---|---|---|---|---|---|
| 1 | Intake | `runInterpreter` interpreter.js:66 | `chat-model-fast` | 15 s per attempt, 2 attempts (interpreter.js:6, 66-80) | Falls back to a low-confidence result with its own clarifying text ("I had trouble understanding the question…", interpreter.js:22), which users see on a first message instead of the generic question |
| 2 | Research round 1 | `executeSearchPlanDetailed` (search-executor.js) | — (help center and open web use `chat-model-fast`) | Slack 8 s search plus 4 s per thread read; Confluence 15 s incl. page-body reads; Jira 8 s; help center 15 s plus 4 s per article read; open web 20 s; past cases 6 s | A failed source returns nothing and is recorded as `failed`; the run continues |
| 3 | Evaluator | `runEvaluator` evaluator.js (reads the `condensedView`: title, date, first 400 characters per item) | `chat-model-fast` | 15 s | Treated as "sufficient" |
| 4 | Research round 2, then the research budget | `executeSearchPlanDetailed` (refined plan, web off), `mergeSearchResults`, `applyResearchBudget` | as round 1 | as round 1 | Runs only if under 25 s have elapsed after the Evaluator; merged into round 1 by URL, not replacing it |
| 5 | Handoff channel list | `listPostableChannels` handoff-channels.js:119 | — | none of its own, only the cap _(read from the code: `fetch` gets only the pipeline signal)_ | Empty list |
| 6 | Resolver | `runResolver` answerer.js | `INTBOT_MODEL` or `chat-model` | `CLAUDE_TIMEOUT_MS`, default 90 s (answerer.js:9), so in practice the 60 s cap | Retried once on a transient error, only if under 40 s have elapsed |
| 7 | Capped fallback, dates, coverage, grounding, caps | `applyCappedFallback`, `attachCitedDates`, `assessFreshness`, `describeCoverage`, `applyGrounding`, `applyEvidenceCaps` | — | — | — |
| 8 | Handoff choice | `settleInvolvement` → `completeHandoffChoice` handoff-chooser.js:16 | `chat-model-fast` | 15 s (handoff-chooser.js:5) | No channel, no suggestions |
| 9 | Reply (only when a customer was mentioned) | `runReply` answerer.js (no `[WEB RESULTS]` or `[PAST CASES]` block in its input, but it sees the Resolver's diagnosis and steps); the draft guard `mentionsExternalEvidence` (external-claims.js) in pipeline.js | `INTBOT_MODEL` or `chat-model` | `CLAUDE_TIMEOUT_MS` | Answer returned without the customer draft; a draft that mentions past cases, "ServiceTitan has not verified" or a web source's host is dropped |
| 10 | Finish | `mergeFoundRefs`, `appendKbArticle` for the top 5 help-center refs | — | — | KB auto-save failure is only logged |

The channel list (stage 5) is fetched before the Resolver on every run, whether or not a handoff turns out to be needed (the `listPostableChannels` call in `runPipeline`). Stage details: overview §5, §6 (which also holds the time gates and the confidence caps).


**Investigator (`INTBOT_INVESTIGATOR`, off by default).** When on, stages 3 and 4's refinement are replaced by `runInvestigator` (`src/claude/investigator.js`, prompt in `src/claude/prompts/investigator.js`). It runs on the answer alias with the Evaluator's judging rules plus five read-only search tools (`search_slack`, `search_confluence`, `search_jira`, `search_help_center`, and `search_past_cases` only when past cases are on). There is no open-web tool: the web is searched once, in round 1. Limits: 4 model turns (15 s each), 6 searches in all, 3 per turn, a repeated query is refused, a query is cut to 200 characters, and a help-center query goes through `sanitizeWebQuery` with the tenant name removed. Nothing starts after 36 s into the question (`INVESTIGATOR_DEADLINE_MS`). Every search runs through `executeSearchPlanDetailed`, so refs, dates, caps and source statuses are the same as round 1; `foldRound` merges them like round 2. A search that found something makes its source ok; an empty or failed extra search never changes a source round 1 checked. A model error ends the loop quietly and the Resolver answers from round 1. With the flag on the Resolver prompt gets `WALKTHROUGH_ADDENDUM` and the answer carries `_style: 'walkthrough'`, which `buildCompactBody` renders as a *Walkthrough* section of up to 6 steps with up to 3 sentences of detail each. `scripts/compare-investigator.js` runs questions through both paths against the live gateway and prints the two cards; it points team knowledge, feedback and the knowledge writer at a temp folder.

### 2.3 Card, buttons and modals

The card is built by `buildResponseBlocks` (blocks.js:232); its layout comes from Intake's intent (`layoutFor`, answer-layout.js). Buttons are handled in `src/index.js`:

| Button / view | `action_id` / `callback_id` | Handler | Opens / does |
|---|---|---|---|
| 📋 Full steps | `view_full_steps_modal` | index.js:97 | `cardModalView('steps')` from the card store |
| 📝 Draft | `view_draft_modal` | index.js:110 | `cardModalView('draft')` from the card store |
| 🔍 Sources | `view_sources_modal` | index.js:82 | `sourcesModalView` (card-modals.js): `buildSourcesModal` from the stored card (every ref, plus the coverage rows), else from the button value |
| 👎 Wrong Answer | `wrong_answer_modal` | index.js:56 | `buildFeedbackModal` |
| (modal submit) | `feedback_submission` | index.js:123 | `handleFeedbackSubmission` |
| Approve / Reject feedback | `approve_feedback`, `reject_feedback` | index.js:129, 149 | `handleFeedbackReviewAction` (moderators only) |
| Approve / Reject nomination | `approve_nomination`, `reject_nomination` | index.js:169, 189 | `handleNominationReviewAction` (moderators only) |
| 💬 New chat (DMs) | `new_chat` | dm.js:28 | Posts a fresh session card |
| 💬 Ask an integration question (session card) | `start_chat_thread` | dm.js:43 | Posts the opening prompt in the card's thread |

Card layouts, button rules and value caps: overview §7.

---

## 3. Feature index

Tests are named by their `🔹` heading in `test.js` (with the heading's line).

| # | Feature | What it does | Code | Env vars | Data files | Tests |
|---|---|---|---|---|---|---|
| 3.1 | Answer card layouts | Guide (how-to, setup: answer first, "Start here" only when the answer names that article), Answer (policy, troubleshooting), full layout (unclear / no intent); the compact Answer shows the first three diagnosis sentences plus the first later sentence that links a source (4 or fewer are shown whole); one-word Confluence and help-center titles are not link targets; header, steps, channel line, `Sources:` fallback line, and the freshness and could-not-check lines under the answer | blocks.js:232-387, answer-layout.js | — | — | Legacy answer card (:463), Intent-driven card (:873), Answer layout helpers (:5800), Block Kit clamping (:2837), Edge Cases (:1172) |
| 3.2 | Sources button and modal | The button value (< 2,000 chars) is the fallback. The popup reads every ref and the coverage rows from the card store: up to 10 rows per group (12 Atlassian) for Slack, Atlassian, Knowledge Base, Open web and Past cases, each with a short date, then "What was checked". Web links only for public https pages; case rows are plain text | blocks.js (`buildSourcesModal`, `_buildSourcesButtonValue`, `sourcesButton`), card-modals.js (`sourcesModalView`), mrkdwn.js (`webLink`), index.js:82 | — | — | Sources Modal (:1512), Sources Button (:1575), deep research: card (:9662) |
| 3.3 | Full steps and Draft | Modals rebuilt from the in-memory card store; "Answer expired" after `CARD_TTL_MS` or a restart | card-store.js, card-modals.js, blocks.js:765-810; index.js:97, 110 | `CARD_TTL_MS` | — | Card modals (:5973), Card store (:6106), Step number escaping (:6174), Card buttons after a fast answer (:5571) |
| 3.4 | Wrong Answer feedback | Modal → pending record → review card → Approve moves it into the corrections pool the Resolver reads | blocks.js:574-630, feedback-submission.js, feedback.js, review-actions.js:22 | `FEEDBACK_REVIEW_CHANNEL_ID` (+ 2 legacy aliases), `MODERATOR_USER_IDS` | `feedback-pending.json`, `feedback.json` | Feedback Module (:1232), Feedback Moderation (:1288), Moderation authorization (:1826) |
| 3.5 | Moderation | Only listed Slack users may Approve/Reject; unset list refuses everyone | moderation.js, review-actions.js | `MODERATOR_USER_IDS` | — | Moderation authorization (:1826) |
| 3.6 | Knowledge nominations | Slow, well-sourced, no-handoff first answers are proposed to the review channel, except that nominations are skipped for web or case evidence (`sources_used` with `web` or `cases`, or text matching `mentionsExternalEvidence`); Approve writes an `[auto]` entry | mention.js:114-159, external-claims.js, nominations.js, knowledge-writer.js:188 | `KNOWLEDGE_MIN_MS`, `FEEDBACK_REVIEW_CHANNEL_ID`, `MODERATOR_USER_IDS` | `nominations-pending.json`, `knowledge.md` | Nominations (:1706), Moderation authorization (:1826) |
| 3.7 | Knowledge base file | `knowledge.md` read whole into every Resolver prompt and the grounding word set; the top 5 help-center hits of each answer auto-appended as `[kb]` (unreviewed); web and case results never | knowledge.js, knowledge-writer.js, pipeline.js:284 and 365-372 (`KB_AUTO_SAVE_MAX`, line 20), answerer.js:42, grounding.js:62-65 | — | `knowledge.md` | Knowledge Writer (:1642), pipeline (:3021) |
| 3.8 | Grounding check | Replaces an unsupported or hedging diagnosis with "Root cause unclear"; drops unsupported steps. Open-web and past-case results count as evidence; words about searching ("searched", "found", "nothing", the source names) are neutral | grounding.js | — | reads `knowledge.md` (through the pipeline) | pipeline (:3021) |
| 3.9 | Handoff channel suggestion | When another team is needed, one fast-model call picks a channel or up to 3 suggestions from `conversations.list` | handoff-channels.js, handoff-chooser.js, blocks.js:209-230 | `SLACK_USER_TOKEN` (or `SLACK_BOT_TOKEN`) | — | handoff channels (:2889) |
| 3.10 | Thread follow-ups | Later messages in a thread with history get a short chat reply (`buildThreadReplyBlocks`, with the same code-owned lines as a card under it: Searched on a no-match reply, freshness, could-not-check), never a clarifying question | mention.js:209-260, conversation.js, blocks.js:186 | `CONVERSATION_TTL_MS` | — | Conversation History (:1238), quality shadow recorder (:5026, thread follow-up case) |
| 3.11 | Clarifying question | Low-confidence first message gets one question (generic one if Intake gave none or a non-string; Intake's own fallback text if Intake failed) | pipeline.js:27 and 225-231, blocks.js:724 (`buildFollowUpBlocks`) | — | — | pipeline (:3021), buildFollowUpBlocks — label param (:2065), Slack mrkdwn safety (:434) |
| 3.12 | DM welcome, session card, New chat | Welcome card on `app_home_opened` (once per user per process), session card on New chat, prompt in the card thread | dm.js, blocks.js:453-496 | — | — | Welcome Card & Session Card (:1120) (builders only; no handler test) |
| 3.13 | Auto-answer watcher (owner's personal feature) | Reads top-level posts in a source channel (skips posts under 8 characters; no rate limit, no cache), posts a compact draft into a target channel, and seeds thread history for both the source post and the draft, so a later @mention in either thread gets a chat reply instead of a card (auto-answer.js:7, 34, 106-111). It runs the pipeline with `allowWeb: false, allowCases: false` | auto-answer.js, blocks.js:812 | `AUTO_ANSWER_ENABLED`, `AUTO_ANSWER_SOURCE_CHANNEL`, `AUTO_ANSWER_TARGET_CHANNEL` | writes `knowledge.md` through the pipeline | auto-answer (:3301) |
| 3.14 | Help card | `@bot help` posts one help card | mention.js:198, blocks.js:649 | — | — | Help Blocks (:1500) |
| 3.15 | Accounting redirect | Keyword match posts a redirect to `#ask-partner-enabled-accounting-integrations` | accounting-filter.js, mention.js:187, blocks.js:498 | — | — | Accounting Filter (:192), Legacy answer card (:463) |
| 3.16 | Answer cache | 50 entries, FIFO, 1 h TTL, only answers that took ≥ 30 s and had no failed source (`isCacheable`); two keys (raw and cleaned question) | cache.js, mention.js:263, 337-340 | `CACHE_TTL_MS`, `CACHE_MIN_MS` | — | Cache (:1139), cache two-key (:2793), transient cache fields (:2810) |
| 3.17 | Search progress placeholder | Rows for help center, Confluence, Jira (plus Open web and Past cases once those start) and a status line, edited in place | blocks.js:522-547, 872-936, mention.js:133-158 | — | — | buildProgressBlocks (:2129) |
| 3.18 | Slack mrkdwn safety | Model text escaped; links only to allow-listed `https` hosts | mrkdwn.js | — | — | Slack mrkdwn safety (:434) |
| 3.19 | Quality shadow layer | Off by default. When on, writes a metadata-only evidence record per first answer; nothing reads it | quality/*, mention.js:346 | the six `QUALITY_*` | `quality-shadow.jsonl`, `quality-audit.jsonl` | quality config/privacy (:3543) through quality shadow recorder (:5026), Source sensitivity policy (:447) |
| 3.20 | CLI simulator | Real pipeline in a terminal, `/wrong`, `/feedback`; uses the real `data/` | cli.js | `ANTHROPIC_API_KEY` and everything the pipeline reads | writes `feedback-pending.json`, `knowledge.md`; reads `feedback.json` | none |
| 3.21 | Fixture runners | Live prompt checks: 16 Intake, 6 evaluator, 8 Resolver fixtures | scripts/run-*-fixtures.js, test/fixtures/*.json | `ANTHROPIC_API_KEY`, `INTBOT_*` | — | none (they are the check) |
| 3.22 | Smoke scripts and log watcher | One live help-center search; Atlassian token check; live `[pipeline]` summary | scripts/smoke-*.js, scripts/watch-pipeline.js | `ANTHROPIC_API_KEY`, `ATLASSIAN_*`, `WATCH_WINDOW` | — | none |
| 3.23 | Deeper reads and alias queries | Slack 10 results plus thread replies (top 4, oldest 10 replies, `channels:history`), Confluence 8 with bodies, help center 8 with the text of the top 4 articles, Jira 8 with descriptions for the top 3; Intake's `alt_query` and `entities.third_parties`; per-source caps merged by URL; the 150,000-character research budget | search-client.js, atlassian-search.js, kb-search.js, research.js, search-executor.js, prompts/interpreter.js | `SLACK_USER_TOKEN` | — | deep research: slack (:6481), deep research: confluence and jira (:6758), deep research: help center (:7073), deep research: merge and budget (:6298), deep research: interpreter contract (:8587), deep research: evaluator (:8712), deep research: hardening (:10192) |
| 3.24 | Open-web search | The gateway `web_search` tool with no domain lock, at most 3 searches, 20 s; the query is sanitised; refs come only from structured results (https); third-party text, its `[WEB RESULTS]` block never sent to Reply; off for the auto-answer watcher; `WEB_SEARCH_ENABLED=false` turns it off | web-search.js, search-executor.js, answerer.js, scrub.js | `WEB_SEARCH_ENABLED`, `ANTHROPIC_API_KEY` | — | deep research: open web (:7374), deep research: executor and coverage (:8081), deep research: resolver and reply (:8920) |
| 3.25 | Past support cases | Snowflake `DSV_WAREHOUSE.POST_SALES.VW_SUPPORT_CASES` through the SQL API, bound parameters, a fixed column list, text scrubbed, no link, `sensitive`; off unless configured; its `[PAST CASES]` block and `case_refs` are never sent to Reply, and case refs never reach the knowledge file's auto-save, the quality layer or the auto-answer watcher (the Resolver's paraphrase in its diagnosis and steps is not blocked: overview §6, step 11) | cases-search.js, scrub.js, search-executor.js | `CASES_ENABLED`, `SNOWFLAKE_ACCOUNT_URL`, `SNOWFLAKE_TOKEN`, `SNOWFLAKE_WAREHOUSE`, `SNOWFLAKE_ROLE` | — | deep research: past cases (:7666), deep research: shared scrub (:8057), deep research: executor and coverage (:8081), deep research: hardening (:10192) |
| 3.26 | Freshness | Every ref carries a date read from the source's own field; results sorted fresh, then aging or undated, then old, inside each source; a card line when the newest cited source is over 365 days old | freshness.js, research.js, pipeline.js (`attachCitedDates`), blocks.js (`noticeBlocks`) | — | — | deep research: freshness core (:6212), deep research: merge and budget (:6298), deep research: pipeline assembly (:9062), deep research: card (:9662) |
| 3.27 | Coverage and confidence caps | A status per source (ok, empty, failed, skipped); a could-not-check line, a "Searched:" line on the no-match card, a "What was checked" section in the Sources popup; `high` is lowered to `medium` for old evidence, a failed source, or web-only or cases-only evidence; answers with a failed source are not cached | coverage.js, search-executor.js, pipeline.js, blocks.js, mention.js (`isCacheable`) | — | — | deep research: executor and coverage (:8081), deep research: pipeline assembly (:9062), deep research: card (:9662) |

---

## 4. File map

Every tracked file (`git ls-files`). "Exports" lists the exported names; names marked _(test)_ are exported only so `test.js` can use them.

### 4.1 Root

| File | Purpose |
|---|---|
| `package.json` | `private`, ESM (`"type": "module"`), Node ≥ 20.3.0; scripts `start`, `dev` (`node --watch`), `cli`, `test`; deps `@anthropic-ai/sdk`, `@slack/bolt`, `dotenv` |
| `package-lock.json` | Locked dependency tree (matches the installed `node_modules`: Bolt 4.7.3) |
| `.env.example` | Every variable with comments; copy to `.env`. `test.js` asserts it keeps `AUTO_ANSWER_ENABLED=false` |
| `.gitignore` | Ignores `node_modules/`, `.env`, `.env.*` (but not `.env.example`), `data/`, `.worktrees/`, `.superpowers/`, `*.log`, `.DS_Store`, `*.local`, `.claude/`, `.remember/` |
| `README.md` | Onboarding: intro, Quick Start, Slack app setup, environment table, tests, CLI, scripts, hosting, layout |
| `CLAUDE.md` | Instructions for Claude Code sessions (branch workflow, `node test.js`, style, key files) |
| `cli.js` | Terminal simulator (`npm run cli`): readline loop, accounting check, in-memory cache, `runPipeline`, coloured output, `/wrong` (saves pending feedback), `/feedback` (lists approved), `quit`/`exit`. No exports |
| `test.js` | The whole unit suite: plain `assert`, mocked `fetch`, no network; 77 `🔹` sections; exit code 1 on any failure. 3268 asserts at this commit |

### 4.2 `src/` entry point and handlers

| File | Purpose | Exports |
|---|---|---|
| `src/index.js` | Startup: dotenv, required-env check (exits on missing `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `ANTHROPIC_API_KEY`, :24-30), Bolt app (Socket Mode iff `SLACK_APP_TOKEN`, :33), registers the three handlers, all button/modal handlers (§2.3), 15-minute prune of cache and thread history (:209), a `/health` block that never registers (:219-231), startup logs and the stuck-review-card retry (:234-275), SIGTERM/SIGINT wait 10 s then exit (:278-285) | none |
| `src/handlers/mention.js` | `handleQuery`, the shared mention/DM flow (§2.1), the knowledge-nomination check (`nominationFor`: Slack or Atlassian refs, steps, no other team, and nominations skipped for web or case evidence: `sources_used` with `web` or `cases`, or diagnosis or step text matching `mentionsExternalEvidence`), and the `app_mention` registration | `stripTransient`, `isCacheable`, `withRequestContext`, `nominationFor`, `handleQuery`, `registerMentionHandler` |
| `src/claude/external-claims.js` | The external-evidence patterns ("past case", a case number of 6+ digits, "based on past support cases", "ServiceTitan has not verified", the host of a non-ServiceTitan web ref) used by the customer-draft guard and the nomination check | `mentionsExternalEvidence` |
| `src/handlers/dm.js` | DM entry: `app_home_opened` welcome card, `new_chat`, `start_chat_thread`, DM messages → `handleQuery` with `isDm: true` | `registerDmHandler` |
| `src/handlers/auto-answer.js` | Owner's personal channel watcher (§3.13); registered only when enabled and both channels set; startup membership check | `shouldSkipMessage`, `handleAutoAnswer`, `verifyChannelAccess`, `registerAutoAnswerHandler` |

### 4.3 `src/claude/` — pipeline, model calls, search

| File | Purpose | Exports |
|---|---|---|
| `src/claude/pipeline.js` | Orchestrates the stages (§2.2), 60 s cap (`HARD_CAP_MS`), round 2 only under 25 s and a Resolver retry only under 40 s, generic clarifying question, capped follow-up fallback, merge of round 2 into round 1 with per-round status (`mergeRoundStatus`), cited-ref dates (`attachCitedDates`), `_freshness` and `_coverage`, grounding and confidence caps, the customer-draft guard (`mentionsExternalEvidence` from external-claims.js), `_freshness` reset to ok when grounding discards the answer, non-object entries dropped from the cited ref lists, ref merge, `[kb]` auto-save of the top 5 help-center refs. `allowWeb` and `allowCases` switch the optional sources off per call | `runPipeline`, `mergeFoundRefs`, `attachCitedDates`, `mergeRoundStatus` |
| `src/claude/interpreter.js` | Intake call (fast alias, max_tokens 2048, 15 s, 2 attempts, fallback result with `third_parties: []`) | `runInterpreter` |
| `src/claude/investigator.js` | Flagged replacement for the Evaluator and round 2: a bounded tool-use loop over the five internal search sources (see the note under §2.2) | `runInvestigator`, `investigatorEnabled`, `investigatorTools`, `INVESTIGATOR_MAX_TURNS`, `INVESTIGATOR_MAX_SEARCHES` |
| `src/claude/evaluator.js` | "Does round 1 answer the whole question?" call (fast alias, max_tokens 2048, 15 s). Reads a condensed view (status per source; per item the title, date and first 400 characters; skipped sources left out) and today's date; may refine at most 3 of Slack, Confluence, Jira, help center, cases (never web); any error → sufficient | `runEvaluator`, `condensedView` |
| `src/claude/answerer.js` | Resolver and Reply calls (`answerModel()`, `CLAUDE_TIMEOUT_MS`, max_tokens 6144, `...reasoningOptions()`; a reply cut at `max_tokens` is logged as `output truncated at max_tokens (output_tokens=N)` and fails like a parse failure); appends `Today: <date>`, `[TEAM KNOWLEDGE]`, the research blocks (`[WEB RESULTS]` and `[PAST CASES]` with their untrusted/internal notes), `[SEARCH STATUS]` and past corrections to the Resolver input; Reply gets no web or case block (`includeWeb` and `includeCases` are false in `appendResearchBlocks`) and, through `resolverForReply`, no `web_refs`, `case_refs` or `_` fields | `runResolver`, `runReply` |
| `src/claude/handoff-chooser.js` | Raw fast-alias call used to choose the handoff channel (15 s, max_tokens 512) | `completeHandoffChoice` |
| `src/claude/search-executor.js` | Adds any missing one of Confluence, Jira, Slack and the help center to the plan (never `web` or `cases`) and runs the sources in parallel with progress events. Searches a differing `alt_query` too (slack, confluence, jira, cases; shallow) and merges by URL. Returns a result and a status (`ok`, `empty`, `failed`, `skipped`) per source; a switched-off web or cases source is never called | `ensureSourceCoverage`, `executeSearchPlanDetailed`, `executeSearchPlan`, `_setSourceFuncForTest` _(test)_ |
| `src/claude/atlassian-search.js` | Confluence (IPD space, 8 results, page bodies up to 16,000 chars, `lastModified` or version date, 15 s) and Jira (`rest/api/3/search/jql`, 8 results, `updated` date, description of the top 3 up to 1,200 chars, 8 s); both sorted by age band; Basic auth; `ATATT…` tokens go through `api.atlassian.com` with the cloud id | `searchConfluence`, `searchJira`, `adfToText`, `isScopedAtlassianToken`, `atlassianResourceUrl`, `clearAtlassianCloudId` _(test)_ |
| `src/claude/kb-search.js` | Help-center search: `web_search_20250305` through the gateway, `help.servicetitan.com` only, 8 results, max_tokens 2048, 15 s; site-root hits dropped; sorted by `page_age` band; the text of the top 4 articles read from their `.md` form (`help.servicetitan.com` over https only, 4 s each, up to 6,000 chars, `updated:` front-matter date); refs carry no snippet; a reply with no result list or an error object in its place reports `failed`, an empty list is `empty` | `searchKnowledgeBase` |
| `src/claude/anthropic-config.js` | Gateway origin and model aliases; `INTBOT_GATEWAY_URL` / `INTBOT_MODEL` overrides; the reasoning options every model call spreads into its request (`thinking: { type: 'adaptive' }` and `output_config: { effort }`, effort from `INTBOT_EFFORT`, default `low`; `off` omits both fields; use it if the gateway or a model override rejects them; overview §6, Reasoning budget); SDK options with `maxRetries: 0` | `HAIKU_MODEL` (= `integrationsbot-internal/chat-model-fast`), `SONNET_MODEL` (= `integrationsbot-internal/chat-model`), `messagesUrl`, `answerModel`, `EFFORT_VALUES`, `reasoningOptions`, `anthropicClientOptions` |
| `src/claude/answer-schema.js` | The answer field contract shared by pipeline, answerer, prompts, quality layer and tests (`web_refs` and `case_refs` are optional Resolver fields) | `CONFIDENCE_VALUES`, `STEP_TAGS`, `INVOLVEMENT_WHO`, `RESOLVER_FIELDS`, `OPTIONAL_RESOLVER_FIELDS`, `REPLY_FIELDS`, `RETIRED_ROLE_FIELDS`, `NON_MODEL_FIELDS`, `customerWasMentioned`, `retiredRoleFieldsIn` _(test)_, `missingResolverFields` _(test)_ |
| `src/claude/grounding.js` | Evidence word set (research including open-web and past-case results, `knowledge.md`, thread history) and the grounded-diagnosis check (§3.8); source and search words are neutral | `UNGROUNDED_DIAGNOSIS`, `UNGROUNDED_STEP`, `evidenceWords`, `answerIsGrounded`, `applyGrounding` |
| `src/claude/prompts.js` | JSON parsing of model replies (fences stripped; raw text logged at debug, and in full on a parse failure) and the history summary of an answer | `parseClaudeResponse`, `summarizeResultForHistory` |
| `src/claude/prompts/interpreter.js` | Intake system prompt (intent, entities including `third_parties`, confidence, search plan with `alt_query`, `web` and `cases`) | `INTERPRETER_PROMPT` |
| `src/claude/prompts/evaluator.js` | Evaluator system prompt (whole-question test, dates, source statuses, refine at most 3 sources, never web) | `EVALUATOR_PROMPT` |
| `src/claude/prompts/resolver.js` | Resolver system prompt (answer JSON, hard rules, dates, three outcomes, web and case rules, first-three-sentences rule, coverage sentence, common integration knowledge list) | `RESOLVER_PROMPT` |
| `src/claude/prompts/reply.js` | Reply system prompt (paste-ready customer message; never mentions past cases or third-party web claims) | `REPLY_PROMPT` |
| `src/claude/freshness.js` | Date and age logic: reads a source's date into an ISO day (`toIsoDate`: unreadable, pre-2000 or impossible dates give none), age bands (fresh ≤ 365 days, aging ≤ 730, old; undated counts as aging), stable sort by band, short dates, the newest-cited-source assessment and the card's warning line | `FRESH_DAYS`, `OLD_DAYS`, `toIsoDate`, `todayIso`, `bandOf`, `sortByBand`, `shortDate`, `assessFreshness`, `freshnessLine` |
| `src/claude/research.js` | Per-source result caps, merging of two results by URL or case number (re-sorted by band, capped), and the 150,000-character research budget (lowest-ranked items cut to a 400-character stub; web never trimmed) | `RESEARCH_BUDGET_CHARS`, `SOURCE_CAPS`, `refKey`, `buildText`, `mergeSearchResults`, `applyResearchBudget` |
| `src/claude/coverage.js` | Source labels and scopes, the coverage rows (`describeCoverage`), the confidence caps (`applyEvidenceCaps`: `high` to `medium` for old evidence, a failed source, or web-only or cases-only evidence) and the could-not-check line | `SOURCE_LABELS`, `SOURCE_SCOPES`, `describeCoverage`, `applyEvidenceCaps`, `coverageLine` |
| `src/claude/web-search.js` | Open-web search: the gateway `web_search` tool with no domain lock, at most 3 searches, fast alias, max_tokens 2500, 20 s; sanitised query; refs only from structured https results; `onStatus` for `skipped` and `failed` (also when no search result came back: the model never searched, the turn paused, or every search errored; an empty result list is `empty`) | `WEB_TIMEOUT_MS`, `WEB_MAX_SEARCHES`, `webSearchEnabled`, `sanitizeWebQuery`, `searchWeb` |
| `src/claude/cases-search.js` | Past support cases: Snowflake SQL API, bound parameters, fixed column list, `NOT COALESCE(IS_DELETED, FALSE)` so a NULL flag is not dropped, scrubbed text, no link, `sensitive: true`; off unless `casesEnabled()`; 6 s; `onStatus` for `skipped` and `failed` | `CASES_TIMEOUT_MS`, `casesEnabled`, `scrubCaseText`, `buildCasesStatement`, `searchCases` |

### 4.4 `src/slack/` — cards, stores, feedback, knowledge, Slack APIs

| File | Purpose | Exports |
|---|---|---|
| `src/slack/blocks.js` | Every Block Kit builder (1,088 lines): answer card and layouts, the freshness, could-not-check and "Searched:" lines (`noticeBlocks`), follow-up reply, welcome/session cards, accounting redirect, placeholder and progress, error card, feedback modal, clarifying-question card, help card, Sources modal (Slack, Atlassian, Knowledge Base, Open web and Past cases groups plus "What was checked"), Full steps/Draft/expired modals, auto-answer draft; button values with size caps | `noticeBlocks`, `buildThreadReplyBlocks`, `buildResponseBlocks`, `buildWelcomeCard`, `buildSessionCard`, `buildAccountingRedirectBlocks`, `buildThinkingBlocks`, `buildErrorBlocks`, `buildFeedbackModal`, `buildFollowUpBlocks`, `buildHelpBlocks`, `buildSourcesModal`, `buildFullStepsModal`, `buildDraftModal`, `buildExpiredModal`, `buildAutoAnswerBlocks`, `buildProgressBlocks` |
| `src/slack/answer-layout.js` | Pure helpers for the intent-driven card: layout choice, guide link, sentence trimming, one-line steps | `layoutFor`, `pickGuide`, `trimToSentences`, `oneLineStep` |
| `src/slack/card-store.js` | In-memory store of rendered cards (12-hex id, `CARD_TTL_MS`, max 300) | `rememberCard`, `getCardById`, `cardStoreSize` _(test)_, `forgetCard` _(test)_ |
| `src/slack/card-modals.js` | Resolves a Full steps / Draft click to its modal, or "Answer expired"; resolves a Sources click to the stored card's popup, falling back to the button value | `cardModalView`, `sourcesModalView` |
| `src/slack/cache.js` | Answer cache (FIFO, 50 entries, `CACHE_TTL_MS`) with hit/miss stats | `getCached`, `setCached`, `setCachedMulti`, `deleteCache`, `pruneExpired`, `cacheStats` |
| `src/slack/conversation.js` | In-memory thread history (20 messages, `CONVERSATION_TTL_MS`) | `getHistory`, `hasHistory`, `appendToHistory`, `pruneConversations` |
| `src/slack/mrkdwn.js` | `escapeMrkdwn`, the link allow-list (`servicetitan.slack.com`, `servicetitan.atlassian.net`, `help.servicetitan.com`, https only) and `webLink` for open-web pages (public https only) | `escapeMrkdwn`, `safeSlackLink`, `webLink` |
| `src/slack/search-client.js` | Slack Web API `search.messages` with the user token (10 results, message text up to 1,500 chars, 8 s); keeps public-channel matches only; sorted by age band; `conversations.replies` for the top 4 (oldest 10 replies, 600 chars each, 4 s; needs `channels:history`, skipped without it) | `searchSlackMessages` |
| `src/slack/handoff-channels.js` | Channel list (`conversations.list`, public + private, up to 10×200, 5-minute cache) and the channel choice | `chooseHandoffChannel`, `settleInvolvement`, `listPostableChannels` |
| `src/slack/feedback.js` | Wrong Answer store: pending and approved files, review card, approve/reject, startup retry, relevant corrections for the Resolver; atomic writes | `saveFeedback`, `notifyFeedbackChannel`, `approveFeedback`, `rejectFeedback`, `getPendingFeedback`, `getAllFeedback`, `initFeedbackStorage`, `getUnpostedPending`, `getRelevantFeedback`, `_setFeedbackStorageForTest` _(test)_ |
| `src/slack/feedback-submission.js` | Handles the feedback modal submit: save, review card, DM to the submitter | `handleFeedbackSubmission` |
| `src/slack/review-actions.js` | Approve/Reject handlers for feedback and nominations behind the moderator check; updates the card, DMs the submitter | `handleFeedbackReviewAction`, `handleNominationReviewAction` |
| `src/slack/moderation.js` | Moderator allow-list from `MODERATOR_USER_IDS`; ephemeral "not authorized" reply | `getModeratorIds`, `isAuthorizedModerator`, `sendUnauthorizedResponse` |
| `src/slack/nominations.js` | Knowledge nominations: pending store, review card, approve (writes `[auto]`), reject | `nominateResponse`, `approveNomination`, `rejectNomination`, `buildNominationBlocks`, `_setStoreForTest` _(test)_ |
| `src/slack/knowledge.js` | Loads `data/knowledge.md` (5-minute cache, warning above 20 KB) | `getKnowledge`, `clearKnowledgeCache`, `_setKnowledgeFileForTest` _(test)_ |
| `src/slack/knowledge-writer.js` | Appends `[kb]` and `[auto]` entries under exact `## <integration>` sections; one-line, no leading `#`; dedupe; serialised atomic writes; Slack alert only when a client is passed | `appendKbArticle`, `appendBotResponseWithStatus`, `appendBotResponse` _(test)_, `hasKbUrl`, `hasIssueTitle`, `_setKnowledgeWriterFailureForTest` _(test)_, `_setKnowledgeWriterDefaultFileForTest` _(test)_ |
| `src/slack/source-policy.js` | Heuristic "sensitive" flag for a ref (channel and title keywords). Used only by the quality layer | `classifySourceRef` |

### 4.5 `src/quality/` — shadow layer (off unless `QUALITY_LAYER_ENABLED=true`)

| File | Purpose | Exports |
|---|---|---|
| `src/quality/config.js` | Reads the six `QUALITY_*` variables (through `process.env[name]`) | `isQualityLayerEnabled`, `isQualityNominationPolicyEnabled`, `isQualityShadowModeExplicitlyEnabled`, `isQualityShadowMode`, `getQualityShadowRetention` |
| `src/quality/shadow-recorder.js` | The one production entry point (called from mention.js:346); fail-open | `recordQualityShadow` |
| `src/quality/evidence-contract.js` | Builds the in-memory evidence contract for an answer | `buildAnswerEvidenceContract`, `isValidAnswerEvidenceContract` |
| `src/quality/source-scoring.js` | Turns refs into scored evidence (uses `source-policy.js`) | `refToEvidence`, `scoreEvidenceSource`, `scoreEvidenceSources` |
| `src/quality/nomination-policy.js` | Claim-level "would this be KB-worthy" evaluation; only counts are persisted; never nominates | `evaluateContractNominationPolicy`, `CLAIM_TYPES`, `POLICY_ELIGIBLE_REASONS`, `POLICY_BLOCKERS`, `emptyEvidenceSummary`, `buildClaimCandidates`, `evaluateNominationEligibility`, `summarizeNominationPolicy` |
| `src/quality/shadow-normalization.js` | Allow-listed normalisers for persisted evidence and steps | `isSafeNonNegativeInt`, `sanitizeCountMap`, `normalizeQualityEvidence`, `evidenceByIdFirstWins`, `normalizeQualitySteps` |
| `src/quality/shadow-store.js` | Bounded JSONL store `data/quality-shadow.jsonl` with retention | `appendQualityShadowRecord`, `_setQualityShadowFileForTest` _(test)_ |
| `src/quality/audit-log.js` | Append-only `data/quality-audit.jsonl` (no retention) | `appendQualityAuditEvent`, `_setQualityAuditFileForTest` _(test)_ |
| `src/quality/privacy.js` | Token/email scrubbing, hashing, ids | `sanitizePreview`, `hashValue`, `makeQualityId`, `normalizeForQuality` |

### 4.6 `src/utils/`

| File | Purpose | Exports |
|---|---|---|
| `src/utils/accounting-filter.js` | Accounting keyword regexes and the redirect channel name | `isAccountingTopic`, `ACCOUNTING_REDIRECT_CHANNEL` |
| `src/utils/feedback-channel.js` | Review channel id: `FEEDBACK_REVIEW_CHANNEL_ID`, else the two legacy aliases | `getFeedbackChannelId` |
| `src/utils/rate-limiter.js` | Fixed-window per-user limiter in memory, pruned every 5 minutes | `checkRateLimit`, `rateLimitResetIn` |
| `src/utils/scrub.js` | Removes personal and secret-looking pieces (emails, URLs, key-shaped tokens, IPv4 addresses, card numbers, SSNs, phone numbers; long digit runs separately; not IPv6 addresses or names) from text bound for a model or a search engine; used by the web query sanitiser and the case-text scrub | `stripIdentifiers`, `stripLongDigitRuns` |
| `src/utils/text.js` | `cutText(text, max)`: a length cut that drops a trailing lone high surrogate, so half an emoji never reaches the Claude API | `cutText` |

### 4.7 `test/` and `scripts/`

| File | Purpose |
|---|---|
| `test/setup-env.js` | Imported first by `test.js`: deletes ambient `INTBOT_*`, `QUALITY_*`, `AUTO_ANSWER_*`, Slack/Atlassian tokens, `WEB_SEARCH_ENABLED`, `CASES_ENABLED`, the four `SNOWFLAKE_*` settings, timeouts and other overrides, and points dotenv at a file that does not exist |
| `test/fixtures/interpreter-queries.json` | 16 Intake fixtures (used only by `run-interpreter-fixtures.js`) |
| `test/fixtures/evaluator-queries.json` | 6 evaluator fixtures |
| `test/fixtures/answerer-queries.json` | 8 Resolver fixtures |
| `scripts/run-interpreter-fixtures.js` | Runs the Intake fixtures against the live gateway; exit 1 on a failed check |
| `scripts/run-evaluator-fixtures.js` | Same for the evaluator |
| `scripts/run-answerer-fixtures.js` | Same for the Resolver (its `forbidden_fields` check is documentation only: `runResolver` strips those fields) |
| `scripts/smoke-kb-search.js` | One live help-center search with diagnostics for 401/403/429, sending the same body as `kb-search.js` (max_tokens 2048 and `...reasoningOptions()`); prints only "set (N chars)" for the key |
| `scripts/smoke-atlassian.js` | Checks each Atlassian token against Confluence and Jira; prints only lengths, not token fragments |
| `scripts/watch-pipeline.js` | Reads the bot's log on stdin and redraws p50/p95 and per-stage averages: `npm start 2>&1 \| node scripts/watch-pipeline.js` |

### 4.8 `docs/`

| File | Purpose |
|---|---|
| `docs/functionality-overview.md` | The behaviour reference (what the bot does, with limits and texts) |
| `docs/APP-REFERENCE.md` | This file |
| `docs/TIDY-UP-NOTES.md` | What the 2026-11-30 tidy-up changed and why; open owner decisions |
| `docs/HISTORY.md` | One paragraph per removed design document, with the `git show 68ceadc:…` command to read it |
| `docs/superpowers/plans/2026-10-02-no-channel-posts.md` | Why the bot never posts into another team's channel (linked from SKILL.md) |
| `docs/superpowers/specs/2026-12-01-deep-research-design.md`, `docs/superpowers/plans/2026-12-01-deep-research.md` | Design and plan of the deep-research work (deeper reads, open web, freshness, past cases, coverage); the design file's status line says it was approved on 2026-12-01 and implemented on `feature/deep-research`, and it ends with the implementation notes |
| `docs/superpowers/plans/2026-11-24-intent-driven-card.md` | Plan for the intent-driven card (status banner: tasks 4 and 6 became `card-store.js`/`card-modals.js`) |
| `docs/superpowers/specs/2026-11-24-intent-driven-card-design.md` | Design of the intent-driven card |
| `docs/superpowers/specs/2026-05-19-query-understanding-redesign.md` | Design of the current pipeline (banner: parts are historical) |
| `docs/superpowers/specs/2026-07-09-answer-evidence-knowledge-quality-design.md` | Design of the quality layer, including the unbuilt later phases (banner) |
| `docs/superpowers/specs/2026-04-23-kibana-audit-log-design.md` | Parked audit-log idea (linked from SKILL.md; owner decision pending) |

### 4.9 `.cursor/skills/`

| Path | Files | Purpose |
|---|---|---|
| `.cursor/skills/integrationsbot/SKILL.md` | 1 | Edit contract for AI agents working on the bot (runtime, pipeline, answer contract, card invariants, where to edit, decisions / parked) |
| `.cursor/skills/LICENSE` and 14 vendored Superpowers skill folders: `brainstorming/**`, `dispatching-parallel-agents/**`, `executing-plans/**`, `finishing-a-development-branch/**`, `receiving-code-review/**`, `requesting-code-review/**`, `subagent-driven-development/**`, `systematic-debugging/**`, `test-driven-development/**`, `using-git-worktrees/**`, `using-superpowers/**`, `verification-before-completion/**`, `writing-plans/**`, `writing-skills/**` | 1 + 54 | Copies of the Superpowers skills for Cursor sessions (pre-7.0.0 snapshot). Not read by the bot. Owner decision pending |
| `.cursor/skills/mcp-builder/**` | 10 | Anthropic's MCP-server-building skill. Not referenced by anything. Owner decision pending |

Not tracked but present locally: `.env`, `data/`, `node_modules/`, `.claude/`, `.remember/`, `AGENTS.md` (untracked on purpose).

---

## 5. Environment variables

Every variable the code reads (grep of `process.env` / `env.` in `src`, `cli.js`, `scripts`, `test`, plus the six `QUALITY_*` names read by name in `src/quality/config.js` and the `SNOWFLAKE_*` names read by name in `src/claude/cases-search.js`). Descriptions for operators are in the [README table](../README.md#environment-variables); this table adds where each is read.

| Name | Default | Read in | Effect |
|---|---|---|---|
| `SLACK_BOT_TOKEN` | required | index.js:24, 36; handoff-channels.js:116 | Bot token; also the channel-list token when `SLACK_USER_TOKEN` is unset or the placeholder |
| `SLACK_SIGNING_SECRET` | required | index.js:24, 37 | Request signing; required in both modes |
| `ANTHROPIC_API_KEY` | required | index.js:24; anthropic-config.js:35; kb-search.js:106; web-search.js:118; cli.js:140; all four model scripts | Gateway token (`x-api-key`) |
| `SLACK_APP_TOKEN` | unset | index.js:33, 41 | Set → Socket Mode; unset → HTTP mode |
| `PORT` | `3000` | index.js:233 | HTTP mode port |
| `LOG_LEVEL` | `info` | index.js:47; prompts.js:17 | `debug` → Bolt debug logs and raw model reply logging |
| `SLACK_USER_TOKEN` | unset | search-client.js:29; handoff-channels.js:116; index.js:225, 268 | Slack search, thread replies (`conversations.replies`, needs `channels:history`) and the channel list; `xoxp-replace-me` counts as unset |
| `ATLASSIAN_EMAIL` | unset | atlassian-search.js:31; index.js:226, 269; smoke-atlassian.js:4 | Basic-auth user |
| `ATLASSIAN_CONFLUENCE_API_TOKEN` | unset | atlassian-search.js:33; index.js; smoke-atlassian.js | Confluence token |
| `ATLASSIAN_JIRA_API_TOKEN` | unset | atlassian-search.js:34; index.js; smoke-atlassian.js | Jira token |
| `ATLASSIAN_API_TOKEN` | unset | atlassian-search.js:34; index.js; smoke-atlassian.js | Fallback token for either product |
| `ATLASSIAN_BASE_URL` | `https://servicetitan.atlassian.net` | atlassian-search.js:27; smoke-atlassian.js:7 | Atlassian site |
| `ATLASSIAN_CLOUD_ID` | looked up from the site | atlassian-search.js:49 | Needed for `ATATT…` (scoped) tokens |
| `INTBOT_GATEWAY_URL` | `https://servicetitanint.truefoundry.cloud/api/llm` | anthropic-config.js:8 | Gateway origin |
| `INTBOT_MODEL` | `integrationsbot-internal/chat-model` | anthropic-config.js:17 | Resolver and Reply alias (the fast alias has no override). A model that does not accept `output_config` would be rejected by the gateway |
| `INTBOT_EFFORT` | `low` | anthropic-config.js:27 (`reasoningOptions`, read on every call) | Reasoning effort for every model call: `low`, `medium` or `high` (case and surrounding spaces ignored); unset, empty or any other value means `low`, silently. `off` omits both fields; use it if the gateway or a model override rejects them. `medium` is the practical ceiling (about twice the latency of `low` in one measurement). One value for all stages: overview §6, Reasoning budget |
| `INTBOT_INVESTIGATOR` | off | investigator.js (`investigatorEnabled`, read on every question) | `on`, `true` or `1` swaps the Evaluator and round 2 for the investigator loop and sets the card style to walkthrough (pipeline.js, answerer.js, blocks.js); anything else keeps the current pipeline |
| `CLAUDE_TIMEOUT_MS` | `90000` | answerer.js:9 | Resolver/Reply per-call timeout; above 60000 it has no effect |
| `CACHE_TTL_MS` | `3600000` | cache.js:13 (read once at import) | Answer cache lifetime |
| `CACHE_MIN_MS` | `30000` | mention.js:356 | Faster answers are not cached (nor are answers with a failed source) |
| `CARD_TTL_MS` | `86400000` | card-store.js:8 (read per call) | Full steps / Draft lifetime |
| `KNOWLEDGE_MIN_MS` | `30000` | mention.js:144 | Faster answers are not nominated (does not gate `[kb]`) |
| `CONVERSATION_TTL_MS` | `14400000` | conversation.js:12 | Thread history lifetime |
| `RATE_LIMIT_MAX` | `5` | rate-limiter.js:8 | Questions per user per window |
| `RATE_LIMIT_WINDOW_MS` | `60000` | rate-limiter.js:7 | Rate-limit window |
| `FEEDBACK_REVIEW_CHANNEL_ID` | unset | feedback-channel.js:14 | Review channel for feedback and nominations; unset → neither is posted |
| `FEEDBACK_CHANNEL`, `FEEDBACK_CHANNEL_ID` | unset | feedback-channel.js:15-16 | Legacy aliases of the above |
| `MODERATOR_USER_IDS` | unset | moderation.js:3 (as `env.MODERATOR_USER_IDS`, `env` = `process.env`) | Who may Approve/Reject; unset → nobody |
| `WEB_SEARCH_ENABLED` | on | web-search.js:33 (`webSearchEnabled`) | Only the value `false` (case and surrounding spaces ignored) turns open-web search off, everywhere |
| `CASES_ENABLED` | unset | cases-search.js:50 | Must be exactly `true`; with the four `SNOWFLAKE_*` settings it turns past support cases on |
| `SNOWFLAKE_ACCOUNT_URL` | unset | cases-search.js:51 | Snowflake SQL API origin; https on `*.snowflakecomputing.com`, no port or credentials, or the source stays off |
| `SNOWFLAKE_TOKEN` | unset | cases-search.js:51 | Programmatic access token, sent as a bearer token to that origin only |
| `SNOWFLAKE_WAREHOUSE` | unset | cases-search.js:51 | Warehouse for the case query |
| `SNOWFLAKE_ROLE` | unset | cases-search.js:51 | Role for the case query |
| `AUTO_ANSWER_ENABLED` | `false` | auto-answer.js:11 | Exactly `true` turns the watcher on |
| `AUTO_ANSWER_SOURCE_CHANNEL` | unset | auto-answer.js:15 | Channel id the watcher reads |
| `AUTO_ANSWER_TARGET_CHANNEL` | unset | auto-answer.js:19 | Channel id where drafts go |
| `QUALITY_LAYER_ENABLED` | `false` | quality/config.js:17 | Exactly `true` turns the shadow layer on |
| `QUALITY_LAYER_SHADOW_MODE` | `true` | quality/config.js:25, 29 | `false` stops recording; the nomination policy needs it written out as `true` |
| `QUALITY_NOMINATION_POLICY_ENABLED` | `false` | quality/config.js:21 | Adds the claim-level summary to each record |
| `QUALITY_SHADOW_MAX_RECORDS` | `2000` | quality/config.js:34 | Shadow retention |
| `QUALITY_SHADOW_MAX_AGE_DAYS` | `14` | quality/config.js:35 | Shadow retention |
| `QUALITY_SHADOW_MAX_BYTES` | `5242880` | quality/config.js:36 | Shadow retention |
| `WATCH_WINDOW` | `50` | scripts/watch-pipeline.js:10 | How many runs the watcher summarises |
| `DOTENV_CONFIG_PATH` | set by the tests | test/setup-env.js:18 | Test-only: points dotenv at a missing file so `.env` is never loaded |

Ambient `ANTHROPIC_BASE_URL` and `ANTHROPIC_MODEL` are deliberately not read (anthropic-config.js:5-6). `ES_MCP_URL` / `ES_MCP_TOKEN` appear commented in `.env.example` as parked; no code reads them.

---

## 6. Data files

All under `./data/` relative to the working directory (`process.cwd()`), git-ignored. Everything here is the owner's data: back it up before deleting anything.

| Path | Written by | Read by | Caps / retention | Code |
|---|---|---|---|---|
| `data/feedback-pending.json` | Wrong Answer submits, CLI `/wrong` | Approve/Reject, startup retry | 200 records, oldest dropped | feedback.js:20-24 |
| `data/feedback.json` | Approve | Resolver prompt (up to 5 relevant corrections), CLI `/feedback` | 500 records, oldest dropped | feedback.js:23, 332 |
| `data/nominations-pending.json` | `nominateResponse` | Approve/Reject | none, no expiry | nominations.js:26 |
| `data/knowledge.md` | `[kb]` auto-save (the top 5 help-center hits of every run that has any, unreviewed; never web or case results), approved nominations (`[auto]`) | Every Resolver call (whole file), grounding | none; warning on each reload above 20 KB | knowledge.js:14-16, knowledge-writer.js:19 |
| `data/quality-shadow.jsonl` | Quality layer, only when on | its own pruning only | 2000 records / 14 days / 5 MB | shadow-store.js:13 |
| `data/quality-audit.jsonl` | Quality layer, only when on | nothing | none | audit-log.js:5 |
| `data/AUTO_ANSWER_RECIPE.md` | the owner, by hand (2026-05-28) | nobody (not read by code) | — | — |

Writes to the JSON files and `knowledge.md` go to a temp file and are renamed into place. In-memory state lost on restart: answer cache, card store, thread history, rate limits, channel-list cache, Atlassian cloud id, DM welcome set.

---

## 7. External services

| Service | Calls | Credential | Code |
|---|---|---|---|
| Slack Events / Interactivity | `app_mention`, `message.im`, `app_home_opened`, `message.channels` (auto-answer only); buttons and modals | bot token, signing secret, app token (Socket Mode) | index.js, handlers/* |
| Slack Web API (bot token) | `chat.postMessage`, `chat.update`, `chat.postEphemeral`, `views.open`, `conversations.open`, `users.info`, `chat.getPermalink` and `conversations.info` (auto-answer) | `SLACK_BOT_TOKEN` | index.js, handlers/*, feedback.js, feedback-submission.js, nominations.js, review-actions.js, moderation.js, knowledge-writer.js |
| Slack Web API (user token) | `search.messages`, `conversations.replies` (thread replies; needs the `channels:history` user scope, skipped without it), `conversations.list` | `SLACK_USER_TOKEN` (`conversations.list` falls back to `SLACK_BOT_TOKEN` when it is unset or the placeholder) | search-client.js, handoff-channels.js |
| ServiceTitan AI Gateway | `POST {INTBOT_GATEWAY_URL}/v1/messages` with the aliases `integrationsbot-internal/chat-model` (Resolver, Reply) and `integrationsbot-internal/chat-model-fast` (Intake, evaluator, handoff choice, help-center search, open-web search); `web_search_20250305` tool for the help center (locked to `help.servicetitan.com`) and, with no domain lock, for the open web | `ANTHROPIC_API_KEY` | anthropic-config.js, kb-search.js, web-search.js and the stage files |
| Atlassian Confluence | `rest/api/search` (CQL, IPD space), `rest/api/content/{id}?expand=body.storage` | `ATLASSIAN_EMAIL` + Confluence token | atlassian-search.js |
| Atlassian Jira | `rest/api/3/search/jql` | `ATLASSIAN_EMAIL` + Jira token | atlassian-search.js |
| Atlassian site | `/_edge/tenant_info` (cloud id lookup, unauthenticated) | none | atlassian-search.js:41-50 |
| ServiceTitan help center | search through the gateway's `web_search` tool; the top 4 articles' `.md` pages fetched directly from `https://help.servicetitan.com/` (no redirects, 4 s) | — | kb-search.js |
| Snowflake SQL API | `POST {SNOWFLAKE_ACCOUNT_URL}/api/v2/statements`: a read-only `SELECT` of past support cases from `DSV_WAREHOUSE.POST_SALES.VW_SUPPORT_CASES`, bound parameters, 6 s, redirects not followed. Off unless `CASES_ENABLED=true` and the four `SNOWFLAKE_*` settings are set | `SNOWFLAKE_TOKEN` (bearer, programmatic access token) | cases-search.js |

Slack scopes for both tokens are listed in the [README Slack app setup](../README.md#slack-app-setup) (inferred from the API calls; not checked against a live app).

---

## 8. How to

| Task | How |
|---|---|
| Run | `npm install`, `cp .env.example .env`, fill it in, `npm start` from the repository root (`npm run dev` restarts on file changes) |
| Test | `npm test` (= `node test.js`); clean-copy command in the README "Run the tests". Expect 0 failures |
| Restart | Stop the process (Ctrl-C or SIGTERM; it waits 10 s, then exits) and `npm start` again. A restart clears the cache, card store (old Full steps / Draft buttons show "Answer expired"), thread history and rate limits; `data/` is kept |
| Rotate the gateway token | Put the new virtual-account token in `ANTHROPIC_API_KEY` in `.env`, restart. Check with `node scripts/smoke-kb-search.js` |
| Rotate Slack or Atlassian tokens | Replace the value in `.env`, restart. Atlassian: `node scripts/smoke-atlassian.js` |
| Add a search source | Write `search<Name>(query, { signal, deep, onStatus })` returning `{ text, refs, blocks }` (`blocks[i]` is the prompt text for `refs[i]`, `text` the blocks joined, an optional `header`) or `null`. Call `onStatus('skipped')` when the source is off or not configured and `onStatus('failed')` when the search itself errors or times out; a `null` with no status is recorded as `empty`, a result with at least one ref as `ok`. Give every ref a `date` (an ISO day read from the source's own field with `toIsoDate`, or `null`; never from model text), sort the refs with `sortByBand` before the deep reads, and cut every text cap with `cutText`. Register it in `SOURCE_FUNCS` in search-executor.js (add it to `REQUIRED_SOURCES` only if every question must search it; `web` and `cases` are not; add it to `ALT_QUERY_SOURCES` only if Intake may write an `alt_query` for it), give it a cap in `SOURCE_CAPS` (research.js), a label and scope in `SOURCE_LABELS` and `SOURCE_SCOPES` (coverage.js), and its name to `EVIDENCE_SOURCES` (grounding.js) and `VIEW_ORDER` (evaluator.js). Add a `[<NAME> RESULTS]` block and a `STATUS_ORDER` entry in answerer.js, and the name to the Intake prompt's source enum. Add it to `ROUND2_SOURCES` (pipeline.js) only if the Evaluator may ask for a second search of it. Decide where its refs go: `mergeFoundRefs`, `attachCitedDates` (a cited ref field that takes its dates from the search joins `DATED_REF_FIELDS`; `web_refs` and `case_refs` have their own branch there) and `citedRefs` (pipeline.js), the answer schema, `applyEvidenceCaps`, a Sources popup group, and a progress-row entry in `KNOWN_TOOLS` and `TOOL_LABEL` (blocks.js). If its text is third-party or sensitive, keep it out of Reply (the `includeWeb` and `includeCases` switches on `appendResearchBlocks`, and the field filter in `resolverForReply`, both in answerer.js), the knowledge file and the quality layer, and decide whether the auto-answer watcher may search it (`allowWeb` and `allowCases` are the examples). Add tests for the source, `search-executor` and the card |
| Change a model alias | Resolver/Reply: set `INTBOT_MODEL` and restart. The fast alias is the constant `HAIKU_MODEL` in anthropic-config.js:2 (code change). The gateway accepts only its configured aliases; a raw model name gets a 403 (per the README) |
| Change the gateway | `INTBOT_GATEWAY_URL` (origin only; `/v1/messages` is appended) |
| Read logs | stdout/stderr of the process. Useful prefixes: `[pipeline]` (stage timings, aborts on stderr), `[search]` (per-source timings, counts and status), `[query]`, `[cache]`, `[startup]`, `[feedback]`, `[nominations]`, `[kb-search]`, `[web-search]`, `[cases-search]`, `[slack-search]`, `[evaluator]`, `[atlassian]`, `[handoff]`, `[auto-answer]`. Live summary: `npm start 2>&1 \| node scripts/watch-pipeline.js` |
| Approve corrections / nominations | Set `MODERATOR_USER_IDS` to your Slack user id, set `FEEDBACK_REVIEW_CHANNEL_ID`, invite the bot to that channel, restart, click Approve/Reject on the cards |
| Check prompt quality after a prompt edit | `node scripts/run-interpreter-fixtures.js` (and the evaluator/answerer runners); live calls, costs gateway credits |

---

## 9. Known limits and open decisions

The full list, with evidence, a recommendation and the cost of leaving each alone, is in [docs/TIDY-UP-NOTES.md, "Open decisions"](TIDY-UP-NOTES.md#open-decisions). Short index of the ones that touch the code:

| Limit | Where |
|---|---|
| Nobody can Approve/Reject while `MODERATOR_USER_IDS` is unset | moderation.js:1-13 |
| `knowledge.md` grows without limit from unreviewed `[kb]` lines (the top 5 per answer) and is sent whole to every Resolver call | pipeline.js (`KB_AUTO_SAVE_MAX`), answerer.js, knowledge.js:16 |
| Quality layer is dormant and write-only | quality/*, mention.js:346 |
| Handoff list includes private channels, up to 2,000 channels, fetched on every run | handoff-channels.js:119-178, pipeline.js:259-265 |
| CLI `/wrong` writes the real pending-feedback file | cli.js:208 |
| `GET /health` never registers | index.js:219-231 |
| `CLAUDE_TIMEOUT_MS` above 60 s does nothing | answerer.js:9, pipeline.js:16 (`HARD_CAP_MS`) |
| Feedback, nominations and knowledge store raw text unscrubbed; DM answers can be nominated | feedback.js:106, nominations.js:129, mention.js:354 |
| Scoped-token detection is a prefix check | atlassian-search.js:15-17 |
| Auto-answer: unescaped fallback text, double processing of a post that also mentions the bot, a dead accounting branch | auto-answer.js:96, 27-37, 83 |
| Welcome card re-posts after each restart; `help` counts against the rate limit; shutdown does not call `app.stop()` | dm.js:6-13, mention.js:176-206, index.js:278-282 |
| Only the oldest 10 replies of a Slack thread are read (top 4 matches); without `channels:history` none are | search-client.js (`MAX_REPLIES`, `readReplies`) |
| The case view starts in January 2024; the cases source has only run against mocked replies (first live check is the owner's step) | cases-search.js |
| Open-web search through the gateway account and sending case text to the gateway still need the gateway owner's and the data owner's approval | web-search.js, cases-search.js; overview §16 |
| Short claims built from a known integration name plus filler words can still pass the grounding check (existed before) | grounding.js |
| Dates are last-edited dates, undated sources never trigger the old-evidence line, and only the top 4 help-center articles get a front-matter date | freshness.js, kb-search.js |
