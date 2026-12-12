# Heavy Lifter — judges' guide

> Updated 2026-12-12. Production: Jira app 4.3.0, Confluence app 2.1.0 (the same code as test builds 6.27.0 and 2.4.0,
> tested live on our test site). [RELEASE: the two install links go here when they are published.]

**Rovo can finally do the big jobs.** Heavy Lifter is a safety harness that lets Rovo do the big jobs: you ask in one
sentence, approve one card, and it changes up to thousands of work items as you, then checks the result in Jira and can
undo it.

Rovo's own bulk actions are documented to stop at 20 work items, and Rovo can't read a PDF attached to an item or show
you afterwards exactly what it changed. Every Heavy Lifter change runs through the same five steps:

| Step | What happens | Why it matters |
|---|---|---|
| 1. **Plan** | Counts exactly which items will change and fixes that list. Shows before → after for the first few. Nothing changes yet. | You see the job before it happens. Items that start matching later are left out and counted. |
| 2. **One card** | Rovo shows ONE Accept/Decline card. The words Rovo sends back when you accept must be the plan's own words, or nothing runs. | No "shall I go ahead?" loops, and no job runs that you didn't see. |
| 3. **Run as you** | Every change is made with your own Jira permissions. One job can't run twice at once. A long job resumes where it stopped. | Nothing you couldn't do yourself; nothing done twice. |
| 4. **Check** | After the job, Jira is read again and the receipt says what is true now ("Verified in Jira just now: …"). | It doesn't report a change it didn't confirm. |
| 5. **Undo + paper trail** | "undo that" puts back each item's old value from Jira's own history and leaves later hand edits alone. The answer links to a page listing the items, before → after, and what was undone. | You can check it, and reverse it where Jira allows. |

Read-only questions (counts, totals, backlog clean-up, reading files and forms) skip the card: they change nothing.

## What you need
- A Jira Cloud site **with Rovo turned on** (Atlassian makes Rovo available on Standard, Premium and Enterprise plans;
  an admin may need to enable it).
- A **site admin** to install the app (Atlassian requires one for an install link).
- A project with a few work items you're allowed to edit. Any project works; nothing in this guide assumes our names.
- Optional: Confluence, for the separate companion agent.

## Install (2 minutes)
1. As a site admin, open the install link **[RELEASE: install link — Jira]**, choose your site, and approve the
   permissions (each one is explained under "Permissions and why" below).
2. In Jira, open **Rovo chat** (top right, "Ask Rovo"), open the agent list, and pick **Heavy Lifter**.
   (The Confluence companion is a separate install and a separate agent, **Heavy Lifter for Confluence**.)

## Try it safely on your site (about 5 minutes)
Pick a project you can edit; we'll call it **ABC**, and three of its items **ABC-1, ABC-2, ABC-3**. Use a new label
nobody uses yet, like `hl-test`, so you can see exactly what the app did.

| # | Type in Rovo chat (with your own project and keys) | What you should see |
|---|---|---|
| 1 | *How many open work items are in ABC, by status?* | An exact count from Jira (read-only), not an estimate. |
| 2 | *Add the label hl-test to ABC-1, ABC-2 and ABC-3* | ONE card with the count and the first before → after lines. Accept → a receipt checked against Jira, and a **See every change** link. |
| 3 | Open **See every change** | A Jira page: each item, before → after, when, and what it holds now. It only shows items you can open. |
| 4 | In Jira, open **ABC-2** and add any other label to it by hand (for example `keep-me`). | Your own edit, after the job. |
| 5 | Back in the chat: *undo that* | One card. Accept → `hl-test` comes off ABC-1 and ABC-3. **ABC-2 is left alone and named**, because you changed it after the job. Reload the page from step 3: the undone rows show when they were undone. |

That's the whole idea in five steps. To see scale, repeat step 2 with *every open work item in ABC* (Rovo's own bulk
actions stop at 20; this has no such stop).

## More to try (optional — each needs what's in brackets)
- *Clean up the ABC backlog: what's stale, duplicated or unowned?* — read-only report computed by code (looks at up to the
  3,000 oldest open items; "stale" = not updated for 90 days; duplicates are "likely", by shared words).
- *What does the file on ABC-1 say?* [a PDF or text file attached to the item, up to 2 MB / 20 pages] — the file's own
  text. A scanned PDF with no text layer is reported as such.
- *What does the form on ABC-1 say?* [Jira or JSM forms on the item] — the form's answers.
- *Remember: urgent means priority = High* — a **team word**, saved as a Jira filter you own. It's private to you unless
  you say to share it with everyone on the site. A new chat uses it and says so. *Forget the team word urgent* retires it.
- *Set the priority of ABC-1 and ABC-2 to Low*, *assign them to me*, *move them to Done* — same card, same undo.
- *Export the open items in ABC to a CSV on ABC-1* — a CSV attached to that item; *undo that* removes the file.
- *Copy ABC-1 and ABC-2 into ABC* [undo of copies archives them, which Jira only allows on Premium/Enterprise for admins;
  otherwise delete the copies by hand] — the card says what is copied and what isn't.
- Sprints and releases [a Jira Software scrum board / project versions] — *create a sprint called X on board Y*,
  *write release notes for version 1.0*. Starting or completing a sprint can't be undone; the card says so.
- Service requests [Jira Service Management] — one request per line.
- **Jira Settings → Apps → Heavy Lifter jobs** [admins] — the latest jobs on the site with their recorded results, each
  with an Undo that shows its plan first.

Tips from our own testing:
- If you ask from inside a work item, Rovo may fill in that item's project. Name the project when it matters.
- Rovo sometimes rewords how the card looks. What the app checks is the text Rovo sends when you click Accept, and that
  must match the plan exactly.
- Each Accept card works once. Clicking a card that already ran shows "the request is invalid": that's Rovo refusing a
  repeat, so nothing happens twice. Ask again for a fresh card.
- If a long conversation keeps showing the card without running it, start a **new chat** with Heavy Lifter.

## Permissions and why
Jira: read/write:jira-work (read and change work items) · read:jira-user (find "Dana" for "assign to Dana") ·
read/write/delete:sprint and read:board-scope, read:project (sprints; delete = undo of "create sprint") ·
manage:jira-project (create / release / remove versions; Jira still checks your own rights) ·
read/write:servicedesk-request (service requests) · storage:app (plans, kept 30 days). The app asks for all of them at
install, even if you only try labels.

Confluence companion: read/write:page (read and edit page bodies, create pages) · delete:page (undo of "create pages"
moves them to the space's trash) · read:label (a page's labels) · search:confluence (find pages) · read:space (space key
to id) · write:confluence-content (add / remove page labels) · storage:app (plans, kept 30 days).

## What Rovo's own customers asked for
Atlassian's public Rovo feature tracker (open requests; vote counts from our pull on 2026-12-10). Heavy Lifter addresses
the use cases behind **13 of them, 499 votes**:
- **Fully (8 requests, 309 votes):** read Jira/JSM forms (ROVO-317, 75) · make a file you can download (ROVO-160, 52) ·
  link child items to a parent (ROVO-324, 47) · read an item's history (ROVO-329, 43; the latest 200 changes) · correct
  results on big queries (ROVO-396, 25) · count and sum correctly (ROVO-535, 24) · total number fields (ROVO-509, 24) ·
  correct answers on large data (ROVO-287, 19).
- **Partly (5 requests, 190 votes):** a record of what was done (ROVO-154, 63: the change page and the jobs page) · edit
  part of a Confluence page (ROVO-366, 42: find and replace through the agent, not through MCP) · read attachments
  (ROVO-227, 32: PDF and text only) · attachments when creating items (ROVO-434, 27: when copying) · other output
  formats (ROVO-94, 26: CSV only).
- Not answered: Confluence databases (ROVO-230), reading images (ROVO-388).

## Scale, and what we have actually run
Limits in the code: labels, fields and status up to 20,000 items per plan; create and move up to 1,000; CSV export up to
2,000. Run live on our test site: all 266 items of one project behind one card, then undone (2026-12-11), and about 5,000
items in another project (2026-12-10). We have not run 20,000 live.

One head-to-head on that 266-item job (BENCHMARK.md, W4), one run each: plain Rovo took about 22 minutes, six rounds and
six approvals of at most 50 items each (our own wait between rounds is part of that time); an earlier Heavy Lifter build
(4.3, before the one-card flow) took 2 min 17 s and three approvals. Both left zero collateral changes. (Atlassian
documents 20 as Rovo's bulk limit; in that run Rovo worked in batches of up to 50.)

## Safety
- Planning changes nothing. Only the one Accept card runs a job, and only with the plan's own words.
- A plan fixes its items: an item that starts matching later is not touched, and one that changes so it no longer
  matches is left alone. The receipt counts both.
- A permanent delete needs words you type yourself. "Delete" alone archives instead (undoable where Jira allows
  archiving).
- One job can't run twice at once (an atomic lock in Forge storage).
- Heavy Lifter never stores who asked for a job. A job's own words (queries, comment text, lines) are stored only
  encrypted, under a key that exists only in your chat's plan ID; plans are erased after 30 days. The change page never
  sees those words: its link carries only the job's short id, and it reads before → after from Jira's own history, as the
  person looking.

## Confluence (optional)
**Heavy Lifter for Confluence** is a separate, small companion app with its own install link
**[RELEASE: install link — Confluence]**. (Atlassian limits an app that covers both Jira and Confluence to a single site,
so judges couldn't install a combined one.) It does find and replace in the text of many pages, adds or removes a label
on many pages, and creates many pages under a parent. Same one card. After the job it re-reads **every** page it changed,
and it says "Verified" only when all of them read back as the job left them. A page that still doesn't after three looks
is named, by id, for a check by hand. Undo works from page history.
Open Rovo **from inside Confluence** and pick **Heavy Lifter for Confluence** there: Rovo gives an agent its actions only
in the app they belong to, so from Jira's Rovo panel it cannot reach your pages. Use your space's key (Space settings
shows it); a key Confluence doesn't know is named back to you, with the spaces you can see.

## Honest limits
- Undo can't reverse a permanent delete, or starting or completing a sprint. Undo of created or copied items, and of
  raised service requests, archives them, which needs a Premium/Enterprise plan and Jira admin rights (the plan says so
  before you accept); it cannot unsend notifications Jira already sent.
- Moving items gives them new keys (old keys still open them). A status the target workflow lacks goes to its default
  status.
- The change page shows before → after for field changes (labels, priority, assignee, due date, status, parent,
  components, fix versions, sprint, summary/description). Jira records components and fix versions one value at a time,
  so the page shows those as without → with that value. For comments, work logs, links and created items it lists the
  items and what was done to each; items Jira refused are left off and counted. Sprint, release, move and export jobs have
  no per-item table.
- Field changes cover the fields listed above; other custom fields are not edited (they can be totalled when numeric).
- Confluence find and replace matches text exactly as written. Words split by formatting (half bold) count as "no exact
  match" and are left alone, never guessed.
- Confluence has no "delete only if unchanged" call. Undo of "create pages" checks that each page is unedited, then moves
  it to the space's trash. A page someone edits in that same instant could still go to the trash (it can be restored from
  there).
- If Confluence loses its answer while a page is being created, a page with that title found later is named "check by
  hand" and never touched by undo: it can't be proven to be the job's.
