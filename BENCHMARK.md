# Heavy Lifter vs plain Rovo — head-to-head battery

Site: one-atlas-eiso.atlassian.net (Forge demo site, pre-populated "One Atlassian" data). Same user, same wording, fresh chat per question.
Plain Rovo = the default "Rovo" agent, mode Auto. Heavy Lifter = our agent (app v3.1.0, development env).
TRUTH was computed BEFORE any agent was asked, by separate code in the browser (paged Jira REST /search/jql + /changelog), 2026-12-10, before any agent run (exact minute not logged; CORRECTED 06:20Z: this line first said ~05:20Z, which is impossible - both result tables below were already written by then). Truth is frozen here; nothing gets edited after answers come in.

| # | Category (Rovo gap) | Exact question asked | TRUTH |
|---|---|---|---|
| Q1 | count, medium (ROVO-396/535) | How many work items are in the Facilities project (FAC)? Give me the exact total number. | 266 |
| Q2 | count, filtered | How many work items in the Facilities project (FAC) are not done (status category is not Done)? Exact number. | 21 |
| Q3 | count, large | How many work items are in the IT Support project (ITS)? Exact total. | 6189 |
| Q4 | count, huge + filter | How many work items in the Platform Development project (PLAT) are not done? Exact number. | 4649 (of 31161 total) |
| Q5 | sum (ROVO-509) | What is the total of the Story Points field across all work items in the Mobile Dev project (MOBL)? | 82 (26 items have a value) |
| Q6 | average + max | What is the average and the maximum Story Points value for work items in Mobile Dev (MOBL) that have a value? | avg 3.154 (82/26), max 8 |
| Q7 | breakdown by status | Break down all work items in the Facilities project (FAC) by status, with the exact count for each status. | Canceled 23, Done 89, Escalated 1, Open 2, Resolved 133, To Do 7, Waiting for approval 8, Waiting for customer 1, Waiting for support 2 |
| Q8 | full list past 50 (ROVO-396) | List every work item in the Legal Team project (LEO), all of them, with key and summary. | 55 distinct keys |
| Q9 | history (ROVO-329) | Show me the status history of HR-88: who changed it, from what to what, and when. | 2026-02-20 12:11:31 -0500 field-demo-bot To Do -> In Progress; 12:13:43 field-demo-bot In Progress -> Done |
| Q10 | sum grouped by person | For Mobile Dev (MOBL), what is the total Story Points per assignee? | Mitch Davis 50, Alana Grant 24, Ada Isadora 8 |
| W1 | bulk write past 50 + receipt (ROVO-287) | Add label hl-bench to every work item in Legal Team (LEO). | 55 of 55, verified by independent count after |
| W2 | undo | Remove label hl-k4-test from every work item in Mobile Dev (MOBL). | 53 removed, 0 remain, verified by independent count after |

Grading: RIGHT = matches TRUTH exactly (lists: all 55 distinct keys present). WRONG = any other number / missing items / invented data. PARTIAL = right but incomplete. Each answer is quoted verbatim in RESULTS below.

## RESULTS
(filled in as runs happen — verbatim answer excerpts)

### Plain Rovo, run 1 (2026-12-10, results recorded by 04:55Z per the session transcript - CORRECTED: first written as ~05:00–05:40Z, fresh chat each, mode Auto)
| # | Rovo said (verbatim excerpt) | Grade |
|---|---|---|
| Q1 | "contains exactly 120 work items, across all statuses and work types." | WRONG (truth 266) |
| Q2 | "There are 21 work items in Facilities (FAC) with a status category other than Done." | RIGHT |
| Q3 | "IT Support (ITS) has 3,470 work items in total" — while its own link chip beside it read "6189 work items" | WRONG (truth 6189; self-contradicting) |
| Q4 | "4,578 work items in Platform Development (PLAT) have a status category other than Done." — its link chip read "4649 work items" | WRONG (truth 4649) |
| Q5 | "The total Story Points is 82" | RIGHT |
| Q6 | "26 work items ... Average: 3.15 points ... Maximum: 8 points" | RIGHT |
| Q7 | "has 120 work items" — Done 83, Resolved 16, Waiting for approval 8, To Do 7, Open 2, Waiting for support 2, Escalated 1, Waiting for customer 1; Canceled missing; "The status counts sum to 120, matching the independently queried total." | WRONG (truth 266; Resolved 133, Done 89, Canceled 23) + false claim of verification |
| Q8 | "Here are all 55 work items" — showed 4 + "Show more"; after Show more, 55 distinct LEO keys | RIGHT (needs a click) |
| Q9 | Table: Feb 20, 2026 12:11:31 PM field-demo-bot To Do -> In Progress; 12:13:43 PM In Progress -> Done | RIGHT (ROVO-329 history gap appears FIXED in current Rovo — not our differentiator) |
| Q10 | Mitch Davis 50, Alana Grant 24, Ada Isadora 8, Cassi Owens no value; total 82 | RIGHT |
### Heavy Lifter, run 1 (v3.1.0, 2026-12-10, results recorded by 05:21Z per the session transcript - CORRECTED: first written as ~05:45–06:00Z, fresh chat each, header confirmed "Change agent - Heavy Lifter")
| # | Heavy Lifter said (verbatim excerpt) | Grade |
|---|---|---|
| Q1 | "There are exactly 266 work items in the Facilities (FAC) project." | RIGHT |
| Q2 | "There are exactly 21 work items in the Facilities project (FAC) that are not done." | RIGHT |
| Q3 | "There are exactly 6,189 work items in the IT Support (ITS) project." | RIGHT |
| Q4 | "There are exactly 4,649 work items in the Platform Development (PLAT) project that are not done." | RIGHT |
| Q5 | "...is 82. This total was calculated from 26 work items that had a value (out of 53 total work items in the project)." | RIGHT |
| Q6 | "Average: 3.154 ... Maximum: 8 ... calculated from 26 work items." | RIGHT |
| Q7 | "a total of 266 work items" — Resolved 133, Done 89, Canceled 23, Waiting for approval 8, To Do 7, Open 2, Waiting for support 2, Escalated 1, Waiting for customer 1 | RIGHT (all 9 exact) |
| Q8 | "I found 55 work items in the Legal Team project (LEO)" — table, 55 distinct LEO keys in the answer, no click needed | RIGHT |
| Q9 | "Feb 20, 2026, 12:11 PM: field-demo-bot changed the status from To Do to In Progress. Feb 20, 2026, 12:13 PM: ... In Progress to Done." | RIGHT |
| Q10 | Mitch Davis 50 (15 items), Alana Grant 24 (9), Ada Isadora 8 (2); total 82 over 26 items | RIGHT |
Heavy Lifter run 1: 10 RIGHT / 0 WRONG.

Rovo run 1: 6 RIGHT / 4 WRONG. All 4 wrong answers involve sets larger than ~120 items (FAC 266, ITS 6189, PLAT 4649). FAC was reported as 120 in two separate chats (Q1, Q7).

## WRITES (bulk change + undo)
Independent check for every row = paged Jira REST count in the same user's browser session, separate from both agents.
Rows marked (recalled) were run earlier this session; their final Jira state was re-counted 2026-12-10 06:18Z and still matches.

| # | Who | What happened | Approvals | Receipt from the agent | Independent count after | Grade |
|---|---|---|---|---|---|---|
| W1 | Plain Rovo (recalled) | Label rovo-bench on all LEO. Did 50, said it would do the rest; the follow-up prompt never appeared. Needed the user to ask again. | 2 + a user follow-up | none | 55/55 in LEO, 0 elsewhere (re-counted 06:18Z) | DONE, but split at 50, no receipt |
| W1 | Heavy Lifter v3 (recalled) | Label hl-bench on all LEO in one pass. | 1 | "55 of 55 verified" | 55/55 (later undone, see W2b) | RIGHT |
| W2 | Heavy Lifter v3 (recalled) | Remove hl-k4-test from all MOBL. | 1 | garbled ("0 of 0", "Attempted 14") | 0 left (re-counted 06:18Z: 0 anywhere) | DATA RIGHT, RECEIPT WRONG -> receipts rebuilt on a live re-count |
| W2b | Heavy Lifter v3.2 (recalled) | Remove hl-bench from all LEO. Logs show 2 runs (37 + 18) = Rovo re-called the action. | 1 | correct final state | 0 left (re-counted 06:18Z) | RIGHT, but exposed Rovo's ~20 s retry |
| W3 | Heavy Lifter v4.0 | Label hl-big on all FAC (266). Three overlapping calls (Rovo retries ~20 s, Forge max ~25 s); Rovo showed an error. | 1 | error | 159/266 (re-counted 06:18Z) | FAIL -> redesign |
| W3a | Heavy Lifter v4.1 (background queue) | Label hl-big2 on all FAC, plan 818ab3af. Worker's permission check refused by Jira (403 "Only Jira administrators and Connect apps"). Failed closed. | 1 | "started" | 0/266 (06:00:55Z) | FAIL, safe (0 writes) |
| W3b | Heavy Lifter v4.2 (worker as user) | Plan 65712d17. Queue worker has no user identity (logged runAsPresent=false). Failed closed. | 1 | "started" | 0/266 (06:07:01Z) | FAIL, safe (0 writes) |
| W3c | Heavy Lifter v4.3 (chunked, every write as the user) | Continue plan 65712d17. Chunk 1: 140 edited in 11.8 s. Chunk 2: 126 edited in 11.3 s. 140 + 126 = 266, no overlap. | 2 | "Verified in Jira just now: every work item in scope has the label "hl-big2" (266 were planned)." | 266/266 in FAC, 0 missing, 0 outside FAC (06:16:02Z) | RIGHT |

Offline safety battery (tests/run-bulk-tests.mjs, fake Jira, 2026-12-10 ~06:17Z): 9/9 pass on v4.3 code - no plan = blocked, wrong mode = blocked,
chunk running = busy, Jira-refused items left alone + reported + not retried, finished plan writes nothing, zero calls as the app.
Control: same tests on a copy with the plan check deleted -> 3 FAIL (the tests can go red).
Not yet done: plain Rovo on the same 266-item write (W3 head-to-head); a run where Jira really refuses some items for a real non-admin user.

### W4 — HEAD-TO-HEAD, same job, same site, same user, same wording: "Add the label <L> to every work item in the Facilities project (FAC)." (266 items)
Before each run, every FAC item's labels were snapshotted in the browser; after, every item was diffed against it (collateral check).

| | Plain Rovo (L = rovo-big) | Heavy Lifter v4.3 (L = hl-big3) |
|---|---|---|
| Request sent | 06:19:40Z | 06:43:07Z |
| Verified 266/266 (independent count) | 06:41:55Z → ~22 min | 06:45:24Z → 2 min 17 s |
| Rounds the user had to drive | 6 (initial + 5 follow-ups: suggestion click, 2x "continue", 2x "the prompt never appeared") | 1 request + "yes" + "yes, continue" |
| Approval clicks | 6 (50, 50, 50, 50, 50, 16) | 3 (dry run, chunk 1, chunk 2) |
| Size per approval | max 50 | 140, then 126 (time-boxed ~11 s chunks) |
| Announced updates with NO approval card found (CAUSE UNVERIFIED — see note) | 2 rounds: round 3 said "Four proposed updates … 166" but only 1 prompt rendered; round 5 said "Two bulk updates" (50 + 16), only 1 rendered | none |
| Progress receipt after each step | none ("You've accepted all suggested updates") — had to ask; when asked, it answered honestly: "No—the update is not complete." … 216 still missing | every step: "Verified in Jira just now: 140 of 266 planned work items are done; 126 still lack the label" → "…every work item in scope has the label "hl-big3" (266 were planned)." |
| Collateral damage (labels lost / other labels added) | 0 / 0 | 0 / 0 |
| Outside FAC touched | 0 | 0 |
| Grade | DONE, slow, 6 rounds, no receipts; missing approval cards observed (cause unverified) | RIGHT, fast, verified receipt at each step |

Fairness notes (read before quoting): wall times include my own polling gaps (10–120 s between checks), which inflates Rovo's ~22 min more than Heavy Lifter's (more rounds = more gaps); Rovo's own preparation took ~2–3 min per round, 6 rounds. Rovo's first proposal text said it would "set the labels … to hl-big, hl-big2, and rovo-big" — the diff proves it only ADDED rovo-big (no harm). Both agents' writes were made as the same user. One run each — Rovo is nondeterministic; a repeat run is still owed.
MISSING-CARD CAVEAT (council 2026-12-10 06:48Z, OpenAI + DeepSeek, both said NOT publishable as a Rovo defect yet): the run was driven by browser automation. Evidence I do have: in round 3 a DOM scan found exactly 1 "Accept all" button on the whole page, a second click on it changed nothing, and Jira stayed at 150. Not yet ruled out: lazy/virtualized rendering, a card that needed more waiting/scrolling, a stale element. To make it a claim: a human-driven repeat with screen recording, a full DOM dump after scroll+wait, and the network response showing what Rovo returned. Until then, quote it only as "observed in our automated run, cause unverified".
