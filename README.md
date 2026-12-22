# Heavy Lifter — judges' guide

> Updated 2026-12-22. Production: Jira app 4.43.0 and Confluence app 2.7.0, both deployed 2026-12-19; this repository
> holds exactly the code of those two deployments. New in Jira 4.42.0/4.43.0: putting back someone else's label changes
> now goes label by label, so an automation's newest change is put back even when a person edited the same items in
> between (a case found in live testing on 2026-12-19); the recent-changes page adds "Last 15 minutes" and "Last 30
> minutes"; an undo job's changes page no longer shows an "Undone?" column. New in Confluence 2.7.0: every receipt
> links to a **See every change** page. Tested live on our test site on 2026-12-15 (Jira 4.41.0): label, priority and
> status jobs and their undos; comment, work-log and link jobs and their undos; a 283-item job; an edited comment and an
> edited work log, each kept by undo; a refused delete; a comment hidden from the person undoing; two undos of one job
> from two chats; a hand-written work log with the job's exact start time kept by undo, a job comment changed only in
> colour kept by undo, exact release-note totals on a small version and "about" on a 9,462-item one, and a permanent
> delete's changes page. Install: [Heavy Lifter for Jira](https://developer.atlassian.com/console/install/16662823-3fe8-40d8-8412-15f324a04a74?signature=AYABeDGfk2eluTbAr60KqAxKt%2FQAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBLTg%2F8J%2B8rX%2BzgRiSqgFNiAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDI1lpHXTz%2BI1OY7lAQIBEIA7NW23%2BCuAe6bYc2UOFonJmp8l4AbSnduR7z%2B6CcVI6z%2Ffz2TDaqcte71XnKlr068pnWnBcU0WY%2FWuDewAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgG7emDe7Ij0eOtDNCm%2BxvzkAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMkDl9I0Sq%2BiUNuH1KAgEQgDtLajZI0z2hFtNskedd8sXxTqZZCgRE040atRUExtul9ax%2Bf%2FcitTo6VUPQDzE1SUI%2B1hdSu3ck23l3fwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAenKu10Tvp290d474KouICIAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxfVj%2FeCJ4jpjVNryICARCAO1ur5gtRLVLtodqPWzfpTXWz0weknDgiIJ1rZGOT0pdZW3V1OJTeSprQSZliYxWWRlL%2BwlxuE3pGorWZAgAAAAAMAAAQAAAAAAAAAAAAAAAAABdP73K576dHP1KiypUUv5X%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKuO1b9zIUwccdRUSy%2FkUbcwA7ZIEWJ%2BHBrGn5pMh%2FrFSD%2BycjtgLYMMXasonKAeqSVC8iqTBo1XiNqI7spgz5Xf5g%3D&product=jira) · [Heavy Lifter for Confluence](https://developer.atlassian.com/console/install/c76898c9-071a-4a6f-9f2d-46e1c2cab230?signature=AYABeKIDqO2JdinN7TSwJ2fFHG4AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBPjRzTK7uzneurKBRBmHMfAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDGwe2Nkz6PpYkwaTrAIBEIA7paKnJKeaDsJ9kFZPXSjs92B66aqzgF0QM%2BnfuNigUCy1xtgJTh8%2Fbq0xb66M0IxemLaP9lf7iVJy%2FzYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHN7ko4wqVSmJmtPlSdPgBwAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMbsaCdpbTCByUXeK8AgEQgDvpMjY%2B3dAeI2di1ZZxBIWojwV41Kcs012dmKMGQNSgBve5tJ52mpWxQnIOQ9308Ie9BPAMo47BllIC9wAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEATerbegHcD8h%2B3EQEDgfBhcAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxMG8DWfUr%2FxZCH0ekCARCAO8en7Q2XmCdoU2iV5QzYQA7Mxf7Sk3mY4sLl1AKJnTE%2BkqVTgd39Xu8pDuxjuJEi15Id46B8LdYdD8HOAgAAAAAMAAAQAAAAAAAAAAAAAAAAADBzFgminuIbhS5yKEDJs7D%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIqsKqCK3rCNW0c884Qr6m6d6WyIFcj0FNvuamzuOYL7il5vz2FUkQ7%2BSm9H3rE3Zlvlc4qvX5tCVUBuoAx5DfG4%2FM%3D&product=confluence).

**One sentence. One approval. 19,929 work items changed, Jira's search confirmed every one, and one undo put every one back.**

**Give Rovo the big Jira jobs.** On our live Jira site, one sentence and one approved card changed **19,929 work
items** (Rovo runs a round of steps and then stops, so it took ten "keep going" messages and no further approvals);
Jira's own search confirmed every one and found nothing outside the job touched. Then one "undo that" put all
19,929 back in about 35 minutes, reading each item's old value from Jira's own history and re-reading every one in Jira
afterwards: 19,929 of 19,929 back, 0 left with the label. That is Heavy Lifter: you ask Rovo in one sentence, approve one card, and it
does the job as you, checks the result in Jira, and can undo it. When a teammate or an automation makes a bad change across many items, it can put that back too (labels,
priority, assignee, due date, status and parent), leaving alone anything changed again since.

**We do the hard things so the customer doesn't have to.** Every capability was built from a real customer problem: the
use cases behind 13 open requests on Atlassian's own public Rovo tracker (499 votes), listed below.

In our own test (one run, 266 items, BENCHMARK.md), plain Rovo added a label 50 items at a time: six approvals and
about 22 minutes. Rovo also can't read a PDF attached to an item or show
you afterwards exactly what it changed. A Heavy Lifter change runs through these five steps (what the plan previews
depends on the job):

| Step | What happens | Why it matters |
|---|---|---|
| 1. **Plan** | Counts exactly which items the job targets and fixes that list (items already as asked are skipped, when the plan is made or when the job runs). Shows before → after, or sample items, for the first few. Nothing changes yet. | You see the job before it happens. Items that start matching later are left out and counted. |
| 2. **One card** | Rovo shows ONE Accept/Decline card. The words Rovo sends back when you accept must be the plan's own words, or nothing runs. | No "shall I go ahead?" loops, and no job runs that you didn't see. |
| 3. **Run as you** | Every change is made with your own Jira permissions. One job can't run twice at once. A long job resumes where it stopped. | Nothing you couldn't do yourself, and a stopped job picks up where it left off instead of starting over. |
| 4. **Check** | After a label, field or status job, Jira is searched again and the receipt says what is true now ("Verified in Jira just now: …"). For comments, work logs, links, watches and summary/description edits it counts what Jira accepted. | It doesn't report a change Jira didn't confirm. |
| 5. **Undo + paper trail** | "undo that" puts back each item's old value from Jira's own history and leaves alone any item whose same field was changed after the job; a job comment whose words or formatting now differ, and a job work log edited afterwards, are kept and named. Undo a job as the person who ran it. (A link is removed and a watch change reversed as they stand; see "Honest limits" for these and for releases.) The answer links to a page listing the items, before → after, and what was undone. | You can check it, and reverse it where Jira allows. |

Read-only questions (counts, totals, backlog clean-up, reading files and forms) skip the card: they change nothing.

**Largest live runs** (production app): one sentence and one card labelled **19,929** work items, verified in Jira at the
end (0 items outside the query touched), then one undo put all 19,929 back (details under "Scale"); one card labelled
**19,974**, which undo also confirmed all back; and one card labelled **5,955**, which undo put all back in 33 minutes. One approval covers the
whole job; a long job moves at Jira's own pace and picks up again with "continue" (see "Honest limits").

## What you need
- A Jira Cloud site **with Rovo turned on** (Atlassian makes Rovo available on Standard, Premium and Enterprise plans;
  an admin may need to enable it).
- A **site admin** to install the app (Atlassian requires one for an install link).
- A project with a few work items you're allowed to edit. Any project works; nothing in this guide assumes our names.
- Optional: Confluence, for the separate companion agent.

## Install (2 minutes)
1. As a site admin, open the install link **[Heavy Lifter for Jira](https://developer.atlassian.com/console/install/16662823-3fe8-40d8-8412-15f324a04a74?signature=AYABeDGfk2eluTbAr60KqAxKt%2FQAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBLTg%2F8J%2B8rX%2BzgRiSqgFNiAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDI1lpHXTz%2BI1OY7lAQIBEIA7NW23%2BCuAe6bYc2UOFonJmp8l4AbSnduR7z%2B6CcVI6z%2Ffz2TDaqcte71XnKlr068pnWnBcU0WY%2FWuDewAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgG7emDe7Ij0eOtDNCm%2BxvzkAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMkDl9I0Sq%2BiUNuH1KAgEQgDtLajZI0z2hFtNskedd8sXxTqZZCgRE040atRUExtul9ax%2Bf%2FcitTo6VUPQDzE1SUI%2B1hdSu3ck23l3fwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAenKu10Tvp290d474KouICIAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxfVj%2FeCJ4jpjVNryICARCAO1ur5gtRLVLtodqPWzfpTXWz0weknDgiIJ1rZGOT0pdZW3V1OJTeSprQSZliYxWWRlL%2BwlxuE3pGorWZAgAAAAAMAAAQAAAAAAAAAAAAAAAAABdP73K576dHP1KiypUUv5X%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKuO1b9zIUwccdRUSy%2FkUbcwA7ZIEWJ%2BHBrGn5pMh%2FrFSD%2BycjtgLYMMXasonKAeqSVC8iqTBo1XiNqI7spgz5Xf5g%3D&product=jira)**, choose your site, and approve the
   permissions (each one is explained under "Permissions and why" below).
2. In Jira, open **Rovo chat** (top right, "Ask Rovo"), open the agent list, and pick **Heavy Lifter**.
   (The Confluence companion is a separate install and a separate agent, **Heavy Lifter for Confluence**.)

## Try it safely on your site (about 5 minutes)
Pick a project you can edit; we'll call it **ABC**, and three of its items **ABC-1, ABC-2, ABC-3**. Use a new label
nobody uses yet, like `hl-test`, so you can see exactly what the app did.

| # | Type in Rovo chat (with your own project and keys) | What you should see |
|---|---|---|
| 1 | *How many open work items are in ABC, by status?* | A count by status computed from Jira (read-only), not an estimate (a breakdown reads up to 10,000 items and says when more exist; a plain count is exact up to 200,000). |
| 2 | *Add the label hl-test to ABC-1, ABC-2 and ABC-3* | ONE card with the count and the first before → after lines. Accept → a receipt checked against Jira, and a **See every change** link. |
| 3 | Open **See every change** | A Jira page: each item, before → after, when, and what it holds now. It only shows items you can open. |
| 4 | In Jira, open **ABC-2** and add any other label to it by hand (for example `keep-me`). | Your own edit, after the job. |
| 5 | Back in the chat: *undo that* | One card. Accept → `hl-test` comes off ABC-1 and ABC-3. **ABC-2 is left alone and named**, because you changed it after the job. Reload the page from step 3: the undone rows show when they were undone. |
| 6 | No chat needed: open project **ABC** → sidebar → **Heavy Lifter: recent changes**. In the query box type `key in (ABC-1, ABC-2, ABC-3)`, pick "Last hour" and "Labels", then **Show changes**. | Every label change from steps 2–5, grouped by who made it, from Jira's own history. **Put back** on a group shows its plan first; nothing changes until you choose "Put back now" (or **Cancel**). |

That's the whole idea in six steps. To see scale, repeat step 2 with *every open work item in ABC* (one Heavy Lifter
plan takes up to 20,000).

## More to try (optional — each needs what's in brackets)
- *Clean up the ABC backlog: what's stale, duplicated or unowned?* — read-only report computed by code (looks at up to the
  3,000 oldest open items; "stale" = not updated for 90 days; duplicates are "likely", by shared words).
- *What does the file on ABC-1 say?* [a PDF or text file attached to the item, up to 2 MB / 20 pages] — the file's own
  text, up to its first 15,000 characters (marked when cut). New pages stop being started after about 18 seconds, and the
  pages read are reported. If no text is found on the pages read, it says so (probably a scan); if no page could be read
  in time, it says that instead.
- *What does the form on ABC-1 say?* [Jira or JSM forms on the item] — the answers of up to 5 forms (it says when there
  are more), up to 100 answers per form.
- *Remember: urgent means priority = High* — a **team word**, saved as a Jira filter you own. It's private to you unless
  you say to share it with everyone on the site. A new chat uses it and says so. *Forget the team word urgent* retires it.
- *Set the priority of ABC-1 and ABC-2 to Low*, *assign them to me*, *move them to Done* — same card, same undo.
- *Export the open items in ABC to a CSV on ABC-1* — a CSV attached to that item; *undo that* removes the file.
- *Copy ABC-1 and ABC-2 into ABC* [undo of copies archives them, which Jira only allows on Premium/Enterprise for admins;
  otherwise delete the copies by hand] — the card says what is copied and what isn't.
- Sprints and releases [a Jira Software scrum board / project versions] — *create a sprint called X on board Y*,
  *write release notes for version 1.0*. Starting or completing a sprint can't be undone; the card says so.
- Service requests [Jira Service Management] — one request per line.
- **Jira Settings → Apps → Heavy Lifter jobs** [admins] — recent jobs on the site (up to 200, from the
  first 2,000 stored plans) with their recorded results, and an Undo (it shows its plan first) on finished jobs that are
  not undone yet. A comment job's
  words are sealed with a key only the chat that ran it holds, so undo a comment job from that chat (the page says so).
  From another chat, Heavy Lifter asks for the job's Plan ID (shown on the job's card). Undo reads Jira's history for
  changes made by the person undoing, so undo a job as the person who ran it; anyone else is told to ask them.
- *Who changed the labels on ABC-1, ABC-2 and ABC-3 in the last 3 hours, and what did they change?* — read-only: who changed
  which field on how many items, automation accounts marked, straight from Jira's own history (up to 1,000 items; the 10
  largest groups are shown). Each group shown whose field can be put back (labels, priority, assignee, due date, status,
  parent) and whose author can be identified comes with the exact inputs to put it back.
- *Put back the label changes Automation for Jira made on those items* — undo changes made by **anyone**, not only Heavy
  Lifter: labels, priority, assignee, due date, status or parent. One card. Every change in that window is undone (or only
  one named person's); an item changed again since is left alone and named. Labels are judged label by label: if someone
  later changed a *different* label on the item, the window's own label is still put back and theirs kept; if they
  changed the *same* label, the item is left alone and named. Try it: add a label to ABC-1 by hand, then
  ask *put back the label changes I made by hand in the last 10 minutes on ABC-1*.
- **Project sidebar → Heavy Lifter: recent changes** — the same as a screen: pick the time and the field, then **Put back**
  on a group whose field it can put back (labels, priority, assignee, due date, status, parent). It shows the plan
  first; nothing changes until you choose "Put back now".

Tips from our own testing:
- If you ask from inside a work item, Rovo may fill in that item's project. Name the project when it matters.
- Rovo sometimes rewords how the card looks. What the app checks is the text Rovo sends when you click Accept, and that
  must carry the plan's own words (differences in capital letters, quote marks, spacing or a final full stop are ignored).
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
  link child items to a parent (ROVO-324, 47) · read an item's history (ROVO-329, 43; the latest 200 changes - in our December test plain Rovo answered this one too) · correct
  results on big queries (ROVO-396, 25) · count and sum correctly (ROVO-535, 24) · total number fields (ROVO-509, 24) ·
  correct answers on large data (ROVO-287, 19).
- **Partly (5 requests, 190 votes):** a record of what was done (ROVO-154, 63: the change page and the jobs page) · edit
  part of a Confluence page (ROVO-366, 42: find and replace through the agent, not through MCP) · read attachments
  (ROVO-227, 32: PDF and text only) · attachments when creating items (ROVO-434, 27: when copying) · other output
  formats (ROVO-94, 26: CSV only).
- Not answered: Confluence databases (ROVO-230), reading images (ROVO-388).

## Scale, and what we have actually run
Limits in the code: labels, fields and status up to 20,000 items per plan; summary/description edits, comments, work
logs, links and watches up to 10,000; create and move up to 1,000; CSV export up to 2,000. Run live on our test site: all 266 items of one project behind one card, then undone (2026-12-11), and about 5,000
items in another project (2026-12-10).

**The clean run: one job, one undo** (production app, 2026-12-14). One sentence: *Add the label hl-20k3 to every work item
matching project = PLAT AND key <= PLAT-22000*. One card: "Add label hl-20k3 to 19,929 work items". Accepted at 15:49 UTC;
it finished at 17:06 UTC after ten "keep going" messages (Rovo runs a round of steps, then stops) with "Verified in Jira
just now: every work item in scope has the label "hl-20k3" (19929 were planned). 14 work item(s) started matching the
query after you approved the plan; they were not in it and were left alone." Jira's own search then counted 19,929
labelled, 0 outside the query, and the 14 newcomers without the label. Then one "undo that" (card: "Undo that job on
19929 items"), accepted at 18:27 UTC, finished at 19:03 UTC: "Undone: 19929 of 19929 items are back to what they were
before the job (Jira's own history gave each before-value; I re-read every item counted as back). Finished." The app's
log for that last step: done=19929, changed-later 0, not-ours 0, refused 0. Jira's search a minute later: 0 items with
the label. Nothing else touched those items in between. (The query stops at PLAT-22000 because items keep being created
on our test site: PLAT-22400 now matches more than 20,000, and the app refuses a plan over its 20,000 limit.)

**The run before it** (production app, 2026-12-13/14): one sentence and one card for **19,974 work items** (the card's
count matched Jira's own count of the query). It started at 21:21 UTC; at 2,075 done it used up Jira's hourly allowance
for apps, because each step re-counted every remaining item. We changed the counting (4.20.0: Jira's own count while
more than 2,000 are left, the item-by-item count near the end) and resumed at 00:01 UTC. From there it ran about 66
minutes of working time, with one more pause for the hourly reset at 01:00 UTC, and finished at 01:17 UTC with
"Verified in Jira just now: every work item in scope has the label (19974 were planned)". Jira's own search then counted
19,974 labelled items, 0 items outside the query touched, and the 4 items that started matching after the card was
approved were left out and named.

The run before that, also on the production app (2026-12-13): one sentence and one card
labelled 5,955 work items (27 more were locked by their workflow and left out, as the card said); Jira's exact search
then counted 5,955. Jira's own history shows the last item changed about 20 minutes after the plan (the last part was
handed to Jira's bulk engine at 14 minutes), with two "continue"s. Undo put all 5,955 back in 33 minutes over 51 steps: undo restores each item from its own history, one by one, so it is slower than
the job itself, and for about 8 of those minutes Jira's rate limit held it back. Afterwards no item carried the label, and
items that already had another label kept it.

**Undo of the 19,974 run** (production app, 2026-12-14): started at 01:19 UTC, finished at 03:02 UTC with "Undone: 19974
of 19974 items are back to what they were before the job (Jira's own history gave each before-value; I re-read every
item counted as back). Finished." The app's log for the last step reads done=19974, changed-later 0, not-ours 0,
refused 0. It took many "continue"s (Rovo runs a round of steps, then stops) and two waits for Jira's hourly app
allowance (just before 02:00 and from 02:47 to 03:00 UTC). Jira's own search afterwards: 0 items with the label.
The undo also handled a second job on the same items: at 01:20 UTC one step of a separate "remove the label" job ran
(225 items edited, 2,000 handed to Jira's bulk engine). Undo reads each item's history; an item already holding its
before-value is counted as back and not written again, so those items were confirmed, not double-written.

One head-to-head on that 266-item job (BENCHMARK.md, W4), one run each: plain Rovo took about 22 minutes, six rounds and
six approvals of at most 50 items each (our own wait between rounds is part of that time); an earlier Heavy Lifter build
(4.3, before the one-card flow) took 2 min 17 s and three approvals. Both left zero collateral changes. (Atlassian
documents Rovo agents' Jira bulk actions as limited to 20 work items at a time; in that run Rovo worked in batches of up
to 50.)

## Safety
- Planning changes nothing. A job runs only from its own Accept card, carrying the plan's own words, from the Undo
  button on the jobs page (Jira admins only), or from "Put back now" on the recent changes page after its plan is shown.
- A plan fixes its items: an item that starts matching later is not touched. For label, field and status jobs, one found
  no longer matching when its turn comes is also left alone; the receipt counts both. (Comment, work-log, link and
  watch jobs act on the fixed list as planned.)
- A permanent delete needs words you type yourself. "Delete" alone archives instead (undoable where Jira allows
  archiving).
- One job can't run twice at once (an atomic lock in Forge storage).
- Accepting an undo closes its job for good: "continue" on the original job is refused from then on, so a stray word
  in the chat can never put back what the undo removed. To make that change again, make a new plan. An undo plan made
  before the job ran further is refused when you accept it ("ask me to undo the job again"), so an undo never misses
  part of the job; and an undo waits while Jira is still working on any part of the job.
- Heavy Lifter never stores who asked for a job. A job's own words (queries, comment text, lines to create) are stored only
  encrypted, under a key that exists only in your chat's plan ID; each plan expires 30 days after it was last saved. The change page never
  sees those words: its link carries only the job's short id, and it reads before → after from Jira's own history, as the
  person looking.

## Confluence (optional)
**Heavy Lifter for Confluence** is a separate, small companion app with its own install link
**[Heavy Lifter for Confluence](https://developer.atlassian.com/console/install/c76898c9-071a-4a6f-9f2d-46e1c2cab230?signature=AYABeKIDqO2JdinN7TSwJ2fFHG4AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBPjRzTK7uzneurKBRBmHMfAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDGwe2Nkz6PpYkwaTrAIBEIA7paKnJKeaDsJ9kFZPXSjs92B66aqzgF0QM%2BnfuNigUCy1xtgJTh8%2Fbq0xb66M0IxemLaP9lf7iVJy%2FzYAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHN7ko4wqVSmJmtPlSdPgBwAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMbsaCdpbTCByUXeK8AgEQgDvpMjY%2B3dAeI2di1ZZxBIWojwV41Kcs012dmKMGQNSgBve5tJ52mpWxQnIOQ9308Ie9BPAMo47BllIC9wAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEATerbegHcD8h%2B3EQEDgfBhcAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxMG8DWfUr%2FxZCH0ekCARCAO8en7Q2XmCdoU2iV5QzYQA7Mxf7Sk3mY4sLl1AKJnTE%2BkqVTgd39Xu8pDuxjuJEi15Id46B8LdYdD8HOAgAAAAAMAAAQAAAAAAAAAAAAAAAAADBzFgminuIbhS5yKEDJs7D%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIqsKqCK3rCNW0c884Qr6m6d6WyIFcj0FNvuamzuOYL7il5vz2FUkQ7%2BSm9H3rE3Zlvlc4qvX5tCVUBuoAx5DfG4%2FM%3D&product=confluence)**. (Atlassian limits an app that covers both Jira and Confluence to a single site,
so judges couldn't install a combined one.) It does find and replace in the text of many pages, adds or removes a label
on many pages, and creates many pages under a parent. Same one card. After the job it checks **every** page it changed
(a relabelled page by whether the label is there; an edited page by Heavy Lifter's own version note on its latest
version; a created page by its status and title), possibly across
several "continue" steps, and the receipt says how many checked out and names any page edited again since. A page that still doesn't check out after three looks
is named, by id, for a check by hand. Undo works from page history. Every receipt ends with a **See every change** link
(2.7.0) to a Confluence page that lists, for that one job, each page it changed: what the job did there, whether the
job was undone since, and the page's labels and version.
Open Rovo **from inside Confluence** and pick **Heavy Lifter for Confluence** there: Rovo gives an agent its actions only
in the app they belong to, so from Jira's Rovo panel it cannot reach your pages. Use your space's key (Space settings
shows it); a key Confluence doesn't know is named back to you, with the spaces you can see.

## Run the offline tests
Both apps run against a fake Jira / Confluence and fake Forge storage, then against deliberately broken copies of the
code, each of which must be caught by a named test. Install the Jira app's packages first (the PDF test uses its PDF
reader):
```
cd app/heavy-lifter && npm ci && cd ../..
node tests/run-bulk-tests.mjs    # Jira app: 400 tests, 410 broken copies
node tests/run-conf-tests.mjs    # Confluence app: 40 tests, 45 broken copies
```
Each broken copy runs in its own process, so the Jira battery takes a long time (over two hours on our test machine).

## Honest limits
- Jira limits how much any app can ask of it per hour (one shared hourly allowance per app, resetting on the hour). A
  very large job can use it up; Heavy Lifter then says Jira is rate-limiting, gives the count Jira last confirmed, and
  "continue" picks the job up again after the reset. While more than 2,000 items are left, progress uses Jira's own count ("about"); the item-by-item count
  takes over near the end, and only it can say a job is finished.
- Jira's search can lag a few seconds behind edits. If a "continue" runs within that gap, an item already changed can be
  sent the same change again: the item ends up the same, but the count of Jira confirmations can count it twice.
- Undoing changes made outside Heavy Lifter covers labels, priority, assignee, due date, status and parent, on up to 1,000
  items. A status goes back only where the workflow has a direct step to it (otherwise the item is named, with a status
  it can reach when one is found, and nothing is written).
- Undo is not an atomic rollback. The Jira operations used here do not provide a conditional "write only if unchanged"
  guard. A person, automation, or previously dispatched request can change an item between the history check and the
  write, or after read-back. Item locks and pending marks reduce overlap between Heavy Lifter undos but do not guarantee
  isolation. Clock differences and writes committed after protection expires can still cause collisions. A timeout, 5xx
  response, or missing history entry does not prove that nothing changed. History can lag, and timestamps near the undo
  start cannot reliably identify the undo's own change. Heavy Lifter orders history by Jira's timestamps; if those
  timestamps were out of order (for example clocks disagreeing by more than about 2 seconds), an item could be wrongly
  left alone as "changed again", or put back over a later change.
- Undo finds a job's own changes in Jira's history inside the job's time window. When Jira gives no item list for one of
  its bulk tasks (it can end part-way with none), every item the task was given is checked that way, so a change of the
  same value that you made by hand inside that window, on an item the task was given, is taken back with the job. If
  Jira cannot report a task at all, undo waits for it as long as Jira keeps task records (14 days); after that the task's
  window is taken as one hour from when it was sent, which can be too wide or too narrow.
- A job whose run was cut off mid-step 24 times in a row, faster than Forge clears expired locks, reads as "busy" until
  Forge clears them (it documents up to 48 hours).
- In undo and change answers, two people with the same display name are told apart by a short tag made from their
  account ("Sam Lee [3f9a]"), shown in the answer only; Heavy Lifter stores no names or account ids. When you name a
  person to assign and two share that name, Heavy Lifter asks which one and changes nothing; if their full names are
  identical too, assign that item in Jira.
- Sprint and release names are stored as you typed them (they are not encrypted like queries and comment text).
- A comment job marks each comment it posts with the job's own stamp (a Jira comment property: a code made from the job
  id, nothing personal). Undo removes exactly the comments carrying that stamp, reading every page of comments (up to
  20 pages on one item - 2,000 comments when Jira gives 100 a page; past that the item is named, not guessed). A job comment whose words or formatting differ from what the job
  posted, or that Jira shows as edited at all (even one changed back to exactly the job's text), is left and named. The stamp is visible to anyone who can read the comment's properties and only shows which comments came from
  one Heavy Lifter job.
- Jira's comment delete has no "delete only if unchanged" option. Undo reads each comment again right before deleting it
  (old and new jobs alike), so an edit made while undo runs is kept and named. An edit that lands after that last read
  but before Jira carries out the delete (a window of one request, network delay included) could still be deleted, and
  Heavy Lifter cannot bring a deleted comment back.
- A comment, work log or link counts as undone only when Jira itself answers that it deleted it. Jira answers "not
  found" both for a deleted entry and for one you are not allowed to see, and lists only the entries you may see. So
  when Jira answers "not found" at that last read or to the delete, or when a delete was sent but Jira's answer was
  lost, the item is not counted and the receipt names it as "could not be confirmed as removed", to check by hand.
  Known limit: this memory of unanswered deletes lives in the undo's own saved plan, so it can be lost in rare
  combinations - an unanswered delete followed by the undo being cut off before it saved, or by the undo's saved plan
  expiring and a fresh undo being started. In that case an item holding a second copy of the job's comment could be
  counted undone when Jira confirmed only the later delete. Each of these needs a lost network answer first; check the
  items by hand if an undo reported a connection problem.
- When Jira loses its reply to a comment post, "continue" reads the item's comments twice before posting again. If Jira
  shows that comment only after both reads, the job posts it a second time; undo then removes both copies and says so.
- Comment jobs started before Heavy Lifter Jira 4.27.0 have no stamp. Their undo matches your comments with the job's
  text from the job's time, reading every page the same way. An item with two or more such comments is left alone and
  named, because Heavy Lifter cannot tell which one the job wrote. A job comment edited afterwards is left alone: one
  reformatted is named as changed after the job; one whose words changed no longer matches, so it is named with the
  general "no longer shows the job's comment" line. A same-text comment you wrote by hand within the job's time, on an
  item where the job's own comment is gone, is taken as the job's.
- When Jira loses its reply to a create request, Heavy Lifter looks the lines up by the job's own stamp among the items
  you created in that project. Jira's search must list them within 15 minutes; if it lags longer, or if a different
  person continues your create job, a line can be created twice or left out of its undo.
- Undo can't reverse a permanent delete, or starting or completing a sprint. Undo of created or copied items, and of
  raised service requests, archives them, which needs a Premium/Enterprise plan and Jira admin rights (the plan says so
  before you accept); it cannot unsend notifications Jira already sent.
- Moving items gives them new keys (old keys still open them). A status the target workflow lacks goes to its default
  status.
- The change page shows before → after for field changes (labels, priority, assignee, due date, status, parent,
  components, fix versions, sprint, summary/description). Jira records components and fix versions one value at a time,
  so the page shows those as without → with that value. For comments, work logs, links and created items it lists the
  items and what was done to each; items Jira refused are left off and counted. Sprint, release, move and export jobs have
  no per-item table. A permanent delete's page says only that it was a permanent delete: Jira keeps no copy, so its items
  cannot be listed or brought back (the chat answer that ran it gives the count).
- Field changes cover the fields listed above; other custom fields are not edited (they can be totalled when numeric).
- Read-only answers have sizes: counts are exact up to 200,000 items; totals, averages and breakdowns read up to 10,000
  items (the answer says when more exist) and show the 50 largest groups; lists show up to 1,000 items with the total
  (exact up to 200,000, "at least" past that) and say when the list is not complete; release notes list up to 200 items
  with exact totals up to 2,000 items; above that they normally come from Jira's quick count and are then labelled
  "about" (an exact count of a very large version would use up Jira's hourly allowance for apps; if the quick count is
  unavailable, Heavy Lifter counts exactly instead, up to 200,000 items, and only an exact total is given without
  "about").
- A work-log job stamps each entry it logs (a hash of the job id, stored on the entry itself; no personal data), and undo
  removes only entries carrying that stamp, so an entry you logged by hand is never taken for the job's, even with the
  same start time. Jobs started before Jira app 4.38.0 have no stamp; their undo still matches by your account and the
  job's exact start time.
- A job comment counts as edited when its words, formatting marks or structure differ from what the job posted, or when
  Jira shows any edit to it at all (its "updated" time moved; this catches a change only to text colour, tested live).
  An edited job comment is kept by undo and named.
- Undo of a link removes the link the job made, and undo of a watch change reverses it, as they stand: neither carries
  anything to edit, so there is no "changed after the job" check for them. Undoing "release a version" that moved
  unfinished items to another version leaves those items in the version they were moved to (the undo plan says so).
- Confluence find and replace matches text exactly as written. Words split by formatting (half bold) count as "no exact
  match" and are left alone, never guessed.
- Confluence has no "delete only if unchanged" call. Undo of "create pages" checks that each page is unedited, then moves
  it to the space's trash. A page someone edits in that same instant could still go to the trash (it can be restored from
  there).
- If Confluence loses its answer while a page is being created, a page with that title found later is named "check by
  hand" and never touched by undo: it can't be proven to be the job's.
