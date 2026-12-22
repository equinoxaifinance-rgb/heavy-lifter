# Heavy Lifter — Privacy Policy

*Last updated: 22 December 2026.*

Heavy Lifter is a Rovo agent for Jira, with a companion agent for Confluence. Both run on Atlassian Forge, inside
Atlassian's own cloud. This policy says what they do with your data.

## What Heavy Lifter reads
It reads what you ask it about, **as you**: Jira work items and their history, files attached to a work item (PDF and
text files, only when you ask it to read one), the forms on a work item, your saved Jira filters (for "team words"), and,
in the Confluence companion, the pages your search finds. It sees exactly what you can see, and nothing more.

## What Heavy Lifter changes
It changes nothing until you have seen a plan and accepted it: on Rovo's Accept card, or, for Jira admins, with the Undo
button on the "Heavy Lifter jobs" page, which also shows its plan first. Every change is made **as you**, so
Jira and Confluence apply your own permissions to each edit. The jobs it can run: labels, fields, statuses, comments,
work logged, links, watchers, summaries and descriptions, creating and copying work items (with their attachments),
moving work items to another project, archiving and restoring work items, sprints, releases, service requests, a CSV
export attached to a work item, team words (saved filters you own), and in Confluence: page labels, find and replace in
page text, and creating pages. Most jobs can be undone from Jira's or Confluence's own history. A permanent delete, and
starting or completing a sprint, cannot. Undo of created or copied work items, and of raised service requests, archives
them, which Jira allows only on plans and for users that can archive; it cannot unsend notifications Jira already sent.

## What Heavy Lifter stores
For each job it keeps a plan record in Forge storage, which belongs to your site's installation. Plan records are
deleted automatically after 30 days.

Kept readable (the app needs these to run a job safely and to list jobs for your admins):
- the type of job, its status and timestamps
- counts, and the IDs or keys of the items or pages it touched or that were refused
- for label, field and status jobs in Jira: the label, the field and the value it sets (for example the label
  "needs-triage" or priority "Low"), never a person
- Jira's task IDs

Kept **sealed**: the job's own words — the search query, values, comment text, the lines of a create job, page titles,
find-and-replace text, and receipts. These are encrypted (AES-256-GCM) with a key that exists only inside the job's plan
ID, which lives in your Rovo chat. The app never stores that key, so what sits in storage cannot be read without your
chat.

The plan record does **not** store who asked. It holds no account ID, name or email. When a job names a person (for
example "assign to Dana"), the person travels inside the plan ID; storage keeps only a one-way fingerprint to check it.

Some results live in your Jira or Confluence itself, where you can see and remove them: team words are saved filters you
own; a CSV export is an attachment on the work item you chose; work items Heavy Lifter creates carry a small "heavy-lifter"
property (the plan's ID and a line number) so a retried job never creates the same item twice; Confluence page edits are
saved as new page versions.

## Who can see the job list
Jira admins can open the "Heavy Lifter jobs" page: each job's type, time, status and counts, with an Undo button. It never
shows who ran a job.

## The change page ("See every change")
Each answer about a job links to the "Heavy Lifter changes" page for that one job. Anyone on your Jira site who has the
link can open it, and it shows them only the work items they can already open in Jira: the before and after values are
read live from Jira's own history, as the person looking. If they can open none of the job's items, the page shows
nothing about the job. The link carries only the job's short ID, never the key to its sealed words, so the page cannot
show the job's query or text. The page stores nothing.

The Confluence companion has the same kind of page (from version 2.7.0). Each answer about a Confluence job links to it.
It lists each page that one job changed: what the job did there, whether it was undone since, and the page's labels and
version as Confluence shows them now, all read live as the person looking. Pages they cannot open are only counted,
never named. Like the Jira page, its link carries only the job's short ID, it cannot show the job's sealed words
(search, label or replacement text), and it stores nothing.

## What leaves Atlassian
The app itself sends nothing outside Atlassian: it only calls Jira and Confluence on your own site, through Forge, and it
never sends your data to the app's developer or to any third party. Your conversation with Rovo is handled by Atlassian,
under Rovo's own terms and your organization's AI settings; that part is Atlassian's, not this app's.

## Logs
Forge keeps operational logs: counts, timings, the first part of plan IDs, and which inputs an action received (their
names, not their values). Your site's admin controls whether the developer can see these logs.

## Contact
Open an issue at https://github.com/equinoxaifinance-rgb/heavy-lifter/issues
