---
name: integrationsbot
description: Use when changing IntegrationsBot (this Slack bot), its pipeline, answer schema, Block Kit cards, prompts, search, feedback, or tests. Read before editing src/, test.js, or docs that describe the bot.
---

# IntegrationsBot

Internal Slack bot for ServiceTitan integrations support people who own the case. One audience. There is no CSA mode and no Specialist mode.

This file is the edit contract: the rules a change must keep. What the bot does in detail (limits, caches, data files, card layouts, flows) is in `docs/functionality-overview.md`. Setup and environment variables are in `README.md`.

## Standing plan

Memorized 2026-10-02. Full writeup: `docs/superpowers/plans/2026-10-02-no-channel-posts.md`.

The bot answers in the thread or DM where someone asked. It does not post a handoff, a draft, or an answer into any other team's channel. It names the channel that should receive the issue, or a few suggestions when no single channel owns it, and it gives one draft to paste there: the diagnosis, the steps, and the customer message when there is one. A person posts that draft.

Do not add a button or action that calls `chat.postMessage` into a destination channel or back into a source thread. There is no Send handoff button and no Post to thread button.

What the bot does post, all intentional:

- The answer, clarifying question, follow-up reply, help card, accounting redirect, greeting, rate-limit notice, or error, in the thread or DM where someone asked.
- In the review channel (`FEEDBACK_REVIEW_CHANNEL_ID`): Wrong Answer review cards, knowledge nomination cards, updates to those cards after Approve or Reject, and the "Knowledge entry approved and saved" or write-failure alert after a nomination approval.
- DMs to the person who sent Wrong Answer feedback: saved, could not save, approved, or not applied. An ephemeral "not authorized" reply to a non-moderator who clicks Approve or Reject.
- In the bot's DM: the welcome card on `app_home_opened`, a session card on New chat, and the thread prompt on "Ask an integration question".
- Auto-answer (only when `AUTO_ANSWER_ENABLED=true`): a private draft into `AUTO_ANSWER_TARGET_CHANNEL`, plus a short notice there when the pipeline fails or wants to clarify. Nothing is posted back into the source thread.

Channel choice stays. A Haiku call reads the issue against `conversations.list`. One clear listed channel is `channel`, with `suggestions` empty. When several listed channels could receive it, `channel` is null and `suggestions` holds up to 3 of them. Unlisted names are dropped. A failed choice or no fit means both are empty. Channel names are not hardcoded.

Follow-ups pass `[PRIOR CASE]` and must not repeat steps already given. The first answer is the case card. From the next message in that thread, the bot is a chat: one reply, the summary with the sources it names linked, and no new case card.

Accounting stays a keyword redirect in the asking thread. The bot does not post into that channel.

## Runtime

Node.js ESM (`import` / `export`), Node 20.3 or newer. Entry `src/index.js`. Tests are plain `assert` in `test.js`.

```bash
node test.js
```

Zero failures before a PR. `npm test` is the same command. The suite is hermetic: `test/setup-env.js` strips ambient overrides and `.env`, and tests that write data files use temp files. Keep it that way: a new test that writes must point the writer at a temp file.

## Pipeline

`runPipeline({ rawQuery, threadHistory, onProgress, allowClarify, allowWeb, allowCases })` in `src/claude/pipeline.js`. No `role` argument. `allowWeb` and `allowCases` default to true; the auto-answer watcher passes false for both.

1. **Intake** — `runInterpreter` (Haiku). Returns a clarifying question only when `allowClarify` is true and `question_confidence` is `low`; if Intake gave no question text, the pipeline uses a generic one. Follow-ups pass `allowClarify: false`. It also writes `entities.third_parties`, an `alt_query` for Slack, Confluence, Jira and cases (never the help center or web), and the `web` and `cases` queries.
2. **Research** — `executeSearchPlanDetailed` (`executeSearchPlan` returns only the results), then `runEvaluator`. `ensureSourceCoverage` makes the first plan include Confluence, Jira, Slack, and the help center, even when Intake omitted one; it never adds `web` or `cases`. Per question: Slack 10 results (message cap 1,500; replies of the top 4 threads, the oldest 10, 600 each, needs the user-token scope `channels:history`), Confluence 8 (IPD space only; body cap 16,000), help center 8 (article text for the top 4 from `help.servicetitan.com` only, cap 6,000), Jira 8 (description for the top 3, cap 1,200), the open web (`web-search.js`: at most 3 searches, no domain lock, 20 s, sanitised query, off with `WEB_SEARCH_ENABLED=false`), and past support cases (`cases-search.js`: Snowflake SQL API, 6 s, off unless `CASES_ENABLED=true` and the four `SNOWFLAKE_*` settings are set). A token starting with `ATATT` is scoped: that call goes to `api.atlassian.com` with the site cloud id. `ATLASSIAN_CONFLUENCE_API_TOKEN` and `ATLASSIAN_JIRA_API_TOKEN` override `ATLASSIAN_API_TOKEN` for that app. Slack search is the Web API `search.messages` with `SLACK_USER_TOKEN`; only channels Slack marks public are kept. Each source ends `ok`, `empty`, `failed` or `skipped`. Every ref carries a `date` read from the source's own field (never from model text); results are sorted fresh, then aging or undated, then old, within each source (`freshness.js`). The Evaluator sees a condensed, dated view and may refine at most 3 sources (never `web`) once; round 2 starts only under 25 s and is merged into round 1 by URL (`research.js`), which also holds the 150,000-character research budget.
3. **Resolver** — `runResolver`. Diagnosis, steps, confidence, involvement. It sets `channel` to null. Then `attachCitedDates`, `_freshness` and `_coverage` are set from what the answer cites, and `applyGrounding`: the diagnosis is kept when its words are covered by the research (open-web and past-case results included), `knowledge.md`, or the thread history, including a plain-language reading of that research; words about searching and sources are neutral. Then `applyEvidenceCaps` (`coverage.js`) lowers `high` to `medium` for old evidence (newest cited source over 365 days), a failed source, or web-only or cases-only evidence. A step that does not touch that evidence is dropped. A diagnosis about something else, or one that hedges with "likely", "probably", "may be", or "could be", is replaced with the honest low-confidence handoff before Reply runs.
4. **Handoff channel** — one Haiku call (`integrationsbot-internal/chat-model-fast`, 15s, `maxRetries: 0`) reads the issue against every channel `conversations.list` returned. That list includes the private channels the token can see; whether it should is an open decision, so do not describe it as intended. It may name one listed channel, or up to 3 suggestions. A throw leaves both empty and does not fail the request. The call shares the pipeline abort signal. It runs only when involvement is needed and the channel list is non-empty.
5. **Reply** — `runReply` only when `customerWasMentioned(interpreterResult)` is true (`entities.customer_mentioned === true`). Reply emits `customer_message` only, and only from facts Resolver and Research already produced. Reply never receives the web or case blocks; it sees the Resolver's diagnosis and steps, so keeping case-derived wording out of a draft rests on the Reply prompt and the pattern-based draft guard. The guard (`mentionsExternalEvidence` in `src/claude/external-claims.js`) drops a draft that mentions past cases, "ServiceTitan has not verified", or a web source's host; a paraphrase that avoids those words is not caught. If Reply fails and the 60s cap has not fired, return the Resolver answer with no customer draft. If the cap has fired, the request still fails.

After the stages, every ref the searches returned is merged onto the answer by URL (case refs by case number), and the top 5 help-center refs are appended to `data/knowledge.md` as unreviewed `[kb]` lines. Web and case results never go into the knowledge file's `[kb]` auto-save (help-center refs only) or the quality layer, and the auto-answer watcher never searches them. A knowledge nomination takes its steps from the Resolver's text, which can paraphrase a case (`nominationFor` in `mention.js`), so nominations are skipped for web or case evidence: when `sources_used` includes `web` or `cases`, or the diagnosis or a step matches `mentionsExternalEvidence` (the draft guard's patterns). A paraphrase that avoids those words is not caught, and a moderator reads the entry before it is written.

Hard cap is 60 seconds (`HARD_CAP_MS`). One `AbortController` covers the whole run. Each model call uses `AbortSignal.any` with its own timeout. Anthropic clients set `maxRetries: 0`. Resolver may retry once on a transient error if the pipeline signal is still live and under 40 s have elapsed. If a capped follow-up Resolver is missing `issue_title`, or has neither steps nor a diagnosis, coerce to issue title `Not enough detail to resolve`, confidence `low`, one escalate step, and involvement engineering. A chat reply with a diagnosis and no new steps is kept. Channel stays null unless the handoff choice names a listed channel.

Models already chosen:

- Interpreter, evaluator, handoff channel, KB web search, open-web search: `integrationsbot-internal/chat-model-fast` (haiku-5-5)
- Resolver and Reply: `process.env.INTBOT_MODEL` or `integrationsbot-internal/chat-model` (sonnet-5-5)
- The gateway accepts only these aliases; a raw model name returns 403. `src/claude/anthropic-config.js` is the one place they are set.
- Every call goes to `INTBOT_GATEWAY_URL` (default `https://servicetitanint.truefoundry.cloud/api/llm`) plus `/v1/messages`, with `ANTHROPIC_API_KEY` as `x-api-key`. `INTBOT_GATEWAY_URL` and `INTBOT_MODEL` are the only overrides; ambient `ANTHROPIC_BASE_URL` and `ANTHROPIC_MODEL` are ignored on purpose.

Do not switch these to Opus or streaming unless the task says so. Every model call already sends `thinking: { type: 'adaptive' }` and `output_config: { effort }` through `reasoningOptions()` in `anthropic-config.js`: `effort` is `INTBOT_EFFORT` (`low`, `medium` or `high`; unset, empty or anything else is `low`, silently). `off` omits both fields; use it if the gateway or a model override rejects them. Thinking tokens count against `max_tokens`, so a new model call spreads `...reasoningOptions()` and sets a `max_tokens` with room for the answer (now: Intake and Evaluator 2048, Resolver and Reply 6144, handoff choice 512, help-center search 2048, open-web search 2500); a Resolver or Reply reply cut at `max_tokens` fails like a parse failure. Do not add SDK retries. KB search calls the Messages API with `web_search_20250305` scoped to `help.servicetitan.com`; open-web search uses the same tool with no domain lock. Leave that tool type unless a task is specifically about those searches.

Accounting is `isAccountingTopic` in `src/utils/accounting-filter.js`, before any model call. Redirect channel is `ACCOUNTING_REDIRECT_CHANNEL` (`#ask-partner-enabled-accounting-integrations`).

## Answer contract

`src/claude/answer-schema.js` is the field list. Import it. Do not invent names.

Resolver fields: `issue_title`, `integration_type`, `confidence` (`high`|`medium`|`low`), `diagnosis`, `steps` (`num`, `title`, `detail`, `tag` of `action`|`backend`|`verify`|`escalate`), `involvement` (`needed`, `who`, `reason`, `channel`), `slack_refs`, `atlassian_refs`, `kb_refs`, `sources_used`. Optional, only when cited: `web_refs`, `case_refs` (`OPTIONAL_RESOLVER_FIELDS`). The pipeline adds `_freshness` and `_coverage`; a model never writes them or a ref's `date`.

`involvement.needed === false` means `who` and `channel` are null. `needed === true` means `who` is `engineering`, `partner`, or `leads`. `settleInvolvement` then adds `suggestions` and may set `channel` from the live list. The card shows the name, or "Could go to" those suggestions. The bot does not post it.

Reply field: `customer_message` only. Resolver must not emit it. The pipeline attaches it after Reply.

Retired, and tests fail if present: `role`, `escalate_decision`, `channel_recommendation`, `agent_steps`, `findings_summary`, `suggested_channel_post`, `intro_message`.

Not model output: `customer_message` on the Resolver, `is_accounting_topic`, `clarifying_question`. Clarifying stays on Intake.

`src/claude/query.js` and `NEW_PIPELINE` are gone. Do not restore them.

## Slack card

`buildResponseBlocks(data, { isDm = false })` in `src/slack/blocks.js` builds the first answer. `layoutFor(data._intent)` in `src/slack/answer-layout.js` picks the layout: guide (`how-to`, `integration-setup`: the answer first, plus a "Start here" link only when the answer quotes that article's title), answer (`policy`, `troubleshooting`), or the full layout (missing or `unclear`). Layout details, button order, and the card store are in `docs/functionality-overview.md` §7. A follow-up uses `buildThreadReplyBlocks`. The freshness line and the could-not-check line (`noticeBlocks`, built from `_freshness` and `_coverage`, never model text), plus the "Searched:" line on a no-match answer, sit under the answer on every layout, the thread reply and the auto-answer draft. The compact Answer shows the first three diagnosis sentences plus the first later sentence that links a source (4 or fewer are shown whole). A Confluence or help-center title of one word is never a citation link target (the `pickGuide` rule). The auto-answer review card (`buildAutoAnswerBlocks`) does not render `customer_message`.

Invariants:

- No button posts into another channel. No Show Specialist Detail. No role filter on sources. `filterRefsForRole` does not exist.
- Escape user and model text with `escapeMrkdwn`; build links with `safeSlackLink` (HTTPS on the allowlisted ServiceTitan hosts only), and open-web links with `webLink` (public HTTPS pages only, in the Sources popup). Stay well under Slack's 50-block limit. Every button value stays under Slack's 2,000-character limit.
- Full steps and Draft read `src/slack/card-store.js` through `src/slack/card-modals.js`. `rememberCard(view)` returns a random 12-hex id carried as `_cardId`, which is transient and never cached. Full-layout cards are not stored. A missing card opens "Answer expired".

What sources can show, exactly:

- Slack refs come only from channels Slack marks public. Private channels, DMs, and group DMs are dropped before the answer and are never shown.
- The research text names only the sources that shaped it and links them when the host is allowlisted.
- The 🔍 Sources popup reads the full refs and the coverage rows from the card store (`sourcesModalView`): up to 10 rows per group, 12 for Atlassian, with dates, an Open web group (links only for public https pages) and a Past cases group (plain text, no link), then "What was checked". The button value is only the fallback once the card has expired (or for a full-layout card): at most 3 refs per type (falling back to 2, then 1, to fit), each URL cut to 150 characters, title to 60, and the diagnosis to 300.
- The compact cards add a `Sources:` line (up to 3 links) when refs exist and nothing on the card links one. Its link labels are the ref titles, and a Slack ref's title is the message text (up to 200 characters), so public Slack message text can appear on the card. The Sources popup shows the full title of a Slack, Atlassian or help-center ref (an open-web title is cut to 120 characters); only the button-value fallback cuts titles to 60 characters.

Mention handler is `src/handlers/mention.js`. It does not read Slack titles or detect a role. Help is `buildHelpBlocks` for everyone.

Wrong Answer corrections and knowledge nominations are human-approved: only users in `MODERATOR_USER_IDS` can Approve or Reject, and with it unset every click is refused. The `[kb]` auto-save into `data/knowledge.md` is not reviewed, and the whole file goes into every Resolver prompt.

Quality shadow records do not store a role. Sources that used to be marked `specialist_only` are `internal`: they still show on the card, and they do not become customer-facing knowledge by themselves. Old shadow rows that still say `specialist_only` are read as `internal`.

## Where to edit

| Change | File |
|---|---|
| Field names | `src/claude/answer-schema.js` first, then every consumer |
| Stage prompts | `src/claude/prompts/interpreter.js`, `evaluator.js`, `resolver.js`, `reply.js` |
| Model calls | `src/claude/interpreter.js`, `evaluator.js`, `answerer.js` (Resolver, Reply), `handoff-chooser.js`, `kb-search.js`, `web-search.js`; aliases, gateway URL and `reasoningOptions` in `anthropic-config.js` |
| Stage order, cap, Reply gate, grounding | `src/claude/pipeline.js`, `src/claude/grounding.js` |
| Search | `src/claude/search-executor.js`, `atlassian-search.js`, `kb-search.js`, `src/claude/web-search.js`, `src/claude/cases-search.js`, `src/slack/search-client.js` |
| Dates, age bands, caps, coverage, research budget | `src/claude/freshness.js`, `src/claude/coverage.js`, `src/claude/research.js` |
| Text caps and scrubbing | `src/utils/text.js` (`cutText`), `src/utils/scrub.js` |
| Handoff channel | `src/slack/handoff-channels.js`, `src/claude/handoff-chooser.js` |
| Fast paths, cache use, delivery, nomination trigger | `src/handlers/mention.js` |
| DM welcome, session, New chat | `src/handlers/dm.js` |
| Auto-answer (owner's personal feature; change only when asked) | `src/handlers/auto-answer.js` |
| Card layout | `src/slack/blocks.js`, `src/slack/answer-layout.js` |
| Full steps and Draft | `src/slack/card-modals.js`, `src/slack/card-store.js` |
| Button and modal handlers | `src/index.js` |
| Escaping and link allowlist | `src/slack/mrkdwn.js` |
| Wrong Answer feedback and moderation | `src/slack/feedback.js`, `feedback-submission.js`, `review-actions.js`, `moderation.js`, `src/utils/feedback-channel.js` |
| Nominations and the knowledge file | `src/slack/nominations.js`, `knowledge-writer.js`, `knowledge.js` |
| Answer cache, thread history, rate limit | `src/slack/cache.js`, `conversation.js`, `src/utils/rate-limiter.js` |
| Accounting redirect | `src/utils/accounting-filter.js` |
| Quality shadow layer | `src/quality/*`, `src/slack/source-policy.js` |
| Assertions | `test.js`, `test/setup-env.js`, `test/fixtures/` |

A new answer field lands in the schema, the prompt, the pipeline, the card, and tests in the same change. A new stage shares the pipeline abort signal and the 60s cap.

## Decisions / parked

Decided, do not undo unless the user asks:

- Customer Support Advocates and the Specialist audience are gone. Do not restore them. Escalation means another team, not "find an Integrations Specialist."
- Do not hardcode a map of issue types to channel names. The live channel list is the source.
- Do not post a handoff, a draft, or an answer into a channel other than the conversation that asked, except the private auto-answer target channel.

Parked, not to be started unless the user asks again:

- Audit logs. `docs/superpowers/specs/2026-04-23-kibana-audit-log-design.md` is the old writeup. It is not the plan. It puts a routing button in front of every new mention and calls `query.js`, which is gone. If this is resumed, Intake gets an `audit` intent, that path calls Elasticsearch MCP, and troubleshooting stays on Resolver and Reply. Reserved env names, unread by the bot: `ES_MCP_URL` (`https://es-aux-mcp.st.dev/mcp`) and `ES_MCP_TOKEN` (unset).
- CSA or Specialist roles.
- Step-level source lines under each step.

Open, waiting on the owner (describe the code as it is; do not present these as intended): private channels in the handoff channel list; the `GET /health` block in `src/index.js` that never registers; whether the `[kb]` auto-save should keep writing unreviewed lines into `knowledge.md`; the gateway owner's confirmation that open-web search may use the `integrationsbot-internal` account; the data owner's sign-off on sending support-case text to the gateway; the first check of the cases source against a real Snowflake. Do not describe web search or past cases as approved or live.

## Style

No comments unless the WHY is non-obvious. No error handling for cases that cannot happen. No CommonJS. A new character cap on text bound for a model prompt or a Slack block cuts with `cutText`, never a bare `.slice(0, n)`; request strings to the Evaluator, Resolver and Reply go through `.toWellFormed()`.
