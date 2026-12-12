// PORTED-FROM: jobspage.js (same shape: a resolver that only forwards to the functions the Rovo agent uses).
// The backend of the "Heavy Lifter changes" page (v24, the paper trail). Read-only: it lists what ONE job changed,
// read live from Jira's own history as the person looking at the page (Jira hides items they cannot open).
//   changes -> jobChanges(): one page (100 items) of a job's paper trail, by the job's short id.
import Resolver from '@forge/resolver';
import { jobChanges } from './heavy';

const resolver = new Resolver();

resolver.define('changes', async ({ payload }) => jobChanges({ job: String((payload || {}).job || ''), from: Number((payload || {}).from) || 0 }));

export const handler = resolver.getDefinitions();
