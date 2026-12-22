// PORTED-FROM: ../heavy-lifter/src/changespage.js (same shape: a resolver that only forwards to the app's own function).
// The backend of the Confluence "Heavy Lifter changes" page (v8, 2026-12-19). Read-only: it lists what ONE job changed,
// read live from Confluence as the person looking at the page (Confluence hides pages they cannot open).
//   changes -> jobChanges(): one load (50 pages) of a job's changes, by the job's short id.
import Resolver from '@forge/resolver';
import { jobChanges } from './conf';

const resolver = new Resolver();

resolver.define('changes', async ({ payload }) => jobChanges({ job: String((payload || {}).job || ''), from: Number((payload || {}).from) || 0 }));

export const handler = resolver.getDefinitions();
