# IntegrationsBot — App Reference

_Written 2026-11-30, after the tidy-up. Describes branch `chore/tidy-up` as committed._

The "everything that exists" map: every feature, every tracked file, every environment variable, every data file and every outside service, with where it lives in the code. It is an index, not the behaviour reference: for exact behaviour (texts, caps, ordering) follow the links into [docs/functionality-overview.md](functionality-overview.md) ("overview §N" below). Setup and the full environment table with descriptions are in the [README](../README.md). The tidy-up itself, and the decisions still open, are in [docs/TIDY-UP-NOTES.md](TIDY-UP-NOTES.md).

Line numbers (`file:line`) are from this commit and drift as the code changes. Anything not read directly from the code is marked _(inferred)_.

---

## 1. Overview

- **What it is.** An internal Slack bot for ServiceTitan integrations support. Someone `@IntegrationsBot`s it in a channel or sends it a DM; it searches Confluence (IPD space), Jira, public Slack history and the ServiceTitan help center, then posts one answer card in the same thread: what is going on, the steps, and, when another team should take it, which channel and a draft to paste there. Accounting questions are redirected by keyword.
- **Who uses it.** Support people who own a case (any role; the prompts no longer address CSA or Specialist roles). Moderators listed in `MODERATOR_USER_IDS` approve Wrong Answer corrections and knowledge nominations in a review channel. The owner also runs a personal auto-answer watcher (§3.13).
- **Where it runs.** One Node.js process (Node 20.3+, `package.json` `engines`), started with `npm start` from the repository root. Today it runs locally in Socket Mode (stated by the owner; the repository has no deploy configuration). State that must survive a restart is in `data/` (§6); everything else is in memory.
- **What it is built on.** `@slack/bolt` 4 (installed 4.7.3), `@anthropic-ai/sdk` 0.39 pointed at the ServiceTitan AI Gateway, `dotenv`. No database, no web framework, no test framework.

---

## 2. Request flow, end to end

### 2.1 From Slack event to pipeline (`src/handlers/mention.js` `handleQuery`, :161)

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
| 10 | Cache write (only if the run took ≥ `CACHE_MIN_MS`), quality shadow record (no-op unless enabled), knowledge nomination (if eligible) | mention.js:337-354 |

A pipeline error or the 60 s cap turns the placeholder into the error card (mention.js:310-321). Details: overview §2, §3, §4, §13.

### 2.2 The pipeline (`src/claude/pipeline.js` `runPipeline`, :88)

One `AbortController` covers the whole run with a fixed **60 s cap** (`HARD_CAP_MS`, pipeline.js:12, 89-90). Each stage also has its own timer; whichever fires first wins, so no stage can run past 60 s in total.

| # | Stage | Code | Model alias | Own timeout | On failure |
|---|---|---|---|---|---|
| 1 | Intake | `runInterpreter` interpreter.js:60 | `chat-model-fast` | 15 s per attempt, 2 attempts (interpreter.js:6, 60-73) | Falls back to a low-confidence result with its own clarifying text ("I had trouble understanding the question…", interpreter.js:22), which users see on a first message instead of the generic question |
| 2 | Research round 1 | `executeSearchPlan` search-executor.js:45 | — (help center uses `chat-model-fast`) | Slack 8 s (search-client.js:2), Confluence 15 s incl. page-body reads (atlassian-search.js:4), Jira 8 s (atlassian-search.js:3), help center 15 s (kb-search.js:41) | A failed source returns nothing; the run continues |
| 3 | Evaluator | `runEvaluator` evaluator.js:26 | `chat-model-fast` | 15 s (evaluator.js:6) | Treated as "sufficient" |
| 4 | Research round 2 | `executeSearchPlan` (refined plan) | as round 1 | as round 1 | as round 1 |
| 5 | Handoff channel list | `listPostableChannels` handoff-channels.js:119 | — | none of its own, only the cap _(read from the code: `fetch` gets only the pipeline signal)_ | Empty list |
| 6 | Resolver | `runResolver` answerer.js:102 | `INTBOT_MODEL` or `chat-model` | `CLAUDE_TIMEOUT_MS`, default 90 s (answerer.js:8), so in practice the 60 s cap | Retried once on a transient error (pipeline.js:177-184) |
| 7 | Capped fallback + grounding | `applyCappedFallback`, `applyGrounding` grounding.js:71 | — | — | — |
| 8 | Handoff choice | `settleInvolvement` → `completeHandoffChoice` handoff-chooser.js:17 | `chat-model-fast` | 15 s (handoff-chooser.js:5) | No channel, no suggestions |
| 9 | Reply (only when a customer was mentioned) | `runReply` answerer.js:136 | `INTBOT_MODEL` or `chat-model` | `CLAUDE_TIMEOUT_MS` | Answer returned without the customer draft |
| 10 | Finish | `mergeFoundRefs`, `appendKbArticle` per help-center ref | — | — | KB auto-save failure is only logged |

The channel list (stage 5) is fetched before the Resolver on every run, whether or not a handoff turns out to be needed (pipeline.js:158-164). Stage details: overview §5, §6.

### 2.3 Card, buttons and modals

The card is built by `buildResponseBlocks` (blocks.js:232); its layout comes from Intake's intent (`layoutFor`, answer-layout.js). Buttons are handled in `src/index.js`:

| Button / view | `action_id` / `callback_id` | Handler | Opens / does |
|---|---|---|---|
| 📋 Full steps | `view_full_steps_modal` | index.js:97 | `cardModalView('steps')` from the card store |
| 📝 Draft | `view_draft_modal` | index.js:110 | `cardModalView('draft')` from the card store |
| 🔍 Sources | `view_sources_modal` | index.js:82 | `buildSourcesModal` from the JSON in the button value |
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
| 3.1 | Answer card layouts | Guide (how-to, setup: answer first, "Start here" only when the answer names that article), Answer (policy, troubleshooting), full layout (unclear / no intent); header, steps, channel line, `Sources:` fallback line | blocks.js:232-387, answer-layout.js | — | — | Legacy answer card (:463), Intent-driven card (:873), Answer layout helpers (:5765), Block Kit clamping (:2802), Edge Cases (:1137) |
| 3.2 | Sources button and modal | Refs packed into the button value (< 2,000 chars), modal lists Root Cause and refs | blocks.js:165-184, 429-442, 697-763; index.js:82 | — | — | Sources Modal (:1477), Sources Button (:1540) |
| 3.3 | Full steps and Draft | Modals rebuilt from the in-memory card store; "Answer expired" after `CARD_TTL_MS` or a restart | card-store.js, card-modals.js, blocks.js:765-810; index.js:97, 110 | `CARD_TTL_MS` | — | Card modals (:5902), Card store (:6035), Step number escaping (:6103), Card buttons after a fast answer (:5536) |
| 3.4 | Wrong Answer feedback | Modal → pending record → review card → Approve moves it into the corrections pool the Resolver reads | blocks.js:574-630, feedback-submission.js, feedback.js, review-actions.js:22 | `FEEDBACK_REVIEW_CHANNEL_ID` (+ 2 legacy aliases), `MODERATOR_USER_IDS` | `feedback-pending.json`, `feedback.json` | Feedback Module (:1197), Feedback Moderation (:1253), Moderation authorization (:1791) |
| 3.5 | Moderation | Only listed Slack users may Approve/Reject; unset list refuses everyone | moderation.js, review-actions.js | `MODERATOR_USER_IDS` | — | Moderation authorization (:1791) |
| 3.6 | Knowledge nominations | Slow, well-sourced, no-handoff first answers are proposed to the review channel; Approve writes an `[auto]` entry | mention.js:108-131, nominations.js, knowledge-writer.js:188 | `KNOWLEDGE_MIN_MS`, `FEEDBACK_REVIEW_CHANNEL_ID`, `MODERATOR_USER_IDS` | `nominations-pending.json`, `knowledge.md` | Nominations (:1671), Moderation authorization (:1791) |
| 3.7 | Knowledge base file | `knowledge.md` read whole into every Resolver prompt and the grounding word set; help-center hits auto-appended as `[kb]` (unreviewed) | knowledge.js, knowledge-writer.js, pipeline.js:155, 226-233, answerer.js:25, grounding.js:51 | — | `knowledge.md` | Knowledge Writer (:1607), pipeline (:2986) |
| 3.8 | Grounding check | Replaces an unsupported or hedging diagnosis with "Root cause unclear"; drops unsupported steps | grounding.js | — | reads `knowledge.md` (through the pipeline) | pipeline (:2986) |
| 3.9 | Handoff channel suggestion | When another team is needed, one fast-model call picks a channel or up to 3 suggestions from `conversations.list` | handoff-channels.js, handoff-chooser.js, blocks.js:209-230 | `SLACK_USER_TOKEN` (or `SLACK_BOT_TOKEN`) | — | handoff channels (:2854) |
| 3.10 | Thread follow-ups | Later messages in a thread with history get a short chat reply (`buildThreadReplyBlocks`), never a clarifying question | mention.js:209-260, conversation.js, blocks.js:186 | `CONVERSATION_TTL_MS` | — | Conversation History (:1203), quality shadow recorder (:4991, thread follow-up case) |
| 3.11 | Clarifying question | Low-confidence first message gets one question (generic one if Intake gave none or a non-string; Intake's own fallback text if Intake failed) | pipeline.js:106-112, blocks.js:632 (`buildFollowUpBlocks`) | — | — | pipeline (:2986), buildFollowUpBlocks — label param (:2030), Slack mrkdwn safety (:434) |
| 3.12 | DM welcome, session card, New chat | Welcome card on `app_home_opened` (once per user per process), session card on New chat, prompt in the card thread | dm.js, blocks.js:453-496 | — | — | Welcome Card & Session Card (:1085) (builders only; no handler test) |
| 3.13 | Auto-answer watcher (owner's personal feature) | Reads top-level posts in a source channel (skips posts under 8 characters; no rate limit, no cache), posts a compact draft into a target channel, and seeds thread history for both the source post and the draft, so a later @mention in either thread gets a chat reply instead of a card (auto-answer.js:7, 34, 106-111) | auto-answer.js, blocks.js:812 | `AUTO_ANSWER_ENABLED`, `AUTO_ANSWER_SOURCE_CHANNEL`, `AUTO_ANSWER_TARGET_CHANNEL` | writes `knowledge.md` through the pipeline | auto-answer (:3266) |
| 3.14 | Help card | `@bot help` posts one help card | mention.js:198, blocks.js:649 | — | — | Help Blocks (:1465) |
| 3.15 | Accounting redirect | Keyword match posts a redirect to `#ask-partner-enabled-accounting-integrations` | accounting-filter.js, mention.js:187, blocks.js:498 | — | — | Accounting Filter (:192), Legacy answer card (:463) |
| 3.16 | Answer cache | 50 entries, FIFO, 1 h TTL, only answers that took ≥ 30 s; two keys (raw and cleaned question) | cache.js, mention.js:263, 337-340 | `CACHE_TTL_MS`, `CACHE_MIN_MS` | — | Cache (:1104), cache two-key (:2758), transient cache fields (:2775) |
| 3.17 | Search progress placeholder | Rows for help center, Confluence, Jira and a status line, edited in place | blocks.js:522-547, 872-936, mention.js:133-158 | — | — | buildProgressBlocks (:2094) |
| 3.18 | Slack mrkdwn safety | Model text escaped; links only to allow-listed `https` hosts | mrkdwn.js | — | — | Slack mrkdwn safety (:434) |
| 3.19 | Quality shadow layer | Off by default. When on, writes a metadata-only evidence record per first answer; nothing reads it | quality/*, mention.js:346 | the six `QUALITY_*` | `quality-shadow.jsonl`, `quality-audit.jsonl` | quality config/privacy (:3508) through quality shadow recorder (:4991), Source sensitivity policy (:447) |
| 3.20 | CLI simulator | Real pipeline in a terminal, `/wrong`, `/feedback`; uses the real `data/` | cli.js | `ANTHROPIC_API_KEY` and everything the pipeline reads | writes `feedback-pending.json`, `knowledge.md`; reads `feedback.json` | none |
| 3.21 | Fixture runners | Live prompt checks: 13 Intake, 3 evaluator, 3 Resolver fixtures | scripts/run-*-fixtures.js, test/fixtures/*.json | `ANTHROPIC_API_KEY`, `INTBOT_*` | — | none (they are the check) |
| 3.22 | Smoke scripts and log watcher | One live help-center search; Atlassian token check; live `[pipeline]` summary | scripts/smoke-*.js, scripts/watch-pipeline.js | `ANTHROPIC_API_KEY`, `ATLASSIAN_*`, `WATCH_WINDOW` | — | none |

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
| `test.js` | The whole unit suite: plain `assert`, mocked `fetch`, no network; about 50 `🔹` sections; exit code 1 on any failure. 1485 asserts at this commit |

### 4.2 `src/` entry point and handlers

| File | Purpose | Exports |
|---|---|---|
| `src/index.js` | Startup: dotenv, required-env check (exits on missing `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `ANTHROPIC_API_KEY`, :24-30), Bolt app (Socket Mode iff `SLACK_APP_TOKEN`, :33), registers the three handlers, all button/modal handlers (§2.3), 15-minute prune of cache and thread history (:209), a `/health` block that never registers (:219-231), startup logs and the stuck-review-card retry (:234-275), SIGTERM/SIGINT wait 10 s then exit (:278-285) | none |
| `src/handlers/mention.js` | `handleQuery`, the shared mention/DM flow (§2.1), and the `app_mention` registration | `stripTransient`, `withRequestContext`, `handleQuery`, `registerMentionHandler` |
| `src/handlers/dm.js` | DM entry: `app_home_opened` welcome card, `new_chat`, `start_chat_thread`, DM messages → `handleQuery` with `isDm: true` | `registerDmHandler` |
| `src/handlers/auto-answer.js` | Owner's personal channel watcher (§3.13); registered only when enabled and both channels set; startup membership check | `shouldSkipMessage`, `handleAutoAnswer`, `verifyChannelAccess`, `registerAutoAnswerHandler` |

### 4.3 `src/claude/` — pipeline, model calls, search

| File | Purpose | Exports |
|---|---|---|
| `src/claude/pipeline.js` | Orchestrates the stages (§2.2), 60 s cap, generic clarifying question, Resolver retry, capped follow-up fallback, ref merge, `[kb]` auto-save | `runPipeline`, `mergeFoundRefs` |
| `src/claude/interpreter.js` | Intake call (fast alias, 15 s, 2 attempts, fallback result) | `runInterpreter` |
| `src/claude/evaluator.js` | "Is round 1 enough?" call (fast alias, 15 s); any error → sufficient | `runEvaluator` |
| `src/claude/answerer.js` | Resolver and Reply calls (`answerModel()`, `CLAUDE_TIMEOUT_MS`, max_tokens 4096); appends `[TEAM KNOWLEDGE]`, the research blocks and past corrections to the Resolver input | `runResolver`, `runReply` |
| `src/claude/handoff-chooser.js` | Raw fast-alias call used to choose the handoff channel (15 s, max_tokens 128) | `completeHandoffChoice` |
| `src/claude/search-executor.js` | Adds any missing source to the plan (all four always searched) and runs the sources in parallel with progress events | `ensureSourceCoverage`, `executeSearchPlan` |
| `src/claude/atlassian-search.js` | Confluence (IPD space, top 5, page bodies up to 16,000 chars, 15 s) and Jira (`rest/api/3/search/jql`, top 5, 8 s); Basic auth; `ATATT…` tokens go through `api.atlassian.com` with the cloud id | `searchConfluence`, `searchJira`, `isScopedAtlassianToken`, `atlassianResourceUrl`, `clearAtlassianCloudId` _(test)_ |
| `src/claude/kb-search.js` | Help-center search: `web_search_20250305` through the gateway, `help.servicetitan.com` only, top 5, 15 s; refs carry no snippet | `searchKnowledgeBase` |
| `src/claude/anthropic-config.js` | Gateway origin and model aliases; `INTBOT_GATEWAY_URL` / `INTBOT_MODEL` overrides; SDK options with `maxRetries: 0` | `HAIKU_MODEL` (= `integrationsbot-internal/chat-model-fast`), `SONNET_MODEL` (= `integrationsbot-internal/chat-model`), `messagesUrl`, `answerModel`, `anthropicClientOptions` |
| `src/claude/answer-schema.js` | The answer field contract shared by pipeline, answerer, prompts, quality layer and tests | `CONFIDENCE_VALUES`, `STEP_TAGS`, `INVOLVEMENT_WHO`, `RESOLVER_FIELDS`, `REPLY_FIELDS`, `RETIRED_ROLE_FIELDS`, `NON_MODEL_FIELDS`, `customerWasMentioned`, `retiredRoleFieldsIn` _(test)_, `missingResolverFields` _(test)_ |
| `src/claude/grounding.js` | Evidence word set and the grounded-diagnosis check (§3.8) | `UNGROUNDED_DIAGNOSIS`, `UNGROUNDED_STEP`, `evidenceWords`, `answerIsGrounded`, `applyGrounding` |
| `src/claude/prompts.js` | JSON parsing of model replies (fences stripped; raw text logged at debug, and in full on a parse failure) and the history summary of an answer | `parseClaudeResponse`, `summarizeResultForHistory` |
| `src/claude/prompts/interpreter.js` | Intake system prompt (intent, entities, confidence, search plan) | `INTERPRETER_PROMPT` |
| `src/claude/prompts/evaluator.js` | Evaluator system prompt | `EVALUATOR_PROMPT` |
| `src/claude/prompts/resolver.js` | Resolver system prompt (answer JSON, hard rules, common integration knowledge list) | `RESOLVER_PROMPT` |
| `src/claude/prompts/reply.js` | Reply system prompt (paste-ready customer message) | `REPLY_PROMPT` |

### 4.4 `src/slack/` — cards, stores, feedback, knowledge, Slack APIs

| File | Purpose | Exports |
|---|---|---|
| `src/slack/blocks.js` | Every Block Kit builder (936 lines): answer card and layouts, follow-up reply, welcome/session cards, accounting redirect, placeholder and progress, error card, feedback modal, clarifying-question card, help card, Sources modal, Full steps/Draft/expired modals, auto-answer draft; button values with size caps | `buildThreadReplyBlocks`, `buildResponseBlocks`, `buildWelcomeCard`, `buildSessionCard`, `buildAccountingRedirectBlocks`, `buildThinkingBlocks`, `buildErrorBlocks`, `buildFeedbackModal`, `buildFollowUpBlocks`, `buildHelpBlocks`, `buildSourcesModal`, `buildFullStepsModal`, `buildDraftModal`, `buildExpiredModal`, `buildAutoAnswerBlocks`, `buildProgressBlocks` |
| `src/slack/answer-layout.js` | Pure helpers for the intent-driven card: layout choice, guide link, sentence trimming, one-line steps | `layoutFor`, `pickGuide`, `trimToSentences`, `oneLineStep` |
| `src/slack/card-store.js` | In-memory store of rendered cards (12-hex id, `CARD_TTL_MS`, max 300) | `rememberCard`, `getCardById`, `cardStoreSize` _(test)_, `forgetCard` _(test)_ |
| `src/slack/card-modals.js` | Resolves a Full steps / Draft click to its modal, or "Answer expired" | `cardModalView` |
| `src/slack/cache.js` | Answer cache (FIFO, 50 entries, `CACHE_TTL_MS`) with hit/miss stats | `getCached`, `setCached`, `setCachedMulti`, `deleteCache`, `pruneExpired`, `cacheStats` |
| `src/slack/conversation.js` | In-memory thread history (20 messages, `CONVERSATION_TTL_MS`) | `getHistory`, `hasHistory`, `appendToHistory`, `pruneConversations` |
| `src/slack/mrkdwn.js` | `escapeMrkdwn` and the link allow-list (`servicetitan.slack.com`, `servicetitan.atlassian.net`, `help.servicetitan.com`, https only) | `escapeMrkdwn`, `safeSlackLink` |
| `src/slack/search-client.js` | Slack Web API `search.messages` with the user token; keeps public-channel matches only; 8 s | `searchSlackMessages` |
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

### 4.7 `test/` and `scripts/`

| File | Purpose |
|---|---|
| `test/setup-env.js` | Imported first by `test.js`: deletes ambient `INTBOT_*`, `QUALITY_*`, `AUTO_ANSWER_*`, Slack/Atlassian tokens, timeouts and other overrides, and points dotenv at a file that does not exist |
| `test/fixtures/interpreter-queries.json` | 13 Intake fixtures (used only by `run-interpreter-fixtures.js`) |
| `test/fixtures/evaluator-queries.json` | 3 evaluator fixtures |
| `test/fixtures/answerer-queries.json` | 3 Resolver fixtures |
| `scripts/run-interpreter-fixtures.js` | Runs the Intake fixtures against the live gateway; exit 1 on a failed check |
| `scripts/run-evaluator-fixtures.js` | Same for the evaluator |
| `scripts/run-answerer-fixtures.js` | Same for the Resolver (its `forbidden_fields` check is documentation only: `runResolver` strips those fields) |
| `scripts/smoke-kb-search.js` | One live help-center search with diagnostics for 401/403/429; prints only "set (N chars)" for the key |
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

Every variable the code reads (grep of `process.env` / `env.` in `src`, `cli.js`, `scripts`, `test`, plus the six `QUALITY_*` names read by name in `src/quality/config.js`). Descriptions for operators are in the [README table](../README.md#environment-variables); this table adds where each is read.

| Name | Default | Read in | Effect |
|---|---|---|---|
| `SLACK_BOT_TOKEN` | required | index.js:24, 36; handoff-channels.js:116 | Bot token; also the channel-list token when `SLACK_USER_TOKEN` is unset or the placeholder |
| `SLACK_SIGNING_SECRET` | required | index.js:24, 37 | Request signing; required in both modes |
| `ANTHROPIC_API_KEY` | required | index.js:24; anthropic-config.js:22; kb-search.js:18; cli.js:140; all four model scripts | Gateway token (`x-api-key`) |
| `SLACK_APP_TOKEN` | unset | index.js:33, 41 | Set → Socket Mode; unset → HTTP mode |
| `PORT` | `3000` | index.js:235 | HTTP mode port |
| `LOG_LEVEL` | `info` | index.js:47; prompts.js:15 | `debug` → Bolt debug logs and raw model reply logging |
| `SLACK_USER_TOKEN` | unset | search-client.js:13; handoff-channels.js:116; index.js:227, 270 | Slack search and the channel list; `xoxp-replace-me` counts as unset |
| `ATLASSIAN_EMAIL` | unset | atlassian-search.js:24; index.js:228, 271; smoke-atlassian.js:4 | Basic-auth user |
| `ATLASSIAN_CONFLUENCE_API_TOKEN` | unset | atlassian-search.js:26; index.js; smoke-atlassian.js | Confluence token |
| `ATLASSIAN_JIRA_API_TOKEN` | unset | atlassian-search.js:27; index.js; smoke-atlassian.js | Jira token |
| `ATLASSIAN_API_TOKEN` | unset | atlassian-search.js:27; index.js; smoke-atlassian.js | Fallback token for either product |
| `ATLASSIAN_BASE_URL` | `https://servicetitan.atlassian.net` | atlassian-search.js:20; smoke-atlassian.js:7 | Atlassian site |
| `ATLASSIAN_CLOUD_ID` | looked up from the site | atlassian-search.js:42 | Needed for `ATATT…` (scoped) tokens |
| `INTBOT_GATEWAY_URL` | `https://servicetitanint.truefoundry.cloud/api/llm` | anthropic-config.js:8 | Gateway origin |
| `INTBOT_MODEL` | `integrationsbot-internal/chat-model` | anthropic-config.js:17 | Resolver and Reply alias (the fast alias has no override) |
| `CLAUDE_TIMEOUT_MS` | `90000` | answerer.js:8 | Resolver/Reply per-call timeout; above 60000 it has no effect |
| `CACHE_TTL_MS` | `3600000` | cache.js:13 (read once at import) | Answer cache lifetime |
| `CACHE_MIN_MS` | `30000` | mention.js:337 | Faster answers are not cached |
| `CARD_TTL_MS` | `86400000` | card-store.js:8 (read per call) | Full steps / Draft lifetime |
| `KNOWLEDGE_MIN_MS` | `30000` | mention.js:109 | Faster answers are not nominated (does not gate `[kb]`) |
| `CONVERSATION_TTL_MS` | `14400000` | conversation.js:12 | Thread history lifetime |
| `RATE_LIMIT_MAX` | `5` | rate-limiter.js:8 | Questions per user per window |
| `RATE_LIMIT_WINDOW_MS` | `60000` | rate-limiter.js:7 | Rate-limit window |
| `FEEDBACK_REVIEW_CHANNEL_ID` | unset | feedback-channel.js:14 | Review channel for feedback and nominations; unset → neither is posted |
| `FEEDBACK_CHANNEL`, `FEEDBACK_CHANNEL_ID` | unset | feedback-channel.js:15-16 | Legacy aliases of the above |
| `MODERATOR_USER_IDS` | unset | moderation.js:3 (as `env.MODERATOR_USER_IDS`, `env` = `process.env`) | Who may Approve/Reject; unset → nobody |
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
| `DOTENV_CONFIG_PATH` | set by the tests | test/setup-env.js:16 | Test-only: points dotenv at a missing file so `.env` is never loaded |

Ambient `ANTHROPIC_BASE_URL` and `ANTHROPIC_MODEL` are deliberately not read (anthropic-config.js:5-6). `ES_MCP_URL` / `ES_MCP_TOKEN` appear commented in `.env.example` as parked; no code reads them.

---

## 6. Data files

All under `./data/` relative to the working directory (`process.cwd()`), git-ignored. Everything here is the owner's data: back it up before deleting anything.

| Path | Written by | Read by | Caps / retention | Code |
|---|---|---|---|---|
| `data/feedback-pending.json` | Wrong Answer submits, CLI `/wrong` | Approve/Reject, startup retry | 200 records, oldest dropped | feedback.js:20-24 |
| `data/feedback.json` | Approve | Resolver prompt (up to 5 relevant corrections), CLI `/feedback` | 500 records, oldest dropped | feedback.js:23, 332 |
| `data/nominations-pending.json` | `nominateResponse` | Approve/Reject | none, no expiry | nominations.js:26 |
| `data/knowledge.md` | `[kb]` auto-save (every run with help-center hits, unreviewed), approved nominations (`[auto]`) | Every Resolver call (whole file), grounding | none; warning on each reload above 20 KB | knowledge.js:14-16, knowledge-writer.js:19 |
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
| Slack Web API (user token) | `search.messages`, `conversations.list` | `SLACK_USER_TOKEN` (`conversations.list` falls back to `SLACK_BOT_TOKEN` when it is unset or the placeholder) | search-client.js, handoff-channels.js |
| ServiceTitan AI Gateway | `POST {INTBOT_GATEWAY_URL}/v1/messages` with the aliases `integrationsbot-internal/chat-model` (Resolver, Reply) and `integrationsbot-internal/chat-model-fast` (Intake, evaluator, handoff choice, help-center search); `web_search_20250305` tool for the help center | `ANTHROPIC_API_KEY` | anthropic-config.js and the stage files |
| Atlassian Confluence | `rest/api/search` (CQL, IPD space), `rest/api/content/{id}?expand=body.storage` | `ATLASSIAN_EMAIL` + Confluence token | atlassian-search.js |
| Atlassian Jira | `rest/api/3/search/jql` | `ATLASSIAN_EMAIL` + Jira token | atlassian-search.js |
| Atlassian site | `/_edge/tenant_info` (cloud id lookup, unauthenticated) | none | atlassian-search.js:41-50 |
| ServiceTitan help center | reached only through the gateway's `web_search` tool | — | kb-search.js |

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
| Add a search source | Write `search<Name>(query, { signal })` returning `{ text, refs }` or `null`; add it to `SOURCE_FUNCS` and `REQUIRED_SOURCES` in search-executor.js; give it a timeout; add a `[<NAME> RESULTS]` block in `appendResearchBlocks` (answerer.js:23); add the source name to the Intake prompt's source enum; decide where its refs go on the card (`mergeFoundRefs`, blocks.js Sources) and add tests in `search-executor` _(steps inferred from how the four existing sources are wired)_ |
| Change a model alias | Resolver/Reply: set `INTBOT_MODEL` and restart. The fast alias is the constant `HAIKU_MODEL` in anthropic-config.js:2 (code change). The gateway accepts only its configured aliases; a raw model name gets a 403 (per the README) |
| Change the gateway | `INTBOT_GATEWAY_URL` (origin only; `/v1/messages` is appended) |
| Read logs | stdout/stderr of the process. Useful prefixes: `[pipeline]` (stage timings, aborts on stderr), `[search]` (per-source timings), `[query]`, `[cache]`, `[startup]`, `[feedback]`, `[nominations]`, `[kb-search]`, `[atlassian]`, `[handoff]`, `[auto-answer]`. Live summary: `npm start 2>&1 \| node scripts/watch-pipeline.js` |
| Approve corrections / nominations | Set `MODERATOR_USER_IDS` to your Slack user id, set `FEEDBACK_REVIEW_CHANNEL_ID`, invite the bot to that channel, restart, click Approve/Reject on the cards |
| Check prompt quality after a prompt edit | `node scripts/run-interpreter-fixtures.js` (and the evaluator/answerer runners); live calls, costs gateway credits |

---

## 9. Known limits and open decisions

The full list, with evidence, a recommendation and the cost of leaving each alone, is in [docs/TIDY-UP-NOTES.md, "Open decisions"](TIDY-UP-NOTES.md#open-decisions). Short index of the ones that touch the code:

| Limit | Where |
|---|---|
| Nobody can Approve/Reject while `MODERATOR_USER_IDS` is unset | moderation.js:1-13 |
| `knowledge.md` grows without limit from unreviewed `[kb]` lines and is sent whole to every Resolver call | pipeline.js:226-233, answerer.js:25, knowledge.js:16 |
| Quality layer is dormant and write-only | quality/*, mention.js:346 |
| Handoff list includes private channels, up to 2,000 channels, fetched on every run | handoff-channels.js:119-178, pipeline.js:158-164 |
| CLI `/wrong` writes the real pending-feedback file | cli.js:208 |
| `GET /health` never registers | index.js:219-231 |
| `CLAUDE_TIMEOUT_MS` above 60 s does nothing | answerer.js:8, pipeline.js:12 |
| Feedback, nominations and knowledge store raw text unscrubbed; DM answers can be nominated | feedback.js:106, nominations.js:129, mention.js:354 |
| Scoped-token detection is a prefix check | atlassian-search.js:15-17 |
| Auto-answer: unescaped fallback text, double processing of a post that also mentions the bot, a dead accounting branch | auto-answer.js:96, 27-37, 83 |
| Welcome card re-posts after each restart; `help` counts against the rate limit; shutdown does not call `app.stop()` | dm.js:6-13, mention.js:176-206, index.js:278-282 |
