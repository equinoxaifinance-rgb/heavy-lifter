# Heavy Lifter — Privacy Policy

*Last updated: 10 December 2026.*

Heavy Lifter is a Rovo agent for Jira. It runs on Atlassian Forge, inside Atlassian's own cloud. This policy says what it does with your data.

## What Heavy Lifter reads
It reads the Jira work items you ask it about, **as you**. It sees exactly what you can see in Jira, and nothing more.

## What Heavy Lifter changes
It changes Jira only after you have seen a plan and confirmed it. Every change is made **as you**, so Jira applies your own permissions to each edit. Today the only change it makes is adding or removing a label.

## What Heavy Lifter stores
For each bulk job it keeps a short plan record in Forge storage, which belongs to your site's installation:
- the search query
- the label
- the counts
- the keys of any items Jira refused to change
- Jira's task IDs

The plan record does **not** store who asked. It holds no account ID, name or email. Plan records are deleted automatically after 30 days.

## What leaves Atlassian
Nothing. Heavy Lifter does not call any service outside Atlassian. It does not send your data to the app's developer or to any third party.

## Logs
Forge keeps operational logs: counts, timings, plan IDs, and Jira's error messages. Your site's admin controls whether the developer can see these logs.

## Contact
Open an issue: https://github.com/equinoxaifinance-rgb/heavy-lifter/issues
