# IntegrationsBot — ServiceTitan Integrations Support

Internal Slack bot for ServiceTitan integrations support people who own the case. Someone mentions `@IntegrationsBot` in a channel or sends it a DM, and the bot answers in that same thread: it searches Confluence (the Internal Product Documentation space), Jira, public Slack channels, the ServiceTitan help center, the open web, and, when configured, past support cases, then posts a card with what is going on, the steps to take, and, when another team should take the case, the channel to take it to and a draft to paste there. Accounting integrations (QuickBooks, Sage Intacct, NetSuite, Xero, and similar) get a keyword redirect to `#ask-partner-enabled-accounting-integrations`.

---

## How it works

One pipeline per question, capped at 60 seconds for the whole run (`src/claude/pipeline.js`):

1. **Intake** — understands the question, decides what kind of question it is, and plans the searches. On a first message it may ask one clarifying question instead of answering.
2. **Research** — searches Confluence, Jira, Slack, the help center, the open web, and past support cases (when configured) in parallel, and reads the content of what it finds, not only titles. An evaluator judges the whole question and may refine the search once, in round 2, only when under 25 s have passed. Every result carries a date taken from its source; newer results come first, and the card warns when the newest source cited is over a year old.
3. **Resolver** — writes the diagnosis, the steps, a confidence, and whether another team is needed.
4. **Handoff channel** — only when another team is needed: picks one channel, or up to three suggestions, from the workspace channel list.
5. **Reply** — only when the question mentions a customer: adds a paste-ready customer message.

The card layout follows the kind of question: a short answer (plus a guide link when the answer names one) and up to 5 short steps for how-to and setup questions, a short answer and up to 3 steps for policy and troubleshooting questions, and the full research with up to 20 steps otherwise. Buttons: 📋 Full steps, 📝 Draft, 🔍 Sources, 👎 Wrong Answer, and 💬 New chat in DMs. The bot never posts into the handoff channel; a person pastes the draft. A message later in the same thread gets a short chat reply, not a new card.

What each source reads, per question (the full detail, privacy rules and known limits are in [docs/functionality-overview.md](docs/functionality-overview.md)):

| Source | Results | What the Resolver reads |
|---|---|---|
| Slack (public channels only) | 10 | Message text (up to 1,500 characters); for the top 4, the oldest 10 replies of the thread (600 characters each; needs `channels:history`) |
| Confluence (Internal Product Documentation space only) | 8 | Page body, up to 16,000 characters |
| Help center (`help.servicetitan.com`) | 8 | Titles; article text for the top 4 (up to 6,000 characters) |
| Jira | 8 | Title, status, resolution; description for the top 3 (up to 1,200 characters) |
| Open web | up to 3 searches | The search tool's findings and cited pages, labelled third-party and unverified. `WEB_SEARCH_ENABLED=false` turns it off |
| Past support cases | 8 shown | Case number, component, status, date, scrubbed subject, issue and resolution, from Snowflake. Off unless `CASES_ENABLED=true` and the four `SNOWFLAKE_*` settings are set |

The research text sent to the Resolver is capped at 150,000 characters (the lowest-ranked items of the largest source, which after the freshness sort are the oldest, are trimmed first; no source is dropped). A source that errors or times out is shown on the card as "could not check" and caps confidence at medium; the 🔍 Sources popup lists what was checked. Reply never receives the web or case blocks; it sees the Resolver's diagnosis and steps, so keeping case-derived wording out of a draft rests on the Reply prompt and the pattern-based draft guard. The auto-answer watcher never searches the web or past cases.

Full behaviour reference (limits, caches, data files, feedback and knowledge flows): [docs/functionality-overview.md](docs/functionality-overview.md).

---

## Quick Start

Requires Node.js 20.3 or newer.

### 1. Clone and install

```bash
git clone <repo>
cd Slack-Intbot
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
# Edit .env with your tokens
```

See [Environment variables](#environment-variables) for every variable.

### 3. Create the Slack app

See [Slack app setup](#slack-app-setup).

### 4. Run

```bash
# Development (restarts on file changes)
npm run dev

# Normal run
npm start
```

Run from the repository root: the bot reads and writes its data files under `./data/`.

---

## Slack app setup

Create an app at [api.slack.com/apps](https://api.slack.com/apps), set the scopes and events below, then install it to the workspace.

### Bot token scopes (`SLACK_BOT_TOKEN`, `xoxb-...`)

| Scope | Why |
|---|---|
| `app_mentions:read` | Receive `@IntegrationsBot` mentions |
| `chat:write` | Post and update answers, review cards, DMs, and the welcome card |
| `im:history` | Receive direct messages |
| `im:write` | Open the DM for the welcome card |
| `users:read` | Show the reviewer's display name after Approve or Reject (without it the bot falls back to the Slack user name or id) |
| `channels:read`, `groups:read` | Only when `SLACK_USER_TOKEN` is unset or still the placeholder `xoxp-replace-me`: the handoff channel list then uses the bot token |

**Additional setup for the auto-answer channel watcher:**
- Bot scopes: `channels:read`, `channels:history`, `chat:write`
- Event subscription: `message.channels`
- `AUTO_ANSWER_SOURCE_CHANNEL` and `AUTO_ANSWER_TARGET_CHANNEL` must be Slack channel IDs, not names
- The bot must be a member of both channels
- Auto-answer remains off unless `AUTO_ANSWER_ENABLED=true`

### User token scopes (`SLACK_USER_TOKEN`, `xoxp-...`)

| Scope | Why |
|---|---|
| `search:read` | Slack history search (Web API `search.messages`) |
| `channels:history` | Reads replies in public threads that search finds (`conversations.replies`). Without it replies are skipped and answers still work |
| `channels:read`, `groups:read` | The handoff channel list (`conversations.list`, public and private channels) |

Without a user token the bot still runs, but Slack history search is off. Only messages from channels Slack marks public are used in answers. The handoff channel list includes the private channels the token can see; whether that should stay is an open decision.

### Events, interactivity, and App Home

- **Event Subscriptions → bot events:** `app_mention`, `message.im`, `app_home_opened` (posts the welcome card the first time someone opens the bot), and `message.channels` only for auto-answer.
- **Interactivity & Shortcuts:** turn it on. Every button and modal (Wrong Answer, Sources, Full steps, Draft, Approve and Reject, New chat, Ask an integration question) arrives as an interaction.
- **App Home:** enable the Messages tab and allow users to send messages from it, so people can DM the bot.

### Socket Mode or HTTP

- **Socket Mode** (no public URL; how the bot runs today): enable Socket Mode, create an App-Level Token with the `connections:write` scope, and set `SLACK_APP_TOKEN`.
- **HTTP mode:** leave `SLACK_APP_TOKEN` unset. Use `https://<your-host>/slack/events` as the Request URL for both Event Subscriptions and Interactivity. The port is `PORT` (default 3000).

`SLACK_SIGNING_SECRET` is required in both modes; the bot refuses to start without it.

---

## Environment variables

`.env.example` has the same list with comments. Required variables are checked at startup.

| Variable | Default | What it does |
|---|---|---|
| `SLACK_BOT_TOKEN` | required | Bot token (`xoxb-...`) from OAuth & Permissions |
| `SLACK_SIGNING_SECRET` | required | From Basic Information. Required even in Socket Mode |
| `ANTHROPIC_API_KEY` | required | AI Gateway virtual-account token, sent as `x-api-key` |
| `SLACK_APP_TOKEN` | unset | App-level token (`xapp-...`). Set → Socket Mode; unset → HTTP mode |
| `PORT` | `3000` | HTTP port in HTTP mode |
| `SLACK_USER_TOKEN` | unset | User token (`xoxp-...`) for Slack search (`search.messages`), thread replies (`conversations.replies`), and the handoff channel list. The placeholder `xoxp-replace-me` counts as unset (`.env.example` ships it commented out); the channel list then uses `SLACK_BOT_TOKEN` |
| `ATLASSIAN_EMAIL` | unset | Atlassian account email paired with the API tokens |
| `ATLASSIAN_CONFLUENCE_API_TOKEN` | unset | Confluence token. The search needs `search:confluence` (or `read:content-details:confluence` when the picker has no classic scopes). The bot also reads each found page's body (`GET rest/api/content/{id}?expand=body.storage`), so the token must also be allowed to read page content (confirm the scope name in the Atlassian token UI). If that read is refused, the answer silently falls back to the 300-character search excerpt |
| `ATLASSIAN_JIRA_API_TOKEN` | unset | Jira token. Issue search needs `read:issue-details:jira`, `read:field.default-value:jira`, `read:field.option:jira`, `read:field:jira`, and `read:group:jira`; with classic scopes only, `read:jira-work` |
| `ATLASSIAN_API_TOKEN` | unset | Fallback, used for an app only when that app's own token is unset |
| `ATLASSIAN_BASE_URL` | `https://servicetitan.atlassian.net` | Atlassian site. Links render as links only for `servicetitan.atlassian.net`; another site's links show as plain text |
| `ATLASSIAN_CLOUD_ID` | looked up | Site cloud id. A token starting with `ATATT` is treated as scoped and called through `api.atlassian.com`, which needs the cloud id; when unset it is looked up from the site |
| `INTBOT_GATEWAY_URL` | `https://servicetitanint.truefoundry.cloud/api/llm` | Gateway origin; calls go to `{origin}/v1/messages`. Ambient `ANTHROPIC_BASE_URL` is ignored |
| `INTBOT_MODEL` | `integrationsbot-internal/chat-model` | Resolver and Reply model alias. Intake, the evaluator, the handoff choice, help-center search, and open-web search always use `integrationsbot-internal/chat-model-fast`. The gateway accepts only these aliases (a raw model name gets a 403). Ambient `ANTHROPIC_MODEL` is ignored |
| `INTBOT_EFFORT` | `low` | Reasoning effort sent with every model call (`low`, `medium` or `high`; letter case and surrounding spaces ignored). Unset, empty or any other value means `low`, silently. `off` omits both fields; use it if the gateway or a model override rejects them. The gateway models use adaptive thinking and thinking tokens count against `max_tokens`, so a higher effort leaves less room for the answer and is slower: treat `medium` as the practical ceiling (about twice the latency of `low` in one measurement). One value applies to all stages. An `INTBOT_MODEL` override to a model that does not accept `output_config` would be rejected by the gateway |
| `INTBOT_INVESTIGATOR` | off | `on`, `true` or `1` (case and surrounding spaces ignored) replaces the Evaluator and its single refinement round with a multi-turn investigator: the model reads what round 1 found and runs up to 6 more searches in at most 4 turns (Slack, Confluence, Jira, help center, past cases when enabled; never the open web), stopping at 36 s. The same freshness, coverage, grounding and confidence checks wrap it. It also turns on the walkthrough card: up to 6 steps with their detail shown on the card instead of one-line steps behind Full steps. Anything else leaves the current pipeline. Set it in `.env` and restart the bot. `scripts/compare-investigator.js` shows both cards for the same questions |
| `CLAUDE_TIMEOUT_MS` | `90000` | Per-call timeout for the Resolver and Reply only. The whole pipeline has a fixed 60 s cap, so values above 60000 have no effect. The other model calls have a fixed 15 s timeout |
| `CACHE_TTL_MS` | `3600000` (1 h) | Answer cache lifetime |
| `CACHE_MIN_MS` | `30000` | Answers that finished in under this many ms are not cached |
| `CARD_TTL_MS` | `86400000` (24 h) | How long Full steps and Draft keep working. Separate in-memory card store, at most 300 cards, cleared by a restart |
| `KNOWLEDGE_MIN_MS` | `30000` | Answers that finished in under this many ms are not nominated for the knowledge base. It does not gate the `[kb]` auto-save |
| `CONVERSATION_TTL_MS` | `14400000` (4 h) | How long a thread's history is kept for follow-ups |
| `RATE_LIMIT_MAX` | `5` | Questions per user per window |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window |
| `LOG_LEVEL` | `info` | `debug` turns on Bolt debug logs and logs the start of each raw model reply |
| `FEEDBACK_REVIEW_CHANNEL_ID` | unset | Channel ID for Wrong Answer review cards and knowledge nomination cards. The bot must be a member. Unset → no review cards and no nominations |
| `FEEDBACK_CHANNEL`, `FEEDBACK_CHANNEL_ID` | unset | Legacy aliases for `FEEDBACK_REVIEW_CHANNEL_ID` |
| `MODERATOR_USER_IDS` | unset | Comma-separated Slack user IDs allowed to Approve or Reject. Unset → every Approve and Reject click is refused |
| `WEB_SEARCH_ENABLED` | on | Open-web search through the gateway's `web_search` tool (at most 3 searches, 20 s timeout, no domain lock). On by default: the gateway owner has not yet confirmed that the `integrationsbot-internal` account may be used for it. Only the value `false` (letter case and surrounding spaces ignored) turns it off, everywhere. Never runs for the auto-answer watcher |
| `CASES_ENABLED` | unset | Past support cases. Must be exactly `true`, and all four `SNOWFLAKE_*` variables must also be set, or the source stays off. Never runs for the auto-answer watcher |
| `SNOWFLAKE_ACCOUNT_URL` | unset | Snowflake account URL for the SQL API (`POST {url}/api/v2/statements`). Must be https on `*.snowflakecomputing.com` with no port, so the token can only go to Snowflake |
| `SNOWFLAKE_TOKEN` | unset | Programmatic access token, sent as a bearer token. Use a read-only role. A secret: only in `.env` |
| `SNOWFLAKE_WAREHOUSE` | unset | Warehouse that runs the case query (6 s timeout) |
| `SNOWFLAKE_ROLE` | unset | Role the case query runs as. It needs read access to `DSV_WAREHOUSE.POST_SALES.VW_SUPPORT_CASES` |
| `AUTO_ANSWER_ENABLED` | `false` | `true` turns on the auto-answer channel watcher |
| `AUTO_ANSWER_SOURCE_CHANNEL` | unset | Channel ID the watcher reads |
| `AUTO_ANSWER_TARGET_CHANNEL` | unset | Channel ID where the watcher posts drafts |
| `QUALITY_LAYER_ENABLED` | `false` | `true` turns on the quality shadow layer (metadata only; answers do not change) |
| `QUALITY_LAYER_SHADOW_MODE` | `true` | `false` stops the shadow layer from recording |
| `QUALITY_NOMINATION_POLICY_ENABLED` | `false` | `true` adds the shadow claim-level nomination summary; also needs `QUALITY_LAYER_SHADOW_MODE=true` written out |
| `QUALITY_SHADOW_MAX_RECORDS` | `2000` | Shadow log retention: records |
| `QUALITY_SHADOW_MAX_AGE_DAYS` | `14` | Shadow log retention: age |
| `QUALITY_SHADOW_MAX_BYTES` | `5242880` | Shadow log retention: size |
| `WATCH_WINDOW` | `50` | Read by `scripts/watch-pipeline.js` only: how many recent runs it summarises |

---

## Run the tests

```bash
npm test        # same as: node test.js
```

Plain `assert`, no framework. Zero failures before any pull request. The suite is hermetic: `test/setup-env.js` runs first, removes ambient overrides (`INTBOT_*`, `QUALITY_*`, `AUTO_ANSWER_*`, Slack and Atlassian tokens, the web and cases settings, timeouts, and so on) and points dotenv at a file that does not exist, so your `.env` is never read. Tests that write feedback, nomination, knowledge, or quality files point them at temp files, never at `data/`.

To run it exactly as a fresh checkout would (no `.env`, no `data/`):

```bash
rm -rf "$TMPDIR/clean"; mkdir -p "$TMPDIR/clean" && rsync -a --exclude node_modules --exclude .env --exclude .git --exclude data ./ "$TMPDIR/clean"/ && ln -sfn "$PWD/node_modules" "$TMPDIR/clean/node_modules" && (cd "$TMPDIR/clean" && node test.js | tail -4)
```

---

## CLI simulator

```bash
npm run cli     # same as: node cli.js
```

Runs the real pipeline in a terminal, without Slack. It needs `ANTHROPIC_API_KEY` and calls the gateway (including open-web search unless `WEB_SEARCH_ENABLED=false`), Atlassian, Slack search, and Snowflake (when the cases settings are set) exactly as the bot does. Type a question to get an answer. Commands: `/wrong` flags the last answer, `/feedback` lists approved corrections, `quit` or `exit` leaves.

Caution: the CLI uses the real `data/` folder.
- `/wrong` writes a pending record into the real `data/feedback-pending.json`. The CLI posts no review card. If a review channel was set when you ran it, the bot posts that card at its next start; otherwise the record just waits in the file. `/feedback` lists approved entries only, so a fresh `/wrong` does not show up there.
- Every answer with help-center hits appends `[kb]` lines (the top 5 hits) to the real `data/knowledge.md`, as the bot does.

---

## Fixture runners and smoke scripts

All of these except `watch-pipeline.js` make live calls and read `.env`; `watch-pipeline.js` only reads its stdin. Run them with `node scripts/<name>.js`.

| Script | What it does |
|---|---|
| `run-interpreter-fixtures.js` | Runs the 16 Intake fixtures in `test/fixtures/interpreter-queries.json` against the gateway |
| `run-evaluator-fixtures.js` | Runs the 6 evaluator fixtures |
| `run-answerer-fixtures.js` | Runs the 8 Resolver fixtures |
| `smoke-kb-search.js` | One live help-center search (optional query argument) |
| `smoke-atlassian.js` | Checks the Atlassian tokens and calls Confluence and Jira once |
| `watch-pipeline.js` | Live summary of the bot's `[pipeline]` log lines: `npm start 2>&1 \| node scripts/watch-pipeline.js` |

---

## Hosting

The bot currently runs locally in Socket Mode. The repository has no Dockerfile, `fly.toml`, or other deploy configuration. If it is hosted somewhere:

- Run one process from the repository root. The answer cache, card store, thread history, and rate limits are in memory and are lost on restart.
- Keep `data/` on persistent storage. It holds `feedback.json`, `feedback-pending.json`, `nominations-pending.json`, `knowledge.md`, and, when the quality layer is on, `quality-shadow.jsonl` and `quality-audit.jsonl`. It is git-ignored.
- The secrets are the variables in the table above.
- There is no health endpoint. `GET /health` is not registered: `src/index.js` asks the receiver for a `router`, and Bolt's default HTTP receiver has none, so the call does nothing; Socket Mode has no HTTP server at all.

---

## Project layout

| Path | What it holds |
|---|---|
| `src/` | The bot: `index.js` (startup and button/modal handlers), `claude/` (pipeline, model calls, search), `handlers/` (mention, DM, auto-answer), `slack/` (cards, modals, stores, feedback, knowledge), `quality/` (shadow layer), `utils/` |
| `test.js`, `test/` | Test suite, its environment setup, and the fixture files |
| `scripts/` | Fixture runners, smoke scripts, log watcher |
| `cli.js` | CLI simulator |
| `docs/` | `functionality-overview.md` (behaviour reference), `APP-REFERENCE.md` (every file and feature), `HISTORY.md` (design history), `superpowers/` (kept design docs) |
| `data/` | Runtime data, git-ignored |
| `.cursor/skills/integrationsbot/SKILL.md` | Edit contract for AI agents working on the bot |

Every file with its purpose: [docs/APP-REFERENCE.md](docs/APP-REFERENCE.md).

---

## Scope — What This Bot Handles

| In scope | Out of scope |
|---|---|
| Zapier | QuickBooks |
| Angi / Angi Leads | Sage Intacct |
| Reserve with Google | NetSuite |
| ServiceChannel | Xero |
| Thumbtack | Viewpoint Vista |
| Procore | Any accounting integration |
| Chat-to-Text widget | Salesforce (future) |
| Webhooks / API | Customer-facing use |

Accounting questions are automatically redirected to `#ask-partner-enabled-accounting-integrations`.
