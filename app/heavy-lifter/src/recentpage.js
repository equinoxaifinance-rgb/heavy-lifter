// PORTED-FROM: src/jobspage.js (v16). The backend of the "Heavy Lifter: recent changes" page (v31). Like the jobs page it
// only forwards to the same functions the Rovo agent uses, so the page follows the same rules as the chat:
//   scan      -> whatChanged():       read-only - who changed which field on the chosen items in a time window.
//   planBack  -> planUndoChanges():   makes the put-back PLAN only (nothing changes) and returns its card words.
//   run       -> runPlan():           runs that plan, but only with the exact card words it was sealed with.
//   continue  -> continuePlan():      carries on a job that was already accepted.
// Every read and write runs as the person using the page (asUser), with their own Jira permissions. Nothing about who
// changed what is stored: names are read from Jira's history and shown on the page only.
import Resolver from '@forge/resolver';
import { whatChanged, planUndoChanges, runPlan, continuePlan } from './heavy';

const resolver = new Resolver();

// Only the fields the page sends are passed on (never anything else from the browser).
const pick = (p, keys) => Object.fromEntries(keys.filter((k) => p && p[k] !== undefined && p[k] !== '').map((k) => [k, String(p[k])]));

resolver.define('scan', async ({ payload, context }) => whatChanged(pick(payload, ['jql', 'since', 'until', 'field']), context));

resolver.define('planBack', async ({ payload, context }) => planUndoChanges(pick(payload, ['jql', 'field', 'since', 'until', 'person']), context));

resolver.define('run', async ({ payload, context }) => runPlan({ planId: String((payload || {}).planId || ''), whatWillHappen: String((payload || {}).card || '') }, context));

resolver.define('continue', async ({ payload, context }) => continuePlan({ planId: String((payload || {}).planId || '') }, context));

export const handler = resolver.getDefinitions();
