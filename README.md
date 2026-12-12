# Heavy Lifter — judges' guide (10 minutes)

> Updated 2026-12-12. Production: Jira app 4.3.0, Confluence app 2.1.0 (the same code as test builds 6.27.0 and 2.4.0,
> tested live on our test site). [RELEASE: the two install links go here when they are published.]

**Rovo can finally do the big jobs.** Rovo's own bulk actions stop at 20 work items, and it can't safely change hundreds of
items, read a PDF attached to one, or show you afterwards exactly what it did. Heavy Lifter is a Rovo agent that takes one
sentence ("add the label needs-triage to every open item in Platform Development") and does the whole job, safely.

It's built as **one harness that every job runs through**, not a list of features:

| Stage | What happens | Why it matters |
|---|---|---|
| 1. **Plan** | Counts exactly which items will change and freezes that list. Shows before → after for the first items. Nothing changes yet. | You see the job before it happens. Items that start matching later are left out and named. |
| 2. **One card** | Rovo shows ONE Accept/Decline card. The words Rovo sends back when you accept must be the plan's own words, or nothing runs. | No "shall I go ahead?" loops, and no job runs that you didn't see. |
| 3. **Run as you** | Every change is made with your own Jira permissions. One job can't run twice at once. A long job resumes where it stopped. | Nothing you couldn't do yourself; nothing done twice. |
| 4. **Read back** | After the job, Jira is re-read and the receipt says what is actually true now ("Verified in Jira just now: …"). | It never reports a change it didn't see. |
| 5. **Undo + paper trail** | "undo that" puts back each item's old value from Jira's own history and leaves later hand edits alone. Every answer links to a page listing every item, before → after, and what was undone. | You can check all of it, and reverse it. |

About 20 kinds of job plug into that harness: labels, any common field, status moves, comments, work logs, links,
watchers, archive and restore, create and copy many items, move between projects, sprints, releases and release notes,
service requests, CSV export, backlog clean-up, reading attachments and forms, and totals by field.

## Install (1 minute)
1. Open the install link: **[RELEASE: install link — Jira]** and choose your Jira site.
2. Approve the permissions (listed at the bottom, with the reason for each).
3. In Jira, open **Rovo chat** (top right, "Ask Rovo"), open the agent list, pick **Heavy Lifter**.
   (The Confluence companion is a separate agent named **Heavy Lifter for Confluence**. Pick the one for the product you're
   working in.)

Tips from our own testing:
- If you ask from inside a work item, Rovo may fill in that item's project. Name the project or board when it matters.
- Rovo sometimes rewords how the card looks (for example "Run the saved plan" with its own phrasing of our words). What the
  app checks is the text Rovo sends when you click Accept, and that must match the plan exactly.
- Each Accept card works once. Clicking a card that already ran shows "the request is invalid". That is Rovo refusing a
  repeat: the app is never called, so nothing happens twice. Ask again for a fresh card.
- If a long conversation keeps showing the card without running it, start a **new chat** with Heavy Lifter.

## The 10-minute path
Use a project on your demo site with open work (our examples use **Facilities** and **Platform Development**).

| # | Type in Rovo chat | What you should see |
|---|---|---|
| 1 | *Clean up the Facilities backlog - what is stale, duplicated or unowned?* | A read-only report computed by code from every open item: stale items, likely duplicates (with % of shared words), unowned items. Nothing changes. |
| 2 | *Add the label needs-triage to every open work item in Platform Development* | ONE card with the exact count and the first before → after lines. Accept → a receipt read back from Jira, and a **See every change** link. |
| 3 | Open the **See every change** link | A Jira page listing every item the job changed: before, after, when, and what it holds now. It shows only items you can open. |
| 4 | *undo that* | One card. Accept → every label comes back off. Items someone edited by hand in between are left alone and named. Reload the page from step 3: each row now says when it was undone. |
| 5 | *Copy FAC-12 and FAC-13 into Facilities* (any two keys) | One card that says what is copied (summary, priority, labels, due date, attachments) and what is not (descriptions, comments, links, assignees). *undo that* archives the copies. |
| 6 | *What does the PDF on FAC-12 say?* (any item with a PDF or CSV attached) | The file's own text, read page by page. Rovo's chat can't open attachments. A scan with no text layer is reported as such. |
| 7 | *Remember: for our team, urgent means priority = Highest*. Then, in a NEW chat: *how many urgent items are in Facilities?* | A **team word**: shared team vocabulary, saved as a Jira filter you own (private unless you say otherwise). Rovo's own memory is per person; a team word means the same thing for everyone who uses it. *Forget the team word urgent* retires it (undoable). |
| 8 | Jira **Settings → Apps → Heavy Lifter jobs** (admins) | Every job on the site, newest first, with its result. **Undo** shows the undo plan first; "Undo now" runs it. |

More to try: *what does the form on HR-74 say?*, *move these 3 bugs to another project*, *create these 10 tasks: ...*,
*create a sprint called X on the board Y, start it, complete it*, *write release notes for the latest release*,
*log 1h on every item in ...*, *show story points in Mobile Dev by assignee*.

## What Rovo's own customers asked for
Atlassian's public Rovo feature tracker (open requests, vote counts from our pull on 2026-12-10). Heavy Lifter answers
**13 of them, 499 votes**:
- **Fully (8 requests, 309 votes):** read Jira/JSM forms (ROVO-317, 75) · make a file you can download (ROVO-160, 52) ·
  link child items to a parent (ROVO-324, 47) · read an item's history (ROVO-329, 43) · correct results on big queries
  (ROVO-396, 25) · count and sum correctly (ROVO-535, 24) · total number fields (ROVO-509, 24) · correct answers on large
  data (ROVO-287, 19).
- **Partly (5 requests, 190 votes):** a record of what was done (ROVO-154, 63: the paper-trail page and the jobs page) ·
  edit part of a Confluence page (ROVO-366, 42: find and replace) · read attachments (ROVO-227, 32: PDF and text only) ·
  attachments when creating items (ROVO-434, 27: when copying) · other output formats (ROVO-94, 26: CSV only).
- Not answered: Confluence databases (ROVO-230), reading images (ROVO-388).

And the one Atlassian documents itself: Rovo's bulk actions stop at 20 items. Heavy Lifter's limits: labels, fields and
status up to 20,000 items per plan; create and move up to 1,000; CSV export up to 2,000. Proven live on our test site:
all 266 Facilities items behind one card, then undone (2026-12-11), and about 5,000 IT Support items on 2026-12-10.
Head-to-head on that 266-item job (BENCHMARK.md, W4): plain Rovo took about 22 minutes, six rounds and six approvals of
at most 50 items each; an earlier Heavy Lifter build (4.3, before the one-card flow) took 2 min 17 s and three
approvals. Both left zero collateral changes.

## Safety
- Planning changes nothing. Only the one Accept card runs a job, and only with the plan's own words.
- A plan freezes its items: an item that starts matching later is not touched, and one that changes so it no longer
  matches is left alone. The receipt names both.
- A permanent delete needs words you type yourself. "Delete" alone archives (undoable).
- One job can't run twice at once (an atomic lock in Forge storage).
- Heavy Lifter never stores who asked for a job. A job's own words (queries, comment text, lines) are stored only
  encrypted, under a key that exists only in your chat's plan ID; plans are erased after 30 days. The paper-trail page
  never sees those words: its link carries only the job's short id, and it reads before → after from Jira's own history,
  as the person looking.

## Confluence
**Heavy Lifter for Confluence** is a separate, small companion app. Atlassian limits an app that covers both Jira and
Confluence to a single site, so judges couldn't install a combined one. It does find and replace in the text of many
pages, adds or removes a label on many pages, and creates many pages under a parent. Same one card. After the job it
re-reads **every** page it changed, and it says "Verified" only when all of them read back as the job left them. A page
that still doesn't after three looks is named, by id, for a check by hand.
Undo works from page history. Install link: **[RELEASE: install link — Confluence]**.

## Honest limits
- Moving items gives them new keys (old keys still open them). A status the target workflow lacks goes to its default
  status.
- Undo can't reverse a permanent delete, a started or completed sprint, or a raised request (those are archived instead).
- The paper-trail page shows before → after for field changes (labels, priority, assignee, due date, status, parent,
  components, fix versions, sprint, summary/description). Jira records components and fix versions one value at a time,
  so the page shows those as without → with that value. For comments, work logs, links and created items it lists the
  items and what was done to each; items Jira refused are left off and counted.
- Confluence find and replace matches text exactly as written. Words split by formatting (half bold) count as "no exact
  match" and are left alone, never guessed.
- Confluence has no "delete only if unchanged" call. Undo of "create pages" checks that each page is unedited, then moves
  it to the space's trash. A page someone edits in that same instant could still go to the trash (it can be restored from
  there).
- If Confluence loses its answer while a page is being created, a page with that title found later is named "check by
  hand" and never touched by undo: it can't be proven to be the job's.

## Permissions and why
Jira: read/write:jira-work (read and change work items) · read:jira-user (find "Dana" for "assign to Dana") ·
read/write/delete:sprint and read:board-scope, read:project (sprints; delete = undo of "create sprint") ·
manage:jira-project (create / release / remove versions; Jira still checks your own rights) ·
read/write:servicedesk-request (service requests) · storage:app (plans, kept 30 days).

Confluence companion: read/write:page (read and edit page bodies, create pages) · delete:page (undo of "create pages"
moves them to the space's trash) · read:label (a page's labels) · search:confluence (find pages with CQL) ·
read:space (space key to id) · write:confluence-content (add / remove page labels) · storage:app (plans, kept 30 days).
