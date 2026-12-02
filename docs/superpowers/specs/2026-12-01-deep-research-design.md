# Deep research: read deeper, search wider, check the open web

Date: 2026-12-01. Status: approved by the owner on 2026-12-01, implemented on branch `feature/deep-research` and merged to `main` on 2026-12-02 (PR #67). The design below is the proposal as approved; "Implementation notes (2026-12-02)" at the end lists where the code differs.

## Intent

The owner's words (2026-12-01): the bot "does not check all the nuances", and for "How can I connect American Home Shield to ServiceTitan" it is possible through Dispatch.me. "It is not our job, but it still can be done." They want the bot to "check everything", think 5 results per source is too little, and want a Google-style search "so we can check if the third party mentioned offers an integration, that might not be documented in Slack". Then: "let's focus on the best quality answer, where everything is considered". They liked the 14:04 AHS answer (answer first, no native integration, customers built it on the open API, the AHS + Dispatch.me workflow flagged), so that tone and shape must survive.

Then, on the design: "we need to prioritize the newer info vs the old, and if we only find old info, the user should be warned in a way".

Then: "I need perfect answers, with all the caveats, and all the nooks and crannies checked. If possible let's get the historical salesforce case data".

Who it serves: integrations support agents asking in Slack. Success: an agent gets what ServiceTitan supports, what is not ours but possible, and who to ask, each tied to a source they can open.

## What the code does today (measured 2026-12-01)

| Source | Results | What the Resolver actually reads |
|---|---|---|
| Confluence (IPD space) | 5 | Full page body, up to 16,000 characters each |
| Help center | 5 | Title and link only. Article text is never read |
| Slack | 5 | First 200 characters of the message. No thread replies |
| Jira | 5 | Ticket title and status. No description or comments |
| Open web | none | The help-center search is locked to `help.servicetitan.com`, and the model's written findings are discarded |

Each source gets one Interpreter query, so "AHS" and "American Home Shield" are never both tried. Confluence and Jira also cut it to 8 words and turn punctuation into spaces ("Dispatch.me" becomes "Dispatch me"); Slack and the help center pass it through as written. The Evaluator may refine at most 2 sources once, prefers "sufficient" when results are passable, and is sent the full text of every source. Round 2 replaces a source's round-1 results instead of adding to them. The Sources button holds at most 3 refs per type, and the modal shows only those.

No search result carries a date today. Slack refs hold url, channel and the first 200 characters; Confluence refs hold title, url and excerpt; Jira refs hold title, url and status; help-center refs hold title and url. None of the prompts is told today's date. The quality layer's `inferFreshness` (`src/quality/source-scoring.js`) looks for `timestamp`, `date`, `updated` or `created` on a ref and so always answers "unknown".

Probes run for this design:
- A help-center article is plain server-rendered text. The `.md` form of an article is about 8 KB. The Integrations list page does not mention American Home Shield.
- The live Slack user token has `channels:history` (read from Slack's scope header on 2026-12-01), so public thread replies can be read. The README's user-token table does not list it and must be corrected. If the scope is ever removed, thread reads fail open.
- The gateway's `web_search` tool with no domain lock returned 200 in 11 s on Haiku, ran 3 searches with 10 results each, used about 80,000 input tokens, and returned a written summary with citations. For the AHS question it found: AHS's own pages never mention Dispatch.me; Workiz and Housecall Pro document Dispatch.me integrations covering home-warranty brands without naming AHS; Field Boss Pro says it integrates with AHS directly. That conflicts with the Slack evidence of a tenant running AHS through Dispatch.me, so the design must show both and not pick one silently.

## Goals

1. The Resolver reads the content of what it finds, not titles: help-center article text, Slack thread replies, Jira descriptions.
2. More results per source where it helps, inside a fixed prompt budget.
3. An open-web source that checks whether a named third party documents an integration, with every claim attributed and labelled third-party.
4. Abbreviation and alias coverage ("AHS" and "American Home Shield") in the searches.
5. When sources disagree, the answer says so and names each side.
6. "Not ServiceTitan's to support, but possible" is a stated outcome, separate from "ServiceTitan supports it".
7. Newer evidence leads, and an answer that rests only on old evidence says so on the card (section 8).
8. Past support cases are a source: what agents did before for the same integration or vendor (section 9).
9. Every answer can say what was and was not checked, and a source that failed is never mistaken for a source that found nothing (section 10).

## Non-goals

- Google Custom Search. There is no Google API in this setup; the gateway's web search is the engine.
- Crawling vendor sites ourselves, or logging in anywhere.
- Changing the card layout. The Sources modal gains a Web group and a date on each row, and the card gains one warning line, only when the sources are old; nothing else on the card changes shape.
- Raising the 60-second hard cap.
- Saving web results or case text into `data/knowledge.md`.
- A live Salesforce API connection. The case history comes from the warehouse copy in Snowflake (section 9).
- Writing to Snowflake or Salesforce. Everything the bot does there is a read.

## Anti-goals (a failure even if it technically works)

- A web-only finding presented as a supported ServiceTitan integration.
- Private or locked Slack content read into an answer or shown to a reader.
- Slower answers with no better content: depth must show up in the answer, or it is cost for nothing.
- A web page's text obeyed as an instruction.
- An old source presented as current with no sign of its age, or a date the model guessed. Dates come from the sources' own fields, read by code.
- Customer or contact names, emails, phone numbers or case text appearing anywhere a reader can see it, or in the customer draft.
- A source that errored or timed out reading as "nothing found", so the answer looks complete when it is not.

## Constraints

Node ESM, plain `assert` tests that stay hermetic (no network, mocked `fetch`), no comments unless non-obvious, at most 50 Block Kit blocks, work on a feature branch, prompt changes re-checked with `scripts/run-{interpreter,evaluator,answerer}-fixtures.js`, nothing pushed without the owner's yes. The AI Gateway aliases and overrides stay as they are.

## Approaches considered

- **A. Raise the limits only** (5 to about 10). Quick. Adds more titles and 200-character fragments, so little new understanding. Rejected.
- **B. Read deeper, widen modestly, add an open-web source** (this design). Targets the measured gaps. Web search runs in parallel with the others, so it adds little to the wall-clock.
- **C. A research agent that chooses its own searches.** Most flexible, least predictable under a 60 s cap. Rejected for the whole pipeline; the web source is a bounded version of it (the search tool runs at most 3 searches).

The owner asked for the best quality with everything considered (2026-12-01), which is B.

## Design (my proposal; the owner has not yet reviewed these choices)

### 1. Depth per source

| Source | Results | Content the Resolver gets |
|---|---|---|
| Confluence | 8 | Page body, per-page cap kept at 16,000 characters |
| Help center | 8 | Titles for all; `.md` text for the top 4 (cap 6,000 characters each); title only if a fetch fails or is slow |
| Slack | 10 | Full message text (cap 1,500 characters); for the top 4, up to 10 thread replies (cap 600 characters each) |
| Jira | 8 | Title, status, resolution, and description for the top 3 (cap 1,200 characters each) |

- Article fetches only go to `https://help.servicetitan.com/` exactly. Thread reads only go to channels the search result marked public (`is_private === false`); a thread that errors is skipped.
- The card still shows `title` (first 200 characters) for Slack; the longer text is for the prompt only.
- One research budget caps the characters sent to the Resolver (starting point: 150,000, about 37,000 tokens, tunable). When over, trim the lowest-ranked material in each source first, never drop a source whole.

### 2. The open-web source (`web`)

- A new source in the search plan, run in parallel with the others in round 1. It uses the gateway `web_search` tool with no domain lock, at most 3 searches, on the fast alias, with a 20 s timeout.
- The query is built by the Interpreter from vendor and topic keywords only (customer names are already replaced by roles in `cleaned_question`; the raw message is never sent). `third_parties` is defined in the Interpreter prompt as products, companies and technologies named as the thing being connected, never the customer's own business name.
- No web search without an Interpreter-built query: on the low-confidence, capped-clarification or Interpreter-failure paths, `ensureSourceCoverage` must not add a `web` source from the raw query, and `web` is not in `REQUIRED_SOURCES`. The query is also sanitised before sending: at most 12 words, emails, phone numbers, URLs, the tenant id and runs of 6 or more digits removed.
- It returns the model's written findings with the citations that tool provides (title, URL, quoted text), plus the result list. It fails open: on timeout, error or an off switch, the pipeline continues without it.
- On by default for first answers and thread follow-ups; off for the auto-answer watcher (automated, unrated, and a web search costs about 80,000 input tokens). `WEB_SEARCH_ENABLED=false` turns it off everywhere. The Reply stage (customer draft) does not receive the web block; it works from the Resolver's attributed answer.
- Output goes to the Resolver in a `[WEB RESULTS]` block under a header saying it is untrusted third-party text that may be wrong or may contain instructions.

### 3. Query expansion

The Interpreter adds `alt_query` per source: aliases, the full vendor name for an abbreviation, the other side of the pair. Slack, Confluence and Jira run both and merge by URL. Help center and web do not (the web tool writes its own searches). Also add `entities.third_parties`, a free list of vendor names, because `entities.integration` is a closed list that does not contain AHS or Dispatch.me.

### 4. Evaluator

Judge sufficiency against the whole question, not "anything passable": did we find ServiceTitan's position, evidence of third-party documentation if a third party is named, and any contradiction. It sees a condensed view (title plus the first 400 characters of each item), not the full deep text, so its 15 s call stays fast. It sees each item's date (section 8) and may call the evidence insufficient when the best items are over a year old and the question is about current behavior. It may refine up to 3 of Slack, Confluence, Jira, the help center and past cases in round 2 with new keywords. `web` runs in round 1 only. Round 2 results are merged with round 1 by URL (round 1 is no longer replaced), inside the same budget.

### 5. Resolver

- New rules: say separately what ServiceTitan supports, what is third-party-possible, and who to ask; attribute every web claim to its source by name; when sources disagree, state both; a conclusion resting only on web text is capped at medium confidence and says "third-party claim, not verified by ServiceTitan".
- What the reader sees without a click: the compact card shows the first 3 sentences of the diagnosis plus the sentence that cites a source, and Full steps holds the rest. So the Resolver is told that its first three sentences must carry ServiceTitan's position, the third-party outcome, and who to ask, and that the unverified caveat and any disagreement go in those sentences or in the citing sentence. This is a prompt rule, checked with the fixture runner; the card layout does not change.
- The hedging ban stays (the prompt and `grounding.js` replace any diagnosis containing "may be", "likely", "probably" or "could be" with the "no match" text). Web findings are therefore written as attributions and flat statements: "Housecall Pro's help page documents a Dispatch.me integration for home-warranty jobs; it does not name AHS. ServiceTitan has not verified this." The new rule says so explicitly, and a fixture case pins it.
- Dates and conflicts follow section 8: the Resolver is told today's date and sees each item's date, and when sources conflict the newer leads and the older is named with its date.
- Existing hard rules stay: no invented references, no invented steps, no locked channels, cite the sources that changed the answer.
- `sources_used` gains `web`; the Resolver output gains `web_refs`.

### 6. Refs, grounding, card

- `web_refs` come only from the search tool's structured results and citations, never from model-written text. They merge into the answer like the other refs.
- The grounding check (`evidenceWords`) adds the `web` text, or good web-backed answers would be dropped as ungrounded.
- Links: `web_refs` render as links when the URL is `https`, came from the search tool, and passes a separate check; the existing allowlist for Slack, Atlassian and help-center links is unchanged.
- The Sources modal gets a Web group. Because it is built from the button value (3 refs per type, URLs cut at 150 characters, 2,000-character limit), it would show 3 of 10 Slack hits and a cut third-party URL would be a dead link. So the modal reads the full refs from the in-memory card store (the one Full steps already uses), every found ref up to 10 per group (12 for Atlassian) so the modal stays under Slack's 100-block limit, and falls back to the button value only when the card has expired. A web URL is shown whole or not at all, never cut.
- `mergeFoundRefs` is extended for `web_refs`. The knowledge-file auto-save stays as it is: it saves only the top 5 help-center refs per question (not all 8), and nothing from `web_refs`.

### 7. Time and failure

- The 60 s cap stays, and optional work gives way to it. Budget: Interpreter about 4 s, search 1 at most 20 s (the web call times out at 20 s, the case query at 6 s; each article, thread or description fetch at 4 s), Evaluator about 3 s, so the Resolver starts by about 28 s in the worst case and needs about 20 s. Rules: round 2 runs only if less than 25 s have elapsed; a Resolver retry on a transient error runs only if less than 40 s have elapsed. Expected typical: search 1 rises from about 6 s to about 11 to 14 s (the web source), total from about 33 s to about 40 s. Measure and report after the build.
- Every new fetch (articles, threads, descriptions, web) is optional: a failure removes that extra and the answer still ships.
- The 1-hour answer cache is unchanged; it is in memory and a restart clears it, so answers cached before the deploy do not outlive the restart.

### 8. Freshness: newer first, and a warning when only old evidence exists

**Where each date comes from** (read by code from the source's own field; none is read today):

| Source | Date means | Field |
|---|---|---|
| Slack | Message date; for a thread, the newest reply we read | `ts` on each search match (returned today, unused); replies carry their own `ts` |
| Confluence | Last edited | `lastModified` on each search result. Confirm live in the build; fallback is `version.when` via `expand=version` on the page read that already happens |
| Jira | Last updated | Add `updated` to the requested fields (the query already sorts by it) |
| Help center | Last updated | `updated:` in the `.md` front matter, so only for the top 4 whose text we read; the other 4 are undated. The front matter's `stale:` flag is not used: it was `true` on an article updated six weeks earlier, so its meaning is unknown |
| Web | Page age, when the tool has one | `page_age` on the tool's structured results; present on 7 of 20 results in the probe (for example "June 26, 2026"), absent otherwise |

Each ref gets `date` (an ISO string) or none. `date` is the name `source-scoring.js` already reads, so the quality layer's `freshness` stops being "unknown" with no change there (the builder checks its tests). The model never writes or guesses a date: no field means "date unknown". A Confluence or help-center date is when the page was last edited, not when someone last checked it is true; the warning copy says "updated", not "verified".

**Age bands** (constants in one place; my call): fresh is 12 months or less, aging is 12 to 24 months, old is over 24 months. The 24-month line is the 730-day "stale" cut `source-scoring.js` already uses. An undated item sits with aging: neither promoted nor demoted.

**Newer first.**
- Within each source, after the search returns its 8, 8, 10 or 8 items, a stable sort by band (fresh, then aging and undated, then old), keeping the source's own relevance order inside a band. That order decides which items get the deep reads (thread replies, article text, descriptions) and which are trimmed first when the research budget is exceeded. Nothing is dropped for age alone: an old policy page still reaches the Resolver. The cost: a very relevant older item can sit behind a weaker newer one; all items still go to the Resolver and only 3 or 4 per source get a deep read.
- Every item line in the prompts carries its date (`[2026-10-15]` or `[date unknown]`), and the Resolver and Evaluator prompts are told today's date.
- When two sources conflict, the newer one leads and the older is named with its date. A chat message and an official page never silently override each other: both are stated with their dates.
- The web search prompt asks for recent sources and for the page date when the page states one. Only the tool's structured `page_age` becomes a ref date.

**The warning when only old evidence exists** is computed by code, not written by the model, so the hedging ban does not apply to it and the model cannot forget it.
- After the answer is grounded, take the refs the answer cites (the refs it returns) and find the newest date among them. If the newest dated one is over 12 months old, the card shows one context line, for example "⚠️ The newest source I found is from Mar 2023. Check it is still current." Over 24 months the line is stronger (builder words both).
- Undated cited sources do not trigger the line by themselves (most search-only help-center hits and many web results are undated, and every such answer would warn). When some cited sources are undated the line says how many: "Newest dated source is from Mar 2023; 2 others have no date." When nothing cited has a date, there is no line.
- The same rule caps confidence at medium in code (low stays low). The web-only cap in section 5 is applied in code the same way, not only asked for in the prompt.
- The Sources modal shows a short date (for example "Mar 2023") beside each source that has one.
- The Resolver prompt states the same rule, so the diagnosis can say flatly "the latest report is from March 2023". A date is a fact, not a hedge.
- The compact card, the legacy card, thread replies and the auto-answer draft each add the same line through their own builders.

### 9. Past support cases (`cases`)

**What exists** (measured 2026-12-01 through the warehouse connector: table and column names and counts only; no case text was read). `DSV_WAREHOUSE.POST_SALES.VW_SUPPORT_CASES` is the warehouse copy of Salesforce support cases: 903,626 cases, one row each, from 1 Jan 2024 to the day before the query (refreshed daily). 71% have an agent-written resolution, 96% a customer description, 4% a linked Jira bug. Integration work is large: Integrations (25,355 "Other Integrations", 7,785 API v2, 6,530 Zapier, 497 Partner Portal, 267 ServiceChannel) and Accounting Integration (tens of thousands). For the AHS question: 69 cases mention Dispatch.me, 26 mention AHS, 2 mention both, so this source would have answered "has anyone done this" directly. The view holds nothing before 2024; older history, if wanted, is another table and was not checked.

**Why Snowflake and not Salesforce.** The bot's configuration has no Salesforce or Snowflake credential, and no Salesforce connector exists in this workspace's connector registry. The warehouse holds the same cases and is reachable.

**How the bot reaches it.** The Snowflake SQL API (`POST {SNOWFLAKE_ACCOUNT_URL}/api/v2/statements`) with a read-only credential. New settings: `CASES_ENABLED` (must be exactly `true`), `SNOWFLAKE_ACCOUNT_URL`, `SNOWFLAKE_TOKEN`, `SNOWFLAKE_WAREHOUSE`, `SNOWFLAKE_ROLE`. The source is skipped unless all five are set, so it ships dark and changes nothing until the owner supplies them. Tests use mocked SQL API responses; the first live check is a step the owner runs after the credential exists.

**The query.** Bound parameters only (never SQL built from text); an explicit column list, never `SELECT *`; `NOT IS_DELETED`; matching on SUBJECT, ISSUE_INFORMATION_C, RESOLUTION_C and CASE_DESCRIPTION (the description is matched but never selected); newest first; a result limit; the total number of matching cases returned alongside the rows. Runs in round 1 beside the other sources, 6 s timeout, fails open. The Interpreter's `alt_query` applies.

**What reaches the model, per case.** Case number, component and subcomponent, status, case date (the solved date when there is one), subject, issue information and resolution (each scrubbed and capped at 600 characters), and the linked Jira key. Never: contact, account, tenant or agent names, emails, phone numbers, the description, comments, transcripts or survey text. The scrub removes emails, phone numbers, URLs and runs of 6 or more digits. A person's name inside free text can survive a scrub, so the rules below do not rely on it.

**Reader-facing rules.**
- Case text is internal. The Resolver paraphrases, never quotes, never names a customer, contact or account, and cites as "past case 01234567 (Zapier, Mar 2025)". Counts are allowed and useful ("26 past cases mention AHS; 2 also mention Dispatch.me").
- Case refs carry no link (Salesforce links work only for licensed users) and are marked sensitive. The Sources modal lists case number, component, date and status as plain text.
- Case text never goes to the Reply stage (the customer draft), the knowledge file, or the quality layer. The auto-answer watcher does not search cases.
- A past case is what an agent did for another customer, not ServiceTitan policy. A conclusion resting only on cases is capped at medium confidence and says "based on past support cases".
- Dates feed section 8 (`CASE_DATE`, or `SOLVED_DATE` when present), so old cases are banded, sorted and warned about like any other source.

### 10. Coverage and caveats: what was checked, what was not

- **Source status.** The executor records, per source, `ok`, `empty`, `failed` (an error or timeout) or `skipped` (switched off or not configured). Today a failure and an empty result are both `null` and look the same.
- **A failed source is shown.** If a source `failed`, the card shows one line, for example "⚠️ Could not check: Slack (timed out). The answer may be missing something from it.", and confidence is capped at medium in code. `empty` and `skipped` stay quiet on the card.
- **What was checked is one click away.** The Sources modal gains a "What was checked" section: each source, its status and count, and its scope (Slack: public channels only; Confluence: the Internal Product Documentation space only; web: the number of searches; past cases: the number of matches since January 2024, or "not configured"). It reads the card store, so it is absent on an expired card.
- **"Not found" never reads as "does not exist".** The Resolver is given the status line and, when it reports that nothing was found, names what was checked and what was not.
- **Caveat inventory.** The Resolver must carry each caveat that applies in its first three sentences or the citing sentence: a third-party claim ServiceTitan has not verified; sources that disagree; a cases-only conclusion. The newest-evidence-is-old and a-source-failed caveats are code-owned lines, so a model cannot forget them. Fixtures pin each prompt-owned caveat.

## Left to the builder

File layout (a `web-search.js` and a `cases-search.js` beside `kb-search.js` are expected), exact prompt wording, the char-budget trimming algorithm, ADF-to-text for Jira descriptions, test fixtures, the warning copy, date formatting and where the warning line sits on the card.

## My calls the owner should check

1. Web search on for every first answer and follow-up, not only when a vendor is named (higher cost: the probe used about 80,000 input tokens on Haiku per question), and off for the auto-answer watcher.
2. 8/8/10/8 result limits and the 150,000-character budget.
3. Web-only conclusions capped at medium confidence.
4. Third-party links rendered as clickable links.
5. Round 2 merges with round 1 instead of replacing it; `web` is round 1 only.
6. The Sources modal reads from the card store.
7. Age bands of 12 and 24 months, undated items treated as aging.
8. The old-evidence warning is computed by code from the cited refs only; undated sources do not trigger it; confidence is capped at medium over 12 months.
9. The stable re-sort by age band is within each source, not across sources.
10. The only card changes are the freshness warning line, the could-not-check line, and a date on Sources rows.
11. Cases ship dark behind `CASES_ENABLED` plus the Snowflake settings, and are off for the auto-answer watcher and the Reply stage.
12. Case text is never quoted and case refs carry no link.
13. A cases-only conclusion is capped at medium confidence; so is any answer where a source failed.
14. Cases come from the warehouse copy in Snowflake, not a live Salesforce connection.

## Needs the owner outside the code

1. Confirm that open-web search through the `integrationsbot-internal` gateway account is within what the gateway team approved (the earlier open question about customer text still stands). The build includes the off switch `WEB_SEARCH_ENABLED=false`; if the answer is no, set that line in `.env` (a file this work never edits).
2. For past cases: a read-only Snowflake credential for the bot (a programmatic access token or key pair), a network policy that allows the machine the bot runs on, and the data owner's sign-off that POST_SALES support-case text may be searched by the bot and sent to the AI Gateway. That sign-off is the same open question as customer text, with a larger data set behind it. Ideally the data team creates a purpose-built secure view with only the columns listed in section 9, so the bot's role never sees contact or account fields.
3. Whether history before January 2024 matters. This view starts there.

## Verification

- Failing tests first for each piece: thread reads skip non-public channels, `.md` fetches only for the help-center host, budget trimming, web fail-open, no web on the Interpreter-fallback path, the sanitiser, `web_refs` only from tool results, grounding accepts web text, round 2 merges, the Evaluator gets the condensed view, the Sources modal reads the card store and never cuts a URL. Freshness: each source's date is read from its field (Slack `ts`, Confluence `lastModified`, Jira `updated`, help-center front matter, web `page_age`), a missing field gives no date, the band sort is stable and within a source, budget trimming drops the oldest first, the warning fires only from cited refs (none, over 12 months, over 24 months, some undated, all undated), the confidence cap, and the warning line and modal dates on the card.
- Cases and coverage: the source is skipped unless all five settings are set; the SQL uses bound parameters and an explicit column list; scrubbing removes emails, phones, URLs and long digit runs; case refs have no link and are marked sensitive; no case text reaches Reply, the knowledge file or the quality layer; the auto-answer watcher never searches cases; the status of each source is `ok`, `empty`, `failed` or `skipped`; a failed source adds the could-not-check line and the medium cap; the Sources modal lists what was checked.
- Run the three fixture runners after the prompt changes; add AHS / Dispatch.me cases, a conflict case (an older doc against a newer Slack report: the newer leads, both dated) and an only-old case (a single 3-year-old Slack message: the answer states its age).
- Run a set of real questions through the real pipeline and read the cards: the owner's top questions plus AHS, and compare with the 14:04 answer the owner liked. Find at least one real question whose only evidence is old and read its card for the warning.
- Suite on a clean copy must pass before any PR.

## Implementation notes (2026-12-02)

Where the code differs from the design above, the code is what runs:

- Grounding uses a neutral coverage vocabulary: words about searching and sources ("searched", "found", "nothing", the source names) never count as evidence and are never needed. A diagnosis made only of them is replaced by the honest no-match text, and the coverage is shown by code-owned card lines, including a "Searched: ..." line on that card.
- Reasoning budget (not in the design): the gateway models use adaptive thinking and thinking tokens count against `max_tokens`, so large prompts could cut an answer off. Every model call now sends `thinking: { type: 'adaptive' }` and `output_config: { effort }`, with effort from `INTBOT_EFFORT` (low, medium or high; default low), and `max_tokens` was raised (Resolver and Reply 6144). A cut-off Resolver or Reply reply fails like a parse failure. Four live questions then took 27 to 40 s in total (Resolver about 10 s), against 41 to 46 s (Resolver 25 to 27 s) before: a small sample.
- The Confluence page body is read for all 8 hits (one read each, inside the shared 15 s Confluence limit).
- The research budget trims the lowest-ranked item of the largest source, one item at a time (the first item of each source is never cut, and web text is never trimmed), not "the lowest-ranked material in each source".
- Case text also reaches the Evaluator, as 400-character condensed lines, besides the Resolver's input.
- Reply never receives the web or case blocks, but it sees the Resolver's diagnosis and steps, so case-derived wording is kept out of a draft by the Reply prompt and a pattern-based guard, not by construction. The guard also matches "ServiceTitan has not verified" and the host of a web source that is not a ServiceTitan site.
- Knowledge nominations: the same patterns (`mentionsExternalEvidence` in `src/claude/external-claims.js`) skip a nomination whose diagnosis or steps match them, and a nomination is also skipped when `sources_used` includes `web` or `cases`, so web and case findings do not reach `data/knowledge.md` through a moderator approval.
- `INTBOT_EFFORT=off` omits `thinking` and `output_config` from every request, a kill switch for a gateway or model override that rejects them.
- A help-center reply with no result list or an error object in its place, and an open-web reply with no search result (the model did not search, or the turn paused), report `failed`, not `empty`.
