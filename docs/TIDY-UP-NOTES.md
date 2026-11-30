# Tidy-up notes, 2026-11-30

What was cleaned up in the IntegrationsBot repository on 2026-11-30, why, and what is still waiting for a decision from the owner.

- **Branch:** `chore/tidy-up`, cut from `main` at `68ceadc`. Nothing has been pushed or merged.
- **How it was done:** six read-only audits of the code, tests, scripts and docs; then five groups of changes, each committed separately and re-checked against the code; then three independent verifiers and a second-pass fix wave (see "Second-pass verification"). 44 commits on top of `main`. Every removal was grepped across the whole repository before and after. The test suite was run on a clean copy (no `.env`, no `data/`) after every commit and stayed green.
- **What did not change:** what the bot does for users, except for the five bug fixes in Group 2 and the four in the second pass. No prompt text changed. The owner's auto-answer feature, the quality layer, `data/`, `.env`, `CLAUDE.md`, `AGENTS.md` and the vendored `.cursor/skills/*` were not edited (see "Deliberately not changed").

Where things are now: what exists is in [APP-REFERENCE.md](APP-REFERENCE.md), how it behaves is in [functionality-overview.md](functionality-overview.md), how to set it up is in the [README](../README.md).

---

## Numbers

| Measure | `main` (68ceadc) | After the tidy-up | After the second pass |
|---|---|---|---|
| Tracked files | 189 | 141 (143 with these two notes files) | 143 (with these two notes files) |
| Lines in tracked files | 58,031 | 32,553 (before these two notes files) | 32,680 (not counting these two notes files) |
| `git diff --shortstat` | | `main..66ad393`: 92 files changed, 1,042 insertions, 26,520 deletions | `main..b12b366`: 94 files changed, 1,855 insertions, 26,524 deletions (includes these two notes files) |
| Test asserts (`node test.js`, clean copy) | 1,492 passed, 0 failed | 1,451 passed, 0 failed | 1,466 passed, 0 failed |

By area (files, lines):

| Area | `main` | After | Why it changed |
|---|---|---|---|
| `src/` | 50 files, 6,672 lines | 49 files, 6,493 lines | Dead code removed (Group 1), five fixes added (Group 2), comments corrected (Group 3) |
| `scripts/` | 7 files, 898 lines | 6 files, 834 lines | `test-mcp.js` deleted; stale wording and secret output fixed |
| `test.js` | 6,149 lines | 6,027 lines | Tests for removed code and tautologies removed; tests for the fixes added |
| `test/` | 4 files, 313 lines | 4 files, 319 lines | Test environment made hermetic |
| `docs/` | 53 files, 27,374 lines | 8 files, 2,495 lines (before these notes) | 45 old plans/specs/logs replaced by `docs/HISTORY.md`; `bot-briefing.md` folded into SKILL.md |
| `README.md` | 257 lines | 238 lines | Rewritten as the onboarding guide |
| `process.md` | 360 lines | deleted | Obsolete 2026-05-13 session handoff |
| `package-lock.json` | 1,623 lines | 1,715 lines | Locked to what is installed and tested |

Test count over the groups: 1,492 → 1,438 after Group 1 (54 asserts that only exercised deleted code) → 1,451 after Group 2 (+24 for the fixes, −11 tautologies and duplicates) → 1,451 after Groups 3, 4 and the lockfile commit → 1,466 after the second pass (+15).

The area table above is the first-pass state. After the second pass: `src/` 49 files, 6,498 lines; `test.js` 6,148 lines; `docs/` 8 files, 2,497 lines (not counting these notes); `scripts/`, `test/`, `README.md` (238 lines) and the lockfile have the same line counts.

---

## Group 1: dead code removed

Nothing in this group changed behaviour. "Dead" means no production code path reaches it; the evidence is the whole-repository grep in each case.

| Removed | Where | Why it was dead (evidence) |
|---|---|---|
| Chat-resolution card: `buildChatResolutionBlocks`, `CHAT_SOURCE_LABEL`, `renderEscapedCode` | src/slack/blocks.js | Only the tests called the builder. It read fields the pipeline stopped producing (`suggested_channel_post` is a retired field in answer-schema.js) |
| `copy_channel_post` button handler and the whole file `src/slack/modal.js` (`buildChannelPostModal`) | src/index.js, src/slack/modal.js | The only button that triggered it was inside the dead card above |
| `buildHelpDetailBlocks` (long "Full Reference" help card) | blocks.js | No button or command rendered it; the live help card does not link to it |
| `capitalizeFirst` | blocks.js | No caller |
| `lookupHandoffChannel`, `buildHandoffMessage` | src/slack/handoff-channels.js | No caller (the second only in tests). `normalizeChannelName` and `isListedChannel` are now private to the file |
| `STEP_FIELDS`, `INVOLVEMENT_FIELDS` | src/claude/answer-schema.js | No importer |
| `requireAuthorizedModerator` | src/slack/moderation.js | Only tests called it; production uses `isAuthorizedModerator` |
| `KB_HOSTNAME` and its branch | src/slack/source-policy.js | The branch returned the same value as the next line |
| `is_accounting_topic` early return in `summarizeResultForHistory` | src/claude/prompts.js | `pipeline.js` deletes that field before any caller sees the result. (The identical branch in auto-answer.js was left: owner's file) |
| Unreachable "Diagnosing…" label on clarifying questions | src/handlers/mention.js | Clarifying questions only happen on first messages; the label was only for follow-ups |
| Unused `threadTs`/`channelId` parameters of `withRequestContext` | mention.js, test.js | The function never read them |
| A raw "View original" link that was immediately overwritten | blocks.js `buildAutoAnswerBlocks` | Replaced by one line producing the same output |
| Hard-coded `#ask-partner-enabled-accounting-integrations` in the fallback text | mention.js | Now uses `ACCOUNTING_REDIRECT_CHANNEL`; text is byte-identical |
| `export` keyword on `cacheKey`, `GATEWAY_BASE_URL`, `anthropicBaseUrl`, `MAX_PERSISTED_EVIDENCE_RECORDS`, `MAX_STEP_COVERAGE_COUNT`, `DEFAULT_KB_FILE` | cache.js, anthropic-config.js, shadow-normalization.js, knowledge-writer.js | Nothing outside their own file imported them |
| `scripts/test-mcp.js` | scripts/ | Tested a Slack MCP path the bot no longer has, and printed key fragments |

Commits: `4a9afc2` … `1b30969` (14 commits).

---

## Group 2: bugs fixed (each with a test)

These are the only behaviour changes in the tidy-up. Each fix was written test-first: the new test failed on the old code and passes now.

| Bug | Fix | Test (in `test.js`) | Commit |
|---|---|---|---|
| A clarifying question from the model was posted raw, so `<!channel>` or `<@U…>` in it would ping people, and a very long one could break the card | `buildFollowUpBlocks` escapes and clamps the text | "Slack mrkdwn safety": escaped mentions, 5,000-char input capped | `6eaa45a` |
| The notification text (the `text:` fallback shown in Slack notifications) carried model text unescaped | Escaped in mention.js for the clarifying question, the follow-up, the first answer and the cache hit | handleQuery end-to-end check with `<!channel>` in the title | `99cbbaa` |
| The Wrong Answer button value could exceed Slack's 2,000-character limit for long non-English or emoji questions (the card then failed to post), and an emoji cut in half crashed the card with `URIError` | The value is shortened (question first, then title, then type) to at most 1,990 characters and never ends on half an emoji | 400-character Cyrillic, emoji and odd-offset emoji questions; a short ASCII question is unchanged byte for byte | `d84074b` |
| When Intake said "low confidence" but gave no question, the card read "Troubleshooting: undefined (undefined)" | A generic question is used: "Could you add a bit more detail about which integration this is and what you are seeing?" | "pipeline": mocked Intake replies with a null and a blank question | `592b2f8` |
| `knowledge.md` writes matched section headings by prefix (an entry for "Custom API Integration" could land under "Custom API Integration (Developer Portal)"), duplicate checks matched substrings anywhere in the file, and model text with a newline could create a fake `##` heading | Exact heading match; duplicate check only inside that section; every field written on one line with no leading `#`; the lookups use the same overridable default file as the writers | "Knowledge Writer": 12 new asserts (near-miss names, forged headings, exact dedupe) | `bb638ce` |

Test hygiene in the same group (no behaviour change):

- **Hermetic suite** (`7583ed7`): the suite can no longer read or write the real `data/` (feedback storage and the knowledge writer are redirected before the first test that uses them), `test/setup-env.js` clears ambient Slack/Atlassian tokens, moderator ids, timeouts and every `QUALITY_*`/`AUTO_ANSWER_*` variable, and README/.env.example are read relative to `test.js`, not the current directory. Earlier test runs had left 296 test records in the real `data/feedback.json` (see "Local-only cleanup"); the suite can no longer do that.
- **Tautologies and a duplicate removed** (`a9ad9db`): "returns an array", "is a function" and similar checks, and the "End-to-End Flow Simulation" section that repeated other checks. The one check in it that guarded live text was kept and moved.
- **Stale mock data** (`cfabd71`): old model and key names in mocks replaced with neutral ones.
- **Section headings** (`db6d04f`): numbered banners and an empty heading removed; three hidden sections given their own headings, without moving code.

---

## Group 3: text and config corrections (no behaviour change)

**Source comments, labels and log lines** (`6fe8791`): comments that described removed features or the old "case owner" wording; the `runResolver` doc comment moved to the right function; the Atlassian missing-credentials warning was reworded (second pass: it is now product-neutral, "Atlassian credentials missing: ATLASSIAN_EMAIL or the Confluence/Jira API token. The affected search is off.", because it fires once for both products); the help-center search header says "through the AI Gateway" (not "Anthropic API") and drops the Google Custom Search history; "Team KB" became "Help center" on the progress card; the startup log says "Slack search=" instead of "Slack MCP="; the cache header says FIFO, not LRU; the CLI `/wrong` message now says the correction waits for moderator review.

**Scripts and fixtures** (`9e9219d`): `watch-pipeline.js` shows the real stage names (`resolver`, `reply`) and documents `2>&1` and `WATCH_WINDOW`; fixture runners and fixture notes no longer mention the removed `NEW_PIPELINE` flag or raw model names; the smoke scripts print "set (N chars)" instead of parts of tokens and the Atlassian email; the help-center smoke test uses a non-accounting default question.

**`.env.example`** (`db9845e`): the obsolete `SLACK_MCP_TOKEN` block removed; `SLACK_APP_TOKEN` commented out so that copying the example does not force Socket Mode with a fake token; corrected comments for `CACHE_MIN_MS`, `KNOWLEDGE_MIN_MS`, `CLAUDE_TIMEOUT_MS` (no effect above 60 s), auto-answer, the quality layer and the Confluence token (the bot also reads page bodies); `WATCH_WINDOW` documented as script-only. `AUTO_ANSWER_ENABLED=false` and the parked `ES_MCP_*` lines were kept.

**Package and ignore rules** (`a738171`): `package.json` is `private` and requires Node 20.3+ (the code uses `AbortSignal.any`); `.gitignore` adds `.env.*` (but keeps `.env.example`) and `.remember/`.

**Lockfile** (`66ad393`): `package-lock.json` updated to exactly what is installed and what the suite runs against (`@slack/bolt` 4.6.0 → 4.7.3 and transitive patches). If unwanted: `git revert 66ad393`.

---

## Group 4: docs consolidated

Rule applied: one home per topic, describing today's code only.

| Before | Now |
|---|---|
| `process.md` (2026-05-13 session handoff, 360 lines) | Deleted. Readable with `git show 68ceadc:process.md` |
| README mixed setup, an architecture essay, a stale project tree and a Fly.io block | README is the onboarding and run guide: Quick Start, complete Slack app setup (scopes, events, interactivity, App Home, Socket vs HTTP), the complete environment table, tests, CLI, scripts, hosting, layout |
| `docs/functionality-overview.md` (last surveyed 2026-05-19, many stale claims) | Rewritten as the single behaviour reference, surveyed 2026-11-30. The environment list moved to the README; "MCP architecture" became "Search backends" |
| `docs/bot-briefing.md` plus SKILL.md, partly contradicting each other | Folded into `.cursor/skills/integrationsbot/SKILL.md` (the edit contract for AI agents) with one "Decisions / parked" list; `bot-briefing.md` deleted (`git show 68ceadc:docs/bot-briefing.md`) |
| 51 files in `docs/superpowers/` (26,935 lines): plans, specs and two execution logs | 45 deleted and summarised in [docs/HISTORY.md](HISTORY.md), one paragraph each with its date and file name. 6 kept, 3 of them with a status banner (a 4th got two inline line edits) |

Every removed document can still be read from `main`:

```bash
git show 68ceadc:docs/superpowers/<path>      # e.g. plans/2026-04-22-knowledge-lifecycle.md
git ls-tree -r --name-only 68ceadc docs/superpowers   # the full old list
```

Kept in `docs/superpowers/`: `plans/2026-10-02-no-channel-posts.md`, `plans/2026-11-24-intent-driven-card.md`, `specs/2026-11-24-intent-driven-card-design.md`, `specs/2026-05-19-query-understanding-redesign.md`, `specs/2026-07-09-answer-evidence-knowledge-quality-design.md`, `specs/2026-04-23-kibana-audit-log-design.md`.

## Group 5: these notes

`docs/APP-REFERENCE.md` (every feature, file, variable, data file and service) and this file. The file map was checked against `git ls-files` with a script (every tracked file appears) and the environment table against a grep of every `process.env` read (38 names, all present).

---

## Second-pass verification (3 independent verifiers)

After Group 5, three verifiers who had not made the changes re-checked the branch, read-only:

- **V1, code:** classified every hunk of `git diff main..HEAD` in `src/`, `cli.js` and `scripts/`, imported every module, ran `node --check` and a named-import check, swept the risky hunks for undefined names, re-scanned for dead code and stale words, and ran the suite on a clean copy. Result: 10 minor findings, no critical or important ones.
- **V2, docs:** checked every number, `file:line`, export list, env var, link and command in README, the overview, APP-REFERENCE, these notes, HISTORY and SKILL.md against the code, and ran the documented commands. Result: 1 important finding (the `.env.example` user-token placeholder below), 14 minor.
- **V3, behaviour:** ran probes against `main` and this branch side by side (stubbed `fetch`, copies of `data/knowledge.md`, 50,000 random strings for the Wrong Answer value) and ran the suite under hostile environments. Result: every intended fix holds and every other output is byte-identical to `main`; 6 minor findings, 2 of them pre-existing crashes.

Fixed in this wave (code fixes test-first: the new test failed before the fix):

| Finding | Fix | Commit |
|---|---|---|
| `.env.example` shipped `SLACK_USER_TOKEN=xoxp-replace-me` uncommented. The placeholder is not empty, so the channel list kept it instead of falling back to the bot token, rejected it, and never suggested a handoff channel (V2 F1, important) | The placeholder is commented out, and `listPostableChannels` uses the first usable token (user token, then bot token). Tests: placeholder user token + real bot token uses the bot token; a real user token is used; no usable token gives `[]` | `39ce3f0` |
| A number, object or array `clarifying_question` from Intake crashed delivery with `qText.slice is not a function` (V3 F1, V1-10; already on `main`) | The generic question is used unless the value is a non-empty string. Tests for number, object, array | `622cd43` |
| A lone surrogate in the middle of the question, title or type crashed `buildResponseBlocks` in `encodeURIComponent` (V3 F2; already on `main`) | The encoder calls `toWellFormed()` first, so a lone surrogate becomes U+FFFD. Tests: a lone high and low surrogate build a card whose Wrong Answer value is valid JSON under 2,000 chars; a well-formed non-ASCII value is unchanged | `fb8f47b` |
| The Atlassian missing-credentials warning fires once for both products but named only the first (V1-07, V2 F7) | Product-neutral text: "Atlassian credentials missing: ATLASSIAN_EMAIL or the Confluence/Jira API token. The affected search is off." Test runs both searches in a child process and checks one warning with that text | `1610068` |
| CLI said "case owner can finish"; unused `BLUE` constant in cli.js (V1-01, V1-05) | "the person asking can finish"; constant removed | `bf7768b` |
| The escaping of the clarify, follow-up and cache-hit notification texts was not asserted (V1-09) | Three handleQuery tests with `<!channel>` in the model text or cached title | `7b18aa9` |
| Doc errors (V2 F2-F7, F13-F15): banner count, `watch-pipeline.js` reads only stdin, session-card button label, the 20-step cap, the full "Root cause unclear" text, auto-answer history seeding, its 8-character skip and missing rate limit, Intake's own fallback text | Corrected in README, the overview, APP-REFERENCE and these notes, with line numbers re-checked after the code fixes | `f946822`, `b12b366` |

Minor items deliberately left:

- `src/handlers/auto-answer.js:83`: the dead `is_accounting_topic` check (owner's file; Open decision 9).
- The `/health` response key `mcp` in the block that never registers (Open decision 12).
- Eight exports used only by tests, kept as test helpers: `appendBotResponse`, `forgetCard`, `cardStoreSize`, `getPendingFeedback`, `clearAtlassianCloudId`, `isValidAnswerEvidenceContract`, `retiredRoleFieldsIn`, `missingResolverFields`.
- The `label` option of `buildFollowUpBlocks`: no caller passes it, but a test uses it.
- The Wrong Answer trim shortens the question first, so for non-Latin text the question keeps 65-213 characters while the title and type stay whole (V3 F3, accepted).
- Near-miss integration names (`Gemini`, `Speed to Lead`) now start new `knowledge.md` sections instead of joining a prefix-matching one (V3 F4, the intended fix).
- "Channel post" buttons on Slack messages from before 2026-09-28 now show a Slack error when clicked (accepted cost of removing the `copy_channel_post` handler, V1-08).
- Also reported and not changed: the CLI also lists channels and caches every answer regardless of `CACHE_MIN_MS` (V2 F8); SKILL.md's model names behind the gateway aliases cannot be verified from the code (F9); APP-REFERENCE's `.gitignore` list omits `npm-debug.log*` (F10); CLAUDE.md's Key Files lines (F11, read-only file, Open decision 14); README's layout row omits these notes (F12); `insertUnderSection` trims trailing whitespace (V3 F5, pre-existing); the follow-up clamp can cut inside an entity (V3 F6, cosmetic).

---

## Local-only cleanup (outside git)

Done by the controller on 2026-11-30; none of it is in a commit.

| What | Why |
|---|---|
| Deleted `data/feedback.json.test-residue-2026-11-24.bak` | 296 identical test records ("zapier test query for moderation", "Test Agent"), one per test run since May. The live `data/feedback.json` had been reset to `[]` on 2026-11-24 after the residue was confirmed to be 100% test junk; the hermetic suite (Group 2) keeps tests out of `data/` |
| Deleted `.superpowers/` (about 1.5 MB) | Scratch output of finished plans (review diffs that git can regenerate, task briefs/reports). Already git-ignored |
| Deleted all `.DS_Store` files | Finder junk |

**Not done, because the tool permission system blocked edits to `.env`:** removing the unused keys `GOOGLE_CSE_API_KEY`, `GOOGLE_CSE_ID`, `ES_MCP_URL`, `ES_MCP_TOKEN`, `NEW_PIPELINE` and the commented `SLACK_MCP_TOKEN` block. This is Open decision 1.

---

## Deliberately not changed

| Left alone | Why |
|---|---|
| `src/handlers/auto-answer.js` | The owner's personal feature. Its small issues are listed in Open decision 9 with the exact one-line fix |
| `src/quality/*` (except one comment and the two export keywords the brief named) | Keep or delete is an owner decision (Open decision 11) |
| Prompt files `src/claude/prompts/*` | Prompt wording changes model behaviour; out of scope for a tidy-up (Open decision 19) |
| The `/health` block in `src/index.js` and its `mcp` key | Delete or fix is an owner decision (Open decision 12) |
| Handoff channel behaviour (private channels included) | Behaviour change; owner decision (Open decision 4) |
| `retiredRoleFieldsIn`, `missingResolverFields` | Only tests use them, but they document the answer contract; kept on purpose |
| Near-duplicate tests | Only one provably identical duplicate was merged; the others test different inputs |
| `data/`, `.env`, `.claude/`, `CLAUDE.md`, `AGENTS.md`, `.cursor/skills/*` (except `integrationsbot/SKILL.md`), `.remember/` | Owner's files or owner decisions (Open decisions 1, 2, 7, 8, 10, 14) |
| `ES_MCP_*` lines in `.env.example`, `AUTO_ANSWER_ENABLED=false` | Parked by the owner; the latter is asserted by a test |
| The Kibana audit-log spec | Linked from SKILL.md as a parked idea |

---

## Open decisions

Ordered by importance: security and data first. Each says what it is, the evidence, a recommendation, and what it costs to leave it.

### 1. Clean up `.env` and rotate exposed secrets
- **What:** `.env` still holds keys nothing reads: `GOOGLE_CSE_API_KEY`, `GOOGLE_CSE_ID` (lines 44-45), `ES_MCP_URL`, `ES_MCP_TOKEN` (48-49), `NEW_PIPELINE` (53), and a commented `SLACK_MCP_TOKEN` line (23) under an "MCP Tokens" header (20-22). The commented line holds a real-looking Slack bot token, and an auditor's session displayed it. The file is mode 644 (readable by other local users).
- **Evidence:** key names only were checked; none of these names appears in `src/`, `cli.js`, `scripts/` or `test*`.
- **Recommendation:** delete those lines; revoke the Google API key in Google Cloud; rotate the Slack bot token (and update `SLACK_BOT_TOKEN`); `chmod 600 .env`.
- **Cost of doing nothing:** a live Google key and a possibly-live Slack token sit in plain text; anyone or any tool that reads `.env` sees them.

### 2. Prune `.claude/settings.local.json` pre-approvals
- **What:** 47 `allow` entries, no `deny` or `ask`, including `git push *`, `gh pr *`, `gh api *`, `git reset *`, `git checkout *`, `git merge *`.
- **Evidence:** `.claude/settings.local.json` (`permissions.allow` only).
- **Recommendation:** remove the push, PR, merge, reset and `gh api` wildcards (they contradict the owner's own "confirm before push/PR/merge" rule) and the one-off entries.
- **Cost of doing nothing:** an agent can push, open or merge PRs, or rewrite history without asking.

### 3. Personal and customer text stored unscrubbed
- **What:** feedback, nominations and `knowledge.md` store raw question and correction text, which can contain customer names, emails, tenant ids or pasted tokens. Only the dormant quality layer scrubs. Answers given in DMs can be nominated to the review channel too, so DM text reaches a channel.
- **Evidence:** feedback.js:106-127 (`saveFeedback` stores `query`, `correction`, `agentName` as given); nominations.js:129; mention.js:354 (`maybeNominate` runs for DMs as well, because dm.js uses the same `handleQuery`); the scrubber is quality/privacy.js.
- **Recommendation:** run `sanitizePreview`-style scrubbing (tokens, emails) before writing; skip nominations for DM answers.
- **Cost of doing nothing:** private DM content can appear in the review channel, and the data files collect personal data with no retention.

### 4. Handoff channel list: private channels, no bound, fetched every time
- **What:** the list sent to the model includes every private channel the token can see, up to 10 pages of 200 (2,000 channels), and it is fetched before the Resolver on every run, even when no handoff is needed.
- **Evidence:** handoff-channels.js:136 (`types=public_channel,private_channel`), :134-138 (10×200), pipeline.js:158-164 (fetched before `runResolver`), handoff-chooser.js (whole catalogue in one call).
- **Recommendation:** public channels only; pre-filter (for example `ask-*`); fetch only when `involvement.needed` is true; cap the list.
- **Cost of doing nothing:** a private channel's name and purpose can show on a card; extra latency and tokens on every handoff.

### 5. Set `MODERATOR_USER_IDS` and clear the nomination backlog
- **What:** `MODERATOR_USER_IDS` is not set in the local `.env`, so every Approve or Reject click on feedback and nomination cards is refused. 20 nominations have been waiting in `data/nominations-pending.json` since 2026-08-04 (newest 2026-10-22).
- **Evidence:** moderation.js:1-13 (empty list → nobody authorised), review-actions.js:16-20; `.env` key list (no `MODERATOR_USER_IDS`); the pending file has 20 records.
- **Recommendation:** set it to the owner's Slack user id, restart, then approve, reject or clear the 20.
- **Cost of doing nothing:** no correction or nomination can ever take effect; the backlog keeps growing with no cap.

### 6. `data/knowledge.md` grows without limit
- **What:** every help-center hit is appended as an unreviewed `[kb]` line, and the whole file goes into every Resolver prompt and into the grounding word set.
- **Evidence:** pipeline.js:226-233 (append per ref, no time gate, no review), answerer.js:25 (whole file as `[TEAM KNOWLEDGE]`), grounding.js:51-63 (whole file counts as evidence), knowledge.js:16 (20 KB is only a warning). At the time of writing the file is 39.2 KB with 247 `[kb]` lines and 1 `[auto]` line in 35 sections, about 1.9× the warning size.
- **Recommendation:** stop the unreviewed auto-save (or save only refs the answer actually cited); normalise URL variants so the same article is not saved twice; prune the file.
- **Cost of doing nothing:** rising prompt cost and latency on every answer, and a grounding check that gets weaker as the file grows (more words count as "evidence").

### 7. CLI `/wrong` writes real data
- **What:** the CLI's `/wrong` saves into the real `data/feedback-pending.json`; the bot then posts it to the real review channel at its next start.
- **Evidence:** cli.js:208 (`saveFeedback`), feedback.js:20 (cwd-relative `data/`), index.js:255-268 (startup retry posts unposted records).
- **Recommendation:** make the CLI use a temporary data directory (or a dry-run flag).
- **Cost of doing nothing:** test corrections from the terminal show up in front of moderators.

### 8. Atlassian token handling
- **What:** a token is treated as "scoped" (routed through `api.atlassian.com`) when it starts with `ATATT`; classic tokens may start with that too (not verified). The Confluence page-body read added in PR #60 needs a content-read scope that the docs do not name.
- **Evidence:** atlassian-search.js:15-17; page read atlassian-search.js:107-118, silent fallback to the 300-character excerpt :168, :182.
- **Recommendation:** run `node scripts/smoke-atlassian.js` and check the scope list in the Atlassian token UI; write the scope name into the README and `.env.example`.
- **Cost of doing nothing:** answers may silently use 300-character excerpts instead of full pages, with no log telling you.

### 9. Auto-answer issues (owner's feature, untouched)
- **What:** the notification text carries unescaped model text; a top-level post in the source channel that also @mentions the bot is processed twice (a thread answer and a draft); the `is_accounting_topic` check is dead. The watcher is switched on in `.env` (lines 56-58) and starts posting the moment the bot is in the source channel.
- **Evidence:** auto-answer.js:96 (fallback text), :27-37 (no skip for messages that mention the bot, while mention.js handles `app_mention` separately), :83 (field always deleted by pipeline.js:61).
- **Recommendation:** add `import { escapeMrkdwn } from '../slack/mrkdwn.js';` and wrap the fallback: `escapeMrkdwn((result.issue_title ?? 'New auto-answer').slice(0, 200))`; skip messages containing the bot's mention; delete the dead branch.
- **Cost of doing nothing:** a model-written `<!channel>` could ping the target channel; double answers on mention posts.

### 10. Refresh or retire `data/AUTO_ANSWER_RECIPE.md`
- **What:** a 2026-05-28 rebuild recipe for auto-answer. Following it would reintroduce retired code (a `role: 'csa'` line, `agent_steps`, `customer_message` on the card) and it expects "487/487" tests (today: 1,466). It also says auto-answer is "local-only, never commit", but `src/handlers/auto-answer.js` has been tracked in git since 2026-07-09.
- **Evidence:** data/AUTO_ANSWER_RECIPE.md lines 3 and 447; `git log --diff-filter=A -- src/handlers/auto-answer.js`.
- **Recommendation:** retire it (the feature is in git now) or rewrite it against today's code.
- **Cost of doing nothing:** someone following it breaks the bot.

### 11. The quality shadow layer: delete or build a reader
- **What:** `src/quality/*` (9 files, 1,291 lines, plus about 1,950 lines of tests) is off (no `QUALITY_*` in `.env`), write-only (nothing reads its files), and contains a second nomination policy that is not connected to the live one.
- **Evidence:** quality/config.js:16-37 (off unless exactly `true`), shadow-recorder.js:28 (only entry point, from mention.js:346), audit-log.js (no reader, no retention).
- **Recommendation:** decide: delete it (and its tests and spec), or build the reader and review flow it was meant to feed.
- **Cost of doing nothing:** maintenance only; every change to the answer shape has to keep these tests green.

### 12. `/health` never registers
- **What:** the `/health` block asks the receiver for a `router`; Bolt 4.7.3's default receivers have none, so the route never exists (and Socket Mode has no HTTP server).
- **Evidence:** index.js:219-231; `node_modules/@slack/bolt/dist/receivers/HTTPReceiver.js` has no `router` (it supports `customRoutes` instead, line 98).
- **Recommendation:** delete the block (the bot runs locally), or re-add it through `customRoutes` if it is ever hosted.
- **Cost of doing nothing:** dead code that suggests a health check exists.

### 13. `CLAUDE_TIMEOUT_MS` and the legacy feedback-channel aliases
- **What:** `CLAUDE_TIMEOUT_MS` defaults to 90 s but the whole pipeline is capped at 60 s, so any value above 60 s does nothing. `FEEDBACK_CHANNEL` and `FEEDBACK_CHANNEL_ID` are old aliases of `FEEDBACK_REVIEW_CHANNEL_ID`.
- **Evidence:** answerer.js:8, pipeline.js:12; feedback-channel.js:14-16.
- **Recommendation:** remove the variable or lower its default below 60 s; drop the aliases if no deployed `.env` uses them (the local one does not).
- **Cost of doing nothing:** a knob that misleads; three names for one setting.

### 14. `CLAUDE.md` and `AGENTS.md`
- **What:** identical except the title; `AGENTS.md` is untracked; both say finishing a branch "creates the PR", which contradicts the confirm-before-push rule.
- **Evidence:** `diff CLAUDE.md AGENTS.md` (only line 1 differs); CLAUDE.md:13.
- **Recommendation:** make `AGENTS.md` the tracked, canonical file; have `CLAUDE.md` import it with `@AGENTS.md` and add the confirm-first rule. Also add the pipeline, `answer-layout.js`, `card-store.js` and `src/quality/*` to "Key Files".
- **Cost of doing nothing:** agents may open PRs without asking; two files drift.

### 15. `.cursor/skills/*`
- **What:** 14 vendored Superpowers skill folders (54 files, plus LICENSE), a pre-7.0.0 snapshot, and `mcp-builder` (10 files, referenced by nothing; its evaluation script cannot run here).
- **Evidence:** `git ls-files .cursor/skills`; audit comparison against the installed plugin 7.0.0/7.0.2.
- **Recommendation:** delete `mcp-builder`; keep the Superpowers copies only if Cursor sessions still need them, refreshed from the installed 7.0.2.
- **Cost of doing nothing:** about 14,000 lines of someone else's text in the repo, slowly going stale.

### 16. `package-lock.json` commit
- **What:** committed as the last commit of the branch (`66ad393`); it matches the installed `node_modules` exactly.
- **Recommendation:** keep it (the suite was tested against these versions). If unwanted: `git revert 66ad393`.
- **Cost of doing nothing:** none.

### 17. The Remember plugin is not working
- **What:** `.remember/` has captured nothing since 2026-07-10; its summariser fails every couple of minutes with "Your organization requires remote managed settings to load…".
- **Evidence:** `.remember/logs/hook-errors.log` (still failing today), `.remember/recent.md` dated 2026-07-10.
- **Recommendation:** run `/remember:doctor`, or disable the plugin.
- **Cost of doing nothing:** a background process failing every two minutes; no memory captured.

### 18. Smaller pipeline and handler findings (no action taken)
- Jira search has no project filter (atlassian-search.js:211).
- Up to 5 Confluence pages × 16,000 characters go to the evaluator, the Resolver and the Reply (atlassian-search.js:6).
- Grounding counts earlier assistant turns and the whole `knowledge.md` as evidence (grounding.js:51-63).
- Round 2 of research replaces round 1's results per source and does not check the remaining time (pipeline.js:142-151).
- The help-center model answer is discarded; only titles and URLs are used (kb-search.js).
- `is_private === false` also admits Slack Connect channels _(inferred from Slack's channel model; not tested)_ (search-client.js:51).
- The DM welcome card is posted again after every restart (dm.js:6-13).
- `help` counts against the rate limit (mention.js:176 runs before :198).
- Shutdown waits 10 s and exits without `app.stop()` (index.js:278-282).
- `blocks.js` is 936 lines; audit-C proposed a 5-file split.
- Duplicated logic: 4 separate SDK client set-ups (answerer, interpreter, evaluator, handoff-chooser), 3 copies of the `{…}` JSON regex plus `parseClaudeResponse`, the "common integration knowledge" list in both grounding.js:4 and prompts/resolver.js:119, and 4 temp-file-and-rename writers (feedback, nominations, knowledge-writer, shadow-store).
- **Recommendation:** pick these up when touching the area; none is urgent.

### 19. Prompt wording left as is
Prompt edits change model behaviour, so they were out of scope:
- "case-owner" wording in the comment at prompts/resolver.js:14 and the voice rule at prompts/reply.js:22.
- The Reply prompt says it receives `[TEAM KNOWLEDGE]` (prompts/reply.js:10), but `runReply` is never given it (pipeline.js:205-210).
- The evaluator prompt says a second round "costs ~5 seconds" (prompts/evaluator.js:25); the real per-source timeouts are 8-15 s.
- The Intake prompt calls integration setup a "separate Confluence space" (prompts/interpreter.js:73), but search is IPD-only.
- The Resolver example shows `"sensitive": true` (prompts/resolver.js:59); nothing on the card reads `sensitive`.
- **Recommendation:** fix together in one prompt-change PR and re-run the fixture runners.

### 20. Confirm the local deletions
- **What:** the deletions listed under "Local-only cleanup" (the 296-entry test backup, `.superpowers/`, `.DS_Store` files) were made outside git and cannot be undone from git.
- **Recommendation:** nothing to do unless one of them was wanted; the `.superpowers/` review diffs can be regenerated from git history.
- **Cost of doing nothing:** none.

---

## How to verify

Run from the repository root.

```bash
# What the branch changed
git log --oneline main..chore/tidy-up
git diff --shortstat main..chore/tidy-up
git ls-tree -r --name-only main | wc -l     # 189
git ls-files | wc -l                        # 143 with these notes

# Tests on a clean copy (no .env, no data/): expect "1466 passed, 0 failed"
rm -rf "$TMPDIR/clean"; mkdir -p "$TMPDIR/clean" && rsync -a --exclude node_modules --exclude .env --exclude .git --exclude data ./ "$TMPDIR/clean"/ && ln -sfn "$PWD/node_modules" "$TMPDIR/clean/node_modules" && (cd "$TMPDIR/clean" && node test.js | tail -4)

# Hermetic even with a polluted shell: expect 0 failed
ATLASSIAN_CONFLUENCE_API_TOKEN=x SLACK_USER_TOKEN=y MODERATOR_USER_IDS=U1 node test.js | tail -4

# Removed names are gone from code (expect no output)
grep -rnE "buildChatResolutionBlocks|buildChannelPostModal|buildHelpDetailBlocks|capitalizeFirst|lookupHandoffChannel|buildHandoffMessage|requireAuthorizedModerator|STEP_FIELDS|INVOLVEMENT_FIELDS|KB_HOSTNAME" src cli.js scripts test test.js

# Every env var the code reads
grep -rhoE "process\.env\.[A-Z_]+|env\.[A-Z_]+" src cli.js scripts test | sort -u
grep -oE "'QUALITY_[A-Z_]+'" src/quality/config.js | sort -u

# Read a removed document
git show 68ceadc:docs/superpowers/plans/2026-04-22-knowledge-lifecycle.md | head

# Undo the lockfile commit if unwanted
git revert 66ad393
```
