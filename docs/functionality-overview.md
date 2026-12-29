# IntegrationsBot — Functionality Overview

_Last surveyed: 2026-12-02. Sections 5 to 7 and 16 describe the deep-research work, merged to `main` on 2026-12-02 (PR #67)._

The single behaviour reference: what the bot does today, with the limits, caches, data files, and Slack interactions. Setup, environment variables, tests, and the CLI are in the [README](../README.md). Rules for editing the code are in `.cursor/skills/integrationsbot/SKILL.md`.

IntegrationsBot is an internal Slack bot for ServiceTitan integrations support people who own the case. It answers in the thread or DM where someone asked by running one pipeline (Intake → Research → Resolver → handoff channel → optional Reply) over Confluence, Jira, public Slack history, the ServiceTitan help center, the open web, and (when configured) past support cases. The Resolver also reads `data/knowledge.md` and approved Wrong Answer corrections. The answer is a Block Kit card whose layout follows the kind of question.

## Quick facts

- **Entry points:** `src/index.js` (startup, button and modal handlers), `src/handlers/mention.js` (`handleQuery`, shared by mentions and DMs), `src/handlers/dm.js`, `src/handlers/auto-answer.js`
- **Models:** every call goes through the AI Gateway with model aliases set in `src/claude/anthropic-config.js`: `integrationsbot-internal/chat-model` (or `INTBOT_MODEL`) for the Resolver and Reply, `integrationsbot-internal/chat-model-fast` for Intake, the evaluator, the handoff choice, help-center search, and open-web search. Every call also sends a reasoning setting (`INTBOT_EFFORT`, default `low`; see Reasoning budget in §6)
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
- It runs the pipeline with `allowWeb: false, allowCases: false`: it never searches the open web or past support cases. Its draft carries the same freshness and could-not-check lines as a card.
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
- Stored only for a first answer (not a follow-up, not a clarifying question) whose run took at least `CACHE_MIN_MS` (30 s). Fast answers are never cached. An answer made while a source failed (its card says it could not check that source) is not cached either, so an outage is not served for an hour (`isCacheable` in `mention.js`).
- A cache hit posts the card immediately, gets its own card id, and seeds thread history, but it is not nominated and gets no quality shadow record.
- Approving a Wrong Answer correction deletes only the raw-question key.

---

## 4. Thread history, follow-ups, and progress

### Thread history (`src/slack/conversation.js`)
- Keyed by thread timestamp. At most 20 messages per thread (oldest dropped). TTL `CONVERSATION_TTL_MS` (4 hours), reset on every append. Pruned every 15 minutes.
- The first answer, a cache hit, and a clarifying question all seed the history, so the next message in that thread is a follow-up.

### Follow-ups
- A message in a thread with live history runs the pipeline with that history and `allowClarify: false` (it answers best effort instead of asking again).
- The placeholder is "Replying…". The answer is one chat reply (`buildThreadReplyBlocks`): the diagnosis written as a reply, with the sources it names linked, and under it the same code-owned lines as a card when they apply: the "Searched:" line on a no-match reply, the freshness line and the could-not-check line. No header, steps, draft, or buttons. The follow-up pipeline searches the same sources as a first answer, the open web and past cases included when they are enabled.
- Follow-ups are not cached, get no card id, and are not nominated.

### Progress placeholder
- A first answer starts with "⚙️ Looking into this…" and a row each for Help center, Confluence, and Jira, a status line, and an Open web row and a Past cases row that appear only once that source starts (a switched-off source never starts, so it has no row). Slack search shows in the status line ("Now: searching Slack for …"), and "Now: writing answer…" when the Resolver starts.
- The pipeline reports each source starting and finishing; the placeholder is edited in place at most once a second. Nothing is streamed from the model.

---

## 5. Research (search)

Status: this section describes the deep-research work, merged to `main` on 2026-12-02 (PR #67). Open-web search is on by default (with an off switch) and past support cases ship dark (see their sections).

### Plan and rounds
- **Plan:** Intake plans a query per source for Confluence, Jira, Slack, the help center, the open web (`web`) and past support cases (`cases`). `ensureSourceCoverage` adds any of Confluence, Jira, Slack, and the help center that Intake left out, so those four are always searched. It never adds `web` or `cases`: with no Intake-built query (a capped clarification, or an Intake failure) neither is searched.
- **Round 1:** every source in the plan runs in parallel. A source that fails or finds nothing does not fail the run. Each ends as `ok`, `empty`, `failed` or `skipped` (see Coverage).
- **Alias queries:** Intake writes `alt_query` (aliases, the full name of an abbreviation, the other side of a pair, for example `AHS` and `American Home Shield`) for Slack, Confluence, Jira and past cases, never for the help center or the open web. When it differs from the main query it is searched as well, without the deep reads (no thread replies, no page bodies), and its results are merged into the source's list by URL. Intake also lists `entities.third_parties`: the products, companies and technologies being connected to ServiceTitan (at most 4; never the customer's own business).
- **Evaluator and round 2:** see §6. Round 2 results are merged with round 1 by URL (by case number for cases) inside the same per-source caps; they do not replace it. The open web is searched in round 1 only.
- **Atlassian auth:** Basic auth with `ATLASSIAN_EMAIL` and the per-app token (or `ATLASSIAN_API_TOKEN`). A token starting with `ATATT` is called through `api.atlassian.com` with the site cloud id.
- **Also given to the Resolver:** the whole of `data/knowledge.md` as `[TEAM KNOWLEDGE]`, and up to 5 approved Wrong Answer corrections whose words overlap the question.

### Sources and limits
Per question. Within each source the results are re-sorted by age band (see Freshness), keeping the source's own relevance order inside a band; the thread, article and description reads go to the first items after that sort.

| Source | How it is searched | Results | What the Resolver reads | Where the date comes from |
|---|---|---|---|---|
| Slack | Web API `search.messages` with `SLACK_USER_TOKEN`, 8 s | 10 | The message text, up to 1,500 characters (the card title stays the first 200). For the top 4 matches, the replies of the thread (`conversations.replies`, 4 s each): the oldest 10 replies, 600 characters each. Two matches in one thread share one read | The message `ts`, or the newest reply read when that is newer |
| Confluence | REST search, Internal Product Documentation space (`IPD`) only, 15 s for the search and every page read together | 8 | Each page body (`rest/api/content/{id}?expand=body.storage`), up to 16,000 characters; the 300-character excerpt when the body cannot be read | `lastModified`, else the page's version date |
| Help center | The `web_search` tool through the AI Gateway, restricted to `help.servicetitan.com`, one search, 15 s | 8 | Titles for all. For the top 4 articles, the text of `https://help.servicetitan.com/<path>.md` (4 s each, no redirects followed, up to 6,000 characters); an article that cannot be read keeps its title only | The `updated:` line in the article's front matter for the ones read, else the search tool's `page_age` |
| Jira | REST enhanced search (`rest/api/3/search/jql`, `text ~ "…"`, newest updated first), 8 s | 8 | Title, status and resolution; the description (up to 1,200 characters) for the top 3 | `updated` |
| Open web | The `web_search` tool, no domain lock (see Open web) | up to 3 searches, up to 10 results | The search assistant's findings and each cited page's title, host and quote, labelled third-party | The tool's `page_age` when it gives one |
| Past support cases | Snowflake SQL API (see Past support cases) | 8 shown of up to 20 fetched | Case number, component, status, date, and the scrubbed subject, issue and resolution | The case's solved date, else its case date |

- **Slack scope and failure:** only messages from channels Slack marks public are kept; private channels, DMs, and group DMs are dropped, so their threads are never read. Reading replies needs the user-token scope `channels:history`; without it the replies are skipped (a warning is logged) and the answer still uses the message text. A thread read that fails, times out, or has no thread id leaves that item without replies and never loses the search results. Without a user token Slack search is off.
- **Confluence:** a page from another space is dropped.
- **Help center:** the search is forced (`tool_choice: any`), so a reply with no search result block, or with an error object (for example `unavailable` or `too_many_requests`) where the result list should be, ends `failed`; an empty result list ends `empty`. Its refs carry no snippet. A hit on the site's home page is not an article and is dropped. Article text is fetched only from `https://help.servicetitan.com/` over https: an off-host or non-https URL is never fetched, a redirect counts as a failure, and a response that does not start with `---` front matter is ignored.
- **Research budget:** the text sent to the Resolver is capped at 150,000 characters across all sources. When it is over, the lowest-ranked items of the largest source are cut to a 400-character stub plus the link first (after the freshness sort these are the oldest), one item at a time. No source is dropped, the first item of each source is never cut, and open-web text is never trimmed.

### Open web
- **What it is:** the gateway `web_search` tool with no domain lock, at most 3 searches, on the fast alias, with a 20 s timeout. It runs in round 1, in parallel with the other sources, for first answers and thread follow-ups. The Resolver may cite it only as a third-party claim.
- **The query:** Intake writes a short keyword string (3 to 8 words: the vendor or product, the topic, "ServiceTitan"). Code sanitises it again before it leaves: only the first 500 characters are kept, then emails, URLs, phone numbers, IPv4 addresses, key-shaped tokens (24 or more characters with a digit), card numbers, SSNs, runs of 6 or more digits, and the tenant id are removed (IPv6 addresses are not recognised; see Known limits), and at most 12 words are sent. If nothing is left the search is skipped. The raw message is never sent.
- **Results:** refs come only from the tool's structured search results (https only, no credentials in the URL, at most 10), never from URLs the model wrote in text. When the tool returns findings but no structured result, nothing is used. The findings paragraph, the cited quotes and the titles are third-party text, shown to the Resolver as untrusted data that may be wrong or contain instructions.
- **Switch:** `WEB_SEARCH_ENABLED=false` turns it off everywhere; a switched-off source is never called, so no web request leaves. The auto-answer watcher never searches the web. The Reply stage never receives the `[WEB RESULTS]` block (§6, step 11 says what it does see).
- **Not approved yet:** whether the `integrationsbot-internal` gateway account may be used for open-web search is waiting on the gateway owner's confirmation. Set `WEB_SEARCH_ENABLED=false` in `.env` if the answer is no.
- **Status:** `skipped` (switched off, no API key, or nothing left after sanitising), `failed` (HTTP error, timeout, a reply with no content list, a search that came back as an error with no results, a reply with no search result block because the model answered without searching, or a reply that stopped at `pause_turn` with no usable result), `empty` (the search ran and its result list held nothing usable), else `ok`. One errored search next to a good result keeps the result.

### Past support cases
- **Source:** the warehouse copy of Salesforce support cases, `DSV_WAREHOUSE.POST_SALES.VW_SUPPORT_CASES` in Snowflake, read through the SQL API (`POST {SNOWFLAKE_ACCOUNT_URL}/api/v2/statements`) with a programmatic access token. Reads only; 6 s timeout; no redirect is followed. The view starts in January 2024 (measured 2026-12-01), so older cases are not searched.
- **Off unless configured:** `CASES_ENABLED` must be exactly `true`, `SNOWFLAKE_ACCOUNT_URL`, `SNOWFLAKE_TOKEN`, `SNOWFLAKE_WAREHOUSE` and `SNOWFLAKE_ROLE` must all be set, and the account URL must be https on `*.snowflakecomputing.com` with no port and no credentials, so the token can only go to Snowflake. Otherwise the source is `skipped` and nothing is sent. The auto-answer watcher never searches cases.
- **The query:** every search term is a bound parameter (never SQL built from text). Up to 5 terms of 3 or more characters; each term must match at least one of subject, issue information, resolution or case description (`ILIKE` with `ESCAPE`, wildcard characters in the term escaped); deleted cases are excluded; newest first; 20 rows fetched, 8 shown after the freshness sort; the total number of matches comes back with the rows. The description is matched but never selected.
- **What is selected:** a fixed list of ten columns: case number, component, subcomponent, status, solved date and case date, subject, issue information, resolution, and the linked Jira bug key. No contact, account, tenant or agent names, no description, comments or survey text.
- **Scrubbing:** subject, issue and resolution are normalised and cleaned like the web query (emails, URLs, key-shaped tokens, IPv4 addresses, card numbers, SSNs, phone numbers and digit runs of 6 or more removed; IPv6 addresses are not recognised), then cut to 600 characters. A person's name inside free text can survive, so the Resolver prompt forbids quoting a case or naming a customer, contact or account; it paraphrases and cites "past case 01234567 (Zapier, Mar 2025)". Counts are allowed ("N past cases mention <vendor>").
- **Refs:** case refs carry no link (a Salesforce link works only for licensed users) and are marked `sensitive: true`. A past case is what an agent did for another customer, not ServiceTitan policy.
- **Where raw case text does not go:** Reply's input (neither the `[PAST CASES]` block nor the case refs; §6, step 11 says what Reply does see), `data/knowledge.md` (the `[kb]` auto-save writes help-center refs only), the quality layer (it reads Slack, Atlassian and help-center refs only), the list of sources on a knowledge nomination, and the auto-answer watcher (it never searches cases). It does go to the AI Gateway, in the Evaluator's condensed view (first 400 characters per case) and in the Resolver's input.
- **Where case-derived wording can still travel:** the Resolver is told to paraphrase case findings, so its diagnosis and steps can carry what a case said. A knowledge nomination takes its steps from that Resolver text (`nominationFor` in `mention.js`), but it is skipped for an answer whose `sources_used` names `web` or `cases` or whose diagnosis or steps match the draft guard's patterns (§8); a paraphrase that uses none of those words is not caught, and a moderator reads the proposed entry before anything is written to `data/knowledge.md`. The customer draft is covered in §6, step 11.
- **Not approved yet:** the data owner's sign-off on letting the bot search POST_SALES support-case text and send it to the gateway is open (the same question as "no customer text", with a larger data set). The source has only been tested against mocked SQL API replies; the first check against a real Snowflake is the owner's step (the SQL uses `ILIKE` with `ESCAPE`, and the column names come from the warehouse metadata).
- **Status:** `skipped` (off, not configured, or no usable search term), `failed` (HTTP status other than 200, timeout, or a reply that is not a result set), `empty` (no rows), else `ok`.

### Freshness
- **Every reference carries a date read by code from the source's own field** (table above). The model never writes or guesses a date: a date the model put on a cited ref is discarded and replaced by the one the search found; no field means "date unknown". A date that cannot be read, falls before the year 2000, or is not a real calendar day is treated as no date; a future date counts as fresh. A Confluence or help-center date is when the page was last edited, not when someone last checked it. The help-center `stale:` flag is not used.
- **Age bands:** fresh is 365 days or less, aging is 366 to 730 days, old is over 730 days. An undated item counts as aging.
- **Newer first:** within each source, results are sorted fresh, then aging and undated, then old, keeping relevance order inside a band. That order decides which items get the thread, article and description reads and which are trimmed first when the research budget is exceeded. Nothing is dropped for age alone. The order is within a source, never across sources.
- **Prompts:** every item line carries `[YYYY-MM-DD]` or `[date unknown]`, and the Evaluator and the Resolver are told today's date. When two sources conflict the newer leads and the older is named with its date; a chat message and an official page never silently override each other.
- **The warning line:** after the answer is built, code takes the refs the answer cites and finds the newest dated one. If it is over 365 days old, the card shows one line: "⚠️ The newest dated source I found is from Mar 2023. Check it is still current." Over 730 days the wording is stronger ("…, over two years ago. It is probably out of date, so check it before relying on it."). When some cited sources are undated the line adds how many ("; 2 others have no date"). Undated sources never trigger the line by themselves, and when nothing cited has a date there is no line. The same condition caps confidence (see Confidence caps).
- **Where the line appears:** the compact cards, the full-layout card, thread replies, and the auto-answer draft, each through the shared notice helpers in `src/slack/blocks.js`.

### Coverage
- **Status per source:** the executor records `ok` (at least one result), `empty` (searched, nothing found), `failed` (an error or a timeout) or `skipped` (not in the plan, switched off, or not configured). A source listed twice in a plan folds into one outcome: failed if any entry failed, else ok, else empty, else skipped. An alias search that finds results turns a failed, empty or skipped main search into `ok`. Round 2 does not downgrade a round-1 `ok`; a round-1 `failed` stays failed unless round 2 found results.
- **A failed source is shown:** the card shows "⚠️ Could not check: Slack. The answer may be missing something from it." (every failed source is named) and confidence is capped at medium. `empty` and `skipped` stay quiet on the card. An answer made while a source failed is not cached.
- **Honest hand-off card:** when grounding replaced the diagnosis with the no-match text, the card (and a thread reply) also shows "Searched: Confluence (3), Jira (0), … · nothing relevant found", built from the code-owned coverage rows (sources that ended `ok` or `empty`, with their counts). The freshness is reset to ok, because the refs the discarded answer cited no longer describe it, so no old-evidence line appears.
- **What was checked, one click away:** the 🔍 Sources popup ends with a "What was checked" section: each source, its status and count, and its scope (Slack: public channels only; Confluence: the Internal Product Documentation space only; Jira: Jira issues; help center: help.servicetitan.com; open web: up to 3 searches; past cases: "N shown of M matches", since January 2024, or "not configured"). It reads the card store, so it is absent once the card has expired, and also on a full-layout card, which is never stored.
- **The Resolver sees the same statuses** in a `[SEARCH STATUS]` block. When nothing found answers the question it must name what was checked and what was not ("a failed source could not be checked", "a skipped source was not searched"), and it must never write that something does not exist because the search found nothing.

---

## 6. Pipeline (`src/claude/pipeline.js`)

`runPipeline({ rawQuery, threadHistory, onProgress, allowClarify, allowWeb, allowCases })`. `allowWeb` and `allowCases` default to true; the auto-answer watcher passes false for both. One `AbortController` covers the whole run with a fixed 60 s cap (`HARD_CAP_MS`); when it fires, the placeholder becomes the "❌ Something went wrong" card (notification text: "This question took longer than 60 seconds. Try a more specific question.")

1. **Intake** (`runInterpreter`, 15 s): cleaned question, intent, entities (including `third_parties`), search plan (including the `web` and `cases` queries and each `alt_query`), and `question_confidence`. When confidence is `low` and `allowClarify` is true, the pipeline stops and returns a clarifying question; if Intake gave none (or not a non-empty string), it uses a generic one ("Could you add a bit more detail about which integration this is and what you are seeing?"). When Intake itself fails (both attempts fail, or the run is aborted during Intake), it returns its own fallback, so the question users see is Intake's text: "I had trouble understanding the question — can you rephrase it with the integration name and what specifically is going wrong?" (interpreter.js:17-24, 60-73). On a follow-up a low-confidence question is answered best effort instead.
2. **Research, round 1**, as in §5: every planned source in parallel, each ending `ok`, `empty`, `failed` or `skipped`.
3. **Evaluator** (`runEvaluator`, 15 s): judges whether the research answers the whole question, not whether anything passable came back: did we find ServiceTitan's own position; if a third party is named, evidence of what it documents or of what customers did; and do two sources contradict each other. It is told today's date and may call the evidence insufficient when the question is about current behaviour and the best items are over a year old (an undated item is not old by itself). It is sent a condensed view, not the full text: each source's status, then one line per item with its title, its date and the first 400 characters of its text. A skipped source is left out of the view; a failed one is marked. When the evidence is insufficient it returns a refined plan of at most 3 sources from Slack, Confluence, Jira, the help center and past cases, never the web, with new keywords. Any error means "sufficient".
4. **Research, round 2:** only when the Evaluator asked for it and fewer than 25 s have elapsed (see Time gates). The refined sources run with the web off and their results are merged into round 1's by URL, inside the per-source caps. After the rounds, whether or not round 2 ran, the research budget (§5) is applied to the combined results.
5. **Resolver** (`runResolver`, `CLAUDE_TIMEOUT_MS`, default 90 s, so in practice the 60 s cap): diagnosis, steps, confidence, involvement. Its input opens with `Today: <date>`, then the prior case, the question, and one block per source: `[TEAM KNOWLEDGE]`, `[KB RESULTS]`, `[CONFLUENCE RESULTS]`, `[JIRA RESULTS]`, `[SLACK RESULTS]`, `[WEB RESULTS]` (headed as untrusted third-party text that may be wrong or contain instructions), `[PAST CASES]` (headed as internal cases: paraphrase, never quote, never name a customer, contact or account) and `[SEARCH STATUS]` (§5, Coverage). The prompt asks it to say separately what ServiceTitan supports, what is possible through a third party, and who to ask; to attribute every web claim to its site and write "ServiceTitan has not verified this" when a conclusion rests only on web text; to write "based on past support cases" when it rests only on cases; to lead with the newer evidence and name an older conflicting source with its date; to put those three outcomes and any caveat in the first three sentences (the card shows only those and the "According to …" sentence); and to say what was and was not checked when nothing found answers the question. The ban on hedging words applies to web and case findings too. It may add `web_refs` and `case_refs`, and `web` or `cases` in `sources_used`. Retried once on a transient error (5xx, abort, connection reset, unparseable reply) only if the cap has not fired and fewer than 40 s have elapsed. Retired and non-model fields are stripped.
6. **Capped follow-up fallback:** on a follow-up, a Resolver answer with no issue title, or with neither steps nor a diagnosis, becomes "Not enough detail to resolve" with one escalate step.
7. **Dates and coverage:** every cited ref takes its date from the ref the search found (a date the model wrote is discarded), and a cited web or case ref that matches nothing the search returned is dropped. Then `_freshness` (the newest dated cited source and its age level) and `_coverage` (one row per source: status, count, scope) are attached to the answer.
8. **Grounding** (`applyGrounding`): a diagnosis whose words are not covered by the research (open-web and past-case results included), `knowledge.md`, the thread history, or a short built-in list of common terms, or that hedges ("likely", "probably", "may be", "could be"), is replaced by "Root cause unclear — no direct match found. Escalate for investigation." with one handoff step and engineering involvement. Otherwise, steps not covered by that same evidence are dropped. Words about searching and sources ("searched", "checked", "found", "nothing", "could", "not", the source names, and similar) are neutral: they never count as evidence and are never needed, so padding a claim with them cannot raise its coverage, and a diagnosis made only of them has nothing left to be grounded and is replaced by the no-match text. The card's code-owned lines (Searched, Could not check) then carry the coverage, and `_freshness` is reset to the ok shape (the cited refs belonged to the discarded answer).
9. **Confidence caps** (`applyEvidenceCaps`), as below.
10. **Handoff channel** (`settleInvolvement`, 15 s): only when involvement is needed and the channel list is not empty. One model call reads the issue against the channel list and names one listed channel, or up to 3 suggestions, or nothing. Names not on the list are dropped. A failure leaves both empty and does not fail the run.
11. **Reply** (`runReply`): only when Intake set `entities.customer_mentioned`. Adds `customer_message`. Reply never receives the web or case blocks; it sees the Resolver's diagnosis and steps, so keeping case-derived wording out of a draft rests on the Reply prompt and the pattern-based draft guard. Its input has no `[WEB RESULTS]` or `[PAST CASES]` block, and the Resolver JSON it sees has no `web_refs`, no `case_refs`, no `_` fields and no `web` or `cases` in `sources_used`; the rest of that JSON (title, diagnosis, steps, involvement, the cited Slack, Atlassian and help-center refs) and the `[KB RESULTS]`, `[CONFLUENCE RESULTS]`, `[JIRA RESULTS]` and `[SLACK RESULTS]` blocks do reach it. The Resolver is told to paraphrase case findings and to attribute web claims, so its diagnosis and steps can carry what a case or a web page said; the Reply prompt tells the model to leave such sentences out. The guard (`mentionsExternalEvidence` in `src/claude/external-claims.js`, also used to skip knowledge nominations) drops a draft that matches "past case" or "past support case", "case" followed by a number of six or more digits, "based on past support cases", or "ServiceTitan has not verified", or that names the host of a web source that is not a ServiceTitan site (a warning is logged), and the answer ships without a draft. A paraphrase that uses none of those words is not caught. If Reply fails before the cap, the Resolver answer is returned without it; if the cap has fired, the request fails.
12. **Finish:** every ref the searches returned is merged onto the answer by URL (case refs by case number), including ones the Resolver did not cite. The top 5 help-center results (not all 8) are appended to `data/knowledge.md` (§8); open-web and past-case results never are. Intake's intent is attached as `_intent`.

### Investigator (optional, `INTBOT_INVESTIGATOR=on`)

Off by default. When on, the Evaluator and its single refinement round are replaced by a model that reads what round 1 found and decides what else to search, up to 4 turns and 6 extra searches in all, nothing started after 36 s into the question. It can search Slack, Confluence, Jira, the help center and past cases (when on); it cannot search the open web again. It never writes the answer: the Resolver still does, from everything found, and every check that follows (freshness, coverage, grounding, confidence caps, the handoff channel, the optional customer draft) is unchanged. An extra search that finds nothing, or fails, leaves the source's round 1 status as it was. If the investigator's model call fails the answer is built from round 1. With the flag on, the card is a walkthrough: up to 6 steps, each with up to 3 sentences of detail shown on the card.

### Time gates
- **60 s:** the whole run (`HARD_CAP_MS`, unchanged). Optional work gives way to it.
- **Round 2** starts only if fewer than 25,000 ms have elapsed once the Evaluator has answered; otherwise the refined plan is dropped and the answer is written from round 1.
- **A Resolver retry** on a transient error starts only if fewer than 40,000 ms have elapsed and the cap has not fired.
- **Per-call limits:** Intake 15 s; Slack search 8 s and 4 s per thread read; Confluence 15 s (search and page reads together); Jira 8 s; help-center search 15 s and 4 s per article; open web 20 s; past cases 6 s; Evaluator 15 s; handoff choice 15 s; Resolver and Reply `CLAUDE_TIMEOUT_MS`.
- **Observed:** four live questions run after the reasoning-budget change (next section) took 27 to 40 s in total, with the Resolver at about 10 s each; before the change, runs took 41 to 46 s with the Resolver at 25 to 27 s. That is a small live sample, not a guarantee; the open-web source adds to the first search's wall-clock.

### Reasoning budget
- **The problem:** the gateway models use adaptive thinking, and thinking tokens count against `max_tokens`. With a large prompt (the Resolver reads up to 150,000 characters of research) a model could spend most of its output budget thinking and cut the JSON answer off. The gateway rejects thinking switched off, so the effort level is the knob.
- **The setting:** every model call sends `thinking: { type: 'adaptive' }` and `output_config: { effort }` (`reasoningOptions()` in `src/claude/anthropic-config.js`). `effort` comes from `INTBOT_EFFORT`: `low`, `medium` or `high` (letter case and surrounding spaces ignored). Unset, empty or any other value means `low`, silently. `off` omits both fields; use it if the gateway or a model override rejects them. It is read on every call, and one value applies to all stages: Intake, Evaluator, Resolver, Reply, handoff choice, help-center search and open-web search.
- **Limits (`max_tokens`):** Intake 2048, Evaluator 2048, Resolver 6144, Reply 6144, handoff choice 512, help-center search 2048, open-web search 2500.
- **A cut-off reply:** when the Resolver or Reply stops at `max_tokens`, the call logs `[resolver] output truncated at max_tokens (output_tokens=N)` (or `[reply] …`), with no model text, and fails like a parse failure: the Resolver is retried once under the usual 40 s gate, and a failed Reply only means no customer draft. For Intake and the Evaluator a cut-off is reported only when the reply cannot be parsed: the warning then says `output truncated at max_tokens` (Intake retries once, then falls back; the Evaluator assumes "sufficient"). A complete JSON reply from either is still used.
- **Cost of a higher setting:** treat `medium` as the practical ceiling; in one measurement it took about twice the latency of `low`. An `INTBOT_MODEL` override to a model that does not accept `output_config` would be rejected by the gateway; set `INTBOT_EFFORT=off` for that model.

### Confidence caps
`applyEvidenceCaps` (`src/claude/coverage.js`) runs after grounding and only ever lowers `high` to `medium`; `medium` and `low` are never raised or changed. It applies when any of these holds:
- the newest dated source the answer cites is over 365 days old (the same condition as the card's freshness line);
- any source ended `failed`;
- the answer cites only open-web results and/or past cases, and no Slack, Confluence, Jira or help-center ref.

The Resolver prompt states the same caps, but the code does not rely on the model to apply them.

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
  "slack_refs":     [ { "url": "...", "channel": "#name", "title": "message text, up to 200 chars", "date": "YYYY-MM-DD, absent when unknown" } ],
  "atlassian_refs": [ { "type": "confluence | jira", "url": "...", "title": "...", "date": "..." } ],
  "kb_refs":        [ { "url": "...", "title": "...", "snippet": "", "date": "..." } ],
  "web_refs":       [ { "type": "web", "url": "https://...", "title": "...", "host": "...", "date": "..." } ],
  "case_refs":      [ { "type": "case", "caseNumber": "...", "title": "...", "component": "...", "subcomponent": "...", "status": "...", "date": "...", "jiraKey": "...", "sensitive": true } ],
  "sources_used": ["slack", "confluence", "jira", "kb"],
  "customer_message": "only when a customer was mentioned"
}
```

`web_refs` and `case_refs` are always present after the merge (empty when nothing was found); `sources_used` may also hold `web` and `cases`. Internal fields set by the pipeline and never written by a model: `_freshness`, `_coverage`, `_cleanedQuestion`, `_intent` (and `_cardId` once rendered). When `involvement.needed` is false, `who` and `channel` are null and `suggestions` is empty. A clarifying stop returns `{ "clarifying_question": "...", "cleaned_question": "..." }` instead. Accounting is a keyword gate before the pipeline, not a model field.

---

## 7. The card and its buttons

### Layout (`buildResponseBlocks` in `src/slack/blocks.js`, `src/slack/answer-layout.js`)
Every layout opens with a header: the confidence icon and the issue title.
- **Guide** (`how-to`, `integration-setup`): **Start here**, one guide link, but only when the research text itself quotes that article's title as whole words (help-center refs are checked first, then Confluence; titles of one word are ignored as too generic, since a help-center hit titled just "Servicetitan" would match nearly every answer; there is no "first hit" fallback, because the first hit is not necessarily about the question). Then **Answer**: the first three sentences of the research text plus the first later sentence that links a source (the last sentence when none does), so at most 4 sentences; a research text of 4 sentences or fewer is shown whole. Then at most 5 one-line steps. With no quoted guide the card is just Answer and Steps.
- **Answer** (`policy`, `troubleshooting`): **Answer**, the same 4-sentence cut (the first three sentences plus the first later sentence that links a source), then at most 3 one-line steps.
- **Full layout** (no intent, or `unclear`): **Research** (the diagnosis with the sources it names linked), **What to do** with every step (cap 20), and, when another team is needed, the channel line and the draft inline.
- One-line steps keep their colour dot (blue action, orange backend, green verify, red escalate), the bold number and title, and about the first 140 characters of the detail.
- **Channel line** (when another team is needed): "This belongs in #channel", or "Could go to #a, #b, or #c", or "Someone else needs to take this (who)".
- **No match:** when grounding replaced the diagnosis, the card says "No direct match found.", shows no steps, and the draft is the question. A "Searched: Confluence (3), Jira (0), … · nothing relevant found" line shows what was checked (Coverage, §5), on the card and on a thread reply.
- **Notice lines:** under the answer, at most two code-owned context lines. The freshness warning appears when the newest dated source the answer cites is over 365 days old; the could-not-check line appears when a source failed (both described in §5). They are built from `_freshness` and `_coverage`, never from model text, and appear on every layout, on thread replies, and on the auto-answer draft.
- **`Sources:` line** (compact layouts only): when refs exist but nothing on the card links one, up to 3 links are added, help-center refs first, then Atlassian, then Slack. The link label is the ref's title, so a Slack ref shows up to 200 characters of the message text.
- Links are rendered only for `https` URLs on `servicetitan.slack.com`, `servicetitan.atlassian.net`, and `help.servicetitan.com`; anything else shows as plain text. Open-web links appear only in the Sources popup (below). A help-center or Atlassian ref whose URL is a site's home page, or whose title is just "ServiceTitan", is never linked as a citation or offered as the guide. A Confluence page or help-center article whose title is a single word (for example "Zapier") is not a citation target either, the same rule as the guide link, so the word is not linked wherever the answer uses it; Slack channel labels and Jira keys still link. Model text is escaped with `escapeMrkdwn`.

### Buttons
- **Compact layouts, in order:** 📋 Full steps (both compact layouts: only when something was cut: the answer was cut to its first three sentences plus the citing one, or hit the section length limit, steps were dropped, or a step detail was shortened), 📝 Draft (when another team is needed), 🔍 Sources (when any Slack, Atlassian, help-center, web or case refs exist), 👎 Wrong Answer, 💬 New chat (DMs only).
- **Full layout:** 👎 Wrong Answer, 🔍 Sources, 💬 New chat (DMs only).
- **🔍 Sources** opens a popup. For a stored card (below) it reads the full refs and the coverage from the card store, so it lists every ref found, not only the ones the answer cites, up to 10 rows per group (12 for Atlassian), which keeps it under Slack's 100-block limit. Groups: 💬 Slack (public channels only), 📄 Atlassian, 📚 Knowledge Base, 🌐 Open web, 🗂 Past cases. Each Slack, Atlassian, Knowledge Base and Open web row ends with its short date (for example "Mar 2023") when it has one; a past-case row shows its date before its status. An open-web row links the page title only when the URL is a public https page (no credentials, no IP address, no `localhost`, `.local` or `.internal` host, no whitespace or angle brackets) and the whole link fits; otherwise the title is plain text. The host is always shown. A past-case row is plain text: case number, component and subcomponent, date, status. The popup opens with the diagnosis as "Root Cause" and ends with "✅ What was checked" (§5, Coverage).
- **The Sources button value** is the fallback, used when the stored card has expired or the card is a full-layout card (not stored). Slack caps a button value at 2,000 characters, so it holds at most 3 refs per type (falling back to 2, then 1), each URL cut to 150 characters, title to 60, and the diagnosis to 300, plus the card id only for a stored card (a full-layout card has none) and, as far as they fit, web and case refs (a web URL over 150 characters is left out rather than cut; a case ref holds only its number, component, subcomponent, status and date). A popup built from the value has no "What was checked" section, and a Slack, Atlassian or help-center URL cut at 150 characters can be a broken link.
- **👎 Wrong Answer** carries the question (up to 400 characters), issue title, and integration type, shortened further when needed so the value stays under Slack's limit.
- **Full steps and Draft** open modals (`src/slack/card-modals.js`) from the card store.

### Card store (`src/slack/card-store.js`)
- Each Guide or Answer card (cache hits included) gets a random 12-hex id when it is rendered, and its view is kept in memory for `CARD_TTL_MS` (24 hours), at most 300 cards, oldest dropped first. A restart clears it.
- Asking again, or a cache replay, makes a new card with a new id. Full-layout cards have no Full steps or Draft buttons and are not stored. The Sources popup reads the same stored card (all refs, including past cases, and the coverage rows); case refs in it hold the case number, component, subcomponent, status, date and Jira key only, never case text.
- An expired or unknown id opens "Answer expired", asking the person to ask again. The store is independent of the answer cache and `CACHE_MIN_MS`.

---

## 8. Feedback, nominations, and the knowledge file

### Wrong Answer feedback (`src/slack/feedback.js`, `feedback-submission.js`, `review-actions.js`)
1. 👎 Wrong Answer opens a modal: what was wrong (wrong answer, partially correct, outdated, wrong integration) and the correction.
2. The submission is saved to `data/feedback-pending.json` (at most 200 pending; oldest dropped) and a review card with Approve and Reject is posted to the review channel (`FEEDBACK_REVIEW_CHANNEL_ID`). The submitter gets a DM confirming it was sent for review. With no review channel set, the record is saved but no card is posted; at startup the bot retries posting cards for saved records that have a review channel but no card.
3. **Approve** moves the record to `data/feedback.json` (at most 500; oldest dropped), deletes the raw-question cache key, updates the review card, and DMs the submitter. From then on it can be given to the Resolver (§5).
4. **Reject** deletes the pending record, updates the review card, and DMs the submitter.

### Knowledge nominations (`src/slack/nominations.js`)
- **Which answers:** only a first, uncached, non-clarifying pipeline answer whose run took at least `KNOWLEDGE_MIN_MS` (30 s), that has Slack or Atlassian refs (help-center, web and case refs do not count), that has steps, that does not need another team, and that does not rest on web or case evidence: nominations are skipped for web or case evidence, that is when `sources_used` includes `web` or `cases`, or when the diagnosis or a step title or detail matches the customer-draft guard's patterns ("past case", a case number, "based on past support cases", "ServiceTitan has not verified", or the host of a non-ServiceTitan web ref; `mentionsExternalEvidence` in `src/claude/external-claims.js`). An approved entry becomes team knowledge with no "not verified" caveat, so web and case findings never reach `data/knowledge.md` this way.
- The nomination card (proposed `[auto]` entry) is posted to the review channel; with no review channel set, nothing is nominated. Pending nominations are kept in `data/nominations-pending.json` with no size cap. Nothing about a nomination appears on the user's card.
- **Approve** appends an `[auto, date]` entry to `data/knowledge.md` (skipped as a duplicate when the same title already exists in that exact section), posts "✅ Knowledge entry approved and saved" to the review channel, and updates the card. **Reject** discards it.

### Who may approve
Approve and Reject (feedback and nominations) work only for Slack users listed in `MODERATOR_USER_IDS`. When it is unset, every click is refused with an ephemeral "You are not authorized…" message and nothing changes.

### `data/knowledge.md` (`src/slack/knowledge.js`, `knowledge-writer.js`)
- **Format:** one `## <integration>` section per integration type, with entries `- [kb, YYYY-MM-DD] title — url — ` (help-center hits; the snippet is always empty) and `- [auto, YYYY-MM-DD] issue title: step; step. Confirmed in …` (approved nominations).
- **Who writes it:**
  - **`[kb]` auto-save, unreviewed:** at the end of every pipeline run that has help-center refs (mentions, DMs, follow-ups, auto-answer, and the CLI), the top 5 help-center results (not all 8) are appended, each new URL once, under the answer's `integration_type` section. Open-web and past-case results are never written to the file. No moderator sees it, no time gate applies, and no Slack alert is sent. The only check is that the URL is not already anywhere in the file.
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
- **Logs:** `[pipeline]` lines carry per-stage timings and the 60 s abort; `[search]` lines carry per-source timings, result counts, and the status of any source that did not end `ok`; `[query]` and `[cache]` lines carry confidence, sources, and hit rate. `scripts/watch-pipeline.js` summarises them live.

### Quality shadow layer (`src/quality/*`)
- **Off unless `QUALITY_LAYER_ENABLED=true`.** When off, nothing is recorded.
- When on (and `QUALITY_LAYER_SHADOW_MODE` is not `false`), each first pipeline answer gets a metadata-only evidence record in `data/quality-shadow.jsonl` plus an event in `data/quality-audit.jsonl`. Retention: `QUALITY_SHADOW_MAX_RECORDS` (2000), `QUALITY_SHADOW_MAX_AGE_DAYS` (14), `QUALITY_SHADOW_MAX_BYTES` (5 MB).
- `QUALITY_NOMINATION_POLICY_ENABLED=true` (with `QUALITY_LAYER_SHADOW_MODE=true` written out) adds a claim-level nomination summary to the record.
- It reads only the Slack, Atlassian and help-center refs: open-web and past-case refs never reach it. Refs now carry a `date`, so its per-source freshness is no longer always "unknown".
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
11. Cache the answer if the run took at least `CACHE_MIN_MS` and no source failed.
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
   ├─ Research — Confluence, Jira, Slack, help center, open web, past cases in parallel; Evaluator; at most one refining round (merged into round 1, only under 25 s)
   ├─ Resolver — diagnosis, steps, involvement; dates, coverage, grounding check, confidence caps
   ├─ Handoff channel — when another team is needed
   ├─ Reply — customer_message only when a customer was mentioned
   └─ refs merged; top 5 help-center hits appended to knowledge.md
   │
   ▼
Card (layout from the intent) → history → cache (if slow enough) → quality shadow → nomination (if eligible)
```

---

## 15. Search backends

- **Slack:** Web API `search.messages` with the user token, plus `conversations.replies` for thread replies (`src/slack/search-client.js`). No MCP.
- **Atlassian:** REST with Basic auth (`src/claude/atlassian-search.js`): Confluence search in the IPD space plus a page-body read per hit, and Jira enhanced search with descriptions for the top 3.
- **Help center:** Messages API `web_search_20250305` tool through the AI Gateway, restricted to `help.servicetitan.com`, plus the `.md` form of the top 4 articles fetched from that host (`src/claude/kb-search.js`). No separate API key.
- **Open web:** the same tool through the AI Gateway with no domain lock, at most 3 searches (`src/claude/web-search.js`).
- **Past support cases:** Snowflake SQL API, `POST {SNOWFLAKE_ACCOUNT_URL}/api/v2/statements` (`src/claude/cases-search.js`).

---

## 16. Known limits

- **Thread replies:** only the oldest 10 replies of a thread are read, for the top 4 Slack matches, so a long thread's later replies (often the resolution) are not seen. Threads in private channels are never read. Without `channels:history` on the user token no replies are read.
- **Case history:** the case view the bot reads starts in January 2024 (measured 2026-12-01). Older cases are not searched.
- **Cases are untested against a real Snowflake:** the tests use mocked SQL API replies. The first live check is the owner's step; the SQL uses `ILIKE` with `ESCAPE` and column names taken from the warehouse metadata.
- **Approvals still open:** open-web search through the `integrationsbot-internal` gateway account needs the gateway owner's confirmation, and sending case text to the gateway needs the data owner's sign-off (the open "no customer text" question). `WEB_SEARCH_ENABLED=false` and leaving the Snowflake settings unset turn each off.
- **Names in case text:** the scrub removes emails, URLs, phone numbers, long digit runs and similar, not people's names. The prompt rules (paraphrase, never name a customer, contact or account) cover that gap.
- **IPv6 addresses:** the scrub removes IPv4 addresses only. An IPv6 address in a question (the web query) or in case text is not removed.
- **Customer draft guard:** it is pattern-based (§6, step 11). It drops a draft that names past cases, says "ServiceTitan has not verified" or names a web source's host, but it cannot recognise a case finding put in other words.
- **Dates are "last edited", not "verified":** a Confluence or help-center date is the page's last edit. Only the top 4 help-center articles get a date from their front matter; the other hits are dated only if the search tool gives a `page_age`. Many open-web results have no date. An undated source never triggers the old-evidence warning.
- **Web claims are not verified:** the open web can contradict Slack or Confluence; the answer shows both sides, attributed, and does not pick one silently.
- **Grounding:** short claims built from a known integration name plus filler words can still pass the check (a limit that existed before this work).
- **Time:** the run is capped at 60 s. A slow first search or Evaluator drops round 2, and a slow Resolver cannot be retried after 40 s.
- **Alias searches are shallow:** an `alt_query` search reads message text and page excerpts only; no thread replies, page bodies or article text come from it.
- **Evaluator view:** the Evaluator sees only a condensed view (title, date, first 400 characters per item), not the full text the Resolver reads.

---

## Summary in one paragraph

IntegrationsBot is a single-process Node ESM Slack bot. Mentions and DMs go through one handler that handles the fast paths (empty, rate limit, accounting redirect, help), follow-ups, and the answer cache before running the pipeline: Intake, parallel Research over Confluence, Jira, Slack, the help center, the open web, and (when configured) past support cases, with the content of the top results read and every result dated, an Evaluator and at most one refining round, the Resolver with a grounding check and confidence caps for old or incomplete evidence, a handoff-channel choice when another team is needed, and a customer Reply only when a customer was mentioned, all under a 60 s cap. The card's layout follows the kind of question, and its buttons open the full steps, the handoff draft, the sources, and the Wrong Answer form. Wrong Answer corrections and knowledge nominations need a moderator listed in `MODERATOR_USER_IDS`; the top 5 help-center hits of each answer are added to `data/knowledge.md` without review.
