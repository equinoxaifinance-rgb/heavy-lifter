// NEW-FLOW: the backend of the "Heavy Lifter jobs" admin page (v16). It only forwards to the same functions the Rovo agent
// uses, so the page follows the same rules as the chat:
//   jobs      -> listJobs():   every job this site ran (newest first), read from the stored plans - never who asked.
//   planUndo  -> planUndoJob(): makes the undo PLAN only (nothing changes) and returns its card words.
//   run       -> runPlan():    runs that plan, but only with the exact card words it was sealed with.
//   continue  -> continuePlan(): carries on a job that was already accepted.
// Every write runs as the person using the page (asUser), with their Jira permissions.
import Resolver from '@forge/resolver';
import { listJobs, planUndoJob, runPlan, continuePlan } from './heavy';

const resolver = new Resolver();

resolver.define('jobs', async () => listJobs());

resolver.define('planUndo', async ({ payload, context }) => planUndoJob({ fromPlanId: String((payload || {}).planId || '') }, context));

resolver.define('run', async ({ payload, context }) => runPlan({ planId: String((payload || {}).planId || ''), whatWillHappen: String((payload || {}).card || '') }, context));

resolver.define('continue', async ({ payload, context }) => continuePlan({ planId: String((payload || {}).planId || '') }, context));

export const handler = resolver.getDefinitions();
