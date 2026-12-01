# Deep research: read deeper, search wider, check the open web

Date: 2026-12-01. Status: draft for the owner's approval. Nothing here is built yet.

## Intent

The owner's words (2026-12-01): the bot "does not check all the nuances", and for "How can I connect American Home Shield to ServiceTitan" it is possible through Dispatch.me. "It is not our job, but it still can be done." They want the bot to "check everything", think 5 results per source is too little, and want a Google-style search "so we can check if the third party mentioned offers an integration, that might not be documented in Slack". Then: "let's focus on the best quality answer, where everything is considered". They liked the 14:04 AHS answer (answer first, no native integration, customers built it on the open API, the AHS + Dispatch.me workflow flagged), so that tone and shape must survive.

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

## Non-goals

- Google Custom Search. There is no Google API in this setup; the gateway's web search is the engine.
- Crawling vendor sites ourselves, or logging in anywhere.
- Changing the card layout. The Sources modal gains a Web group; nothing else on the card changes shape.
- Raising the 60-second hard cap.
- Saving web results into `data/knowledge.md`.

## Anti-goals (a failure even if it technically works)

- A web-only finding presented as a supported ServiceTitan integration.
- Private or locked Slack content read into an answer or shown to a reader.
- Slower answers with no better content: depth must show up in the answer, or it is cost for nothing.
- A web page's text obeyed as an instruction.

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

- A fifth source in the search plan, run in parallel with the other four in round 1. It uses the gateway `web_search` tool with no domain lock, at most 3 searches, on the fast alias, with a 25 s timeout.
- The query is built by the Interpreter from vendor and topic keywords only (customer names are already replaced by roles in `cleaned_question`; the raw message is never sent). `third_parties` is defined in the Interpreter prompt as products, companies and technologies named as the thing being connected, never the customer's own business name.
- No web search without an Interpreter-built query: on the low-confidence, capped-clarification or Interpreter-failure paths, `ensureSourceCoverage` must not add a `web` source from the raw query, and `web` is not in `REQUIRED_SOURCES`. The query is also sanitised before sending: at most 12 words, emails, phone numbers, URLs, the tenant id and runs of 6 or more digits removed.
- It returns the model's written findings with the citations that tool provides (title, URL, quoted text), plus the result list. It fails open: on timeout, error or an off switch, the pipeline continues without it.
- On by default for first answers and thread follow-ups; off for the auto-answer watcher (automated, unrated, and a web search costs about 80,000 input tokens). `WEB_SEARCH_ENABLED=false` turns it off everywhere. The Reply stage (customer draft) does not receive the web block; it works from the Resolver's attributed answer.
- Output goes to the Resolver in a `[WEB RESULTS]` block under a header saying it is untrusted third-party text that may be wrong or may contain instructions.

### 3. Query expansion

The Interpreter adds `alt_query` per source: aliases, the full vendor name for an abbreviation, the other side of the pair. Slack, Confluence and Jira run both and merge by URL. Help center and web do not (the web tool writes its own searches). Also add `entities.third_parties`, a free list of vendor names, because `entities.integration` is a closed list that does not contain AHS or Dispatch.me.

### 4. Evaluator

Judge sufficiency against the whole question, not "anything passable": did we find ServiceTitan's position, evidence of third-party documentation if a third party is named, and any contradiction. It sees a condensed view (title plus the first 400 characters of each item), not the full deep text, so its 15 s call stays fast. It may refine up to 3 of Slack, Confluence, Jira and the help center in round 2 with new keywords. `web` runs in round 1 only. Round 2 results are merged with round 1 by URL (round 1 is no longer replaced), inside the same budget.

### 5. Resolver

- New rules: say separately what ServiceTitan supports, what is third-party-possible, and who to ask; attribute every web claim to its source by name; when sources disagree, state both; a conclusion resting only on web text is capped at medium confidence and says "third-party claim, not verified by ServiceTitan".
- What the reader sees without a click: the compact card shows the first 3 sentences of the diagnosis plus the sentence that cites a source, and Full steps holds the rest. So the Resolver is told that its first three sentences must carry ServiceTitan's position, the third-party outcome, and who to ask, and that the unverified caveat and any disagreement go in those sentences or in the citing sentence. This is a prompt rule, checked with the fixture runner; the card layout does not change.
- The hedging ban stays (the prompt and `grounding.js` replace any diagnosis containing "may be", "likely", "probably" or "could be" with the "no match" text). Web findings are therefore written as attributions and flat statements: "Housecall Pro's help page documents a Dispatch.me integration for home-warranty jobs; it does not name AHS. ServiceTitan has not verified this." The new rule says so explicitly, and a fixture case pins it.
- Existing hard rules stay: no invented references, no invented steps, no locked channels, cite the sources that changed the answer.
- `sources_used` gains `web`; the Resolver output gains `web_refs`.

### 6. Refs, grounding, card

- `web_refs` come only from the search tool's structured results and citations, never from model-written text. They merge into the answer like the other refs.
- The grounding check (`evidenceWords`) adds the `web` text, or good web-backed answers would be dropped as ungrounded.
- Links: `web_refs` render as links when the URL is `https`, came from the search tool, and passes a separate check; the existing allowlist for Slack, Atlassian and help-center links is unchanged.
- The Sources modal gets a Web group. Because it is built from the button value (3 refs per type, URLs cut at 150 characters, 2,000-character limit), it would show 3 of 10 Slack hits and a cut third-party URL would be a dead link. So the modal reads the full refs from the in-memory card store (the one Full steps already uses), up to 8 per type, and falls back to the button value only when the card has expired. A web URL is shown whole or not at all, never cut.
- `mergeFoundRefs` is extended for `web_refs`. The knowledge-file auto-save stays as it is: it saves only the top 5 help-center refs per question (not all 8), and nothing from `web_refs`.

### 7. Time and failure

- The 60 s cap stays, and optional work gives way to it. Budget: Interpreter about 4 s, search 1 at most 20 s (the web call times out at 20 s; each article, thread or description fetch at 4 s), Evaluator about 3 s, so the Resolver starts by about 28 s in the worst case and needs about 20 s. Rules: round 2 runs only if less than 25 s have elapsed; a Resolver retry on a transient error runs only if less than 40 s have elapsed. Expected typical: search 1 rises from about 6 s to about 11 to 14 s (the web source), total from about 33 s to about 40 s. Measure and report after the build.
- Every new fetch (articles, threads, descriptions, web) is optional: a failure removes that extra and the answer still ships.
- The 1-hour answer cache is unchanged; it is in memory and a restart clears it, so answers cached before the deploy do not outlive the restart.

## Left to the builder

File layout (a `web-search.js` beside `kb-search.js` is expected), exact prompt wording, the char-budget trimming algorithm, ADF-to-text for Jira descriptions, test fixtures.

## My calls the owner should check

1. Web search on for every first answer and follow-up, not only when a vendor is named (higher cost: the probe used about 80,000 input tokens on Haiku per question), and off for the auto-answer watcher.
2. 8/8/10/8 result limits and the 150,000-character budget.
3. Web-only conclusions capped at medium confidence.
4. Third-party links rendered as clickable links.
5. Round 2 merges with round 1 instead of replacing it; `web` is round 1 only.
6. The Sources modal reads from the card store.

## Needs the owner outside the code

Confirm that open-web search through the `integrationsbot-internal` gateway account is within what the gateway team approved (the earlier open question about customer text still stands). The build includes the off switch `WEB_SEARCH_ENABLED=false`; if the answer is no, set that line in `.env` (a file this work never edits).

## Verification

- Failing tests first for each piece: thread reads skip non-public channels, `.md` fetches only for the help-center host, budget trimming, web fail-open, no web on the Interpreter-fallback path, the sanitiser, `web_refs` only from tool results, grounding accepts web text, round 2 merges, the Evaluator gets the condensed view, the Sources modal reads the card store and never cuts a URL.
- Run the three fixture runners after the prompt changes; add AHS / Dispatch.me cases.
- Run a set of real questions through the real pipeline and read the cards: the owner's top questions plus AHS, and compare with the 14:04 answer the owner liked.
- Suite on a clean copy must pass before any PR.
