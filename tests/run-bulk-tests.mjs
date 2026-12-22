// NEW-FLOW: offline safety tests for Heavy Lifter's bulk label actions (src/heavy.js).
// Runs heavy.js against a fake Jira + fake Forge storage, so the safety paths that are hard to trigger
// from the chat can be proven: no plan -> blocked, wrong mode -> blocked, chunk running -> busy,
// Jira refusing an edit -> left alone and reported, finished plan -> no more writes.
// It ALSO runs the same tests against a deliberately broken copy (plan check removed) and requires
// that copy to FAIL - a test that cannot go red proves nothing.
// Usage (from the codegeist folder):  node tests/run-bulk-tests.mjs
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process'; // harness-fix: suite runs happen in child processes

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(here, '..', 'app', 'heavy-lifter', 'src', 'heavy.js');

// ---------- fake Forge packages, written into a fresh sandbox folder per run ----------
const FAKE_API = `
export function route(strings, ...values) { return strings.reduce((s, part, i) => s + part + (i < values.length ? String(values[i]) : ''), ''); }
const api = { asUser() { return { requestJira: (p, o) => globalThis.__jira.request(p, o, 'user') }; },
              asApp()  { return { requestJira: (p, o) => globalThis.__jira.request(p, o, 'app') }; } };
export default api;
export function getAppContext() { return globalThis.__appCtx || null; }
`;
const FAKE_KVS = `
// Read the CURRENT store on every call. (Found 2026-12-10 by the person-stored control: binding it once at import
// made later tests read an empty store, so a "nothing personal is stored" check passed vacuously.)
const store = () => globalThis.__kvsStore;
export const WhereConditions = { beginsWith: (value) => ({ condition: 'BEGINS_WITH', value }) };
export const kvs = {
  query() {
    const st = { pre: '', lim: 100, cur: 0 };
    const b = {
      where(_, cond) { st.pre = cond.value; return b; },
      limit(n) { st.lim = n; return b; },
      cursor(x) { st.cur = Number(x); return b; },
      async getMany() {
        const keys = [...store().keys()].filter((k) => k.startsWith(st.pre)).sort();
        const part = keys.slice(st.cur, st.cur + st.lim);
        return { results: part.map((k) => ({ key: k, value: JSON.parse(store().get(k)) })), ...(st.cur + st.lim < keys.length ? { nextCursor: String(st.cur + st.lim) } : {}) };
      }
    };
    return b;
  },
  async get(k) {
    if (typeof globalThis.__kvsGetFail === 'function' ? globalThis.__kvsGetFail(k) : (globalThis.__kvsGetFail && globalThis.__kvsGetFail === k)) throw new Error('injected storage read failure'); // AK10; AK51: a function picks which reads fail
    const v = store().has(k) ? JSON.parse(store().get(k)) : undefined;
    const g = globalThis.__kvsGate; // AK3: pause one read of a key (the value is read BEFORE the pause)
    if (g && !g.used && k === g.key) { g.used = true; await g.wait; }
    return v;
  },
  async set(k, v, o) {
    if (o && o.keyPolicy === 'FAIL_IF_EXISTS' && store().has(k)) { const e = new Error('key already exists'); e.code = 'KEY_ALREADY_EXISTS'; throw e; }
    store().set(k, JSON.stringify(v)); if (!String(k).startsWith('lock:')) globalThis.__kvsLastOpts = o;
    if (globalThis.__kvsWrites) globalThis.__kvsWrites.push(String(k) + '=' + JSON.stringify(v)); // AK4: every write, as written
  },
  async delete(k) { store().delete(k); }
};
`;

function makeSandbox(name, mutate) {
  const dir = path.join(here, 'sandbox', name);
  fs.mkdirSync(path.join(dir, 'node_modules', '@forge', 'api'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', '@forge', 'kvs'), { recursive: true });
  { const target = path.join(here, '..', 'app', 'heavy-lifter', 'node_modules', 'unpdf'); const link = path.join(dir, 'node_modules', 'unpdf'); if (fs.existsSync(target) && !fs.existsSync(link)) fs.symlinkSync(target, link, 'junction'); }
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  for (const [pkg, body] of [['api', FAKE_API], ['kvs', FAKE_KVS]]) {
    fs.writeFileSync(path.join(dir, 'node_modules', '@forge', pkg, 'package.json'), '{"type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(dir, 'node_modules', '@forge', pkg, 'index.js'), body);
  }
  let code = fs.readFileSync(SRC, 'utf8');
  if (mutate) code = mutate(code);
  fs.writeFileSync(path.join(dir, 'heavy.js'), code);
  return path.join(dir, 'heavy.js');
}

// ---------- fake Jira: 30 FAC issues; 3 of them refuse edits from this user ----------
const SPRINTS_BASE = [{ id: 1, name: 'Sprint 1', state: 'active' }, { id: 2, name: 'Sprint 2', state: 'future' }, { id: 3, name: 'Old', state: 'closed' }, { id: 4, name: 'Empty', state: 'future' }];
const SF = 'customfield_10999';
const toWiki = (doc) => (doc && doc.content ? doc.content.map((pp) => (pp.content || []).map((t) => ((t.marks || []).some((m) => m.type === 'strong') ? '*' + t.text + '*' : t.text)).join('')).join('\n\n') : null);
const fromWiki = (s) => (s ? { type: 'doc', version: 1, content: String(s).split(/\n\n/).map((line) => ({ type: 'paragraph', content: line.split(/(\*[^*]+\*)/).filter(Boolean).map((x) => (/^\*[^*]+\*$/.test(x) ? { type: 'text', text: x.slice(1, -1), marks: [{ type: 'strong' }] } : { type: 'text', text: x })) })) } : null);
const TYPEID = { Task: '10001', 'Sub-task': '10002', Bug: '10003', Incident: '10004', Story: '10005' };
const CAT = { open: 'new', reopened: 'new', 'to do': 'new', 'in progress': 'indeterminate', done: 'done', closed: 'done' };
function makeJira(opts = {}) {
  const SPRINTS = SPRINTS_BASE.map((s) => ({ ...s })); // each fake Jira has its own sprints (v10 tests change them)
  // opts.locked = how many items Jira's WORKFLOW locks against any edit (like the 19 Closed "[System] Incident"
  // items found live on IT Support, 2026-12-10). They are FAC-10 onward, type Incident, status Closed.
  const lockedN = opts.locked || 0;
  const issues = Array.from({ length: opts.n || 30 }, (_, i) => {
    const locked = i >= 9 && i < 9 + lockedN;
    // opts.people(i) -> { accountId, displayName } = who the item is assigned to (for the totals-by-person tests).
    return { id: String(10000 + i), key: `FAC-${i + 1}`, labels: new Set(), type: locked ? 'Incident' : 'Task', status: locked ? 'Closed' : 'Open', locked,
      ...(opts.people ? { assignee: opts.people(i) } : {}), priority: 'Critical', duedate: null, comments: [], gone: false, components: [], fixVersions: [], parent: null };
  });
  const refuse = new Set(['FAC-4', 'FAC-17', 'FAC-29']);
  const log = { puts: [], appCalls: 0, bulkPosts: [], tasks: {}, searches: 0 };
  // opts.lag: Jira's SEARCH INDEX lags behind edits (measured live 2026-12-10): an edit becomes visible to search
  // only 3 searches later. Without lag, search sees edits at once.
  for (const i of issues) i.indexed = new Set();
  const pending = [];
  const view = (issue) => (opts.lag ? issue.indexed : issue.labels);
  const groupHit = (txt, issue) => {
    const proj = (txt.match(/project = "([^"]+)"/) || [])[1], ty = (txt.match(/issuetype = "([^"]+)"/) || [])[1], st = (txt.match(/status = "([^"]+)"/) || [])[1];
    return (!proj || proj === 'FAC') && (!ty || ty === issue.type) && (!st || st === issue.status);
  };
  function matches(jql, issue) {
    if (issue.gone || issue.archived) return false;
    { const pjs = [...jql.matchAll(/(?:^|\(|AND |OR )project\s*=\s*"?([A-Za-z][A-Za-z0-9_]*)"?/gi)].map((m) => m[1].toUpperCase()); if (pjs.length && !pjs.includes(String(issue.project || 'FAC').toUpperCase())) return false; } // v29j: project clauses filter (either OR order, any case), like live Jira
    // KNOWN MOCK LIMITS (v29n, Codex review): this matcher does not evaluate AND/OR grouping across fields - e.g. a quoted
    // unknown priority, or "project = X OR project = FAC" with quotes, can match differently from live Jira. The product never
    // relies on search to detect an unknown name: Jira's strict check (jql/parse, mocked below) answers that first.
    if (issue.hiddenUntil && issue.hiddenUntil > log.searches) return false; // just created: search has not caught up
    if (/statusCategory != Done/.test(jql) && CAT[String(issue.status).toLowerCase()] === 'done') return false;
    { const fv = jql.match(/fixVersion = (\d+)/); if (fv) { const v = (log.versions || []).find((x) => x.id === fv[1]); if (!v || !(issue.fixVersions || []).includes(v.name)) return false; } }
    { const cm = jql.match(/created >= -(\d+)m/); if (cm && issue.createdAt && issue.createdAt < Date.now() - Number(cm[1]) * 60000) return false; }
    // v7 "still needs it" clauses (the shapes heavy.js writes; JQL semantics checked live 2026-12-10).
    const ext = (re) => (jql.match(re) || [])[1];
    const pNot = ext(/\(priority != "([^"]+)" OR priority is EMPTY\)/); if (pNot !== undefined && issue.priority === pNot) return false;
    const aNot = ext(/\(assignee != "([^"]+)" OR assignee is EMPTY\)/); if (aNot !== undefined && issue.assignee && issue.assignee.accountId === aNot) return false;
    if (/assignee is not EMPTY/.test(jql) && !issue.assignee) return false;
    const dNot = ext(/\(duedate != "([^"]+)" OR duedate is EMPTY\)/); if (dNot !== undefined && issue.duedate === dNot) return false;
    if (/duedate is not EMPTY/.test(jql) && !issue.duedate) return false;
    const spNe = ext(/\(sprint != (\d+) OR sprint is EMPTY\)/); if (spNe !== undefined && (issue.sprints || []).includes(Number(spNe))) return false;
    if (/sprint in openSprints\(\) OR sprint in futureSprints\(\)/.test(jql) && !(issue.sprints || []).some((id) => SPRINTS.find((s) => s.id === id).state !== 'closed')) return false;
    const spEq = ext(/(?:^|AND |\()sprint = (?:"([^"]+)"|(\d+))/); if (spEq !== undefined || /sprint = \d+/.test(jql)) {
      const m2 = jql.match(/sprint = (?:"([^"]+)"|(\d+))/); const sp = SPRINTS.find((s) => s.name === m2[1] || String(s.id) === m2[2]);
      if (!sp || !(issue.sprints || []).includes(sp.id)) return false;
    }
    const pNe = ext(/\(parent != ([A-Z]+-\d+) OR parent is EMPTY\)/); if (pNe !== undefined && issue.parent === pNe) return false;
    if (/parent is not EMPTY/.test(jql) && !issue.parent) return false;
    for (const [word, list] of [['component', 'components'], ['fixVersion', 'fixVersions']]) {
      const ne = ext(new RegExp('\\(' + word + ' != "([^"]+)" OR ' + word + ' is EMPTY\\)')); if (ne !== undefined && (issue[list] || []).includes(ne)) return false;
      const eq = ext(new RegExp('(?:^|AND |\\()' + word + ' = "([^"]+)"')); if (eq !== undefined && !(issue[list] || []).includes(eq)) return false;
    }
    const sNot = ext(/status != "([^"]+)"/); if (sNot !== undefined && issue.status.toLowerCase() === sNot.toLowerCase()) return false;
    const inList = ext(/issue in \(([^)]*)\)/); if (inList !== undefined && !inList.split(',').map((s) => s.trim()).some((x) => x === issue.id || x === issue.key)) return false;
    // "AND NOT ((group) OR (group))" = locked groups left out of the job.
    const notM = jql.match(/AND NOT \((.*?\))\)(?= AND issue not in| AND \(project|$)/);
    if (notM && notM[1].split(') OR (').some((g) => groupHit(g, issue))) return false;
    const rest = notM ? jql.replace(notM[0], '') : jql;
    if (/issuetype = "|status = "|project = "/.test(rest) && !groupHit(rest, issue)) return false;
    const lab = (jql.match(/labels (?:!=|=) "([^"]+)"/) || [])[1];
    const skip = ((jql.match(/issue not in \(([^)]*)\)/) || [])[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (skip.includes(issue.key) || skip.includes(issue.id)) return false;
    if (!lab) return true;
    return jql.includes('labels != ') ? !view(issue).has(lab) : view(issue).has(lab);
  }
  async function request(p, opts = {}, mode) {
    if (mode === 'app') log.appCalls++;
    const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    if (p.startsWith('/rest/api/3/search/jql')) {
      // The app searches by POST (JSON body); accept GET query strings too.
      const q = opts.method === 'POST' ? JSON.parse(opts.body) : Object.fromEntries(new URLSearchParams(p.split('?')[1] || ''));
      log.searches++;
      if (/=\s*=/.test(q.jql || '')) return { ok: false, status: 400, json: async () => ({ errorMessages: ['Error in the JQL Query'] }), text: async () => 'Error in the JQL Query' };
      while (pending.length && pending[0].visibleAt <= log.searches) { const u = pending.shift(); u.issue.indexed = new Set(u.labels); }
      // Like live Jira (measured: app batches came back 66243, 66210, ... = newest first), default order is DESCENDING;
      // "ORDER BY key ASC" gives ascending. That lets tests prove bulk (top) and chunks (bottom) never overlap.
      const asc = / ORDER BY (key|created) ASC$/.test(q.jql);
      const st = (q.jql.match(/status (?:!=|=) "([^"]+)"/) || [])[1];
      const spn = q.jql.match(/sprint = "([^"]+)"/);
      const cn = (q.jql.match(/component (?:!=|=) "([^"]+)"/) || [])[1];
      const vn = (q.jql.match(/fixVersion (?:!=|=) "([^"]+)"/) || [])[1];
      // v29h: like live Jira (measured 2026-12-12) an unknown status / sprint / component / version is NOT an error here -
      // it simply matches nothing (matches() below); only the strict JQL check (jql/parse) names it.
      const all = issues.filter((i) => matches(q.jql.replace(/ ORDER BY .*$/, ''), i));
      if (!asc) all.reverse();
      const start = Number(q.nextPageToken || 0), max = Number(q.maxResults || 50);
      // Like live Jira (measured 2026-12-11): an ids-only search returns NO key and no fields.
      const idsOnly = JSON.stringify(q.fields || []) === '["id"]';
      const page = all.slice(start, start + max).map((i) => (idsOnly ? { id: i.id } : { id: i.id, key: i.key, fields: { summary: i.summary || 's', ...((q.fields || []).includes('issuetype') ? { issuetype: { name: i.type, id: TYPEID[i.type] || '10001', subtask: i.type === 'Sub-task' } } : {}), ...((q.fields || []).includes('project') ? { project: { key: i.project || 'FAC' } } : {}), ...((q.fields || []).includes('status') ? { status: { name: i.status, statusCategory: { key: CAT[String(i.status).toLowerCase()] || 'indeterminate' } } } : {}), ...((q.fields || []).includes('description') ? { description: i.description || null } : {}), ...((q.fields || []).includes('updated') ? { updated: i.updated || new Date().toISOString() } : {}), ...((q.fields || []).includes('priority') && i.priority ? { priority: { name: i.priority } } : {}), ...((q.fields || []).includes('labels') ? { labels: [...i.labels] } : {}), ...((q.fields || []).includes('attachment') ? { attachment: (i.attachments || []).map((x) => ({ id: x.id, filename: x.filename, size: x.size })) } : {}), ...((q.fields || []).includes('duedate') ? { duedate: i.duedate || null } : {}), ...((q.fields || []).includes('created') ? { created: i.created || new Date().toISOString() } : {}), ...(i.assignee ? { assignee: i.assignee } : {}), ...((q.fields || []).includes(SF) ? { [SF]: (i.sprints || []).map((id) => SPRINTS.find((s) => s.id === id)) } : {}) }, ...((q.properties || []).length ? { properties: i.props || {} } : {}) }));
      return ok({ issues: page, ...(start + max < all.length ? { nextPageToken: String(start + max) } : {}) });
    }
    // Like live Jira (measured 2026-12-12): search answers 200 + no items for an unknown value; only the strict JQL check
    // (jql/parse?validation=strict) names it, in Jira's own words. cfg.parseDown makes the check itself fail.
    if (p.startsWith('/rest/api/3/jql/parse')) {
      log.parses = [...(log.parses || []), ...((JSON.parse(opts.body).queries) || [])];
      if (cfg.parseDown) return { ok: false, status: cfg.parseDown, json: async () => ({}), text: async () => 'unavailable' };
      const qs = JSON.parse(opts.body).queries || [];
      const known = new Set(['FAC', ...issues.map((i) => i.project).filter(Boolean)].map((x) => String(x).toUpperCase()));
      const PRI = ['highest', 'critical', 'high', 'medium', 'low', 'lowest'];
      return ok({ queries: qs.map((jq) => {
        const errs = [];
        if (/=\s*=/.test(jq)) errs.push('Error in the JQL Query');
        const st2m = jq.match(/\bstatus\s*(?:!=|=)\s*(?:"([^"]+)"|([A-Za-z]+))/i); const st2 = st2m && (st2m[1] || st2m[2]); if (st2 && !['open', 'closed', 'done', 'in progress', 'reopened'].includes(st2.toLowerCase())) errs.push(`The value '${st2}' does not exist for the field 'status'.`);
        const sp2 = (jq.match(/sprint = "([^"]+)"/) || [])[1]; if (sp2 && !SPRINTS.some((s) => s.name === sp2 && !s.deleted)) errs.push(`Sprint with name '${sp2}' does not exist or you do not have permission to view it.`);
        const cn2 = (jq.match(/component (?:!=|=) "([^"]+)"/) || [])[1]; if (cn2 && !(cfg.componentNames || ['Web', 'Intranet']).includes(cn2)) errs.push(`The value '${cn2}' does not exist for the field 'component'.`);
        const vn2 = (jq.match(/fixVersion (?:!=|=) "([^"]+)"/) || [])[1]; if (vn2 && !(cfg.versionNames || ['1.0', '2.0']).includes(vn2)) errs.push(`The value '${vn2}' does not exist for the field 'fixVersion'.`);
        const pr2m = jq.match(/\bpriority\s*(?:!=|=)\s*(?:"([^"]+)"|([A-Za-z]+))/i); const pr2 = pr2m && (pr2m[1] || pr2m[2]); if (pr2 && !PRI.includes(pr2.toLowerCase())) errs.push(`The value '${pr2}' does not exist for the field 'priority'.`);
        const ty2m = jq.match(/\bissuetype\s*(?:!=|=)\s*(?:"([^"]+)"|([A-Za-z-]+))/i); const ty2 = ty2m && (ty2m[1] || ty2m[2]); if (ty2 && !Object.keys(TYPEID).map((x) => x.toLowerCase()).includes(ty2.toLowerCase())) errs.push(`The value '${ty2}' does not exist for the field 'issuetype'.`);
        for (const m of jq.matchAll(/\bproject\s*=\s*"?([A-Za-z][A-Za-z0-9_]*)"?/gi)) if (!known.has(m[1].toUpperCase())) errs.push(`The value '${m[1]}' does not exist for the field 'project'.`);
        return errs.length ? { query: jq, errors: errs } : { query: jq, structure: {} };
      }) });
    }
    // Endpoints the locked-group scan uses.
    if (p === '/rest/api/3/search/approximate-count') return ok({ count: issues.filter((i) => matches(JSON.parse(opts.body).jql, i)).length });
    if (p.startsWith('/rest/api/3/project/search')) return ok({ values: [{ key: 'FAC' }] });
    if (p === '/rest/api/3/project/FAC/statuses') return ok(['Task', 'Incident'].map((name) => ({ name, statuses: [{ name: 'Open' }, { name: 'Closed' }] })));
    const em = p.match(/^\/rest\/api\/3\/issue\/(\d+)\/editmeta$/);
    if (em) {
      if (cfg.editmetaDelayMs) await new Promise((done) => setTimeout(done, cfg.editmetaDelayMs)); // v29n: a slow edit-screen check
      const it = issues.find((i) => i.id === em[1]); log.editmeta = (log.editmeta || 0) + 1;
      // cfg.editmeta429 (opts here is the request's own options, so the job options are read from cfg): Jira is busy and answers "too many requests" to the lock check (codex attack, 2026-12-10).
      if (cfg.editmeta429) return { ok: false, status: 429, json: async () => ({}), text: async () => 'rate limit' };
      return ok({ fields: it.locked ? {} : { labels: { name: 'Labels' }, priority: { name: 'Priority' }, assignee: { name: 'Assignee' }, duedate: { name: 'Due date' }, ...(cfg.noComponentsOnScreen ? {} : { components: { name: 'Components' }, fixVersions: { name: 'Fix versions' } }) } }); // real editmeta lists every field on the edit screen
    }
    // ---- v7.2: archive / unarchive (shapes from Jira's spec; behaviour measured live 2026-12-10 on FAC-282) ----
    if ((p === '/rest/api/3/issue/archive' || p === '/rest/api/3/issue/unarchive') && opts.method === 'PUT') {
      const arch = p.endsWith('/archive');
      log.archiveCalls = (log.archiveCalls || 0) + 1;
      if (cfg.noArchive) return { ok: false, status: 403, json: async () => ({}), text: async () => 'You do not have permission' };
      const ids = JSON.parse(opts.body).issueIdsOrKeys;
      const errors = {}; let n = 0;
      const err = (type, id) => { (errors[type] = errors[type] || { count: 0, issueIdsOrKeys: [], message: type }).issueIdsOrKeys.push(id); errors[type].count++; };
      for (const id of ids) {
        const it = issues.find((i) => i.id === String(id) || i.key === String(id));
        if (!it || it.gone) { err('issuesNotFound', id); continue; }
        if (refuse.has(it.key)) { err('userDoesNotHavePermission', id); continue; }
        if ((cfg.subtaskKeys || new Set()).has(it.key)) { err('issueIsSubtask', id); continue; }
        if (!arch && (cfg.unarchiveSkip || new Set()).has(it.key)) { n++; continue; } // Jira says done, item stays archived
        it.archived = arch; n++;
      }
      return { ok: true, status: 200, json: async () => ({ numberOfIssuesUpdated: n, errors }), text: async () => '' };
    }
    // ---- v7 endpoints ----
    const byRef = (ref) => issues.find((i) => i.key === ref || i.id === ref);
    // Real Jira writes one history entry per change, newest first when read. cfg.actor lets a test play "someone else".
    const hist = (it, fieldId, from, fromString, to, toString) => { (it.history ||= []).push({ id: String(++log.hseq || (log.hseq = 1)), created: Date.now() + (log.hseq || 0), author: { accountId: cfg.actor || 'user-1', displayName: cfg.actorName || 'Pat Tester', accountType: cfg.actorType || 'atlassian' }, items: [{ field: fieldId, fieldId, from, fromString, to, toString }] }); };
    globalThis.__hist = hist;
    const no = (status, txt = 'no') => ({ ok: false, status, json: async () => ({}), text: async () => txt });
    const ok204 = { ok: true, status: 204, json: async () => ({}), text: async () => '' };
    if (p === '/rest/api/3/priority') return ok(['Critical', 'High', 'Medium', 'Low'].map((name, n) => ({ id: String(n + 1), name })));
    if (p === '/rest/api/3/myself') return ok({ accountId: 'user-1', displayName: 'Test User' });
    if (p === '/rest/api/3/field') return ok([{ id: 'summary', name: 'Summary', schema: { type: 'string' } }, { id: SF, name: 'Sprint', schema: { type: 'array', custom: 'com.pyxis.greenhopper.jira:gh-sprint' } }]);
    // ---- work logs
    const wl = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+|\d+)\/worklog(?:\?.*)?$/);
    if (wl && opts.method === 'POST') {
      const it = byRef(wl[1]); if (refuse.has(it.key)) return no(403);
      if ((cfg.noTimeTracking || new Set()).has(it.key)) return no(400, 'Time Tracking is disabled');
      const b = JSON.parse(opts.body); const w = { id: String(++log.wseq || (log.wseq = 1)), author: { accountId: cfg.actor || 'user-1' }, started: b.started, timeSpentSeconds: 7200, created: Date.now(), ...(b.properties ? { properties: b.properties } : {}) }; w.updated = w.created; // live Jira: a new entry reads updated = created; v31k46: properties kept (live: returned with ?expand=properties)
      (it.worklogs ||= []).push(w);
      if ((cfg.worklogLost || new Set()).has(it.key)) { cfg.worklogLost.delete(it.key); return no(502, 'gateway'); } // saved, answer lost
      return { ok: true, status: 201, json: async () => w, text: async () => '' };
    }
    if (wl) { const it = byRef(wl[1]); return ok({ worklogs: (it.worklogs || []).slice() }); }
    const wld = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+|\d+)\/worklog\/(\d+)$/);
    if (wld && (opts.method || 'GET') === 'GET') { const it = byRef(wld[1]); const w = (it.worklogs || []).find((x) => x.id === wld[2]); return w ? ok(w) : no(404); } // v31k42: one entry, read directly
    if (wld && opts.method === 'DELETE') { const it = byRef(wld[1]); const n = (it.worklogs || []).length; it.worklogs = (it.worklogs || []).filter((w) => w.id !== wld[2]); return n === it.worklogs.length ? no(404) : ok204; }
    // ---- links
    if (p === '/rest/api/3/issueLinkType') return ok({ issueLinkTypes: [{ id: '1', name: 'Blocks', outward: 'blocks', inward: 'is blocked by' }, { id: '2', name: 'Relates', outward: 'relates to', inward: 'relates to' }] });
    if (p === '/rest/api/3/issueLink' && opts.method === 'POST') {
      const b = JSON.parse(opts.body); const a = byRef(b.inwardIssue.key || b.inwardIssue.id), z = byRef(b.outwardIssue.key || b.outwardIssue.id);
      if (!a || !z || a === z || refuse.has(a.key)) return no(a === z ? 400 : 404, 'cannot link');
      if ((cfg.linkLost || new Set()).has(a.key) || (cfg.linkLost || new Set()).has(z.key)) { cfg.linkLost = new Set(); const id0 = String(++log.lseq || (log.lseq = 1)); (a.links ||= []).push({ id: id0, type: { name: b.type.name }, outwardIssue: { key: z.key } }); (z.links ||= []).push({ id: id0, type: { name: b.type.name }, inwardIssue: { key: a.key } }); throw new Error('socket hang up'); } // made, answer lost
      if ((a.links ||= []).some((l) => l.type.name === b.type.name && (l.outwardIssue || {}).key === z.key)) return { ok: true, status: 201, json: async () => ({}), text: async () => '' }; // live: no second link
      const id = String(++log.lseq || (log.lseq = 1));
      a.links.push({ id, type: { name: b.type.name }, outwardIssue: { key: z.key } }); (z.links ||= []).push({ id, type: { name: b.type.name }, inwardIssue: { key: a.key } });
      return { ok: true, status: 201, json: async () => ({}), text: async () => '' };
    }
    const lkd = p.match(/^\/rest\/api\/3\/issueLink\/(\d+)$/);
    if (lkd && opts.method === 'DELETE') { for (const i of issues) i.links = (i.links || []).filter((l) => l.id !== lkd[1]); return ok204; }
    // ---- watchers
    const wt = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+|\d+)\/watchers(?:\?accountId=(.+))?$/);
    if (wt) {
      const it = byRef(wt[1]); it.watchers ||= new Set();
      if (opts.method === 'POST') { if (refuse.has(it.key)) return no(403); it.watchers.add(JSON.parse(opts.body)); return ok204; }
      if (opts.method === 'DELETE') { it.watchers.delete(decodeURIComponent(wt[2] || '')); return ok204; }
      return ok({ isWatching: it.watchers.has('user-1'), watchCount: it.watchers.size });
    }
    if (p.startsWith('/rest/api/3/user/search')) {
      const query = decodeURIComponent((p.match(/query=([^&]*)/) || [])[1] || '').toLowerCase();
      return ok((cfg.directory || []).filter((u) => u.displayName.toLowerCase().includes(query)));
    }
    const asg = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/assignee$/);
    if (asg && opts.method === 'PUT') {
      log.puts.push(asg[1]);
      if (refuse.has(asg[1])) return no(403);
      const a = JSON.parse(opts.body).accountId; const it = byRef(asg[1]);
      hist(it, 'assignee', it.assignee ? it.assignee.accountId : null, it.assignee ? it.assignee.displayName : null, a || null, a || null);
      it.assignee = a ? { accountId: a, displayName: ((cfg.directory || []).find((u) => u.accountId === a) || {}).displayName || a } : undefined;
      return ok204;
    }
    const tr = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/transitions/);
    if (tr) {
      const it = byRef(tr[1]);
      const list = (cfg.noPath || new Set()).has(it.key) || ((cfg.blockAt || {})[it.status] || new Set()).has(it.key) ? [] : cfg.workflow ? (cfg.workflow[it.status] || []) : [
        { id: '61', name: 'Mark as done', to: { name: 'Done' }, fields: { resolution: { required: true, name: 'Resolution', allowedValues: cfg.resolutions || [{ id: '1', name: 'Done' }, { id: '2', name: "Won't Do" }] }, ...((cfg.needsField || new Set()).has(it.key) ? { customfield_9: { required: true, name: 'Root cause', schema: { type: 'string' } } } : {}) } },
        { id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} },
        ...(cfg.backTo ? [{ id: '21', name: 'Reopen', to: { name: 'Open' }, fields: {} }] : [])];
      if (opts.method !== 'POST') return ok({ transitions: list.map((x) => ({ ...x, to: { ...x.to, id: x.to.id || x.to.name, statusCategory: { key: CAT[String(x.to.name).toLowerCase()] || 'indeterminate' } } })) });
      log.puts.push(it.key);
      if (refuse.has(it.key)) return no(403);
      const b = JSON.parse(opts.body); const t = list.find((x) => x.id === b.transition.id);
      if (!t) return no(400, 'bad transition');
      for (const [fid, f] of Object.entries(t.fields)) if (f.required && !(b.fields || {})[fid]) return no(400, 'field ' + fid + ' is required');
      hist(it, 'status', it.statusId || it.status, it.status, t.to.id || t.to.name, t.to.name); // v30d: a status has an ID (default: its name)
      it.status = t.to.name; it.statusId = t.to.id || t.to.name; if (b.fields && b.fields.resolution) it.resolution = b.fields.resolution.id;
      return ok204;
    }
    const cmk = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/comment\?orderBy=-created/);
    if (cmk) { const it = byRef(cmk[1]); return ok({ comments: it.comments.slice().reverse().slice(0, 10).map((x) => ({ created: '2026-12-04', author: { displayName: 'Sam' }, body: x.body })) }); }
    const cml = p.match(/^\/rest\/api\/3\/issue\/(\d+)\/comment\?/);
    if (cml) { // v31k25: pages like Jira does (startAt / maxResults / total), newest first
      const it = byRef(cml[1]); const qs = new URLSearchParams(p.split('?')[1] || ''); const sa = Number(qs.get('startAt') || 0), mr = Number(qs.get('maxResults') || 50);
      const all = it.comments.slice().reverse();
      return ok({ startAt: sa, maxResults: mr, total: all.length, comments: all.slice(sa, sa + mr).map((x) => ({ id: x.id, author: { accountId: x.author || 'user-1' }, body: x.body, created: x.created, ...(x.updated != null ? { updated: x.updated } : {}), ...(/expand=properties/.test(p) ? { properties: x.properties || [] } : {}) })) });
    }
    const cmd = p.match(/^\/rest\/api\/3\/issue\/(\d+)\/comment\/(\d+)$/);
    if (cmd && (opts.method || 'GET') === 'GET') { const it = byRef(cmd[1]); const x = it.comments.find((c) => c.id === cmd[2]); return x ? ok({ id: x.id, author: { accountId: x.author || 'user-1' }, body: x.body, created: x.created, ...(x.updated != null ? { updated: x.updated } : {}) }) : no(404); } // v31k31: read one comment
    if (cmd && opts.method === 'DELETE') { const it = byRef(cmd[1]); const n = it.comments.length; it.comments = it.comments.filter((x) => x.id !== cmd[2]); return n === it.comments.length ? no(404) : ok204; }
    const cm = p.match(/^\/rest\/api\/3\/issue\/(\d+)\/comment$/);
    if (cm && opts.method === 'POST') {
      const it = byRef(cm[1]); log.comments = (log.comments || 0) + 1;
      if (refuse.has(it.key)) return no(403);
      // cfg.fail[key] = list of failures to play, one per call: '429' (nothing saved), 'lost' (saved, answer lost).
      const f = ((cfg.fail || {})[it.key] || []).shift();
      if (f === '429') return no(429, 'rate');
      if (f === 'drop') return no(502, 'gateway'); // v31k24: Jira did NOT save it, and answered with a 5xx
      const cobj = () => { const now = Date.now(); return { id: String(++log.cseq || (log.cseq = 1)), body: JSON.parse(opts.body).body, created: now, updated: now, author: cfg.actor || 'user-1', properties: JSON.parse(opts.body).properties || [] }; }; // v31k46: live Jira - a new comment reads updated = created
      if (f === 'lost') { it.comments.push(cobj()); throw new Error('socket hang up'); }
      it.comments.push(cobj()); return { ok: true, status: 201, json: async () => ({}), text: async () => '{}' };
    }
    const txt = p.match(/^\/rest\/api\/(2|3)\/issue\/([A-Z]+-\d+|\d+)$/);
    if (txt && opts.method === 'PUT' && JSON.parse(opts.body).fields && ('summary' in JSON.parse(opts.body).fields || 'description' in JSON.parse(opts.body).fields)) {
      const it = byRef(txt[2]); const f = JSON.parse(opts.body).fields; log.textPuts = (log.textPuts || 0) + 1;
      if (refuse.has(it.key)) return no(403);
      if ('summary' in f) { if (String(f.summary).length > 255) return no(400, 'summary must be less than 255'); hist(it, 'summary', null, it.summary || 's', null, f.summary); it.summary = f.summary; }
      if ('description' in f) {
        if (txt[1] === '3' && f.description !== null && typeof f.description !== 'object') return no(400, 'Operation value must be an Atlassian Document');
        const nd = txt[1] === '2' ? fromWiki(f.description) : f.description;
        hist(it, 'description', null, toWiki(it.description), null, toWiki(nd)); it.description = nd;
      }
      if ((cfg.textLost || new Set()).has(it.key)) { cfg.textLost.delete(it.key); return no(502, 'gateway'); } // saved, answer lost
      return ok204;
    }
    const v2g = p.match(/^\/rest\/api\/2\/issue\/([A-Z]+-\d+|\d+)\?fields=description$/);
    if (v2g) { const it = byRef(v2g[1]); return it ? ok({ fields: { description: toWiki(it.description) } }) : no(404); }
    const one = p.match(/^\/rest\/api\/3\/issue\/(\d+)$/);
    if (one && opts.method === 'DELETE') {
      const it = byRef(one[1]); log.removals = (log.removals || 0) + 1;
      if (!it || it.gone) return no(404, 'gone');
      if (refuse.has(it.key)) return no(403);
      const fd = ((cfg.fail || {})[it.key] || []).shift();
      if (fd === '500') return no(500, 'boom');
      if ((cfg.withSubtasks || new Set()).has(it.key)) return no(400, 'The issue has subtasks');
      it.gone = true; return ok204;
    }
    if (p === '/rest/api/3/bulk/issues/' + 'delete' && opts.method === 'POST') {
      const body = JSON.parse(opts.body); log.bulkRemovals = (log.bulkRemovals || []).concat([body]);
      if (cfg.bulk === '403') return no(403);
      const taskId = String(20000 + Object.keys(log.tasks).length);
      const task = { status: 'RUNNING', progressPercent: 0, ids: body.selectedIssueIdsOrKeys, op: 'REMOVE_ITEMS' };
      log.tasks[taskId] = task; if (cfg.bulk === 'ok') finish(task);
      return { ok: true, status: 201, json: async () => ({ taskId }), text: async () => JSON.stringify({ taskId }) };
    }
    const m = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/);
    if (m && opts.method === 'PUT' && !JSON.parse(opts.body).update) {
      // field edits (priority / due date) by PUT { fields }
      log.puts.push(m[1]);
      if (refuse.has(m[1])) return no(403);
      const it = byRef(m[1]); const f = JSON.parse(opts.body).fields || {};
      if (it.locked) return no(400, 'Field cannot be set');
      if ('priority' in f && (cfg.sticky || new Set()).has(it.key)) return ok204;
      if ('priority' in f) { const nv = ['Critical', 'High', 'Medium', 'Low'][Number(f.priority.id) - 1]; const was = it.priority; hist(it, 'priority', String(['Critical', 'High', 'Medium', 'Low'].indexOf(it.priority) + 1), it.priority, String(f.priority.id), nv); it.priority = nv;
        if ((cfg.bounce || new Set()).has(it.key)) { const s = { actor: cfg.actor, actorName: cfg.actorName, actorType: cfg.actorType }; Object.assign(cfg, { actor: 'app-auto', actorName: 'Automation for Jira', actorType: 'app' }); hist(it, 'priority', String(f.priority.id), nv, String(['Critical', 'High', 'Medium', 'Low'].indexOf(was) + 1), was); it.priority = was; Object.assign(cfg, s); } }
      if ('labels' in f) { const was = [...it.labels].join(' '); it.labels = new Set(f.labels || []); hist(it, 'labels', null, was, null, [...it.labels].join(' ')); pending.push({ issue: it, labels: [...it.labels], visibleAt: log.searches + 3 }); } // v30
      if ('duedate' in f) { hist(it, 'duedate', it.duedate, it.duedate, f.duedate, f.duedate); it.duedate = f.duedate; }
      if (SF in f) {
        const sid = f[SF]; const sp = sid ? SPRINTS.find((s) => s.id === Number(sid)) : null;
        if (sid && (!sp || sp.state === 'closed')) return no(400, '{"errors":{"customfield":"Sprint is closed"}}');
        const was = (it.sprints || []).filter((id) => SPRINTS.find((s) => s.id === id).state !== 'closed');
        const closed = (it.sprints || []).filter((id) => SPRINTS.find((s) => s.id === id).state === 'closed');
        it.sprints = [...closed, ...(sp ? [sp.id] : [])];
        if (cfg.fullSprintHist) { const nw = it.sprints; const all0 = [...closed, ...was]; hist(it, SF, all0.join(', '), all0.map((id) => SPRINTS.find((s) => s.id === id).name).join(', '), nw.join(', '), nw.map((id) => SPRINTS.find((s) => s.id === id).name).join(', ')); }
        else hist(it, SF, was.join(', '), was.map((id) => SPRINTS.find((s) => s.id === id).name).join(', '), sp ? String(sp.id) : '', sp ? sp.name : '');
      }
      if ('parent' in f) {
        const nk = f.parent ? f.parent.key : null;
        if (nk && (nk === it.key || !byRef(nk))) return no(400, '{"errors":{"parent":"Could not find or not allowed parent"}}');
        (it.history ||= []).push({ id: String(++log.hseq || (log.hseq = 1)), created: Date.now() + (log.hseq || 0), author: { accountId: cfg.actor || 'user-1', displayName: cfg.actorName || 'Pat Tester', accountType: cfg.actorType || 'atlassian' },
          items: [{ field: 'IssueParentAssociation', from: it.parent ? '1' : undefined, fromString: it.parent || undefined, to: nk ? '1' : undefined, toString: nk || undefined }] }); // no fieldId - like real Jira
        it.parent = nk;
      }
      return ok204;
    }
    if (m && opts.method === 'PUT') {
      log.puts.push(m[1]);
      if (cfg.putDelay) await new Promise((r) => setTimeout(r, cfg.putDelay)); // real Jira edits take time
      if (refuse.has(m[1])) return { ok: false, status: 403, json: async () => ({}), text: async () => 'no' };
      if (issues.find((i) => i.key === m[1]).locked) { log.lockedPuts = (log.lockedPuts || 0) + 1; return { ok: false, status: 400, json: async () => ({}), text: async () => 'Field labels cannot be set' }; }
      const upd = JSON.parse(opts.body).update;
      if (upd.parent) return ok204; // measured live: update.parent [{set:{none:true}}] answers 204 and changes NOTHING
      for (const [fid, list, known, label] of [['components', 'components', cfg.componentNames || ['Web', 'Intranet'], 'Component'], ['fixVersions', 'fixVersions', cfg.versionNames || ['1.0', '2.0'], 'Version']]) {
        if (!upd[fid]) continue;
        const it = byRef(m[1]); const o = upd[fid][0]; const nm = (o.add || o.remove).name;
        if (!known.includes(nm) || (cfg.noComponentFor || new Set()).has(it.key)) return no(400, `{"errors":{"${fid}":"${label} name '${nm}' is not valid"}}`);
        if (o.add && !it[list].includes(nm)) { it[list].push(nm); hist(it, fid, null, null, 'id-' + nm, nm); }
        if (o.remove && it[list].includes(nm)) { it[list] = it[list].filter((x) => x !== nm); hist(it, fid, 'id-' + nm, nm, null, null); }
        return ok204;
      }
      const op = upd.labels[0];
      const issue = issues.find((i) => i.key === m[1]);
      const before = [...issue.labels].join(' ');
      if (op.add) issue.labels.add(op.add); else issue.labels.delete(op.remove);
      hist(issue, 'labels', null, before, null, [...issue.labels].join(' '));
      pending.push({ issue, labels: [...issue.labels], visibleAt: log.searches + 3 });
      if (!cfg.lag) issue.indexed = new Set(issue.labels);
      return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
    }
    // Jira's bulk-edit engine. opts.bulk: 'ok' (finishes at once), 'running' (stays RUNNING), '403' (no bulk
    // permission), '429' (slots busy). Refused items come back in failedAccessibleIssues, like the real API.
    if (p === '/rest/api/3/bulk/issues/fields' && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      log.bulkPosts.push(body);
      if (cfg.bulk === '403') return { ok: false, status: 403, json: async () => ({}), text: async () => 'no bulk permission' };
      if (cfg.bulk === '429') return { ok: false, status: 429, json: async () => ({}), text: async () => 'rate limit' };
      // cfg.bulkCap: Jira accepts this many tasks, then answers 429 (the live 16:04Z run: 2 accepted, 3rd refused).
      if (cfg.bulkCap !== undefined && (log.accepted || 0) >= cfg.bulkCap) return { ok: false, status: 429, json: async () => ({}), text: async () => 'rate limit' };
      // The live finding: ONE workflow-locked item makes Jira reject the WHOLE batch.
      if (body.selectedIssueIdsOrKeys.some((id) => issues.find((i) => i.id === String(id)).locked)) {
        return { ok: false, status: 400, json: async () => ({}), text: async () => `{"errors":[{"message":"You do not have permission to edit the selected ${body.selectedIssueIdsOrKeys.length} issues or the issue fields are hidden."}]}` };
      }
      log.accepted = (log.accepted || 0) + 1;
      const taskId = String(20000 + Object.keys(log.tasks).length);
      const efi = body.editedFieldsInput;
      const f = efi.labelsFields ? efi.labelsFields[0] : null;
      const task = f ? { status: 'RUNNING', progressPercent: 0, ids: body.selectedIssueIdsOrKeys, op: f.bulkEditMultiSelectFieldOption, label: f.labels[0].name }
        : efi.priority ? { status: 'RUNNING', progressPercent: 0, ids: body.selectedIssueIdsOrKeys, op: 'PRIORITY', value: ['Critical', 'High', 'Medium', 'Low'][Number(efi.priority.priorityId) - 1] }
        : { status: 'RUNNING', progressPercent: 0, ids: body.selectedIssueIdsOrKeys, op: 'ASSIGN', value: efi.singleSelectClearableUserPickerFields[0].user.accountId };
      log.tasks[taskId] = task;
      if (cfg.bulk === 'ok') finish(task);
      return { ok: true, status: 201, json: async () => ({ taskId }), text: async () => JSON.stringify({ taskId }) };
    }
    if (p.startsWith('/rest/api/3/issue/createmeta/FAC/issuetypes?')) return ok({ issueTypes: [{ id: '10001', name: 'Task', subtask: false }, { id: '10002', name: 'Sub-task', subtask: true }, { id: '10003', name: 'Bug', subtask: false }] });
    if (p.startsWith('/rest/api/3/issue/createmeta/FAC/issuetypes/')) return ok({ fields: [
      { fieldId: 'summary', name: 'Summary', required: true, schema: { type: 'string' } },
      { fieldId: 'priority', name: 'Priority', required: false, schema: { type: 'priority' }, allowedValues: ['Critical', 'High', 'Medium', 'Low'].map((n, i) => ({ id: String(i + 1), name: n })) },
      { fieldId: 'labels', name: 'Labels', required: false, schema: { type: 'array', items: 'string' } },
      { fieldId: 'components', name: 'Components', required: false, schema: { type: 'array', items: 'component' }, allowedValues: [{ id: 'c1', name: 'Web' }, { id: 'c2', name: 'Mobile' }] },
      { fieldId: 'customfield_77', name: 'Team', required: !!cfg.requireTeam, schema: { type: 'option' }, allowedValues: [{ id: 't1', value: 'Red' }, { id: 't2', value: 'Blue' }] }] });
    if (p.startsWith('/rest/api/3/issue/createmeta/PLAT/issuetypes?')) return ok({ issueTypes: [{ id: '10001', name: 'Task', subtask: false }, { id: '10005', name: 'Story', subtask: false }, { id: '10002', name: 'Sub-task', subtask: true }] });
    if (p.startsWith('/rest/api/3/issue/createmeta/')) return no(404);
    if (p === '/rest/api/3/issue/bulkfetch' && opts.method === 'POST') { // read BY ID: no search index involved
      const want = JSON.parse(opts.body).issueIdsOrKeys || [];
      const bf = JSON.parse(opts.body).fields || [];
      return ok({ issues: want.map((r) => byRef(String(r))).filter((i) => i && !i.gone).map((i) => ({ id: i.id, key: i.key, fields: { summary: i.summary || 's', ...(bf.includes('project') ? { project: { key: i.project || 'FAC' } } : {}), ...(bf.includes('issuetype') ? { issuetype: { name: i.type, id: TYPEID[i.type] || '10001' } } : {}), ...(bf.includes(SF) ? { [SF]: (i.sprints || []).map((id) => ({ ...SPRINTS.find((s) => s.id === id) })) } : {}) } })), issueErrors: [] });
    }
    if (p === '/rest/api/3/issue/bulk' && opts.method === 'POST') {
      const ups = JSON.parse(opts.body).issueUpdates || [];
      log.createCalls = (log.createCalls || 0) + 1;
      if (ups.length > 50) return no(400, 'max 50');
      if ((cfg.create429 || 0) > 0) { cfg.create429--; return no(429, 'rate'); }
      if (cfg.createNetFail) { cfg.createNetFail = false; throw new Error('ECONNRESET'); } // never reached Jira
      if (cfg.create400plain) { cfg.create400plain = false; return { ok: false, status: 400, json: async () => ({ errorMessages: ['Something went wrong'], errors: {} }), text: async () => '' }; }
      const issuesOut = [], errors = [];
      ups.forEach((u, j) => {
        const f = u.fields || {};
        if ((cfg.createFail || []).includes(f.summary)) { errors.push({ status: 400, failedElementNumber: j, elementErrors: { errors: { customfield_77: 'Team is required' } } }); return; }
        const n = issues.length + 1000; const it = { id: String(30000 + n), key: 'FAC-' + n, summary: f.summary, labels: new Set(f.labels || []), indexed: new Set(f.labels || []), type: 'Task', status: 'Open', priority: f.priority ? ['Critical', 'High', 'Medium', 'Low'][Number(f.priority.id) - 1] : 'Medium', duedate: f.duedate || null, comments: [], gone: false, assignee: f.assignee ? { accountId: f.assignee.accountId } : undefined, components: (f.components || []).map((c) => c.id), team: f.customfield_77 ? f.customfield_77.id : null, props: Object.fromEntries((u.properties || []).map((pp) => [pp.key, pp.value])) };
        it.createdAt = Date.now(); if (cfg.createSearchLag) it.hiddenUntil = log.searches + cfg.createSearchLag; issues.push(it); issuesOut.push({ id: it.id, key: it.key });
      });
      if (cfg.create502) { cfg.create502 = false; return no(502, 'Bad Gateway'); } // Jira MADE them, the gateway lost the answer
      if (cfg.createHangOnCall && cfg.createHangOnCall === log.createCalls) { cfg.createHangOnCall = 0; return new Promise(() => {}); }
      if (cfg.createHang) { cfg.createHang = false; return new Promise(() => {}); } // Jira made them, the answer never comes back
      return { ok: issuesOut.length > 0, status: issuesOut.length ? 201 : 400, json: async () => ({ issues: issuesOut, errors }), text: async () => '' };
    }
    if (p === '/rest/api/3/changelog/bulkfetch' && opts.method === 'POST') {
      const b = JSON.parse(opts.body); const want = new Set(b.fieldIds || []);
      return ok({ issueChangeLogs: b.issueIdsOrKeys.map((ref) => { const it = byRef(String(ref)); if (!it) return null;
        return { issueId: it.id, changeHistories: (it.history || []).filter((h) => !want.size || h.items.some((x) => want.has(x.fieldId))).slice().reverse() }; }).filter(Boolean) });
    }
    const one1 = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+|\d+)\?fields=/);
    if (one1 && (!opts.method || opts.method === 'GET')) {
      const it = byRef(one1[1]); if (!it || it.gone) return no(404);
      return ok({ key: it.key, fields: { project: { key: 'FAC' }, issuetype: { name: it.type }, labels: [...it.labels], priority: { id: String(['Critical', 'High', 'Medium', 'Low'].indexOf(it.priority) + 1), name: it.priority }, assignee: it.assignee || null, duedate: it.duedate || null, status: { name: it.status, id: it.statusId || it.status }, [SF]: (it.sprints || []).map((id) => SPRINTS.find((s) => s.id === id)), issuelinks: it.links || [], components: (it.components || []).map((n) => ({ name: n })), fixVersions: (it.fixVersions || []).map((n) => ({ name: n })), parent: it.parent ? { key: it.parent } : null, summary: it.summary || 's', description: it.description || null, reporter: { displayName: 'Pat Tester' }, created: '2026-12-01', updated: '2026-12-02', subtasks: (it.subtasks || []).map((k) => ({ key: k, fields: { summary: 'sub ' + k, status: { name: 'Open' } } })), comment: { total: it.comments.length, comments: it.comments.slice(0, 5).map((x) => ({ created: '2026-12-03', author: { displayName: 'Sam' }, body: x.body })) }, attachment: (it.attachments || []).map((x) => ({ id: x.id, filename: x.filename, mimeType: x.mimeType, size: x.size })), timetracking: {}, resolution: null } });
    }
    const stm = p.match(/^\/rest\/api\/3\/status\/(.+)$/);
    if (stm) { const nm = decodeURIComponent(stm[1]); const cat = CAT[nm.toLowerCase()]; return cat ? ok({ name: nm, statusCategory: { key: cat } }) : no(404); }
    const fmm = p.match(/^\/forms\/issue\/([A-Z]+-\d+)\/form(?:\/([^/]+)\/format\/answers)?$/);
    if (fmm) {
      const it = byRef(fmm[1]); if (!it) return no(404);
      const forms = it.forms || [];
      if (!fmm[2]) return ok(forms.map((f) => ({ id: f.id, name: f.name, submitted: f.submitted, updated: '2026-12-01' })));
      const f = forms.find((x) => x.id === fmm[2]); if (!f) return no(404);
      return ok(f.answers);
    }
    const fsr = p.match(/^\/rest\/api\/3\/filter\/search\?(.*)$/);
    if (fsr) { const qp = new URLSearchParams(fsr[1]); const name = (qp.get('filterName') || '').toLowerCase(); return ok({ isLast: true, values: (log.filters || []).filter((f) => f.name.toLowerCase().includes(name)).map((f) => ({ ...f })) }); }
    const fim = p.match(/^\/rest\/api\/3\/filter\/(\d+)(\?.*)?$/);
    if (fim) {
      const f = (log.filters || []).find((x) => x.id === fim[1]); if (!f) return no(404);
      if (opts.method === 'DELETE') { log.filters = log.filters.filter((x) => x !== f); return { ok: true, status: 204, json: async () => ({}), text: async () => '' }; }
      if (opts.method === 'PUT') { Object.assign(f, JSON.parse(opts.body)); return ok({ ...f }); }
      return ok({ ...f });
    }
    if (p === '/rest/api/3/filter' && opts.method === 'POST') { log.filters ||= []; const f = { id: String(9000 + log.filters.length + (log.filterDeletes || 0)), owner: { accountId: 'user-1', displayName: 'Test User' }, ...JSON.parse(opts.body) }; log.filters.push(f); return ok({ id: f.id, name: f.name }); }
    const upm = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+|\d+)\/attachments$/);
    if (upm && opts.method === 'POST') {
      const it = byRef(upm[1]); if (!it) return no(404);
      const f = opts.body.get('file'); const content = Buffer.from(await f.arrayBuffer());
      log.attUploads = (log.attUploads || 0) + 1;
      const x = { id: String(700 + log.attUploads), filename: f.name, mimeType: f.type || 'text/csv', size: content.length, content };
      (it.attachments ||= []).push(x);
      if (cfg.attachLost) { cfg.attachLost = false; return no(500, 'answer lost'); }
      return ok([{ id: x.id, filename: x.filename, size: x.size }]);
    }
    const am = p.match(/^\/rest\/api\/3\/attachment\/(\d+)$/);
    if (am) {
      const owner = issues.find((i) => (i.attachments || []).some((y) => y.id === am[1]));
      if (!owner) return no(404);
      if (opts.method === 'DELETE') { owner.attachments = owner.attachments.filter((y) => y.id !== am[1]); return { ok: true, status: 204, json: async () => ({}), text: async () => '' }; }
      const x = owner.attachments.find((y) => y.id === am[1]); return ok({ id: x.id, filename: x.filename, size: x.size });
    }
    const attm = p.match(/^\/rest\/api\/3\/attachment\/content\/(\d+)$/);
    if (attm) { log.attDownloads = (log.attDownloads || 0) + 1; const x = issues.flatMap((i) => i.attachments || []).find((y) => y.id === attm[1]); if (!x) return no(404); return { ok: true, status: 200, arrayBuffer: async () => Uint8Array.from(x.content).buffer, json: async () => ({}), text: async () => x.content.toString('latin1') }; }
    const q = p.match(/^\/rest\/api\/3\/bulk\/queue\/(\d+)$/);
    if (p === '/rest/api/3/bulk/issues/move' && opts.method === 'POST') {
      log.moveCalls = (log.moveCalls || 0) + 1;
      const map = JSON.parse(opts.body).targetToSourcesMapping || {};
      const taskId = String(900 + log.moveCalls);
      const task = { status: cfg.moveSlow ? 'RUNNING' : 'COMPLETE', progressPercent: cfg.moveSlow ? 40 : 100, processed: [], failed: {} };
      const apply = () => {
        for (const [k, v] of Object.entries(map)) {
          const [proj, typeId] = k.split(',');
          const tname = Object.keys(TYPEID).find((n) => TYPEID[n] === typeId) || 'Task';
          for (const ref of v.issueIdsOrKeys || []) {
            const it = byRef(String(ref)); if (!it) continue;
            if (refuse.has(it.movedFrom || it.key)) { task.failed[it.id] = ['You do not have permission to move this work item']; continue; }
            if ((it.project || 'FAC') !== proj) { it.movedFrom ||= it.key; it.key = proj === 'FAC' ? it.movedFrom : proj + '-' + (500 + Number(it.id) % 1000); }
            it.project = proj; it.type = tname; task.processed.push(Number(it.id));
          }
        }
        task.status = 'COMPLETE'; task.progressPercent = 100;
      };
      if (cfg.moveSlow) task.pending = apply; else apply();
      log.tasks[taskId] = task;
      return ok({ taskId });
    }
    if (q && cfg.queue429 && cfg.queue429.has(q[1])) { cfg.queue429.delete(q[1]); return no(429, 'rate limited'); } // v31k15: one progress check fails
    if (q && log.tasks[q[1]] && log.tasks[q[1]].noList) { const t = log.tasks[q[1]]; return ok({ status: t.status, progressPercent: t.progressPercent }); } // v31k16: live task 158136's answer
    if (q) { const t = log.tasks[q[1]]; if (t.pending && (t.polls = (t.polls || 0) + 1) >= 2) { t.pending(); delete t.pending; } return ok({ status: t.status, progressPercent: t.progressPercent, processedAccessibleIssues: t.processed || [], failedAccessibleIssues: t.failed || {}, invalidOrInaccessibleIssueCount: 0, ...(cfg.queueUpdated ? { updated: cfg.queueUpdated } : {}) }); } // AK19: Jira's epoch-ms "updated"
    // ---- v10: agile (boards / sprints), versions, service desk (shapes from Atlassian's OpenAPI files + live runs 2026-12-11) ----
    const ag = p.match(/^\/rest\/agile\/1\.0\/(.*)$/);
    if (ag) {
      const [pathPart, qs] = ag[1].split('?'); const qp = new URLSearchParams(qs || '');
      if (pathPart === 'board' && cfg.boardPages) { const pk = qp.get('projectKeyOrId'), nm = String(qp.get('name') || '').toLowerCase(); const st = Number(qp.get('startAt') || 0); return ok({ isLast: st > 0, values: (cfg.boardPages[st > 0 ? 1 : 0] || []).filter((b) => (!pk || !b.location || b.location.projectKey === pk) && (!nm || String(b.name).toLowerCase().includes(nm))) }); }
      if (pathPart === 'board') { const pk = qp.get('projectKeyOrId'), nm = String(qp.get('name') || '').toLowerCase(); return ok({ values: (cfg.boards || [{ id: 2, name: 'FAC board', type: 'scrum' }]).filter((b) => (!pk || !b.location || b.location.projectKey === pk) && (!nm || String(b.name).toLowerCase().includes(nm))), ...(cfg.boardsNotLast ? { isLast: false } : {}) }); }
      const bs = pathPart.match(/^board\/(\d+)\/sprint$/);
      if (bs) { const st = String(qp.get('state') || '').split(','); return ok({ isLast: true, values: SPRINTS.filter((s) => !s.deleted && st.includes(s.state)).map((s) => ({ ...s })) }); }
      if (pathPart === 'sprint' && opts.method === 'POST') {
        const b = JSON.parse(opts.body); const s = { id: 500 + SPRINTS.length, name: b.name, state: 'future', ...(b.startDate ? { startDate: b.startDate, endDate: b.endDate } : {}), goal: b.goal };
        SPRINTS.push(s); log.sprintCreates = (log.sprintCreates || 0) + 1;
        if (cfg.sprintLost) { cfg.sprintLost = false; throw new Error('socket hang up'); } // made, answer lost
        return { ok: true, status: 201, json: async () => ({ ...s }), text: async () => '' };
      }
      const si = pathPart.match(/^sprint\/(\d+)$/);
      if (si) {
        const s = SPRINTS.find((x) => x.id === Number(si[1]) && !x.deleted);
        if (!s) return no(404, '{"errorMessages":["Sprint does not exist"]}');
        if (opts.method === 'DELETE') { if (s.state !== 'future') return no(400, '{"errorMessages":["Only future sprints can be deleted"]}'); s.deleted = true; for (const i of issues) i.sprints = (i.sprints || []).filter((x) => x !== s.id); return ok204; }
        if (opts.method === 'POST') {
          const b = JSON.parse(opts.body);
          if (b.state === 'active') { if (s.state !== 'future' || !b.startDate || !b.endDate) return no(400, '{"errorMessages":["Sprint cannot be started"]}'); s.state = 'active'; s.startDate = b.startDate; s.endDate = b.endDate; }
          if (b.state === 'closed') { if (s.state !== 'active') return no(400, '{"errorMessages":["Sprint is not active"]}'); s.state = 'closed'; }
          return ok({ ...s });
        }
        return ok({ ...s });
      }
      const sis = pathPart.match(/^sprint\/(\d+)\/issue$/);
      if (sis && opts.method === 'POST') { const to = Number(sis[1]); for (const k of JSON.parse(opts.body).issues) { const it = byRef(String(k)); it.sprints = [...(it.sprints || []).filter((x) => SPRINTS.find((s) => s.id === x).state === 'closed'), to]; } return ok204; }
      return no(404, 'agile not mocked: ' + p);
    }
    log.versions ||= (cfg.versionNames || ['1.0', '2.0']).map((n, i) => ({ id: String(10 + i), name: n, released: false, archived: false, self: 'https://x/rest/api/3/version/' + (10 + i) }));
    if (p === '/rest/api/3/project/FAC') return ok({ id: '10000', key: 'FAC' });
    if (p === '/rest/api/3/project/FAC/versions') return ok(log.versions.filter((v) => !v.gone).map((v) => ({ ...v })));
    if (p === '/rest/api/3/version' && opts.method === 'POST') {
      const b = JSON.parse(opts.body); const id = String(10 + log.versions.length);
      if (cfg.version429) { cfg.version429 = false; return no(429, 'rate limit'); } // busy: nothing made
      if (log.versions.some((x) => !x.gone && x.name === b.name)) return no(400, '{"errors":{"name":"A version with this name already exists in this project."}}');
      const v = { id, name: b.name, released: false, archived: false, self: 'https://x/rest/api/3/version/' + id, ...(b.releaseDate ? { releaseDate: b.releaseDate } : {}) };
      log.versions.push(v); return { ok: true, status: 201, json: async () => ({ ...v }), text: async () => '' };
    }
    const vm = p.match(/^\/rest\/api\/3\/version\/(\d+)(\/removeAndSwap)?$/);
    if (vm) {
      const v = log.versions.find((x) => x.id === vm[1] && !x.gone);
      if (!v) return no(404, '{"errorMessages":["Could not find version"]}');
      if (vm[2]) { v.gone = true; for (const i of issues) i.fixVersions = (i.fixVersions || []).filter((n) => n !== v.name); return ok204; }
      if (opts.method === 'PUT') {
        const b = JSON.parse(opts.body);
        if ('released' in b) v.released = b.released;
        if (b.releaseDate) v.releaseDate = b.releaseDate;
        if (b.moveUnfixedIssuesTo) { const to = log.versions.find((x) => x.self === b.moveUnfixedIssuesTo); for (const i of issues) if ((i.fixVersions || []).includes(v.name) && CAT[String(i.status).toLowerCase()] !== 'done') i.fixVersions = [...i.fixVersions.filter((n) => n !== v.name), to.name]; }
        return ok({ ...v });
      }
      return ok({ ...v });
    }
    if (p.startsWith('/rest/servicedeskapi/servicedesk?')) return ok({ isLastPage: true, values: [{ id: '1', projectKey: 'FAC', projectName: 'Facilities' }] });
    if (p.startsWith('/rest/servicedeskapi/servicedesk/1/requesttype?')) return ok({ isLastPage: true, values: [{ id: '11', name: 'Get IT help' }, { id: '12', name: 'Request new hardware' }, { id: '13', name: 'Get a guest account' }] });
    const rtf = p.match(/^\/rest\/servicedeskapi\/servicedesk\/1\/requesttype\/(\d+)\/field$/);
    if (rtf) return ok({ requestTypeFields: [{ fieldId: 'summary', name: 'Summary', required: true }, { fieldId: 'description', name: 'Description', required: false }, ...(rtf[1] === '12' ? [{ fieldId: 'customfield_50', name: 'Asset', required: true }] : [])] });
    if (p === '/rest/servicedeskapi/request' && opts.method === 'POST') {
      const b = JSON.parse(opts.body); const s = b.requestFieldValues.summary; log.requestPosts = (log.requestPosts || 0) + 1;
      if ((cfg.reqFail || []).includes(s)) return no(400, '{"errorMessage":"Summary is not allowed here","i18nErrorMessage":{}}'); // JSM's own error shape
      const n = issues.length + 2000;
      const it = { id: String(40000 + n), key: 'FAC-' + n, summary: s, labels: new Set(), indexed: new Set(), type: 'Task', status: 'Open', priority: 'Medium', duedate: null, comments: [], gone: false, components: [], fixVersions: [], parent: null, createdAt: Date.now() };
      issues.push(it);
      if ((cfg.reqLost || []).includes(s)) { cfg.reqLost = cfg.reqLost.filter((x) => x !== s); return no(502, 'gateway'); } // raised, answer lost
      return { ok: true, status: 201, json: async () => ({ issueId: it.id, issueKey: it.key }), text: async () => '' };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => 'not mocked: ' + p };
  }
  function finish(task) {
    // cfg.bulkPartialNoList (live 2026-12-14, Jira task 158136): the task changes the first 73% of its items, then ends FAILED
    // and its answer carries NO item lists at all (only status and progress).
    if (cfg.bulkPartialNoList) {
      cfg.bulkPartialNoList = false;
      const all = task.ids; task.ids = all.slice(0, Math.floor(all.length * 0.73)); finish(task); task.ids = all;
      delete task.processed; delete task.failed; task.noList = true; task.status = 'FAILED'; task.progressPercent = 73; return;
    }
    task.processed = []; task.failed = {};
    // cfg.bulkGenericFail (live 2026-12-14, task 158135): Jira fails a whole task with its generic internal error for every
    // item, changing none of them. A count fails that many tasks; 'always' fails every one.
    if (cfg.bulkGenericFail === 'always' || cfg.bulkGenericFail > 0) {
      if (cfg.bulkGenericFail !== 'always') cfg.bulkGenericFail--;
      for (const id of task.ids) task.failed[String(id)] = ['Error while performing bulk operation on issues. Please refer to Jira logs for more details.'];
      task.status = 'FAILED'; task.progressPercent = 100; return;
    }
    for (const id of task.ids) {
      const issue = issues.find((i) => i.id === String(id));
      if (refuse.has(issue.key)) { task.failed[issue.id] = ['not allowed']; continue; }
      if (task.op === 'REMOVE_ITEMS') { if (!(cfg.bulkSkip || new Set()).has(issue.key)) issue.gone = true; continue; } // live 2026-12-10: these tasks report processed 0 even when they worked
      const h = globalThis.__hist;
      if (task.op === 'PRIORITY') { h(issue, 'priority', String(['Critical', 'High', 'Medium', 'Low'].indexOf(issue.priority) + 1), issue.priority, String(['Critical', 'High', 'Medium', 'Low'].indexOf(task.value) + 1), task.value); issue.priority = task.value; }
      else if (task.op === 'ASSIGN') { h(issue, 'assignee', issue.assignee ? issue.assignee.accountId : null, null, task.value, task.value); issue.assignee = { accountId: task.value, displayName: task.value }; }
      else { const b4 = [...issue.labels].join(' '); if (task.op === 'ADD') issue.labels.add(task.label); else issue.labels.delete(task.label); h(issue, 'labels', null, b4, null, [...issue.labels].join(' ')); }
      issue.indexed = new Set(issue.labels);
      task.processed.push(Number(issue.id));
    }
    task.status = 'COMPLETE'; task.progressPercent = 100;
  }
  const cfg = opts;
  return { request, issues, refuse, log, finish, cfg, sprints: SPRINTS };
}

// ---------- the tests ----------
async function runSuite(modulePath) {
  globalThis.__kvsStore = new Map();
  const jira = makeJira();
  globalThis.__jira = jira;
  const mod = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  // An exception thrown BY THE CODE UNDER TEST is a failed test (returned as { __threw }), not a harness error.
  const h = Object.fromEntries(Object.entries(mod).map(([k, fn]) => [k, async (...a) => {
    try { return await fn(...a); } catch (e) { return { __threw: String(e && e.message || e) }; }
  }]));
  const ctx = { principal: { accountId: 'user-1' } };
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });

  // T1: apply with no planId must be blocked and must not write.
  let r = await h.bulkAddLabel({ jql: 'project = FAC', label: 'x', dryRun: 'false' }, ctx);
  check('T1 apply without a plan is blocked, 0 writes', r && r.blocked && jira.log.puts.length === 0, JSON.stringify(r).slice(0, 120));

  // T2: dry run creates a plan and writes nothing.
  r = await h.bulkAddLabel({ jql: 'project = FAC', label: 'x', dryRun: 'true' }, ctx);
  const planId = r && r.planId;
  check('T2 dry run makes a plan of 30, 0 writes', planId && /30 work items/.test(r.plan) && jira.log.puts.length === 0, JSON.stringify(r).slice(0, 120));

  // T3: using an ADD plan with the REMOVE action must be blocked.
  r = await h.bulkRemoveLabel({ planId, dryRun: 'false' }, ctx);
  check('T3 add-plan used for remove is blocked, 0 writes', r && r.blocked && jira.log.puts.length === 0, JSON.stringify(r).slice(0, 120));

  // T4: while a chunk holds the lease, a second call must not write.
  const key = `plan:${planId.split('.')[0]}`;
  const held = JSON.parse(globalThis.__kvsStore.get(key)); held.leaseUntil = Date.now() + 10000;
  globalThis.__kvsStore.set(key, JSON.stringify(held));
  r = await h.bulkAddLabel({ planId, dryRun: 'false' }, ctx);
  check('T4 call during a running chunk says busy, 0 writes', r && r.busy && jira.log.puts.length === 0, JSON.stringify(r).slice(0, 120));
  held.leaseUntil = 0; globalThis.__kvsStore.set(key, JSON.stringify(held));

  // T5: the real apply: 27 labeled, 3 refused by Jira, refused ones reported and not retried.
  r = await h.bulkAddLabel({ planId, dryRun: 'false' }, ctx);
  const labeled = jira.issues.filter((i) => i.labels.has('x')).length;
  const refusedLabeled = jira.issues.filter((i) => jira.refuse.has(i.key) && i.labels.has('x')).length;
  const putsPerKey = jira.log.puts.reduce((m, k) => (m[k] = (m[k] || 0) + 1, m), {});
  check('T5 27 labeled, 3 refused reported, finished', labeled === 27 && refusedLabeled === 0 && r.refusedByJira === 3 && r.finished === true, JSON.stringify(r).slice(0, 200));
  check('T5b no item edited twice, refused not retried', Object.values(putsPerKey).every((n) => n === 1) && jira.log.puts.length === 30, `puts=${jira.log.puts.length}`);
  check('T5c receipt = live count: 3 still lack it, all 3 named as refused', r.stillNeeding === 3 && /27 of 30/.test(r.receipt) && /refused 3/.test(r.receipt), r.receipt);

  // T6: a finished plan does not write again.
  const before = jira.log.puts.length;
  r = await h.bulkAddLabel({ planId, dryRun: 'false' }, ctx);
  check('T6 finished plan: no new writes', r && r.alreadyDone && jira.log.puts.length === before, JSON.stringify(r).slice(0, 120));

  // T7: nothing in the bulk path ever called Jira as the app.
  check('T7 zero calls made as the app', jira.log.appCalls === 0, `appCalls=${jira.log.appCalls}`);
  return results;
}

// ---------- big jobs: Jira's own bulk-edit engine (v6) ----------
async function bulkScenario(modulePath, jiraOpts) {
  globalThis.__kvsStore = new Map();
  const jira = makeJira(jiraOpts);
  globalThis.__jira = jira;
  const mod = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  const h = Object.fromEntries(Object.entries(mod).map(([k, fn]) => [k, async (...a) => {
    try { return await fn(...a); } catch (e) { return { __threw: String(e && e.message || e) }; }
  }]));
  const ctx = { principal: { accountId: 'user-1' } };
  const plan = await h.bulkAddLabel({ jql: 'project = FAC', label: 'x', dryRun: 'true' }, ctx);
  const apply = await h.bulkAddLabel({ planId: plan.planId, dryRun: 'false' }, ctx);
  return { jira, h, ctx, plan, apply };
}

async function runBulkSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });

  // B1-B3: 700 items, Jira's task stays RUNNING until we finish it.
  let s = await bulkScenario(modulePath, { n: 700, bulk: 'running' });
  // P1 (Atlassian's sharing form asks "Does your app store personal data?" - e.g. account ids): the stored plan must
  // hold NO account id, and every save must carry the 30-day expiry.
  // CONTROL: known-good = the test user's id "user-1" appears nowhere in storage, ttl 30 DAYS. Known-bad =
  // 'stores-account-id' below (puts the id back into the plan) must FAIL P1.
  const stored = [...globalThis.__kvsStore.values()].join('\n');
  const opts = globalThis.__kvsLastOpts || {};
  check('P1 stored plans hold no account id and expire after 30 days', !stored.includes('user-1') && opts.ttl && opts.ttl.value === 30 && opts.ttl.unit === 'DAYS',
    `hasAccountId=${stored.includes('user-1')} ttl=${JSON.stringify(opts.ttl)}`);
  const post = s.jira.log.bulkPosts[0] || {};
  const lf = ((post.editedFieldsInput || {}).labelsFields || [])[0] || {};
  check('B1 700 items -> ONE Jira bulk task as the user, ADD "x", 700 ids, NO notification emails, 0 single edits',
    s.apply.engine === 'jira-bulk' && s.jira.log.bulkPosts.length === 1 && lf.bulkEditMultiSelectFieldOption === 'ADD' && lf.labels[0].name === 'x'
    && post.selectedIssueIdsOrKeys.length === 700 && post.sendBulkNotification === false && s.jira.log.puts.length === 0, JSON.stringify(s.apply).slice(0, 220));
  const again = await s.h.bulkAddLabel({ planId: s.plan.planId, dryRun: 'false' }, s.ctx);
  // CONTROL: known-good = all 700 already in Jira's one task -> a "continue" adds no task and no edits. Known-bad =
  // 'no-inflight-dedupe-bulk' below (re-hands Jira the same items) is caught by D3 (with all 700 already held, an earlier check stops resubmission before that filter runs — two layers).
  check('B2 "continue" while Jira is still working on ALL the items: no duplicate task, no single edits', s.jira.log.bulkPosts.length === 1 && s.jira.log.puts.length === 0 && /^jira-bulk/.test(again.engine || ''), JSON.stringify(again).slice(0, 220));
  for (const t of Object.values(s.jira.log.tasks)) s.jira.finish(t);
  const st = await s.h.jobStatus({ planId: s.plan.planId });
  const labeled = s.jira.issues.filter((i) => i.labels.has('x')).length;
  check('B3 status after Jira finishes: 697 labeled, the 3 Jira refused are reported, finished, status done',
    labeled === 697 && st.refusedByJira === 3 && st.finished === true && st.status === 'done', JSON.stringify(st).slice(0, 240));
  check('B3b zero calls made as the app', s.jira.log.appCalls === 0, `appCalls=${s.jira.log.appCalls}`);

  // B12 (live clean run 2026-12-14, Jira task 158135) a bulk task that FAILS with Jira's generic internal error is not a
  // refusal: its items are tried again and get done; only the 3 items Jira really refuses are reported as not allowed.
  s = await bulkScenario(modulePath, { n: 700, bulk: 'running' });
  s.jira.cfg.bulkGenericFail = 1;
  for (const t of Object.values(s.jira.log.tasks)) s.jira.finish(t);
  let b12 = await s.h.jobStatus({ planId: s.plan.planId });
  const b12First = b12;
  s.jira.cfg.bulk = 'ok';
  for (let i = 0; i < 10 && b12 && !b12.finished; i++) b12 = await s.h.bulkAddLabel({ planId: s.plan.planId, dryRun: 'false' }, s.ctx);
  const b12Labeled = s.jira.issues.filter((i) => i.labels.has('x')).length;
  check('B12 a Jira task failing with its own internal error is retried, never "not allowed": 697 labeled, only the 3 real refusals reported',
    (b12First.refusedByJira || 0) === 0 && b12Labeled === 697 && b12 && b12.finished === true && (b12.refusedByJira || 0) === 3, S({ b12First, b12, b12Labeled }));

  // B12b Jira's bulk engine fails EVERY task with that error: the job still ends (no endless retry), every editable item
  // is done by the item-by-item engine, and no item is called "not allowed" because of Jira's internal error.
  s = await bulkScenario(modulePath, { n: 700, bulk: 'running' });
  s.jira.cfg.bulkGenericFail = 'always';
  for (const t of Object.values(s.jira.log.tasks)) s.jira.finish(t);
  s.jira.cfg.bulk = 'ok';
  let b12b = await s.h.jobStatus({ planId: s.plan.planId });
  for (let i = 0; i < 30 && b12b && !b12b.finished; i++) b12b = await s.h.bulkAddLabel({ planId: s.plan.planId, dryRun: 'false' }, s.ctx);
  const b12bLabeled = s.jira.issues.filter((i) => i.labels.has('x')).length;
  // An item Jira's bulk engine failed on is never handed to bulk again: the item-by-item editor does it.
  const b12bSent = {};
  for (const t of Object.values(s.jira.log.tasks)) for (const id of t.ids || t.sentIds || []) b12bSent[id] = (b12bSent[id] || 0) + 1;
  const b12bResent = Object.values(b12bSent).filter((n) => n > 1).length;
  check('B12b every Jira task failing: the job still finishes, all 697 editable items labelled, only the 3 real refusals called not allowed, no item sent to bulk twice',
    b12b && b12b.finished === true && b12bLabeled === 697 && !/(\d{2,}) you are not allowed/.test(b12b.receipt || '') && b12bResent === 0, S({ b12b, b12bLabeled, b12bResent }));

  // B13 (Codex review 2026-12-14): Jira's progress check for a FINISHED task fails once (429). That task's items are not
  // recorded yet, so undo must wait for it - never freeze an item list without them. Once the check works, the undo covers
  // every item Jira really changed.
  s = await bulkScenario(modulePath, { n: 2500, bulk: 'running' });
  for (const t of Object.values(s.jira.log.tasks)) s.jira.finish(t);
  s.jira.cfg.queue429 = new Set([Object.keys(s.jira.log.tasks)[0]]);
  const b13a = await s.h.planUndoJob({ fromPlanId: s.plan.planId }, s.ctx);
  const b13Labeled = s.jira.issues.filter((i) => i.labels.has('x')).length;
  const b13b = await s.h.planUndoJob({ fromPlanId: s.plan.planId }, s.ctx);
  check('B13 a failed progress check on a finished task makes undo WAIT; once checked, the undo covers every labelled item',
    /still working/.test(b13a.ask || '') && !b13a.planId && b13b && new RegExp(`on ${b13Labeled} items`).test(b13b.plan || ''), S({ b13a, b13b, b13Labeled }));
  // B14: that undo ran to the end, then a task of the job turns out unresolved (a job planned before this fix): "undo that"
  // again must give a fresh undo plan (items already back are only counted), never "already undone".
  {
    let r = await s.h.runPlan({ planId: b13b.planId, whatWillHappen: b13b.card }, s.ctx);
    for (let i = 0; i < 20 && r && r.finished === false && !r.__threw; i++) r = await s.h.continuePlan({ planId: b13b.planId }, s.ctx);
    const k = 'plan:' + s.plan.planId.split('.')[0];
    const st = JSON.parse(globalThis.__kvsStore.get(k));
    if (st.tasks && st.tasks[0]) { st.tasks[0].status = 'UNKNOWN(429)'; globalThis.__kvsStore.set(k, JSON.stringify(st)); }
    const b14 = await s.h.planUndoJob({ fromPlanId: s.plan.planId }, s.ctx);
    check('B14 a finished undo whose job still has an unresolved Jira task is not "already undone": a fresh undo plan is made',
      r && r.finished === true && !!(st.tasks && st.tasks[0]) && !b14.cannotUndo && !!b14.planId, S({ r, b14, tasks: !!st.tasks }));
  }

  // B15 (live 2026-12-14, Jira task 158136): a bulk task changes 73% of its items, then ends FAILED with no item lists.
  // The job still finishes, and "undo that" puts back EVERY label - none of that task's items is missed.
  {
    const s15 = await bulkScenario(modulePath, { n: 2500, bulk: 'running' });
    s15.jira.cfg.bulkPartialNoList = true;
    for (const t of Object.values(s15.jira.log.tasks)) s15.jira.finish(t);
    s15.jira.cfg.bulk = 'ok';
    let f = await s15.h.jobStatus({ planId: s15.plan.planId });
    for (let i = 0; i < 30 && f && !f.finished; i++) f = await s15.h.bulkAddLabel({ planId: s15.plan.planId, dryRun: 'false' }, s15.ctx);
    const on = s15.jira.issues.filter((i) => i.labels.has('x')).length;
    const u = await s15.h.planUndoJob({ fromPlanId: s15.plan.planId }, s15.ctx);
    let r = u.planId ? await s15.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, s15.ctx) : null;
    for (let i = 0; i < 40 && r && r.finished === false && !r.__threw; i++) r = await s15.h.continuePlan({ planId: u.planId }, s15.ctx);
    const left = s15.jira.issues.filter((i) => i.labels.has('x')).length;
    check('B15 a bulk task that ends FAILED part-way with no item lists: the job finishes and undo puts back every label (0 left)',
      f && f.finished === true && on > 2000 && r && r.finished === true && left === 0, S({ f: f && f.finished, on, u: u.plan || u, r, left }));
  }

  // B4/B5: Jira will not take a bulk task -> fall back to chunked single edits (still as the user).
  for (const [code, why] of [['403', 'no-bulk-permission'], ['429', 'bulk-slots-busy']]) {
    s = await bulkScenario(modulePath, { n: 400, bulk: code });
    check(`B${code === '403' ? 4 : 5} bulk ${code} -> falls back to chunks (${why}), items get done, 0 app calls`,
      s.apply.engine === 'chunks' && s.apply.bulkFallbackReason === why && s.jira.log.puts.length > 0 && s.jira.log.appCalls === 0, JSON.stringify(s.apply).slice(0, 200));
  }

  // B6: 4500 items -> at most 4 tasks of at most 1000 (Jira's limits), never a 5th.
  s = await bulkScenario(modulePath, { n: 4500, bulk: 'running' });
  const sizes = s.jira.log.bulkPosts.map((b) => b.selectedIssueIdsOrKeys.length);
  check('B6 4500 items -> exactly 4 tasks, each <= 1000 ids', sizes.length === 4 && sizes.every((n) => n <= 1000) && sizes.reduce((a, b) => a + b, 0) === 4000, `sizes=${sizes.join(',')}`);

  // B7: 200 items (small) -> no bulk task at all, chunks only.
  s = await bulkScenario(modulePath, { n: 200, bulk: 'ok' });
  check('B7 small job (200) stays on chunks: 0 bulk tasks', s.apply.engine === 'chunks' && s.jira.log.bulkPosts.length === 0, JSON.stringify(s.apply).slice(0, 160));

  // L1/L2: Jira's search index LAGS behind edits (the live 2026-12-10 ITS finding: logs said 220 edited, real count 200).
  // CONTROL: known-good = 250 items, 3 refused -> exactly 247 labeled, each edited once. Known-bad = the 'no-lag-memory'
  // broken copy below (it forgets what it edited this call) must FAIL L1; the run prints whether it did.
  s = await bulkScenario(modulePath, { n: 250, bulk: 'ok', lag: true });
  const perKey = s.jira.log.puts.reduce((m, k) => (m[k] = (m[k] || 0) + 1, m), {});
  const twice = Object.entries(perKey).filter(([, n]) => n > 1).map(([k]) => k);
  const reallyLabeled = s.jira.issues.filter((i) => i.labels.has('x')).length;
  check('L1 lagging search: no item edited twice in one call', twice.length === 0, `edited twice: ${twice.slice(0, 5).join(',')} (${twice.length})`);
  check('L2 lagging search: "editedThisCall" and "confirmedEdits" equal the items really labeled (247)', s.apply.editedThisCall === reallyLabeled && s.apply.confirmedEdits === reallyLabeled && reallyLabeled === 247,
    `edited=${s.apply.editedThisCall} confirmed=${s.apply.confirmedEdits} real=${reallyLabeled}`);
  // L3 (the live 16:28Z bug): the call that edits the LAST items must report finished even though search lags.
  // CONTROL: known-good = 250 items, all editable ones done -> finished true. Known-bad = 'receipt-ignores-confirmed'
  // below (the receipt no longer counts Jira's own confirmations) must FAIL L3.
  check('L3 lagging search: the last call still reports finished (Jira confirmed every edit itself)', s.apply.finished === true && s.apply.stillNeeding === 3,
    `finished=${s.apply.finished} stillNeeding=${s.apply.stillNeeding} searchStillLists=${s.apply.searchStillLists} receipt=${s.apply.receipt}`);

  // K1-K3: WORKFLOW-LOCKED items (the live IT Support finding: 19 Closed Incidents made Jira reject a whole batch of 1000).
  // CONTROL: known-good = 700 items, 12 locked -> plan says 688 + "12 locked", ONE bulk task of 688 accepted with no
  // locked id in it. Known-bad = the 'no-lock-scan' broken copy below must FAIL K1 (its batch gets the 400).
  s = await bulkScenario(modulePath, { n: 700, locked: 12, bulk: 'running' });
  const lockedIds = new Set(s.jira.issues.filter((i) => i.locked).map((i) => i.id));
  const firstPost = s.jira.log.bulkPosts[0] || { selectedIssueIdsOrKeys: [] };
  check('K1 plan names the 12 locked items and leaves them out; Jira takes ONE bulk task of 688 with no locked item in it',
    /12 more items match/.test(s.plan.lockedByJiraWorkflow || '') && /688 work items/.test(s.plan.plan) && s.apply.engine === 'jira-bulk'
    && firstPost.selectedIssueIdsOrKeys.length === 688 && !firstPost.selectedIssueIdsOrKeys.some((id) => lockedIds.has(String(id))),
    JSON.stringify({ plan: s.plan.plan, locked: s.plan.lockedByJiraWorkflow, engine: s.apply.engine, posted: firstPost.selectedIssueIdsOrKeys.length }).slice(0, 300));
  s = await bulkScenario(modulePath, { n: 250, locked: 5, bulk: 'ok' });
  const k2Labeled = s.jira.issues.filter((i) => i.labels.has('x')).length;
  check('K2 small job with 5 locked: never even tries to edit a locked item; 242 labeled (250 - 5 locked - 3 refused); finished',
    (s.jira.log.lockedPuts || 0) === 0 && k2Labeled === 242 && s.apply.finished === true, `lockedPuts=${s.jira.log.lockedPuts || 0} labeled=${k2Labeled} finished=${s.apply.finished}`);
  // CONTROL: known-good = the real receipt names the 5 left-out items; known-bad = 'lock-line-dropped' (bulk controls) must FAIL K3.
  check('K3 receipt tells the user about the locked items', /5 matching items cannot be edited in their current workflow status/.test(s.apply.receipt || ''), s.apply.receipt);

  // D1/D2: Jira's tasks AND our own edits in the same call (the live finding: Jira's submit limit left 3,000 items idle).
  // CONTROL: known-good = 4500 items -> 4 tasks of 1000 from the top + our chunks take the other 500 from the bottom,
  // zero overlap. Known-bad = 'no-inflight-filter-chunks' below (chunks ignore what Jira holds) must FAIL D1.
  s = await bulkScenario(modulePath, { n: 4500, bulk: 'running' });
  const held = new Set(Object.values(s.jira.log.tasks).flatMap((t) => t.ids.map(String)));
  const touched = s.jira.log.puts.map((k) => s.jira.issues.find((i) => i.key === k).id);
  const overlap = touched.filter((id) => held.has(id));
  check('D1 while Jira holds 4000 items, our own edits take ONLY the other items (no item handled twice)',
    held.size === 4000 && touched.length > 0 && overlap.length === 0 && s.apply.engine === 'jira-bulk+chunks', `held=${held.size} edited=${touched.length} overlap=${overlap.length} engine=${s.apply.engine}`);
  const again2 = await s.h.bulkAddLabel({ planId: s.plan.planId, dryRun: 'false' }, s.ctx);
  const allTaskIds = Object.values(s.jira.log.tasks).flatMap((t) => t.ids.map(String));
  check('D2 a "continue" while tasks run never hands Jira an item twice', allTaskIds.length === new Set(allTaskIds).size, `taskIds=${allTaskIds.length} unique=${new Set(allTaskIds).size} engine=${again2.engine}`);

  // D3: the LIVE shape (16:04Z): Jira takes 2 tasks then says 429; edits take real time (400 ms each here).
  // A later "continue" with free slots must hand Jira ONLY items it is not already holding.
  // CONTROL: known-good = after the continue, 4 tasks whose 4000 ids are all different. Known-bad =
  // 'no-inflight-dedupe-bulk' below (re-hands Jira the items it already holds) must FAIL D3.
  s = await bulkScenario(modulePath, { n: 4500, bulk: 'running', bulkCap: 2, putDelay: 400 });
  const firstTasks = Object.keys(s.jira.log.tasks).length;
  s.jira.cfg.bulkCap = 99; // the limit clears
  await s.h.bulkAddLabel({ planId: s.plan.planId, dryRun: 'false' }, s.ctx);
  const ids3 = Object.values(s.jira.log.tasks).flatMap((t) => t.ids.map(String));
  check('D3 after a 429, the next "continue" fills the free slots with NEW items only', firstTasks === 2 && Object.keys(s.jira.log.tasks).length > 2 && ids3.length === new Set(ids3).size,
    `firstTasks=${firstTasks} nowTasks=${Object.keys(s.jira.log.tasks).length} ids=${ids3.length} unique=${new Set(ids3).size}`);

  // B8 (v31k7, the live 20,000-item run 2026-12-13): Jira charges an app per item a search RETURNS (one hourly allowance
  // per app). A big job's step must not pull back every remaining id just to count: 4500 items, first step. Measured in
  // this fake: the fixed step returned 10,904 ids in all; with the old full count at the start of a step 15,103; with exact counts in the receipt 28,911 (4000 handed to Jira's bulk tasks + small counts); a full
  // exact count adds 4500 more per count. The receipt says it is Jira's count and is not "finished".
  // CONTROLS: 'progress-exact-always' and 'remaining-full-count' must each FAIL B8.
  {
    globalThis.__kvsStore = new Map();
    const j8 = makeJira({ n: 4500, bulk: 'running' });
    globalThis.__jira = j8;
    const m8 = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
    const ctx8 = { principal: { accountId: 'user-1' } };
    const p8 = await m8.bulkAddLabel({ jql: 'project = FAC', label: 'x', dryRun: 'true' }, ctx8);
    const B8_IDS_MAX = 13000; // between the fixed 10,904 and the nearest broken copy (15,103)
    const real8 = j8.request; let ids8 = 0, full8 = 0;
    j8.request = async (p, o, m) => {
      // v31k8 (Codex round 16 #5): timing-proof measure - a full exact count asks Jira for 5000-id pages; the fixed code
      // never does during a big step. Counted per request, so slow bulk tasks cannot hide it.
      if (p.startsWith('/rest/api/3/search/jql') && o && o.method === 'POST' && Number(JSON.parse(o.body).maxResults) >= 5000) full8++;
      const r = await real8(p, o, m);
      if (p.startsWith('/rest/api/3/search/jql') && r.ok) { const b = await r.json(); ids8 += (b.issues || []).length; return { ok: true, status: r.status, json: async () => b, text: async () => JSON.stringify(b) }; }
      return r;
    };
    let r8 = {};
    try { r8 = await m8.bulkAddLabel({ planId: p8.planId, dryRun: 'false' }, ctx8); } catch (err) { r8 = { __threw: String(err && err.message || err) }; }
    j8.request = real8;
    console.log('B8 measured ids returned by searches in one big step:', ids8, 'full-page searches:', full8);
    check('B8 big job: no full 5000-id count page in the step, fewer ids than full exact counts would; receipt says it is Jira\'s count; not finished',
      full8 === 0 && ids8 <= B8_IDS_MAX && /^Jira's count just now: about /.test(r8.receipt || '') && r8.finished === false && r8.countKind === 'jira-count',
      `full=${full8} ids=${ids8} receipt=${String(r8.receipt || r8.__threw || '').slice(0, 200)} finished=${r8.finished} kind=${r8.countKind}`);
  }

  // B10 (v31k9, Codex round 17 P1): the receipt's two counts disagree because one item starts needing the change
  // between them (first count 0, second count 1). The job must NOT be reported finished. Simulated by letting the
  // second count (the one that leaves this step's confirmed items out) see one extra item.
  // CONTROL: 'left-from-clamp' must FAIL B10.
  {
    globalThis.__kvsStore = new Map();
    const j10 = makeJira({ n: 250, bulk: '403' });
    globalThis.__jira = j10;
    const m10 = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
    const ctx10 = { principal: { accountId: 'user-1' } };
    const p10 = await m10.bulkAddLabel({ jql: 'project = FAC', label: 'x', dryRun: 'true' }, ctx10);
    const real10 = j10.request; let injected10 = 0;
    j10.request = async (p, o, m) => {
      const r = await real10(p, o, m);
      if (p.startsWith('/rest/api/3/search/jql') && r.ok && o && o.method === 'POST') {
        const q = JSON.parse(o.body);
        if (JSON.stringify(q.fields) === '["id"]' && /issue not in \(/.test(q.jql) && /labels != "x"/.test(q.jql) && !/ORDER BY/.test(q.jql)) {
          const b = await r.json(); b.issues = [...(b.issues || []), { id: '990001' }]; injected10++;
          return { ok: true, status: r.status, json: async () => b, text: async () => JSON.stringify(b) };
        }
      }
      return r;
    };
    let r10 = {};
    try { r10 = await m10.bulkAddLabel({ planId: p10.planId, dryRun: 'false' }, ctx10); } catch (err) { r10 = { __threw: String(err && err.message || err) }; }
    j10.request = real10;
    check('B10 an item that starts needing the change between the two counts keeps the job unfinished',
      injected10 > 0 && r10.finished === false && r10.stillNeeding === 4, // 3 Jira refuses (fake default) + the 1 that started needing it
      `injected=${injected10} finished=${r10.finished} stillNeeding=${r10.stillNeeding} receipt=${String(r10.receipt || r10.__threw || '').slice(0, 200)}`);
  }
  // B11 (v31k10, Codex round 18): the first receipt count sees 10 extra items (others changing at that moment) that the
  // second count does not. None of this step's confirmed items is still listed, so the receipt must NOT say that any
  // were "confirmed by Jira item by item" while search lags. CONTROL: 'lag-from-difference' must FAIL B11.
  {
    globalThis.__kvsStore = new Map();
    const j11 = makeJira({ n: 250, bulk: '403' });
    globalThis.__jira = j11;
    const m11 = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
    const ctx11 = { principal: { accountId: 'user-1' } };
    const p11 = await m11.bulkAddLabel({ jql: 'project = FAC', label: 'x', dryRun: 'true' }, ctx11);
    const real11 = j11.request; let injected11 = 0;
    j11.request = async (p, o, m) => {
      const r = await real11(p, o, m);
      if (p.startsWith('/rest/api/3/search/jql') && r.ok && o && o.method === 'POST') {
        const q = JSON.parse(o.body);
        if (JSON.stringify(q.fields) === '["id"]' && /labels != "x"/.test(q.jql) && !/issue (not )?in \(/.test(q.jql) && !/ORDER BY/.test(q.jql) && j11.log.puts.length > 0) {
          const b = await r.json(); b.issues = [...(b.issues || []), ...Array.from({ length: 10 }, (_, k) => ({ id: String(991000 + k) }))]; injected11++;
          return { ok: true, status: r.status, json: async () => b, text: async () => JSON.stringify(b) };
        }
      }
      return r;
    };
    let r11 = {};
    try { r11 = await m11.bulkAddLabel({ planId: p11.planId, dryRun: 'false' }, ctx11); } catch (err) { r11 = { __threw: String(err && err.message || err) }; }
    j11.request = real11;
    check('B11 counts that differ for other reasons never become "confirmed by Jira item by item" claims',
      injected11 > 0 && !/confirmed by Jira item by item/.test(r11.receipt || '') && r11.searchLagging === false,
      `injected=${injected11} lagging=${r11.searchLagging} receipt=${String(r11.receipt || r11.__threw || '').slice(0, 260)}`);
  }
  // (B9 removed v31k8: in this fake the search index catches up before a continue, so the test could not fail -
  // its control is caught by L3 instead; Codex round 17 re-checks the duplicate-write fix with its own repro.)
  return results;
}

// ---------- the 2026-12-10 cross-family attack (codex read heavy.js and built counterexamples) ----------
// Each test reproduces one finding; each has a control that puts the bug back and must go red.
async function runAttackSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });

  // R1: "Finished" must never be said while an item the user CAN edit still needs the change.
  // Shape from the attack: the job ends with 27 done + 3 refused. Later, someone else fixes the 3 refused items by hand,
  // and one editable item (FAC-1) loses the label again. Old math: (1 still needing) - (3 refused) <= 0 -> "finished".
  // CONTROL: known-good = finished false, editableStillNeeding 1. Known-bad = 'finished-subtracts-refused' below must FAIL R1.
  let s = await bulkScenario(modulePath, { n: 30, bulk: 'ok' });
  for (const k of ['FAC-4', 'FAC-17', 'FAC-29']) { const it = s.jira.issues.find((i) => i.key === k); it.labels.add('x'); it.indexed = new Set(it.labels); }
  const f1 = s.jira.issues.find((i) => i.key === 'FAC-1'); f1.labels.delete('x'); f1.indexed = new Set(f1.labels);
  const st = await s.h.jobStatus({ planId: s.plan.planId });
  check('R1 refused items fixed elsewhere + one editable item still lacking it -> NOT finished', st.finished === false && st.editableStillNeeding === 1 && !/^Finished/.test(st.next || ''),
    `finished=${st.finished} editableStillNeeding=${st.editableStillNeeding} stillNeeding=${st.stillNeeding} refused=${st.refusedByJira} next=${st.next}`);

  // R2: a busy Jira (429) during the lock check must NOT be reported as "locked by the workflow for everyone".
  // CONTROL: known-good = plan of 30, no locked claim. Known-bad = 'error-means-locked' below must FAIL R2.
  s = await bulkScenario(modulePath, { n: 30, bulk: 'ok', editmeta429: true });
  check('R2 lock check answered 429 -> items are not called locked; plan still covers all 30',
    /30 work items/.test(s.plan.plan || '') && !s.plan.lockedByJiraWorkflow, JSON.stringify({ plan: s.plan.plan, locked: s.plan.lockedByJiraWorkflow }).slice(0, 240));

  // R3: two different people with the same display name must stay two groups in "totals by person".
  // CONTROL: known-good = 2 groups for the two Alexes. Known-bad = 'group-by-display-name' below must FAIL R3.
  globalThis.__kvsStore = new Map();
  globalThis.__jira = makeJira({ n: 30, people: (i) => (i < 10 ? { accountId: 'a1', displayName: 'Alex' } : i < 20 ? { accountId: 'a2', displayName: 'Alex' } : { accountId: 'b1', displayName: 'Bo' }) });
  let mod = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  let ag = await mod.aggregateField({ jql: 'project = FAC', operation: 'count', groupBy: 'assignee' }).catch((e) => ({ __threw: String(e && e.message || e) })); // a crash in the code is a failed test, not a harness error
  const alexes = (ag.results || []).filter((g) => /^Alex/.test(g.group));
  check('R3 two people both named "Alex" stay two groups of 10', alexes.length === 2 && alexes.every((g) => g.workItems === 10), String(JSON.stringify(ag.results || ag)).slice(0, 240));

  // R4: when there are more groups than we show, the answer must say so (the attack: 51 people -> 50 shown, no warning).
  // CONTROL: known-good = totalGroups 51, groupsShown 50. Known-bad = 'silent-group-cut' below must FAIL R4.
  globalThis.__jira = makeJira({ n: 51, people: (i) => ({ accountId: `p${i}`, displayName: `Person ${i}` }) });
  mod = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  ag = await mod.aggregateField({ jql: 'project = FAC', operation: 'count', groupBy: 'assignee' }).catch((e) => ({ __threw: String(e && e.message || e) })); // a crash in the code is a failed test, not a harness error
  check('R4 51 groups -> answer says 51 groups, 50 shown', ag.totalGroups === 51 && ag.groupsShown === 50 && (ag.results || []).length === 50,
    `totalGroups=${ag.totalGroups} groupsShown=${ag.groupsShown} results=${(ag.results || []).length}`);
  return results;
}

// ---------- v7: change any field, move status, comment, remove items (PLAN v2, 2026-12-10) ----------
async function v7Env(modulePath, jiraOpts) {
  globalThis.__kvsStore = new Map();
  const jira = makeJira(jiraOpts);
  globalThis.__jira = jira;
  const mod = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  const h = Object.fromEntries(Object.entries(mod).map(([k, fn]) => [k, typeof fn !== 'function' ? fn : async (...a) => {
    try { return await fn(...a); } catch (e) { return { __threw: String(e && e.message || e) }; }
  }]));
  return { jira, h, ctx: { principal: { accountId: 'user-1' } } };
}
const S = (x) => String(JSON.stringify(x)).slice(0, 260);

async function runV7Suite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });

  // V1 priority, small job (chunks): 27 set to Low, the 3 Jira refuses are reported, finished.
  let e = await v7Env(modulePath, { n: 30, bulk: 'ok' });
  let plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'low' }, e.ctx);
  let r = await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const low = e.jira.issues.filter((i) => i.priority === 'Low').length;
  check('V1 priority -> Low on 30: 27 changed, 3 refused, finished, receipt says it', /Set priority to "Low" on 30 work items/.test(plan.plan || '') && low === 27 && r.finished === true && r.refusedByJira === 3 && /has priority "Low"|27 of 30/.test(r.receipt || ''),
    `plan=${S(plan.plan)} low=${low} r=${S(r)}`);

  // V2 priority, big job: ONE Jira bulk task with the live-tested shape, no emails; then 697 Low.
  e = await v7Env(modulePath, { n: 700, bulk: 'running' });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  r = await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const post = e.jira.log.bulkPosts[0] || {};
  for (const t of Object.values(e.jira.log.tasks)) e.jira.finish(t);
  const st = await e.h.jobStatus({ planId: plan.planId });
  const low2 = e.jira.issues.filter((i) => i.priority === 'Low').length;
  check('V2 700 items: one Jira bulk task {selectedActions:[priority], priorityId 4}, no emails; status after: 697 Low, finished',
    r.engine === 'jira-bulk' && JSON.stringify(post.selectedActions) === '["priority"]' && post.editedFieldsInput && post.editedFieldsInput.priority.priorityId === '4' && post.sendBulkNotification === false && low2 === 697 && st.finished === true,
    `engine=${r.engine} post=${S(post.editedFieldsInput)} low=${low2} st=${S(st)}`);

  // V3 assign by name: ambiguous -> ask; exact -> plan; the person is NOT stored; tampered planId -> blocked; apply works.
  const directory = [{ accountId: 'acc-dana-s', displayName: 'Dana Smith' }, { accountId: 'acc-dana-j', displayName: 'Dana Jones' }];
  e = await v7Env(modulePath, { n: 30, bulk: 'ok', directory });
  const amb = await e.h.bulkEditField({ jql: 'project = FAC', field: 'assignee', value: 'Dana' }, e.ctx);
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'assignee', value: 'Dana Smith' }, e.ctx);
  const stored = [...globalThis.__kvsStore.values()].join('\n');
  const tampered = plan.planId ? plan.planId.split('.')[0] + '.' + Buffer.from(JSON.stringify({ a: 'acc-dana-j', n: 'Dana Jones' })).toString('base64url') : 'x';
  const tr = await e.h.bulkEditField({ planId: tampered, dryRun: 'false' }, e.ctx);
  const putsAfterTamper = e.jira.log.puts.length;
  r = await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const dana = e.jira.issues.filter((i) => i.assignee && i.assignee.accountId === 'acc-dana-s').length;
  check('V3 "Dana" is ambiguous -> asks; "Dana Smith" -> plan; tampered planId blocked with 0 writes; apply -> 27 assigned',
    amb && amb.ask && /Dana Smith/.test(amb.ask) && /Dana Jones/.test(amb.ask) && tr && tr.blocked && putsAfterTamper === 0 && dana === 27 && r.finished === true,
    `amb=${S(amb)} tamper=${S(tr)} puts=${putsAfterTamper} dana=${dana} r=${S(r)}`);
  // P2 (the sharing form says the app stores no personal data): the person's account id is NOT in storage.
  // CONTROL: known-good = 'acc-dana-s' absent from every stored value. Known-bad = 'person-stored' below must FAIL P2.
  check('P2 an assign plan stores no account id of the person (only a fingerprint)', plan.planId && plan.planId.includes('.') && !stored.includes('acc-dana-s'),
    `planId has token=${!!(plan.planId && plan.planId.includes('.'))} storedHasId=${stored.includes('acc-dana-s')}`);

  // V4 move to Done: 2 have no path, 2 need an extra field, 3 refused -> 23 moved (resolution set), finished, reasons named.
  e = await v7Env(modulePath, { n: 30, noPath: new Set(['FAC-1', 'FAC-2']), needsField: new Set(['FAC-5', 'FAC-6']) });
  plan = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'Done' }, e.ctx);
  r = await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const doneN = e.jira.issues.filter((i) => i.status === 'Done').length;
  const resolved = e.jira.issues.filter((i) => i.status === 'Done' && i.resolution === '1').length;
  check('V4 move to Done: 23 moved with resolution Done; no-path (2), needs-fields (2), not-allowed (3) refused and named; finished',
    doneN === 23 && resolved === 23 && r.refusedByJira === 7 && /no step/.test(r.receipt || '') && /extra fields/.test(r.receipt || '') && r.finished === true,
    `done=${doneN} resolved=${resolved} r=${S(r)}`);
  const bad = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'Shipped' }, e.ctx);
  check('V4b unknown status -> asks, no plan', bad && bad.ask && !bad.planId, S(bad));

  // V5 comment: the list is FROZEN at plan time - items created after the plan get no comment; a re-run adds none.
  e = await v7Env(modulePath, { n: 30 });
  plan = await e.h.bulkComment({ jql: 'project = FAC', text: 'Moved to the new board' }, e.ctx);
  for (let k = 0; k < 5; k++) e.jira.issues.push({ id: String(20000 + k), key: `FAC-${100 + k}`, labels: new Set(), indexed: new Set(), type: 'Task', status: 'Open', priority: 'Critical', duedate: null, comments: [], gone: false });
  r = await e.h.bulkComment({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const again = await e.h.bulkComment({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const commented = e.jira.issues.filter((i) => i.comments.length).length;
  const late = e.jira.issues.filter((i) => Number(i.id) >= 20000 && i.comments.length).length;
  const twice = e.jira.issues.filter((i) => i.comments.length > 1).length;
  check('V5 comment on 30 (frozen): 27 commented, 3 refused, the 5 newer items untouched, re-run adds nothing',
    commented === 27 && late === 0 && twice === 0 && r.finished === true && r.refusedByJira === 3 && again.alreadyDone === true,
    `commented=${commented} late=${late} twice=${twice} r=${S(r)} again=${S(again)}`);

  // V6 remove items: needs the typed words; without them nothing goes; with them 26 go (3 refused, 1 has sub-tasks);
  // the receipt is RE-CHECKED in Jira; an item that appeared after the plan is never touched.
  e = await v7Env(modulePath, { n: 30, withSubtasks: new Set(['FAC-8']) });
  plan = await e.h.bulkDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
  const noWords = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const wrong = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false', confirm: 'yes' }, e.ctx);
  const goneBefore = e.jira.issues.filter((i) => i.gone).length;
  e.jira.issues.push({ id: '20009', key: 'FAC-109', labels: new Set(), indexed: new Set(), type: 'Task', status: 'Open', priority: 'Critical', duedate: null, comments: [], gone: false });
  r = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false', confirm: (((plan.confirmRequired || '').match(/"(DELETE [^"]+)"/) || [])[1] || '').toLowerCase() }, e.ctx);
  const goneN = e.jira.issues.filter((i) => i.gone).length;
  const lateGone = e.jira.issues.find((i) => i.key === 'FAC-109').gone;
  check('V6 removal: plan demands "DELETE 30"; no words / wrong words -> 0 removed; typed words -> 26 removed, 4 refused (sub-tasks named), newer item kept',
    /DELETE 30 [0-9A-F]{4}/.test(plan.confirmRequired || '') && noWords.blocked && wrong.blocked && goneBefore === 0 && goneN === 26 && !lateGone && r.deleted === 26 && r.refusedByJira === 4 && /sub-tasks/.test(r.receipt || '') && r.finished === true,
    `plan=${S(plan)} goneBefore=${goneBefore} gone=${goneN} late=${lateGone} r=${S(r)}`);

  // V7 big removal through Jira's bulk engine: the task reports processed 0 (as live), the receipt still re-reads Jira.
  e = await v7Env(modulePath, { n: 700, bulk: 'ok' });
  plan = await e.h.bulkDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
  r = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false', confirm: ((plan.confirmRequired || '').match(/"(DELETE [^"]+)"/) || [])[1] || '' }, e.ctx);
  const st7 = await e.h.jobStatus({ planId: plan.planId });
  const gone7 = e.jira.issues.filter((i) => i.gone).length;
  check('V7 700 removed via Jira bulk tasks (which report processed 0): receipt re-reads Jira -> 697 removed, 3 refused, finished',
    (e.jira.log.bulkRemovals || []).length >= 1 && gone7 === 697 && st7.deleted === 697 && st7.refusedByJira === 3 && st7.finished === true,
    `bulk=${(e.jira.log.bulkRemovals || []).length} gone=${gone7} st=${S(st7)}`);
  // V7b Jira's bulk task says COMPLETE but silently left 2 items: only the re-read of Jira catches it -> NOT finished.
  // CONTROL: known-bad = 'receipt-trusts-not-reread' (stillThere = 0) must FAIL V7b.
  e = await v7Env(modulePath, { n: 700, bulk: 'ok', bulkSkip: new Set(['FAC-100', 'FAC-200']) });
  plan = await e.h.bulkDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
  await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false', confirm: ((plan.confirmRequired || '').match(/"(DELETE [^"]+)"/) || [])[1] }, e.ctx);
  const st7b = await e.h.jobStatus({ planId: plan.planId });
  check('V7b bulk task silently skipped 2: receipt shows 2 still exist, not finished', st7b.stillExist === 2 && st7b.finished === false, S(st7b));
  return results;
}

// ---------- v7.1: the hostile review's reproduced findings, one test each (2026-12-10) ----------
async function runZSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const commentsOn = (e, k) => e.jira.issues.find((i) => i.key === k).comments.length;

  // Z1 a 429 on one comment: NOT finished until it is retried; then exactly one comment.
  let e = await v7Env(modulePath, { n: 30, fail: { 'FAC-2': ['429'] } });
  let plan = await e.h.bulkComment({ jql: 'project = FAC', text: 'hello' }, e.ctx);
  let r1 = await e.h.bulkComment({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  let r2 = await e.h.bulkComment({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  check('Z1 comment 429: first receipt not finished (1 to retry); continue -> FAC-2 has exactly 1, finished',
    r1.finished === false && r1.retryPending === 1 && commentsOn(e, 'FAC-2') === 1 && r2.finished === true, `r1=${S(r1)} r2=${S(r2)} fac2=${commentsOn(e, 'FAC-2')}`);

  // Z2 the comment landed but the answer was lost: continue LOOKS, finds it, never posts twice.
  e = await v7Env(modulePath, { n: 30, fail: { 'FAC-2': ['lost'] } });
  plan = await e.h.bulkComment({ jql: 'project = FAC', text: 'hello' }, e.ctx);
  r1 = await e.h.bulkComment({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  r2 = await e.h.bulkComment({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const twice = e.jira.issues.filter((i) => i.comments.length > 1).length;
  check('Z2 answer lost after the comment saved: unconfirmed first, then found on the item; 0 doubles, 27 done, finished',
    r1.unconfirmed === 1 && twice === 0 && r2.commented === 27 && r2.finished === true, `r1=${S(r1)} r2=${S(r2)} twice=${twice}`);

  // Z3 a delete that hits a 500 twice: retried, and "finished" only when it is really gone; someone else deleting a
  // refused item never flips finished while an editable item still exists.
  e = await v7Env(modulePath, { n: 30, fail: { 'FAC-2': ['500', '500'] } });
  plan = await e.h.bulkDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
  const words = ((plan.confirmRequired || '').match(/"(DELETE [^"]+)"/) || [])[1] || '';
  r1 = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false', confirm: words }, e.ctx);
  e.jira.issues.find((i) => i.key === 'FAC-4').gone = true; // a refused item removed by someone else
  const st = await e.h.jobStatus({ planId: plan.planId });
  r2 = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false', confirm: words }, e.ctx);
  const r3 = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false', confirm: words }, e.ctx);
  const fac2 = e.jira.issues.find((i) => i.key === 'FAC-2').gone;
  check('Z3 delete 500 x2: not finished (status too, even after a refused item vanished) until FAC-2 is really gone',
    r1.finished === false && st.finished === false && fac2 === true && r3.finished === true, `r1=${S(r1)} st=${S(st)} r2=${S(r2)} r3=${S(r3)}`);

  // Z4 words typed for plan A never unlock plan B of the same size.
  e = await v7Env(modulePath, { n: 30 });
  const pA = await e.h.bulkDelete({ jql: 'key in (FAC-10, FAC-11, FAC-12)', permanent: 'true' }, e.ctx);
  const pB = await e.h.bulkDelete({ jql: 'key in (FAC-20, FAC-21, FAC-22)', permanent: 'true' }, e.ctx);
  const wA = ((pA.confirmRequired || '').match(/"(DELETE [^"]+)"/) || [])[1] || '';
  const rB = await e.h.bulkDelete({ planId: pB.planId, dryRun: 'false', confirm: wA }, e.ctx);
  const goneB = e.jira.issues.filter((i) => ['FAC-20', 'FAC-21', 'FAC-22'].includes(i.key) && i.gone).length;
  check('Z4 plan A words on plan B -> blocked, 0 of B deleted', rB.blocked && goneB === 0, `wA=${wA} rB=${S(rB)} goneB=${goneB}`);

  // Z5 move to Done where no resolution is called "Done": refused and named, never "Duplicate".
  e = await v7Env(modulePath, { n: 30 });
  e.jira.cfg.resolutions = [{ id: '3', name: 'Duplicate' }, { id: '4', name: 'Fixed' }];
  plan = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'Done' }, e.ctx);
  r1 = await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const dup = e.jira.issues.filter((i) => i.resolution === '3').length;
  check('Z5 no "Done" resolution -> 0 moved with Duplicate, refusals name the extra field', dup === 0 && /extra fields/.test(r1.receipt || ''), `dup=${dup} r1=${S(r1)}`);

  // Z6 more than 500 refusals: each counted once, the job stops honestly (no endless retry).
  e = await v7Env(modulePath, { n: 600, noPath: new Set(Array.from({ length: 520 }, (_, i) => `FAC-${i + 1}`)) });
  plan = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'Done' }, e.ctx);
  for (let k = 0; k < 4; k++) r1 = await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const why = Number(((r1.receipt || '').match(/(\d+) their workflow has no step/) || [])[1] || 0);
  check('Z6 520 refusals: reasons never exceed refusals (<= 500), receipt says it stopped, not finished',
    why <= 500 && /stopped instead of retrying/.test(r1.receipt || '') && r1.finished === false, `why=${why} r1=${S(r1)}`);

  // Z7 a label with a quote is quoted safely; unbalanced JQL is rejected before any plan.
  e = await v7Env(modulePath, { n: 30 });
  const pq = await e.h.bulkAddLabel({ jql: 'project = FAC', label: 'a"OR"labels"!="zzz' }, e.ctx);
  const bad = await e.h.bulkEditField({ jql: 'project = FAC) OR (project = OPS', field: 'priority', value: 'Low' }, e.ctx);
  const badDel = await e.h.bulkDelete({ jql: 'project = FAC) OR (project = OPS', permanent: 'true' }, e.ctx);
  check('Z7 quote in a label stays inside the quotes; unbalanced JQL rejected for edits and deletes (no plan)',
    pq && pq.planId && /unbalanced/.test(String(bad)) && /unbalanced/.test(String(badDel)), `pq=${S(pq)} bad=${S(bad)} badDel=${S(badDel)}`);

  // Z8 the receipt says "deleted or no longer visible to you" (Jira answers 404 for both).
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
  r1 = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false', confirm: ((plan.confirmRequired || '').match(/"(DELETE [^"]+)"/) || [])[1] }, e.ctx);
  check('Z8 delete receipt wording covers "no longer visible"', /no longer visible to you/.test(r1.receipt || ''), S(r1));

  // Z9 the stored fingerprint cannot be rebuilt from storage alone (no salt in storage).
  e = await v7Env(modulePath, { n: 5, directory: [{ accountId: 'acc-dana-s', displayName: 'Dana Smith' }] });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'assignee', value: 'Dana Smith' }, e.ctx);
  const crypto = await import('node:crypto');
  const rand = String(plan.planId).split('.')[0];
  const storedTxt = [...globalThis.__kvsStore.values()].join('\n');
  const naive = crypto.createHash('sha256').update(`${rand}:acc-dana-s`).digest('hex').slice(0, 32);
  const tok = JSON.parse(Buffer.from(String(plan.planId).split('.')[1] || '', 'base64url').toString() || '{}');
  check('Z9 fingerprint not rebuildable from storage (salt only in the planId)', plan.planId && !storedTxt.includes(naive) && tok.s && !storedTxt.includes(tok.s), `naiveInStore=${storedTxt.includes(naive)} saltInStore=${tok.s && storedTxt.includes(tok.s)}`);
  return results;
}

// ---------- v7.2: "delete" archives by default; "undo" restores the SAME items (2026-12-11) ----------
async function runArchiveSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });

  // A1 remove 30 without typed words: 27 archived (3 Jira refuses), hidden from search, receipt says undo is possible.
  let e = await v7Env(modulePath, { n: 30 });
  let plan = await e.h.bulkDelete({ jql: 'project = FAC' }, e.ctx);
  let r = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const archived = e.jira.issues.filter((i) => i.archived).length;
  const gone = e.jira.issues.filter((i) => i.gone).length;
  check('A1 plain "delete" archives: no typed words needed, 27 archived + 0 erased, 3 refused, receipt offers undo, finished',
    /Nothing is erased/.test(plan.plan || '') && !plan.confirmRequired && archived === 27 && gone === 0 && r.archived === 27 && r.refusedByJira === 3 && /undo/.test(r.receipt || '') && r.finished === true,
    `plan=${S(plan)} archived=${archived} gone=${gone} r=${S(r)}`);
  const removalId = plan.planId;

  // A2 undo: restore that job -> the same 27 items are back (same ids/keys), verified by search, finished.
  const rp = await e.h.bulkRestore({ fromPlanId: removalId }, e.ctx);
  const rr = await e.h.bulkRestore({ planId: rp.planId, dryRun: 'false' }, e.ctx);
  const stillArchived = e.jira.issues.filter((i) => i.archived).length;
  check('A2 undo -> restore plan of 27; after it 0 archived, receipt says 27 back, finished',
    /Bring back 27/.test(rp.plan || '') && stillArchived === 0 && rr.restored === 27 && rr.finished === true, `rp=${S(rp)} rr=${S(rr)} archived=${stillArchived}`);

  // A2b Jira's unarchive silently skips FAC-5: the receipt re-checks Jira -> 26 back, NOT finished.
  // CONTROL: known-bad = 'restore-not-verified' (drops the visible-count check) must FAIL A2b.
  e = await v7Env(modulePath, { n: 30, unarchiveSkip: new Set(['FAC-5']) });
  plan = await e.h.bulkDelete({ jql: 'project = FAC' }, e.ctx);
  await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const rp2 = await e.h.bulkRestore({ fromPlanId: plan.planId }, e.ctx);
  const rr2 = await e.h.bulkRestore({ planId: rp2.planId, dryRun: 'false' }, e.ctx);
  check('A2b unarchive silently skipped 1: receipt says 26 back, not finished', rr2.restored === 26 && rr2.finished === false, S(rr2));

  // A3 a site that cannot archive (403): nothing removed, honest receipt that says why, stops for good (v29: it no longer
  // suggests a permanent delete). CONTROL: known-bad = 'unsupported-site-silent' (archive controls) must FAIL A3.
  e = await v7Env(modulePath, { n: 30, noArchive: true });
  plan = await e.h.bulkDelete({ jql: 'project = FAC' }, e.ctx);
  r = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const touched = e.jira.issues.filter((i) => i.archived || i.gone).length;
  check('A3 no archiving on this site: 0 removed, receipt says why, stopped for good, no permanent-delete offer, not finished',
    touched === 0 && /cannot archive/.test(r.receipt || '') && /nothing more will be tried/.test(r.receipt || '') && !/permanent/i.test(r.receipt || '') && r.stopped === true && r.finished === false, `touched=${touched} r=${S(r)}`);

  // A4 a sub-task is refused and named (Jira archives sub-tasks with their parent).
  e = await v7Env(modulePath, { n: 10, subtaskKeys: new Set(['FAC-7']) });
  plan = await e.h.bulkDelete({ jql: 'project = FAC' }, e.ctx);
  r = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  check('A4 sub-task refused and named in the receipt', /sub-tasks/.test(r.receipt || '') && !e.jira.issues.find((i) => i.key === 'FAC-7').archived, S(r));

  // A5 the permanent path still demands the typed words (and its plan says it cannot be undone).
  e = await v7Env(modulePath, { n: 10 });
  plan = await e.h.bulkDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
  r = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  check('A5 permanent delete: plan says cannot be undone + typed words; without them blocked, 0 erased',
    /cannot be undone/.test(plan.plan || '') && /DELETE 10 [0-9A-F]{4}/.test(plan.confirmRequired || '') && r.blocked && e.jira.issues.every((i) => !i.gone), `plan=${S(plan)} r=${S(r)}`);
  return results;
}

// ---------- v7.3: undo ANY job from Jira's own history (2026-12-11) ----------
async function runUndoSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const undo = async (e, jobId) => { const up = await e.h.undoJobAction({ fromPlanId: jobId }); const ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); return { up, ur }; };

  // U1 priority job on 30, then undo -> the 27 changed go back to Critical; verified by re-reading each item.
  let e = await v7Env(modulePath, { n: 30 });
  let plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  let { up, ur } = await undo(e, plan.planId);
  const crit = e.jira.issues.filter((i) => i.priority === 'Critical').length;
  check('U1 undo priority job: plan of 27, all 30 Critical again, receipt "27 of 27", finished', /27 items/.test(up.plan || '') && crit === 30 && ur.undone === 27 && ur.finished === true, `up=${S(up)} ur=${S(ur)} crit=${crit}`);

  // U2 someone ELSE changed FAC-5 after the job: undo leaves FAC-5 alone and names it.
  e = await v7Env(modulePath, { n: 30 });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  e.jira.cfg.actor = 'someone-else';
  await e.jira.request('/rest/api/3/issue/FAC-5', { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '2' } } }) });
  e.jira.cfg.actor = undefined;
  ({ up, ur } = await undo(e, plan.planId));
  const fac5 = e.jira.issues.find((i) => i.key === 'FAC-5').priority;
  check('U2 a later edit by someone else is NOT overwritten: FAC-5 stays High, named in the receipt', fac5 === 'High' && ur.changedLater === 1 && /FAC-5/.test(ur.receipt || '') && ur.undone === 26, `fac5=${fac5} ur=${S(ur)}`);

  // U2b the SAME user changed FAC-5 by hand after the job: still left alone (the job's entry is matched by its value).
  e = await v7Env(modulePath, { n: 30 });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  await e.jira.request('/rest/api/3/issue/FAC-5', { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '2' } } }) });
  ({ up, ur } = await undo(e, plan.planId));
  const fac5b = e.jira.issues.find((i) => i.key === 'FAC-5').priority;
  check('U2b your own later hand edit is not overwritten either: FAC-5 stays High', fac5b === 'High' && ur.changedLater === 1, `fac5=${fac5b} ur=${S(ur)}`);

  // U2c two jobs back to back on the same items (Low, then High): undoing the SECOND puts them back to Low, not "changed later".
  e = await v7Env(modulePath, { n: 30 });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const plan2 = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'High' }, e.ctx);
  await e.h.bulkEditField({ planId: plan2.planId, dryRun: 'false' }, e.ctx);
  ({ up, ur } = await undo(e, plan2.planId));
  const lowC = e.jira.issues.filter((i) => i.priority === 'Low').length;
  check('U2c undo the second of two back-to-back jobs: its 27 go back to Low (the earlier job is not mistaken for it)', lowC === 27 && ur.undone === 27 && ur.changedLater === 0, `low=${lowC} ur=${S(ur)}`);

  // U1b Jira says 204 to the revert on FAC-7 but the value does not stick: the read-back catches it, never "undone".
  e = await v7Env(modulePath, { n: 30 });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  e.jira.cfg.sticky = new Set(['FAC-7']);
  ({ up, ur } = await undo(e, plan.planId));
  check('U1b a revert Jira accepted but did not apply is reported (unconfirmed 1, FAC-7 named), not counted as undone',
    ur.unconfirmed === 1 && ur.undone === 26 && /FAC-7/.test(ur.receipt || ''), S(ur));

  // U3 label job where FAC-2 ALREADY had the label: undo removes it only where the job added it (fixes the old
  // "reverse removes pre-existing labels" finding).
  e = await v7Env(modulePath, { n: 30 });
  e.jira.issues.find((i) => i.key === 'FAC-2').labels.add('x'); e.jira.issues.find((i) => i.key === 'FAC-2').indexed = new Set(['x']);
  plan = await e.h.bulkAddLabel({ jql: 'project = FAC', label: 'x' }, e.ctx);
  await e.h.bulkAddLabel({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  ({ up, ur } = await undo(e, plan.planId));
  const withX = e.jira.issues.filter((i) => i.labels.has('x')).map((i) => i.key);
  check('U3 undo a label job: only the job-added labels go; FAC-2 keeps the label it had before', withX.length === 1 && withX[0] === 'FAC-2' && ur.finished === true, `withX=${withX.join(',')} ur=${S(ur)}`);

  // U4 status move to Done, then undo -> back to Open through the workflow.
  e = await v7Env(modulePath, { n: 10 });
  plan = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'In Progress' }, e.ctx);
  await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  e.jira.cfg.backTo = true;
  ({ up, ur } = await undo(e, plan.planId));
  const open = e.jira.issues.filter((i) => i.status === 'Open').length;
  check('U4 undo a status move: the 9 moved go back to Open (FAC-4 was refused and never left Open)', open === 10 && ur.undone === 9, `open=${open} ur=${S(ur)}`);

  // U5 comment job, then undo -> only that job's comments are removed (an older comment stays).
  e = await v7Env(modulePath, { n: 5 });
  e.jira.issues[0].comments.push({ id: '900', body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Moved to the new board' }] }] }, created: 1000, author: 'user-1' });
  plan = await e.h.bulkComment({ jql: 'project = FAC', text: 'Moved to the new board' }, e.ctx);
  await e.h.bulkComment({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  ({ up, ur } = await undo(e, plan.planId));
  const left = e.jira.issues.reduce((a, i) => a + i.comments.length, 0);
  check('U5 undo a comment job: its 4 comments removed (FAC-4 was refused), the older identical comment kept', left === 1 && e.jira.issues[0].comments[0].id === '900' && ur.undone === 4, `left=${left} ur=${S(ur)}`);

  // U6 a PERMANENT delete cannot be undone - and the answer says so plainly.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
  up = await e.h.undoJobAction({ fromPlanId: plan.planId });
  check('U6 permanent delete -> "cannot be undone" (no plan)', up && up.cannotUndo && !up.planId, S(up));
  return results;
}


// ---------- W: the 2026-12-11 second hostile review (a fresh reviewer reproduced these against v7.2/v7.3) ----------
const crit = (e) => e.jira.issues.filter((i) => i.priority === 'Critical').length;
const expireLease = (id) => { const k = 'plan:' + String(id).split('.')[0]; const st = JSON.parse(globalThis.__kvsStore.get(k)); st.leaseUntil = 0; globalThis.__kvsStore.set(k, JSON.stringify(st)); { const L = 'lock:' + String(id).split('.')[0]; if (globalThis.__kvsStore.has(L)) globalThis.__kvsStore.set(L, JSON.stringify(Date.now() - 1)); } };
async function runBreak2Suite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const undo = async (e, jobId) => { const up = await e.h.undoJobAction({ fromPlanId: jobId }); const ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); return { up, ur }; };
  const priJob = async (e) => { const plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx); await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx); return plan; };

  // W1 (S1) you set FAC-5 to High then back to Low BY HAND after the job: undo must leave it (never "restore" High).
  let e = await v7Env(modulePath, { n: 30 });
  let plan = await priJob(e);
  await e.jira.request('/rest/api/3/issue/FAC-5', { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '2' } } }) });
  await e.jira.request('/rest/api/3/issue/FAC-5', { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '4' } } }) });
  let { up, ur } = await undo(e, plan.planId);
  const w1 = e.jira.issues.find((i) => i.key === 'FAC-5').priority;
  check('W1 a later hand edit back to the same value is not mistaken for the job: FAC-5 stays Low, named', w1 === 'Low' && ur.changedLater === 1 && /FAC-5/.test(ur.receipt || ''), `fac5=${w1} ur=${S(ur)}`);

  // W2 (S3) a big job through Jira's bulk engine finished, nobody asked for status, then undo: every item goes back.
  e = await v7Env(modulePath, { n: 700, bulk: 'running' });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  for (const t of Object.values(e.jira.log.tasks)) if (t.status !== 'COMPLETE') e.jira.finish(t);
  up = await e.h.undoJobAction({ fromPlanId: plan.planId });
  ur = up.planId ? await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }) : {};
  for (let i = 0; i < 40 && up.planId && !ur.finished; i++) ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' });
  const low2 = e.jira.issues.filter((i) => i.priority === 'Low').length;
  check('W2 undo right after a bulk-engine job (no status asked) plans and reverts all 697', /697 items/.test(up.plan || '') && low2 === 0 && ur.undone === 697, `up=${S(up)} low=${low2} ur=${S(ur)}`);

  // W3 (S4) the end-of-call re-check search fails: what the job changed is still recorded, so undo still covers it.
  e = await v7Env(modulePath, { n: 30 });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  { const real = e.jira.request; let failLeft = 3;
    e.jira.request = async (p, o, m) => (p.startsWith('/rest/api/3/search/jql') && e.jira.log.puts.length >= 30 && failLeft-- > 0) ? { ok: false, status: 500, json: async () => ({}), text: async () => 'boom' } : real(p, o, m);
    try { await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx); } catch (err) { /* Jira error reaches the user; the record must survive */ }
    e.jira.request = real; }
  up = await e.h.undoJobAction({ fromPlanId: plan.planId });
  check('W3 a failed re-check never loses the record of what changed: undo still plans all 27', /27 items/.test(up.plan || ''), S(up));

  // W4 (S5) one revert throws mid-batch: its neighbours are still counted, only it is retried.
  e = await v7Env(modulePath, { n: 30 });
  plan = await priJob(e);
  { const real = e.jira.request; let thrown = false;
    e.jira.request = async (p, o, m) => { if (p === '/rest/api/3/issue/FAC-9' && o && o.method === 'PUT' && !thrown) { thrown = true; await new Promise((r) => setTimeout(r, 20)); throw new Error('socket hang up'); } return real(p, o, m); };
    up = await e.h.undoJobAction({ fromPlanId: plan.planId });
    const first = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' });
    ur = first; for (let i = 0; i < 3 && !ur.finished; i++) ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' });
    e.jira.request = real;
    check('W4 one item failing does not sink its batch: the first call counts all 27 (the failed one retried in-call), 30 Critical, finished', first.undone === 27 && first.finished === true && crit(e) === 30, `first=${S(first)} last=${S(ur)} crit=${crit(e)}`); }

  // W5 (S7) the undo call dies mid-batch after most reverts landed: "continue" finishes it and counts them as undone,
  // never as "changed by someone else".
  e = await v7Env(modulePath, { n: 30 });
  plan = await priJob(e);
  up = await e.h.undoJobAction({ fromPlanId: plan.planId });
  { const real = e.jira.request; let hang = true;
    e.jira.request = async (p, o, m) => (hang && p === '/rest/api/3/issue/FAC-9' && o && o.method === 'PUT') ? new Promise(() => {}) : real(p, o, m);
    e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); // never answers: the invocation dies here
    await new Promise((r) => setTimeout(r, 300)); hang = false; e.jira.request = real; }
  expireLease(up.planId);
  ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' });
  for (let i = 0; i < 3 && !ur.finished; i++) ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' });
  check('W5 a killed undo call is finished by "continue": all 30 Critical, 27 undone, none called changed-later', crit(e) === 30 && ur.undone === 27 && ur.changedLater === 0 && ur.finished === true, `crit=${crit(e)} ur=${S(ur)}`);

  // W6 (S6) a comment with a Windows line break can still be undone.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkComment({ jql: 'project = FAC', text: 'Line one\r\nLine two' }, e.ctx);
  await e.h.bulkComment({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  ({ up, ur } = await undo(e, plan.planId));
  const left6 = e.jira.issues.reduce((a, i) => a + i.comments.length, 0);
  check('W6 a comment with a Windows line break is removed by undo (4 of 4)', left6 === 0 && ur.undone === 4, `left=${left6} ur=${S(ur)}`);
  // W6b v31k29b: the same, for a job started before comment stamps (undo matches by text there, so the line-break rule is what saves it)
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkComment({ jql: 'project = FAC', text: 'Line one\r\nLine two' }, e.ctx);
  await e.h.bulkComment({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  { const k = 'plan:' + plan.planId.split('.')[0]; const st = JSON.parse(globalThis.__kvsStore.get(k)); delete st.commentStamp; globalThis.__kvsStore.set(k, JSON.stringify(st)); }
  ({ up, ur } = await undo(e, plan.planId));
  const left6b = e.jira.issues.reduce((a, i) => a + i.comments.length, 0);
  check('W6b an unstamped (older) comment job with a Windows line break is removed by undo (4 of 4)', left6b === 0 && ur.undone === 4, `left=${left6b} ur=${S(ur)}`);

  // W7 (S8) the same job cannot be undone twice; a shown-but-unconfirmed undo plan does not block a fresh one.
  e = await v7Env(modulePath, { n: 30 });
  plan = await priJob(e);
  const shown = await e.h.undoJobAction({ fromPlanId: plan.planId });
  ({ up, ur } = await undo(e, plan.planId));
  const second = await e.h.undoJobAction({ fromPlanId: plan.planId });
  check('W7 an unconfirmed undo plan does not block a new one; after it is done, a second undo is refused', shown.planId && up.planId && ur.finished === true && second.cannotUndo && !second.planId, `up=${S(up)} second=${S(second)}`);

  // W8 (S9) a value that will not stick: after 3 looks it is named as stuck and the undo can finish.
  e = await v7Env(modulePath, { n: 30 });
  plan = await priJob(e);
  e.jira.cfg.sticky = new Set(['FAC-7']);
  ({ up, ur } = await undo(e, plan.planId));
  for (let i = 0; i < 6 && !ur.finished; i++) ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' });
  check('W8 a value that will not stay put back is named after 3 tries and the undo finishes (never endless "more remain")', ur.finished === true && ur.stuck === 1 && /FAC-7/.test(ur.receipt || '') && /could not be put back/.test(ur.next || ''), S(ur));

  // W9 (S10) a status undo with no path back finishes but says plainly that nothing could be put back.
  e = await v7Env(modulePath, { n: 10 });
  plan = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'In Progress' }, e.ctx);
  await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  ({ up, ur } = await undo(e, plan.planId));
  check('W9 "finished" never reads as success when items could not be put back: next names the count', ur.finished === true && /9 item\(s\) could not be put back/.test(ur.next || ''), S(ur));

  // W9b (live smoke 2026-12-14) an item left alone ON PURPOSE because it was changed after the job is the safeguard
  // working: the closing line says so and never calls it "could not be put back".
  e = await v7Env(modulePath, { n: 10 });
  plan = await priJob(e);
  e.jira.cfg.actor = 'someone-else';
  await e.jira.request('/rest/api/3/issue/FAC-5', { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '2' } } }) });
  e.jira.cfg.actor = undefined;
  ({ up, ur } = await undo(e, plan.planId));
  check('W9b an item changed after the job is "left as it is on purpose", never "could not be put back"', ur.finished === true && ur.changedLater === 1 && /1 item\(s\) changed after the job was left as it is on purpose/.test(ur.next || '') && !/could not be put back/.test(ur.next || ''), S(ur));
  // W9c (Codex final audit P0-2) a job ANOTHER person ran: the undo (matched to the person running it) restores nothing,
  // says who can undo it, and the job is never marked "already undone" - its runner can still undo it.
  e = await v7Env(modulePath, { n: 10 });
  e.jira.cfg.actor = 'admin-2';
  plan = await priJob(e);
  e.jira.cfg.actor = undefined;
  ({ up, ur } = await undo(e, plan.planId));
  const w9cAgain = await e.h.undoJobAction({ fromPlanId: plan.planId });
  // W9d (Codex second pass) an undo that stopped part-way and whose key is gone (closed chat, reloaded jobs page): asking
  // to undo the job again starts a fresh undo that finishes the job - items the first undo already put back are only
  // counted, the rest are put back, and nothing is left with the job's value.
  {
    const e9 = await v7Env(modulePath, { n: 10 });
    const j9 = await priJob(e9);
    const first = await e9.h.undoJobAction({ fromPlanId: j9.planId });
    await e9.h.undoJobAction({ planId: first.planId, dryRun: 'false' });
    const k9 = 'plan:' + first.planId.split('.')[0];
    const s9 = JSON.parse(globalThis.__kvsStore.get(k9)); s9.pos = Math.floor(s9.total / 2); s9.status = 'partial'; s9.leaseUntil = 0; globalThis.__kvsStore.set(k9, JSON.stringify(s9));
    const again9 = await e9.h.undoJobAction({ fromPlanId: j9.planId });
    let r9 = again9 && again9.planId ? await e9.h.undoJobAction({ planId: again9.planId, dryRun: 'false' }) : null;
    for (let i = 0; i < 5 && r9 && !r9.finished; i++) r9 = await e9.h.undoJobAction({ planId: again9.planId, dryRun: 'false' });
    const low9 = e9.jira.issues.filter((i) => i.priority === 'Low').length;
    check('W9d an undo that stopped part-way (its key gone) is carried on by a fresh undo, never "in progress" forever', !!(again9 && again9.planId) && !again9.undoInProgress && r9 && r9.finished === true && low9 === 0 && (r9.undone || 0) > 0, S({ again9, r9, low9 }));
  }
  check('W9c undoing a job someone else ran restores nothing, says who can undo it, and is never "already undone"', ur.undone === 0 && ur.notChangedByJob > 0 && /the person who ran it can undo it/.test(ur.receipt || '') && /could not be put back/.test(ur.next || '') && !/already undone/.test(JSON.stringify(w9cAgain)), `ur=${S(ur)} again=${S(w9cAgain)}`);

  // W10 (S12) the archive call dies after taking a batch: "continue" archives it, nothing is stuck.
  e = await v7Env(modulePath, { n: 30 });
  plan = await e.h.bulkDelete({ jql: 'project = FAC' }, e.ctx);
  { const real = e.jira.request; let hang = true;
    e.jira.request = async (p, o, m) => (hang && p === '/rest/api/3/issue/archive') ? new Promise(() => {}) : real(p, o, m);
    e.h.bulkDelete({ planId: plan.planId, dryRun: 'false' }, e.ctx);
    await new Promise((r) => setTimeout(r, 300)); hang = false; e.jira.request = real; }
  expireLease(plan.planId);
  let r10; for (let i = 0; i < 3; i++) { r10 = await e.h.bulkDelete({ planId: plan.planId, dryRun: 'false' }, e.ctx); if (r10.finished) break; }
  const arch = e.jira.issues.filter((i) => i.archived).length;
  check('W10 a killed archive call is finished by "continue": 27 archived (3 refused), finished', arch === 27 && r10.finished === true, `archived=${arch} r=${S(r10)}`);
  return results;
}


// ---------- X: every "could not" becomes a next step (2026-12-11) ----------
const WF = { Open: [{ id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} }], 'In Progress': [{ id: '31', name: 'Pause', to: { name: 'Reopened' }, fields: {} }], Reopened: [{ id: '21', name: 'Reopen', to: { name: 'Open' }, fields: {} }] };
async function runNextStepSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const undo = async (e, jobId) => { const up = await e.h.undoJobAction({ fromPlanId: jobId }); const ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); return { up, ur }; };
  const withWorkflow = async (extra = {}) => {
    const e = await v7Env(modulePath, { n: 10 });
    e.jira.cfg.workflow = WF; Object.assign(e.jira.cfg, extra);
    e.jira.issues.push({ id: '20150', key: 'FAC-150', labels: new Set(), indexed: new Set(), type: 'Task', status: 'Reopened', priority: 'Critical', duedate: null, comments: [], gone: false });
    const plan = await e.h.bulkMoveStatus({ jql: 'project = FAC AND status = "Open"', status: 'In Progress' }, e.ctx);
    await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
    return { e, plan };
  };

  // X1 no direct step back (In Progress -> Open does not exist): undo goes through Reopened, checked first on another item.
  let { e, plan } = await withWorkflow();
  let { up, ur } = await undo(e, plan.planId);
  const open1 = e.jira.issues.filter((i) => i.key !== 'FAC-150' && i.status === 'Open').length;
  check('X1 no direct step back: undo finds the two-step route (via Reopened) and all 10 are Open again, finished', open1 === 10 && ur.undone === 9 && ur.finished === true && e.jira.issues.find((i) => i.key === 'FAC-150').status === 'Reopened', `open=${open1} ur=${S(ur)}`);

  // X2 the route's second step is refused on FAC-2 and so is the step back: named honestly as in-between, never "back".
  ({ e, plan } = await withWorkflow());
  e.jira.cfg.blockAt = { Reopened: new Set(['FAC-2']) };
  ({ up, ur } = await undo(e, plan.planId));
  const s2 = e.jira.issues.find((i) => i.key === 'FAC-2').status;
  check('X2 a route that fails halfway is named "in-between" (FAC-2 sits in Reopened), never counted as back', s2 === 'Reopened' && ur.undone === 8 && /in-between/.test(ur.receipt || '') && /could not be put back/.test(ur.next || ''), `s2=${s2} ur=${S(ur)}`);

  // X3 Jira asks for a resolution (no "Done" one) and a "Root cause": the receipt names them with their choices; planning
  // again with the user's values moves exactly the items still waiting.
  e = await v7Env(modulePath, { n: 10 });
  e.jira.cfg.resolutions = [{ id: '3', name: 'Duplicate' }, { id: '4', name: 'Fixed' }];
  e.jira.cfg.needsField = new Set(['FAC-2']);
  plan = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'Done' }, e.ctx);
  const r3a = await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const plan3 = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'Done', fields: 'Resolution = Fixed; Root cause = config drift' }, e.ctx);
  await e.h.bulkMoveStatus({ planId: plan3.planId, dryRun: 'false' }, e.ctx);
  const done3 = e.jira.issues.filter((i) => i.status === 'Done');
  check('X3 Jira asks for fields: receipt names Resolution (Duplicate, Fixed); with the user\'s values all 9 move, resolution Fixed', /Resolution \(one of: Duplicate, Fixed\)/.test(r3a.receipt || '') && done3.length === 9 && done3.every((i) => i.resolution === '4'), `r1=${S(r3a.receipt)} done=${done3.length}`);
  check('X3b a custom field (Root cause) is named, and filled from the user\'s words', /Root cause/.test(r3a.receipt || '') && e.jira.issues.find((i) => i.key === 'FAC-2').status === 'Done', S(r3a.receipt));
  // X7 a plain priority change: FAC-4 is refused (403) and the receipt says who CAN change it.
  // CONTROL: xControls 'permission-words-vague' (the old wording) must make X7 fail.
  e = await v7Env(modulePath, { n: 10 });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  const r7 = await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  check('X7 "not allowed" says who CAN do it', /edit rights on that project/.test(r7.receipt || ''), S(r7.receipt));

  // X4 an automation rule keeps putting FAC-7 back: the receipt says an app account did it; no name (app or person) is stored.
  e = await v7Env(modulePath, { n: 30 });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  e.jira.cfg.bounce = new Set(['FAC-7']);
  ({ up, ur } = await undo(e, plan.planId));
  for (let i = 0; i < 6 && !ur.finished; i++) ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' });
  const store4 = [...globalThis.__kvsStore.values()].join('\n');
  check('X4 a value an automation keeps resetting: receipt says an app account is the cause; no name stored (v31k5)', ur.finished === true && /FAC-7 was changed back by an app or automation account \(not a person/.test(ur.receipt || '') && !/Pat Tester/.test(store4) && !/Automation for Jira/.test(store4), `ur=${S(ur)}`);

  // X5 someone else (Alice) changed FAC-5 after the job: undo leaves it and OFFERS; the offer previews who/what, and only
  // the confirmed plan overwrites. Alice's name is shown, never stored.
  e = await v7Env(modulePath, { n: 30 });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  Object.assign(e.jira.cfg, { actor: 'acc-alice', actorName: 'Alice' });
  await e.jira.request('/rest/api/3/issue/FAC-5', { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '2' } } }) });
  Object.assign(e.jira.cfg, { actor: undefined, actorName: undefined });
  ({ up, ur } = await undo(e, plan.planId));
  const offer = await e.h.undoJobAction({ fromPlanId: up.planId, putBackChangedLater: 'true' });
  const stillHigh = e.jira.issues.find((i) => i.key === 'FAC-5').priority;
  const fin = await e.h.undoJobAction({ planId: offer.planId, dryRun: 'false' });
  const store5 = [...globalThis.__kvsStore.values()].join('\n');
  const fac5 = e.jira.issues.find((i) => i.key === 'FAC-5').priority;
  check('X5 "put back anyway": offered in next, previews "FAC-5: now High (changed by Alice ...) -> back to Critical", changes nothing until confirmed, then FAC-5 is Critical',
    /putBackChangedLater/.test(ur.next || '') && /FAC-5: now "High" \(changed by Alice/.test(offer.plan || '') && /back to "Critical"/.test(offer.plan || '') && stillHigh === 'High' && fac5 === 'Critical' && fin.undone === 1, `ur.next=${S(ur.next)} offer=${S(offer)} fin=${S(fin)} fac5=${fac5}`);
  check('X5b who changed it is shown, never stored (no "Alice" / "acc-alice" in storage)', !/Alice|acc-alice/.test(store5), 'storage holds the name');
  // X8 the shape measured live 2026-12-11: a move to Done, then undo; Done only steps to Reopened and nothing reaches Open.
  // The receipt names the closest same-kind status (Reopened) and how to get there. CONTROL: xControls 'no-nearest' must fail X8.
  e = await v7Env(modulePath, { n: 5 });
  e.jira.cfg.workflow = { Open: [{ id: '61', name: 'Done', to: { name: 'Done' }, fields: {} }], Done: [{ id: '71', name: 'Reopen issue', to: { name: 'Reopened' }, fields: {} }], Reopened: [] };
  plan = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'Done' }, e.ctx);
  await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  ({ up, ur } = await undo(e, plan.planId));
  const again = await e.h.undoJobAction({ fromPlanId: plan.planId });
  // CONTROL: xControls 'retry-dead-end' must make X9 fail.
  check('X9 an undo that left items behind can be tried again: a fresh plan, not "already undone" or a dead "continue"', !!again.planId && /2 items|4 items/.test(again.plan || '') && !again.cannotUndo && !again.ask, S(again));
  check('X8 exact status unreachable: receipt names the closest same-kind status ("Reopened") with the keys to move', /cannot get to "Open"/.test(ur.receipt || '') && /The closest is "Reopened"/.test(ur.receipt || '') && /FAC-1/.test(ur.receipt || '') && e.jira.issues.every((i) => i.key === 'FAC-4' || i.status === 'Done'), S(ur));
  return results;
}


// ---------- C: create many (Rovo's docs: "Does not support the creation of multiple work items at once") ----------
async function runCreateSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const created = (e) => e.jira.issues.filter((i) => Number(i.id) >= 30000);
  const run = async (e, plan) => { let r = await e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx); for (let i = 0; i < 20 && r && !r.finished && !r.__threw; i++) r = await e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx); return r; };
  const list = (n, pre = 'Item') => Array.from({ length: n }, (_, i) => `${pre} ${i + 1}`).join('\n');

  // C1 120 items in one plan (3 calls of at most 50), shared Priority High: all exist, verified, each once.
  let e = await v7Env(modulePath, { n: 5 });
  let plan = await e.h.bulkCreate({ project: 'FAC', items: list(120), fields: 'Priority = High' }, e.ctx);
  let r = await run(e, plan);
  let c = created(e);
  check('C1 creates 120 from a list (50 per Jira call), all High, receipt verified 120, finished', /Create 120 new Tasks in FAC/.test(plan.plan || '') && c.length === 120 && new Set(c.map((i) => i.summary)).size === 120 && c.every((i) => i.priority === 'High') && r.created === 120 && r.finished === true, `plan=${S(plan)} r=${S(r)} n=${c.length}`);

  // C2 two names already exist in the project: shown in the plan, not created again; a repeat inside the list is caught too.
  e = await v7Env(modulePath, { n: 5 });
  e.jira.issues[0].summary = 'Fix login'; e.jira.issues[1].summary = 'Order chairs';
  plan = await e.h.bulkCreate({ project: 'FAC', items: 'Fix login\nOrder chairs\nNew desk\nNew desk\nPaint wall' }, e.ctx);
  r = await run(e, plan);
  c = created(e);
  check('C2 existing names are not created again (FAC-1, FAC-2 named), a repeat in the list is caught: only 2 new', /FAC-1/.test(plan.alreadyExist || '') && /listed twice/.test(plan.alreadyExist || '') && c.length === 2 && r.skippedDuplicates === 3, `plan=${S(plan)} c=${c.map((i) => i.summary)}`);

  // C3 Jira requires "Team" on this type: asked BEFORE anything is created, with its choices; then given -> created with it.
  e = await v7Env(modulePath, { n: 5 });
  e.jira.cfg.requireTeam = true;
  const ask3 = await e.h.bulkCreate({ project: 'FAC', items: 'A\nB' }, e.ctx);
  plan = await e.h.bulkCreate({ project: 'FAC', items: 'A\nB', fields: 'Team = Red' }, e.ctx);
  r = await run(e, plan);
  c = created(e);
  check('C3 a required field is asked up front with its choices (Team: Red, Blue); given, both are created with it', /Team \(one of: Red, Blue\)/.test(ask3.ask || '') && !ask3.planId && c.length === 2 && c.every((i) => i.team === 't1'), `ask=${S(ask3)} c=${c.length}`);

  // C4 the call dies AFTER Jira created a batch (answer lost): "continue" finds them by their stamp - nothing is created twice.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkCreate({ project: 'FAC', items: list(70) }, e.ctx);
  e.jira.cfg.createHang = true;
  e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx); // never answers
  await new Promise((res) => setTimeout(res, 300));
  expireLease(plan.planId);
  r = await run(e, plan);
  c = created(e);
  check('C4 a call that died after Jira created its batch: continue finds them by stamp; exactly 70 exist, none twice', c.length === 70 && new Set(c.map((i) => i.summary)).size === 70 && r.created === 70 && r.finished === true, `n=${c.length} r=${S(r)}`);

  // C4b same crash, but Jira's search has not caught up yet: continue WAITS (says so), creates nothing twice; once the
  // batch is old enough and search shows it, continue finishes with exactly 70.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkCreate({ project: 'FAC', items: list(70) }, e.ctx);
  e.jira.cfg.createHang = true; e.jira.cfg.createSearchLag = 1000;
  e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  await new Promise((res) => setTimeout(res, 300));
  expireLease(plan.planId);
  e.jira.cfg.createSearchLag = 0;
  const r4b = await e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const after4b = created(e).length;
  for (const it of e.jira.issues) delete it.hiddenUntil; // search catches up
  { const k = 'plan:' + plan.planId.split('.')[0]; const st = JSON.parse(globalThis.__kvsStore.get(k)); st.inflightAt = Date.now() - 20 * 60000; st.leaseUntil = 0; globalThis.__kvsStore.set(k, JSON.stringify(st)); { const L = 'lock:' + plan.planId.split('.')[0]; if (globalThis.__kvsStore.has(L)) globalThis.__kvsStore.set(L, JSON.stringify(Date.now() - 1)); } }
  r = await run(e, plan);
  c = created(e);
  check('C4b search lags after the crash: continue waits and says so (no re-create, still 50); later finishes with exactly 70, none twice', after4b === 50 && /Checking what Jira already made/.test(r4b.receipt || '') && r4b.finished === false && c.length === 70 && new Set(c.map((i) => i.summary)).size === 70 && r.finished === true, `after=${after4b} r4b=${S(r4b)} n=${c.length}`);

  // C10 search lags behind the create (live shape): the receipt still says all 12 exist and finished - read by id, not search.
  e = await v7Env(modulePath, { n: 5 });
  e.jira.cfg.createSearchLag = 1000;
  plan = await e.h.bulkCreate({ project: 'FAC', items: list(12), fields: 'Priority = Low' }, e.ctx);
  const r10 = await e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  check('C10 search lags after create: receipt reads by id - "12 of 12 exist", finished (no false "more remain")', r10.created === 12 && r10.finished === true && /12 of 12 new work items exist/.test(r10.receipt || ''), S(r10));

  // C5 Jira rejects one line (field error): the others are created; that line is named with the field; nothing hidden.
  e = await v7Env(modulePath, { n: 5 });
  e.jira.cfg.createFail = ['Bad one'];
  plan = await e.h.bulkCreate({ project: 'FAC', items: 'Good one\nBad one\nGood two' }, e.ctx);
  r = await run(e, plan);
  check('C5 one line refused by Jira: line 2 named with the field (Team), the other 2 created, finished', created(e).length === 2 && /line\(s\) 2/.test(r.receipt || '') && /Team/.test(r.receipt || '') && r.finished === true, S(r));

  // C6 Jira is busy (429) on the first call: retried, everything created once.
  e = await v7Env(modulePath, { n: 5 });
  e.jira.cfg.create429 = 1;
  plan = await e.h.bulkCreate({ project: 'FAC', items: list(10) }, e.ctx);
  r = await run(e, plan);
  check('C6 a busy Jira (429) is retried: all 10 created once, finished', created(e).length === 10 && r.finished === true, S(r));

  // C7 undo of a create job removes exactly the items it created (archived), nothing else.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkCreate({ project: 'FAC', items: list(8) }, e.ctx);
  await run(e, plan);
  const up = await e.h.undoJobAction({ fromPlanId: plan.planId });
  const ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' });
  check('C7 undo a create job: plan names 8, exactly those 8 archived, the 5 older items untouched', /remove the 8 work items it created/.test(up.plan || '') && created(e).every((i) => i.archived) && e.jira.issues.filter((i) => Number(i.id) < 30000).every((i) => !i.archived), `up=${S(up)} ur=${S(ur)}`);

  // C8 a person named in the list is never stored: storage holds the words typed, the item gets the person.
  e = await v7Env(modulePath, { n: 5, directory: [{ accountId: 'acc-alice', displayName: 'Alice' }] });
  plan = await e.h.bulkCreate({ project: 'FAC', items: 'Call vendor | Assignee = Alice' }, e.ctx);
  r = await run(e, plan);
  const store8 = [...globalThis.__kvsStore.values()].map((v) => JSON.stringify(v)).join('\n');
  check('C8 assignee by name: the item is assigned to Alice; her account id is never stored', created(e)[0] && created(e)[0].assignee && created(e)[0].assignee.accountId === 'acc-alice' && !/acc-alice/.test(store8), `r=${S(r)}`);

  // C9 a bad value is caught in the plan (before anything is created): wrong component named with the choices.
  e = await v7Env(modulePath, { n: 5 });
  const ask9 = await e.h.bulkCreate({ project: 'FAC', items: 'X | Components = Desktop' }, e.ctx);
  check('C9 a wrong value is caught before anything is created, with the valid choices', /Desktop/.test(ask9.ask || '') && /Web, Mobile/.test(ask9.ask || '') && created(e).length === 0, S(ask9));
  return results;
}


// ---------- P: parent (ROVO-324, 47 votes), components, fix versions on many items ----------
async function runParentSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const undo = async (e, jobId) => { const up = await e.h.undoJobAction({ fromPlanId: jobId }); let ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); for (let i = 0; i < 5 && ur && !ur.finished && !ur.__threw; i++) ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); return { up, ur }; };
  const job = async (e, field, value) => { const plan = await e.h.bulkEditField({ jql: 'project = FAC', field, value }, e.ctx); let r = await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx); for (let i = 0; i < 5 && r && !r.finished && !r.__threw; i++) r = await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx); return { plan, r }; };

  // P1 put 30 items under FAC-1: 26 move, FAC-1 itself is refused as its own parent (named), 3 not-allowed.
  let e = await v7Env(modulePath, { n: 30 });
  let { plan, r } = await job(e, 'parent', 'FAC-1');
  const under = e.jira.issues.filter((i) => i.parent === 'FAC-1').length;
  check('PR1 set parent on many: 26 under FAC-1, FAC-1 itself refused with a reason (not "not allowed")', under === 26 && /would not put them under that parent/.test(r.receipt || '') && r.finished === true, `under=${under} r=${S(r)}`);

  // P2 undo the parent job: every parent cleared again (clear = parent null; the "set none" form does nothing in Jira).
  let { up, ur } = await undo(e, plan.planId);
  const still = e.jira.issues.filter((i) => i.parent).length;
  check('PR2 undo a parent job: all 26 parents removed again, finished', still === 0 && ur.undone === 26 && ur.finished === true, `still=${still} ur=${S(ur)}`);

  // P3 add component Web to many, then undo: on, then off again.
  e = await v7Env(modulePath, { n: 30 });
  ({ plan, r } = await job(e, 'component', 'add Web'));
  const withWeb = e.jira.issues.filter((i) => i.components.includes('Web')).length;
  ({ up, ur } = await undo(e, plan.planId));
  const afterUndo = e.jira.issues.filter((i) => i.components.includes('Web')).length;
  check('PR3 add component on many (27), then undo removes exactly those (0 left)', withWeb === 27 && r.finished === true && afterUndo === 0 && ur.undone === 27, `with=${withWeb} after=${afterUndo} ur=${S(ur)}`);

  // PR7 the edit screen does not list Components (like FAC, measured live) - the job still adds it (Jira accepts it).
  // CONTROL: pControls 'components-screen-lock' (components back in the lock check) must make PR7 fail.
  e = await v7Env(modulePath, { n: 6 });
  e.jira.cfg.noComponentsOnScreen = true;
  ({ plan, r } = await job(e, 'component', 'add Web'));
  check('PR7 Components missing from the edit screen is NOT a lock: 5 of 6 get the component (FAC-4 refused)', e.jira.issues.filter((i) => i.components.includes('Web')).length === 5 && r.finished === true, `plan=${S(plan)} r=${S(r)}`);

  // P4 a component name no project has: asked, no plan, nothing touched.
  e = await v7Env(modulePath, { n: 5 });
  const ask4 = await e.h.bulkEditField({ jql: 'project = FAC', field: 'component', value: 'add Nonexistent' }, e.ctx);
  check('PR4 unknown component name: asked to check the name, no plan made', /No project here has a component called "Nonexistent"/.test(ask4.ask || '') && !ask4.planId, S(ask4));

  // P5 one item's project lacks the component: that item is named for the right reason, the rest are done.
  e = await v7Env(modulePath, { n: 10 });
  e.jira.cfg.noComponentFor = new Set(['FAC-6']);
  ({ plan, r } = await job(e, 'component', 'add Web'));
  check('PR5 an item whose project lacks the component is named "no component or version with that name", others done', /no component or version with that name/.test(r.receipt || '') && e.jira.issues.filter((i) => i.components.includes('Web')).length === 8, S(r));

  // P6 remove a fix version from many, then undo puts it back (offline only: the demo site has no versions).
  e = await v7Env(modulePath, { n: 10 });
  for (const i of e.jira.issues) i.fixVersions = ['1.0'];
  ({ plan, r } = await job(e, 'fixversion', 'remove 1.0'));
  const without = e.jira.issues.filter((i) => !i.fixVersions.includes('1.0')).length;
  ({ up, ur } = await undo(e, plan.planId));
  const back = e.jira.issues.filter((i) => i.fixVersions.includes('1.0')).length;
  check('PR6 remove a fix version on many (9 of 10, FAC-4 refused), undo puts it back on those 9 (10 have it)', without === 9 && back === 10 && ur.undone === 9, `without=${without} back=${back} ur=${S(ur)}`);
  return results;
}


// ---------- G: log work / link / watch on many items ----------
async function runRelateSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const run = async (e, fn, payload) => { const plan = await e.h[fn](payload, e.ctx); let r = await e.h[fn]({ planId: plan.planId, dryRun: 'false' }, e.ctx); for (let i = 0; i < 5 && r && !r.finished && !r.__threw; i++) r = await e.h[fn]({ planId: plan.planId, dryRun: 'false' }, e.ctx); return { plan, r }; };
  const undo = async (e, jobId) => { const up = await e.h.undoJobAction({ fromPlanId: jobId }); let ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); for (let i = 0; i < 5 && ur && !ur.finished && !ur.__threw; i++) ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); return { up, ur }; };
  const logs = (e, k) => (e.jira.issues.find((i) => i.key === k).worklogs || []).length;

  // G1 log 2h on 30 items: 27 get exactly one entry (3 not allowed), one start time for the whole job.
  let e = await v7Env(modulePath, { n: 30 });
  let { plan, r } = await run(e, 'bulkLogWork', { jql: 'project = FAC', timeSpent: '2h', text: 'Fire drill' });
  const withLog = e.jira.issues.filter((i) => (i.worklogs || []).length === 1).length;
  const starts = new Set(e.jira.issues.flatMap((i) => (i.worklogs || []).map((w) => w.started)));
  check('G1 log 2h on many: 27 get exactly one work log, one start time for the job, finished', /Log 2h of work on each of 30/.test(plan.plan || '') && withLog === 27 && starts.size === 1 && r.finished === true, `with=${withLog} r=${S(r)}`);

  // G2 Jira saved FAC-7's work log but the answer was lost: "continue" checks first - FAC-7 still has exactly one.
  e = await v7Env(modulePath, { n: 10 });
  e.jira.cfg.worklogLost = new Set(['FAC-7']);
  ({ plan, r } = await run(e, 'bulkLogWork', { jql: 'project = FAC', timeSpent: '2h' }));
  check('G2 a lost answer is checked before logging again: FAC-7 has exactly 1 work log, finished', logs(e, 'FAC-7') === 1 && r.finished === true, `fac7=${logs(e, 'FAC-7')} r=${S(r)}`);

  // G3 undo the work-log job: removes only its entries; FAC-2's older entry stays.
  e = await v7Env(modulePath, { n: 10 });
  e.jira.issues[1].worklogs = [{ id: '900', author: { accountId: 'user-1' }, started: '2026-01-01T09:00:00.000+0000', timeSpentSeconds: 3600 }];
  ({ plan, r } = await run(e, 'bulkLogWork', { jql: 'project = FAC', timeSpent: '2h' }));
  let { up, ur } = await undo(e, plan.planId);
  const left = e.jira.issues.reduce((a, i) => a + (i.worklogs || []).length, 0);
  check('G3 undo a work-log job: its 9 entries removed, the older entry on FAC-2 kept', left === 1 && e.jira.issues[1].worklogs[0].id === '900' && ur.undone === 9, `left=${left} ur=${S(ur)}`);

  // G4 "blocks FAC-1": each item blocks FAC-1; FAC-2 was already linked (counted, left alone); FAC-1 itself refused; undo
  // removes only the links the job made - FAC-2's own link stays.
  e = await v7Env(modulePath, { n: 6 });
  const f1 = e.jira.issues[0], f2 = e.jira.issues[1];
  f2.links = [{ id: '700', type: { name: 'Blocks' }, outwardIssue: { key: 'FAC-1' } }]; f1.links = [{ id: '700', type: { name: 'Blocks' }, inwardIssue: { key: 'FAC-2' } }];
  ({ plan, r } = await run(e, 'bulkLink', { jql: 'project = FAC', linkType: 'blocks', target: 'FAC-1' }));
  const blocking = e.jira.issues.filter((i) => (i.links || []).some((l) => l.type.name === 'Blocks' && (l.outwardIssue || {}).key === 'FAC-1')).map((i) => i.key);
  ({ up, ur } = await undo(e, plan.planId));
  const afterUndo = e.jira.issues.filter((i) => (i.links || []).some((l) => (l.outwardIssue || {}).key === 'FAC-1')).map((i) => i.key);
  check('G4 link many "blocks FAC-1": 4 blocking (FAC-4 refused, FAC-1 self), FAC-2 counted as already, undo leaves only FAC-2', blocking.length === 4 && /already that way/.test(r.receipt || '') && afterUndo.join() === 'FAC-2', `blocking=${blocking} after=${afterUndo} r=${S(r)}`);

  // G5 "is blocked by FAC-1": the direction is FAC-1 -> each item (measured live: inwardIssue is the one that "blocks").
  e = await v7Env(modulePath, { n: 4 });
  ({ plan, r } = await run(e, 'bulkLink', { jql: 'project = FAC', linkType: 'is blocked by', target: 'FAC-1' }));
  const fromF1 = (e.jira.issues[0].links || []).filter((l) => (l.outwardIssue || {}).key).map((l) => l.outwardIssue.key).sort();
  // CONTROL: gControls 'link-direction-by-name' (direction swapped) must make G5 fail - it did in the last run (failed: G4,G5).
  check('G5 "is blocked by FAC-1": FAC-1 blocks FAC-2, FAC-3, FAC-4 (direction right; FAC-1 itself refused)', fromF1.join() === 'FAC-2,FAC-3,FAC-4' && r.refusedByJira === 1, `fromF1=${fromF1} r=${S(r)}`);

  // G6 watch many: FAC-3 already watched (left alone), undo unwatches only the ones the job added.
  e = await v7Env(modulePath, { n: 6 });
  e.jira.issues[2].watchers = new Set(['user-1']);
  ({ plan, r } = await run(e, 'bulkWatch', { jql: 'project = FAC' }));
  const watched = e.jira.issues.filter((i) => (i.watchers || new Set()).has('user-1')).length;
  ({ up, ur } = await undo(e, plan.planId));
  const stillW = e.jira.issues.filter((i) => (i.watchers || new Set()).has('user-1')).map((i) => i.key);
  check('G6 watch many (5 of 6, FAC-4 refused; FAC-3 already), undo leaves only FAC-3 watched', watched === 5 && stillW.join() === 'FAC-3', `watched=${watched} still=${stillW}`);

  // G7 time tracking off on FAC-5: named for that reason.
  e = await v7Env(modulePath, { n: 6 });
  e.jira.cfg.noTimeTracking = new Set(['FAC-5']);
  ({ plan, r } = await run(e, 'bulkLogWork', { jql: 'project = FAC', timeSpent: '30m' }));
  check('G7 time tracking off: the item is named "time tracking is switched off"', /time tracking is switched off/.test(r.receipt || ''), S(r));

  // G8 a link the site does not have: asked, with the site's own words.
  e = await v7Env(modulePath, { n: 3 });
  const ask8 = await e.h.bulkLink({ jql: 'project = FAC', linkType: 'depends on', target: 'FAC-1' }, e.ctx);
  check('G8 unknown link words: asked, with the choices (blocks, is blocked by, relates to)', /no link "depends on"/.test(ask8.ask || '') && /blocks, is blocked by/.test(ask8.ask || '') && !ask8.planId, S(ask8));
  return results;
}


// ---------- SP: sprints by NAME (Rovo: by id only, ROVO-992), backlog, undo ----------
async function runSprintSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const job = async (e, value) => { const plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'sprint', value }, e.ctx); if (!plan.planId) return { plan, r: {} }; let r = await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx); for (let i = 0; i < 5 && r && !r.finished && !r.__threw; i++) r = await e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx); return { plan, r }; };
  const undo = async (e, jobId) => { const up = await e.h.undoJobAction({ fromPlanId: jobId }); let ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); for (let i = 0; i < 5 && ur && !ur.finished && !ur.__threw; i++) ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); return { up, ur }; };
  const inSprint = (e, id) => e.jira.issues.filter((i) => (i.sprints || []).includes(id)).map((i) => i.key);

  // SP1 move 30 items into "Sprint 2" BY NAME (FAC-5 already there): 26 moved (3 not allowed), 27 in the sprint.
  let e = await v7Env(modulePath, { n: 30 });
  e.jira.issues[4].sprints = [2];
  let { plan, r } = await job(e, 'Sprint 2');
  check('SP1 move many into a sprint by NAME: 27 in "Sprint 2" (FAC-5 was already), finished; the site\'s own sprint field used', inSprint(e, 2).length === 27 && r.finished === true && /sprint "Sprint 2"/.test(plan.plan || plan.receipt || JSON.stringify(plan)), `n=${inSprint(e, 2).length} plan=${S(plan)} r=${S(r)}`);

  // SP2 undo: the 26 leave the sprint again; FAC-5 (there before the job) stays.
  let { up, ur } = await undo(e, plan.planId);
  check('SP2 undo a sprint move: only FAC-5 (there before) is still in "Sprint 2"', inSprint(e, 2).join() === 'FAC-5' && ur.undone === 26, `in=${inSprint(e, 2)} ur=${S(ur)}`);

  // SP3 a closed sprint: refused up front, nothing moved.
  e = await v7Env(modulePath, { n: 5 });
  e.jira.issues[0].sprints = [3];
  ({ plan, r } = await job(e, 'Old'));
  check('SP3 a closed sprint is refused before anything moves', /is closed/.test(plan.ask || '') && !plan.planId, S(plan));

  // SP4 an empty future sprint by NUMBER: Jira accepted the number, so the move goes ahead.
  e = await v7Env(modulePath, { n: 5 });
  ({ plan, r } = await job(e, '4'));
  check('SP4 an empty sprint given by number: the move goes ahead (4 moved, FAC-4 not allowed)', inSprint(e, 4).length === 4 && r.finished === true, `in=${inSprint(e, 4)} plan=${S(plan)}`);

  // SP5 everything in Sprint 1 to the backlog, then undo puts them back in Sprint 1.
  e = await v7Env(modulePath, { n: 6 });
  for (const i of e.jira.issues) i.sprints = [1];
  ({ plan, r } = await job(e, 'backlog'));
  const afterBacklog = inSprint(e, 1).length;
  ({ up, ur } = await undo(e, plan.planId));
  check('SP5 to the backlog (5 of 6 leave Sprint 1, FAC-4 refused), undo puts those 5 back in Sprint 1', afterBacklog === 1 && inSprint(e, 1).length === 6 && ur.undone === 5, `after=${afterBacklog} back=${inSprint(e, 1).length} ur=${S(ur)}`);
  return results;
}


// ---------- TX: v9 - reword many items (summary / description), undo with formatting, read one item, charts ----------
async function runTextSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const run = async (e, payload) => { const plan = await e.h.bulkEditText(payload, e.ctx); if (!plan.planId) return { plan, r: {} }; let r = await e.h.bulkEditText({ planId: plan.planId, dryRun: 'false' }, e.ctx); for (let i = 0; i < 5 && r && !r.finished && !r.__threw; i++) r = await e.h.bulkEditText({ planId: plan.planId, dryRun: 'false' }, e.ctx); return { plan, r }; };
  const undo = async (e, jobId) => { const up = await e.h.undoJobAction({ fromPlanId: jobId }); let ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); for (let i = 0; i < 5 && ur && !ur.finished && !ur.__threw; i++) ur = await e.h.undoJobAction({ planId: up.planId, dryRun: 'false' }); return { up, ur }; };
  const sum = (e) => e.jira.issues.map((i) => i.summary || 's');

  // TX1 prefix "[Q3] " on 6 summaries: FAC-3 already starts with it (left alone), FAC-4 not allowed; preview shows before -> after.
  let e = await v7Env(modulePath, { n: 6 });
  e.jira.issues.forEach((i, n) => { i.summary = 'Item ' + (n + 1); }); e.jira.issues[2].summary = '[Q3] Item 3';
  let { plan, r } = await run(e, { jql: 'project = FAC', field: 'summary', op: 'prefix', text: '[Q3] ' });
  check('TX1 prefix many summaries: 4 changed, FAC-3 (already) untouched, FAC-4 refused; preview shows before -> after', sum(e).join('|') === '[Q3] Item 1|[Q3] Item 2|[Q3] Item 3|Item 4|[Q3] Item 5|[Q3] Item 6' && /"Item 1" -> "\[Q3\] Item 1"/.test(plan.plan || '') && r.finished === true, `sum=${sum(e)} plan=${S(plan)} r=${S(r)}`);

  // TX2 undo: the 4 go back to their own old summaries; FAC-3 keeps its [Q3] (it had it before the job).
  let { up, ur } = await undo(e, plan.planId);
  check('TX2 undo a summary job: the 4 get their old summaries back, FAC-3 untouched', sum(e).join('|') === 'Item 1|Item 2|[Q3] Item 3|Item 4|Item 5|Item 6' && ur.undone === 4, `sum=${sum(e)} ur=${S(ur)}`);

  // TX3 append to a description that has BOLD text: the bold survives, the new paragraph is added at the end.
  e = await v7Env(modulePath, { n: 2 });
  const orig = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Original ' }, { type: 'text', text: 'bold', marks: [{ type: 'strong' }] }, { type: 'text', text: ' end.' }] }] };
  e.jira.issues[0].description = JSON.parse(JSON.stringify(orig));
  ({ plan, r } = await run(e, { jql: 'project = FAC', field: 'description', op: 'append', text: 'Shipped in 2.0' }));
  const d1 = e.jira.issues[0].description;
  check('TX3 append to a description: formatting kept (bold stays bold), new paragraph at the end', !!d1 && (d1.content || []).length === 2 && (((d1.content[0].content || [])[1] || {}).marks || [{}])[0].type === 'strong' && ((d1.content[1].content || [])[0] || {}).text === 'Shipped in 2.0', S(d1));

  // TX4 undo the description edit: the old text comes back WITH its bold (restored through the wiki-markup API).
  ({ up, ur } = await undo(e, plan.planId));
  const d2 = e.jira.issues[0].description;
  check('TX4 undo a description edit: original text back, bold included', JSON.stringify(d2) === JSON.stringify(orig) && ur.undone === 2, `d=${S(d2)} ur=${S(ur)}`);

  // TX3b text sent with blank lines around it (seen live from Rovo) adds ONE paragraph, not empty ones.
  { const e3 = await v7Env(modulePath, { n: 1 }); e3.jira.issues[0].description = JSON.parse(JSON.stringify(orig));
    await run(e3, { jql: 'project = FAC', field: 'description', op: 'append', text: '\n\nChecked\n' });
    const dd = e3.jira.issues[0].description;
    check('TX3b blank lines around added text: exactly one new paragraph', (dd.content || []).length === 2 && ((dd.content[1].content || [])[0] || {}).text === 'Checked', S(dd)); }

  // TX5 replace "foo" with "foo bar"; Jira saved FAC-2 but the answer was lost. Continuing must NOT make it "foo bar bar".
  e = await v7Env(modulePath, { n: 3 });
  e.jira.issues.forEach((i) => { i.summary = 'fix foo now'; });
  e.jira.cfg.textLost = new Set(['FAC-2']);
  ({ plan, r } = await run(e, { jql: 'project = FAC', field: 'summary', op: 'replace', find: 'foo', text: 'foo bar' }));
  const s2 = e.jira.issues[1].summary;
  ({ up, ur } = await undo(e, plan.planId));
  check('TX5 a lost answer on a replace: applied exactly once ("fix foo bar now"), and undo still finds it', s2 === 'fix foo bar now' && e.jira.issues[1].summary === 'fix foo now' && r.finished === true, `s2=${s2} after=${e.jira.issues[1].summary} r=${S(r)}`);

  // TX6 a suffix that makes a summary longer than 255: that item is refused and named; nothing is cut.
  e = await v7Env(modulePath, { n: 2 });
  e.jira.issues[0].summary = 'x'.repeat(250);
  ({ plan, r } = await run(e, { jql: 'project = FAC', field: 'summary', op: 'suffix', text: ' - DONE' }));
  check('TX6 too long for Jira: refused and named ("longer than Jira allows"), the other item done', e.jira.issues[0].summary.length === 250 && e.jira.issues[1].summary === 's - DONE' && /longer than Jira allows/.test(r.receipt || ''), S(r));

  // TX7 someone retitles FAC-1 after the job: undo leaves their summary alone and names it.
  e = await v7Env(modulePath, { n: 2 });
  ({ plan, r } = await run(e, { jql: 'project = FAC', field: 'summary', op: 'set', text: 'Renamed' }));
  e.jira.cfg.actor = 'user-9'; globalThis.__hist(e.jira.issues[0], 'summary', null, 'Renamed', null, 'Their title'); e.jira.issues[0].summary = 'Their title'; e.jira.cfg.actor = undefined;
  ({ up, ur } = await undo(e, plan.planId));
  check('TX7 changed by someone after the job: undo keeps their title, names it; the other goes back', e.jira.issues[0].summary === 'Their title' && e.jira.issues[1].summary === 's' && ur.changedLater === 1, `s=${sum(e)} ur=${S(ur)}`);

  // TX8 read one item: description text, subtasks, latest comments - so Rovo can summarize it. A bad key is asked about.
  e = await v7Env(modulePath, { n: 3 });
  e.jira.issues[1].description = fromWiki('Steps to *reproduce*');
  e.jira.issues[1].subtasks = ['FAC-3'];
  e.jira.issues[1].comments = [{ id: '1', body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Seen on prod' }] }] } }];
  const g = await e.h.getWorkItem({ issueKey: 'fac-2' });
  const g2 = await e.h.getWorkItem({ issueKey: 'nonsense' });
  check('TX8 read one item: key, description text, subtask, latest comment; a bad key asks for one', g.key === 'FAC-2' && g.description === 'Steps to reproduce' && /FAC-3/.test(g.subtasks[0]) && /Sam: Seen on prod/.test(g.lastComments[0]) && /like FAC-12/.test(String(g2)), S(g) + ' / ' + S(g2));

  // TX9 totals by person come with a chart: biggest group first, bars scaled (Alice 4 = full bar, Bob 2 = half).
  e = await v7Env(modulePath, { n: 6, people: (i) => (i < 4 ? { accountId: 'a', displayName: 'Alice' } : { accountId: 'b', displayName: 'Bob' }) });
  const agg = await e.h.aggregateField({ jql: 'project = FAC', operation: 'count', groupBy: 'assignee' });
  const lines = String(agg.chart || '').split('\n');
  check('TX9 aggregate by person has a chart: Alice 20 bars, Bob 10 bars, largest first', lines.length === 2 && /^Alice\s+\u2588{20} 4$/.test(lines[0]) && /^Bob\s+\u2588{10} 2$/.test(lines[1]), S(agg.chart));
  return results;
}

// ---------- R4: the fourth hostile review (2026-12-11), reproduced faults kept as permanent tests ----------
async function runReview4Suite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan, confirm) => {
    if (!plan || !plan.planId) return { notPlanned: plan };
    let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card, confirm }, e.ctx);
    for (let i = 0; i < 5 && r && r.finished === false && !r.__threw && !r.blocked && !r.refused; i++) r = await e.h.continuePlan({ planId: plan.planId, confirm }, e.ctx);
    return r;
  };
  // A call that died after claiming items: they are "in flight" in the stored plan.
  const strand = (plan, ids, pos) => { const k = `plan:${plan.planId.split('.')[0]}`; const st = JSON.parse(globalThis.__kvsStore.get(k)); st.inflight = ids; if (pos !== undefined) st.pos = pos; globalThis.__kvsStore.set(k, JSON.stringify(st)); };

  // KF1 (F1) a killed link / watch / permanent-delete job finishes on continue (nothing left "unconfirmed" forever).
  const kf1 = [];
  for (const kind of ['link', 'watch', 'delete']) {
    const e = await v7Env(modulePath, { n: 3 });
    const plan = kind === 'link' ? await e.h.planLink({ jql: 'project = FAC', linkType: 'relates to', target: 'FAC-1' }, e.ctx)
      : kind === 'watch' ? await e.h.planWatch({ jql: 'project = FAC' }, e.ctx) : await e.h.planDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
    const words = ((plan.confirmRequired || '').match(/type exactly "([^"]+)"/) || [])[1];
    strand(plan, e.jira.issues.map((i) => i.id), 3);
    const r = await go(e, plan, words);
    kf1.push(`${kind}:${r.finished}/${r.unconfirmed || 0}`);
  }
  check('KF1 killed link / watch / delete jobs finish on continue, nothing stuck unconfirmed', kf1.join() === 'link:true/0,watch:true/0,delete:true/0', kf1.join());

  // KF2 (F7) a link that landed in a killed call is recorded as the job's own, so undo removes it.
  {
    const e = await v7Env(modulePath, { n: 3 });
    const f1 = e.jira.issues[0], f2 = e.jira.issues[1];
    const plan = await e.h.planLink({ jql: 'project = FAC', linkType: 'blocks', target: 'FAC-1' }, e.ctx);
    f2.links = [{ id: '700', type: { name: 'Blocks' }, outwardIssue: { key: 'FAC-1' } }]; f1.links = [{ id: '700', type: { name: 'Blocks' }, inwardIssue: { key: 'FAC-2' } }]; // landed, answer lost
    strand(plan, [f2.id], 0);
    await go(e, plan);
    const u = await e.h.planUndoJob({ fromPlanId: plan.planId }, e.ctx);
    await go(e, u);
    const left = e.jira.issues.filter((i) => (i.links || []).some((l) => (l.outwardIssue || {}).key === 'FAC-1')).map((i) => i.key);
    check('KF2 a link made by a killed call is undone too (no FAC-x still blocks FAC-1)', left.length === 0, `left=${left} undo=${S(u)}`);
  }

  // RL5 (F6) job-status on a release job reads Jira now (removed by hand -> says so).
  {
    const e = await v7Env(modulePath, { n: 2 });
    const plan = await e.h.planRelease({ project: 'FAC', op: 'create', name: '3.0' }, e.ctx);
    await go(e, plan);
    e.jira.log.versions.find((v) => v.name === '3.0').gone = true;
    const s = await e.h.jobStatus({ planId: plan.planId });
    check('RL5 job-status re-reads Jira: a release removed by hand reads "does not exist"', /release "3.0" does not exist/.test(s.now || ''), S(s));
  }

  // RL6 (F2) Jira refuses the create (a colleague made "3.0" meanwhile): the job stays refused, continue never adopts the
  // colleague's release, and there is nothing to undo.
  {
    const e = await v7Env(modulePath, { n: 2 });
    const plan = await e.h.planRelease({ project: 'FAC', op: 'create', name: '3.0' }, e.ctx);
    e.jira.log.versions.push({ id: '99', name: '3.0', released: false, archived: false, self: 'https://x/rest/api/3/version/99' });
    e.jira.issues[0].fixVersions = ['3.0'];
    const r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx);
    const c2 = await e.h.continuePlan({ planId: plan.planId }, e.ctx);
    const u = await e.h.planUndoJob({ fromPlanId: plan.planId }, e.ctx);
    check('RL6 refused create stays refused; continue does not take the colleague\'s "3.0"; undo has nothing to remove', r.refused === true && c2.refused === true && c2.finished === false && !e.jira.log.versions.find((v) => v.id === '99').gone && /has not finished/.test(u.cannotUndo || '') && e.jira.issues[0].fixVersions.join() === '3.0', `${S(r)} / ${S(c2)} / ${S(u)}`);
  }

  // UX1 (live 2026-12-14, one-atlas-eiso): "continue" in the chat after "undo that" ran the ORIGINAL label job forward again
  // and re-applied labels the undo had just removed. A job whose undo has started never runs forward again.
  {
    const e = await v7Env(modulePath, { n: 5 });
    const a = await e.h.planAddLabel({ jql: 'project = FAC', label: 'ux1' }, e.ctx);
    await go(e, a);
    const k = 'plan:' + a.planId.split('.')[0];
    const st = JSON.parse(globalThis.__kvsStore.get(k)); st.status = 'partial'; globalThis.__kvsStore.set(k, JSON.stringify(st)); // stopped part-way, like the live job
    const u = await e.h.planUndoJob({ fromPlanId: a.planId }, e.ctx);
    await go(e, u);
    const back = e.jira.issues.filter((i) => i.labels.has('ux1')).length;
    const c = await e.h.continuePlan({ planId: a.planId }, e.ctx);
    const r = await e.h.runPlan({ planId: a.planId, whatWillHappen: a.card }, e.ctx);
    const after = e.jira.issues.filter((i) => i.labels.has('ux1')).length;
    check('UX1 after its undo started, a job never runs forward again: continue and run-plan are refused, the undone labels stay off',
      back === 0 && after === 0 && /has been undone/.test(c.blocked || '') && /has been undone/.test(r.blocked || ''), `back=${back} after=${after} c=${S(c)} r=${S(r)}`);
  }
  // UX2 an undo that was only SHOWN (never accepted) does not close the job: it can still be carried on.
  {
    const e = await v7Env(modulePath, { n: 5 });
    const a = await e.h.planAddLabel({ jql: 'project = FAC', label: 'ux2' }, e.ctx);
    await go(e, a);
    const ux2Before = e.jira.issues.filter((i) => i.labels.has('ux2')).length; // the mock refuses one item: what the job could label
    const k = 'plan:' + a.planId.split('.')[0];
    const st = JSON.parse(globalThis.__kvsStore.get(k)); st.status = 'partial'; globalThis.__kvsStore.set(k, JSON.stringify(st));
    e.jira.issues[0].labels.delete('ux2'); e.jira.issues[0].indexed && e.jira.issues[0].indexed.delete('ux2');
    const u = await e.h.planUndoJob({ fromPlanId: a.planId }, e.ctx);
    const c = await e.h.continuePlan({ planId: a.planId }, e.ctx);
    const on = e.jira.issues.filter((i) => i.labels.has('ux2')).length;
    check('UX2 an undo shown but never accepted does not close the job: continue still runs it and puts the removed label back',
      !!u.planId && !c.blocked && (c.editedThisCall || 0) >= 1 && on === ux2Before && ux2Before >= 4, `u=${S(u)} c=${S(c)} on=${on} before=${ux2Before}`);
  }

  // SJ7 (F4) complete to the backlog: the receipt is counted by Jira (no item list); moving >1000 to a sprint is refused up front.
  {
    const e = await v7Env(modulePath, { n: 3 });
    e.jira.issues.forEach((i) => { i.sprints = [1]; }); e.jira.issues[1].status = 'Done';
    const plan = await e.h.planSprint({ project: 'FAC', op: 'complete', sprint: 'Sprint 1' }, e.ctx);
    const r = await go(e, plan);
    const e2 = await v7Env(modulePath, { n: 1001 });
    e2.jira.issues.forEach((i) => { i.sprints = [1]; });
    const big = await e2.h.planSprint({ project: 'FAC', op: 'complete', sprint: 'Sprint 1', moveTo: 'Sprint 2' }, e2.ctx);
    check('SJ7 complete to backlog: "2 of its 2 unfinished items are now in the backlog"; 1001 to move -> asked, nothing planned', /2 of its 2 unfinished items are now in the backlog/.test(r.receipt || '') && /more than I move in one job/.test(big.ask || '') && !big.planId, `${S(r)} / ${S(big)}`);
  }

  // TX10 (F5) multi-line text: the card carries every line that will be written.
  {
    const e = await v7Env(modulePath, { n: 2 });
    const plan = await e.h.planEditText({ jql: 'project = FAC', field: 'description', op: 'append', text: 'Reviewed.\nAlso approved for deletion next week.' }, e.ctx);
    check('TX10 card shows all lines of the text (second line included)', /Reviewed\. ⏎ Also approved for deletion next week\./.test(plan.card || ''), S(plan.card));
  }

  // RQ5 (F3) a raised request whose answer was lost is found again on continue: counted, and undo removes it too.
  {
    const e = await v7Env(modulePath, { n: 2, reqLost: ['Lost one'] });
    const plan = await e.h.planRequest({ project: 'FAC', requestType: 'Get IT help', items: 'Good one\nLost one' }, e.ctx);
    const r1 = await go(e, plan);
    const r2 = await e.h.continuePlan({ planId: plan.planId }, e.ctx);
    const u = await e.h.planUndoJob({ fromPlanId: plan.planId }, e.ctx);
    await go(e, u);
    const arch = e.jira.issues.filter((i) => ['Good one', 'Lost one'].includes(i.summary) && i.archived).length;
    check('RQ5 lost request recovered on continue (2 of 2, none unconfirmed) and undone with the rest', (r1.unconfirmed || 0) === 1 && /2 of 2 requests exist/.test(r2.receipt || '') && (r2.unconfirmed || 0) === 0 && arch === 2, `${S(r1)} / ${S(r2)} / arch=${arch}`);
  }
  // RP8 (C1) the card seal covers the WHOLE planId: the same card with a changed planId token runs nothing.
  {
    const e = await v7Env(modulePath, { n: 3 });
    const plan = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x' }, e.ctx);
    const r = await e.h.runPlan({ planId: plan.planId + '.eyJ4IjoxfQ', whatWillHappen: plan.card }, e.ctx);
    check('RP8 card seal binds the whole planId: a changed token is refused, nothing changed', /did not show this plan/.test(r.blocked || '') && e.jira.issues.every((i) => !i.labels.has('x')), S(r));
  }

  // RL7 (C8) a create that was only rate-limited (nothing made) is NOT "maybe made": continue never adopts a colleague's release.
  {
    const e = await v7Env(modulePath, { n: 2, version429: true });
    const plan = await e.h.planRelease({ project: 'FAC', op: 'create', name: '3.0' }, e.ctx);
    const r1 = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx);
    e.jira.log.versions.push({ id: '99', name: '3.0', released: false, archived: false, self: 'https://x/rest/api/3/version/99' });
    const r2 = await e.h.continuePlan({ planId: plan.planId }, e.ctx);
    check('RL7 429 then a colleague makes "3.0": continue is refused, the colleague\'s release is not adopted', r1.finished === false && !r1.refused && r2.refused === true && r2.finished === false, `${S(r1)} / ${S(r2)}`);
  }

  // RQ6 / TX12 (C2) finished jobs keep no free text they no longer need; text undo still works from Jira's history.
  {
    const e = await v7Env(modulePath, { n: 2 });
    const rp = await e.h.planRequest({ project: 'FAC', requestType: 'Get IT help', items: 'Call Dana about the printer\nPrinter 2', description: 'Dana Smith, ext 42' }, e.ctx);
    await go(e, rp);
    const stR0 = JSON.parse(globalThis.__kvsStore.get(`plan:${rp.planId.split('.')[0]}`));
    const stR = stR0.sealed ? { ...stR0, ...(await openSealedForTest(rp.planId, stR0.sealed)) } : stR0;
    const e2 = await v7Env(modulePath, { n: 2 }); // its own fake Jira: the text job must not also catch the requests above
    const tp = await e2.h.planEditText({ jql: 'project = FAC', field: 'summary', op: 'set', text: 'Ask Dana Smith' }, e2.ctx);
    await go(e2, tp);
    const stT0 = JSON.parse(globalThis.__kvsStore.get(`plan:${tp.planId.split('.')[0]}`));
    const stT = stT0.sealed ? { ...stT0, ...(await openSealedForTest(tp.planId, stT0.sealed)) } : stT0;
    const u = await e2.h.planUndoJob({ fromPlanId: tp.planId }, e2.ctx);
    const ru = await go(e2, u);
    check('RQ6 finished request/text jobs drop their free text; text undo still puts the old summaries back', !JSON.stringify(stR).includes('Dana') && !JSON.stringify(stT).includes('Dana') && ru.undone === 2, `req=${S(stR.lines)} text=${S(stT.text)} ru=${S(ru)}`);
  }

  // TX13 (C19) one item with a long comment thread: the real total and the LATEST comments.
  {
    const e = await v7Env(modulePath, { n: 2 });
    e.jira.issues[0].comments = Array.from({ length: 12 }, (_, n) => ({ id: String(n + 1), body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'note ' + (n + 1) }] }] } }));
    const g = await e.h.getWorkItem({ issueKey: 'FAC-1' });
    check('TX13 long thread: commentCount 12, the latest comment ("note 12") is among the last comments', g.commentCount === 12 && /note 12$/.test((g.lastComments || []).slice(-1)[0] || ''), S({ n: g.commentCount, last: (g.lastComments || []).slice(-2) }));
  }
  return results;
}

// ---------- V10: sprints, releases, service requests - all through the ONE card (plan -> run-plan -> continue-plan) ----------
async function runV10Suite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => {
    if (!plan || !plan.planId) return { notPlanned: plan };
    let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx);
    for (let i = 0; i < 5 && r && r.finished === false && !r.__threw && !r.blocked; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx);
    return r;
  };
  const live = (e, name) => e.jira.sprints.filter((s) => s.name === name && !s.deleted);

  // SJ1 two scrum boards: asked which (never guessed); with the board named -> one card -> the sprint exists, not started.
  let e = await v7Env(modulePath, { n: 3, boards: [{ id: 2, name: 'Alpha' }, { id: 3, name: 'Beta' }] });
  const a1 = await e.h.planSprint({ project: 'FAC', op: 'create', name: 'Sprint 9' }, e.ctx);
  const p1 = await e.h.planSprint({ project: 'FAC', op: 'create', name: 'Sprint 9', board: 'beta' }, e.ctx);
  const r1 = await go(e, p1);
  check('SJ1 create sprint: 2 boards -> asks which; named board -> one card -> sprint exists (not started)', /Alpha, Beta/.test(a1.ask || '') && !a1.planId && /^Create sprint "Sprint 9" on board Beta/.test(p1.card || '') && live(e, 'Sprint 9').length === 1 && live(e, 'Sprint 9')[0].state === 'future' && r1.finished === true, `${S(a1)} / ${S(p1)} / ${S(r1)}`);

  // SJ2 a name already used by an open sprint on the board: asked, nothing planned.
  const a2 = await e.h.planSprint({ project: 'FAC', op: 'create', name: 'sprint 2', board: 'Beta' }, e.ctx);
  check('SJ2 duplicate sprint name refused before anything is planned', /already has a sprint called/.test(a2.ask || '') && !a2.planId, S(a2));

  // SJ3 undo a created sprint: shown first, deletes it; a second undo is refused.
  const u3 = await e.h.planUndoJob({ fromPlanId: p1.planId }, e.ctx);
  const ru3 = await go(e, u3);
  const again3 = await e.h.planUndoJob({ fromPlanId: p1.planId }, e.ctx);
  check('SJ3 undo create sprint: card says delete, sprint gone; second undo refused', /delete sprint "Sprint 9"/.test(u3.card || '') && live(e, 'Sprint 9').length === 0 && ru3.finished === true && /already undone/.test(again3.cannotUndo || ''), `${S(u3)} / ${S(ru3)} / ${S(again3)}`);

  // SJ4 Jira made the sprint but the answer was lost: continuing finds it - never two sprints with that name.
  e = await v7Env(modulePath, { n: 2 });
  e.jira.cfg.sprintLost = true;
  const p4 = await e.h.planSprint({ project: 'FAC', op: 'create', name: 'Hotfix' }, e.ctx);
  const r4 = await go(e, p4);
  check('SJ4 lost answer on create: exactly one "Hotfix" sprint, job finished', live(e, 'Hotfix').length === 1 && e.jira.log.sprintCreates === 1 && r4.finished === true, `n=${live(e, 'Hotfix').length} creates=${e.jira.log.sprintCreates} r=${S(r4)}`);

  // SJ5 complete the active sprint, unfinished to "Sprint 2": the card counts done / not done; afterwards both unfinished
  // items are in Sprint 2 (checked by reading the items); undo is refused (Jira cannot reopen a sprint).
  e = await v7Env(modulePath, { n: 3 });
  e.jira.issues.forEach((i) => { i.sprints = [1]; }); e.jira.issues[1].status = 'Done';
  const p5 = await e.h.planSprint({ project: 'FAC', op: 'complete', sprint: 'Sprint 1', moveTo: 'Sprint 2' }, e.ctx);
  const r5 = await go(e, p5);
  const in2 = e.jira.issues.filter((i) => (i.sprints || []).includes(2)).map((i) => i.key).join();
  const u5 = await e.h.planUndoJob({ fromPlanId: p5.planId }, e.ctx);
  check('SJ5 complete sprint: 1 done / 2 not done on the card; the 2 now in Sprint 2 (verified); undo refused', /1 done, 2 not done \(the 2 not done move to sprint "Sprint 2"\)/.test(p5.card || '') && e.jira.sprints.find((s) => s.id === 1).state === 'closed' && in2 === 'FAC-1,FAC-3' && /2 of its 2 unfinished items are now in sprint "Sprint 2"/.test(r5.receipt || '') && /cannot reopen/.test(u5.cannotUndo || ''), `${S(p5)} / ${S(r5)} / in2=${in2} / ${S(u5)}`);

  // SJ6 start a sprint: an end before the start is asked about; a good range starts it (and the card says it cannot be undone).
  e = await v7Env(modulePath, { n: 2 });
  const a6 = await e.h.planSprint({ project: 'FAC', op: 'start', sprint: 'Empty', startDate: '2026-12-20', endDate: '2026-12-10' }, e.ctx);
  const p6 = await e.h.planSprint({ project: 'FAC', op: 'start', sprint: 'Empty', startDate: '2026-12-20', endDate: '2027-01-03' }, e.ctx);
  const r6 = await go(e, p6);
  check('SJ6 start sprint: bad dates asked; good dates -> active; card warns it cannot be undone', /on or before it starts/.test(a6.ask || '') && !a6.planId && /cannot be undone/.test(p6.card || '') && e.jira.sprints.find((s) => s.id === 4).state === 'active' && r6.finished === true, `${S(a6)} / ${S(p6)} / ${S(r6)}`);

  // RL1 create a release; a name already used is asked about.
  e = await v7Env(modulePath, { n: 3 });
  const p7 = await e.h.planRelease({ project: 'FAC', op: 'create', name: '3.0', releaseDate: '2027-01-15' }, e.ctx);
  const r7 = await go(e, p7);
  const a7 = await e.h.planRelease({ project: 'FAC', op: 'create', name: '1.0' }, e.ctx);
  check('RL1 create release "3.0" (one card, verified); "1.0" exists -> asked', /^Create release "3.0" in FAC, release date 2027-01-15/.test(p7.card || '') && e.jira.log.versions.some((v) => v.name === '3.0' && !v.gone) && r7.finished === true && /already has a release called "1.0"/.test(a7.ask || ''), `${S(p7)} / ${S(r7)} / ${S(a7)}`);

  // RL2 release "2.0", unfinished items to "3.0": released, the open item moved, the done one kept; undo un-releases.
  e.jira.issues[0].fixVersions = ['2.0']; e.jira.issues[1].fixVersions = ['2.0']; e.jira.issues[1].status = 'Done';
  const p8 = await e.h.planRelease({ project: 'FAC', op: 'release', name: '2.0', moveTo: '3.0', releaseDate: '2026-12-11' }, e.ctx);
  const r8 = await go(e, p8);
  const rel8 = e.jira.log.versions.find((v) => v.name === '2.0').released;
  const u8 = await e.h.planUndoJob({ fromPlanId: p8.planId }, e.ctx);
  await go(e, u8);
  check('RL2 release with unfinished -> "3.0": released, open item moved, done item kept; undo un-releases', /1 done, 1 not done \(they move to "3.0"\)/.test(p8.card || '') && rel8 === true && e.jira.issues[0].fixVersions.join() === '3.0' && e.jira.issues[1].fixVersions.join() === '2.0' && r8.finished === true && e.jira.log.versions.find((v) => v.name === '2.0').released === false, `${S(p8)} / ${S(r8)} / fv0=${e.jira.issues[0].fixVersions}`);

  // RL3 undo the created "3.0": the card says how many items carry it; afterwards it is gone (and off the item).
  const u9 = await e.h.planUndoJob({ fromPlanId: p7.planId }, e.ctx);
  const ru9 = await go(e, u9);
  check('RL3 undo create release: card names the 1 item that carries it; release gone', /remove release "3.0" from FAC \(1 work item carries it and loses it\)/.test(u9.card || '') && !e.jira.log.versions.some((v) => v.name === '3.0' && !v.gone) && e.jira.issues[0].fixVersions.length === 0 && ru9.finished === true, `${S(u9)} / ${S(ru9)}`);

  // RL4 release notes on a big version: counted (250), at most 200 listed and said so; one type at a time is complete.
  e = await v7Env(modulePath, { n: 250 });
  e.jira.issues.forEach((i, n) => { i.fixVersions = ['1.0']; if (n < 10) i.type = 'Bug'; });
  const n1 = await e.h.releaseNotes({ project: 'FAC', version: '1.0' });
  const n2 = await e.h.releaseNotes({ project: 'FAC', version: '1.0', type: 'Bug' });
  check('RL4 release notes: 250 counted, 200 listed + said so; type Bug -> all 10, grouped', n1.workItems === 250 && n1.listed === 200 && /250 work items/.test(n1.note || '') && n2.workItems === 10 && n2.listed === 10 && !n2.note && /### Bug \(10\)/.test(n2.notes || ''), `${S({ ...n1, notes: undefined })} / ${S({ ...n2, notes: undefined })}`);
  // RL5 (v31k46) a version under 2,000 items gets EXACT totals: never labelled approximate, never "about".
  check('RL5 release notes under 2,000 items: exact totals, not labelled approximate', !n1.approxCounts && !/about/.test(n1.note || '') && /counted exactly/.test(n1.method || '') && n1.notDone === 250, `${S({ ...n1, notes: undefined })}`);

  // RQ1 raise 3 requests (type matched loosely, one card) -> all 3 exist; the receipt re-reads Jira (one removed -> 2 of 3).
  e = await v7Env(modulePath, { n: 2 });
  const p10 = await e.h.planRequest({ project: 'fac', requestType: 'it help', items: 'Printer jammed\n- VPN down\n3. New mouse' }, e.ctx);
  const r10 = await go(e, p10);
  const made10 = ['Printer jammed', 'VPN down', 'New mouse'].map((s) => e.jira.issues.filter((i) => i.summary === s).length).join();
  e.jira.issues.find((i) => i.summary === 'VPN down').gone = true;
  const s10 = await e.h.jobStatus({ planId: p10.planId });
  check('RQ1 raise 3 "Get IT help" requests: one card, each made once (list markers stripped); receipt re-reads Jira', /^Raise 3 "Get IT help" requests in Facilities \(FAC\): Printer jammed; VPN down; New mouse/.test(p10.card || '') && made10 === '1,1,1' && /3 of 3 requests exist/.test(r10.receipt || '') && /2 of 3 requests exist/.test(s10.receipt || ''), `${S(p10)} / ${S(r10)} / made=${made10} / ${S(s10)}`);

  // RQ2 a request type with a required field I cannot fill is refused up front (named); an unknown type lists the real ones.
  const a11 = await e.h.planRequest({ project: 'FAC', requestType: 'hardware', items: 'Laptop' }, e.ctx);
  const b11 = await e.h.planRequest({ project: 'FAC', requestType: 'zzz', items: 'Laptop' }, e.ctx);
  check('RQ2 type needing "Asset" refused and named; unknown type -> the real types listed; nothing planned', /requires Asset/.test(a11.ask || '') && !a11.planId && /Get IT help, Request new hardware/.test(b11.ask || '') && !b11.planId, `${S(a11)} / ${S(b11)}`);

  // RQ3 one refused (Jira's own words), one raised but its answer lost: never sent again, named; the good one made.
  e = await v7Env(modulePath, { n: 2, reqFail: ['Bad one'], reqLost: ['Lost one'] });
  const p12 = await e.h.planRequest({ project: 'FAC', requestType: 'Get IT help', items: 'Good one\nBad one\nLost one' }, e.ctx);
  const r12 = await go(e, p12);
  await e.h.continuePlan({ planId: p12.planId }, e.ctx);
  const lost12 = e.jira.issues.filter((i) => i.summary === 'Lost one').length;
  check('RQ3 refused named in Jira\'s words; lost answer never re-sent (exactly 1 "Lost one") and named', /Jira refused 1 \(1: Summary is not allowed here\)/.test(r12.receipt || '') && /answer was lost/.test(r12.receipt || '') && /"Lost one"/.test(r12.receipt || '') && lost12 === 1 && e.jira.issues.filter((i) => i.summary === 'Good one').length === 1 && r12.finished === true, `${S(r12)} lost=${lost12}`);

  // RQ4 undo raised requests: shown first, then archived (hidden, nothing erased).
  e = await v7Env(modulePath, { n: 2 });
  const p13 = await e.h.planRequest({ project: 'FAC', requestType: 'Get IT help', items: 'One\nTwo' }, e.ctx);
  await go(e, p13);
  const u13 = await e.h.planUndoJob({ fromPlanId: p13.planId }, e.ctx);
  await go(e, u13);
  const arch13 = e.jira.issues.filter((i) => ['One', 'Two'].includes(i.summary) && i.archived).length;
  check('RQ4 undo raised requests: both archived through the same card', /remove the 2 work items/.test(u13.card || '') && arch13 === 2, `${S(u13)} arch=${arch13}`);
  // SJ7 (v22c) a board NAMED by the user wins over the page's project: the board lives in PLAT, Rovo passed FAC.
  {
    const e7 = await v7Env(modulePath, { n: 2, boards: [{ id: 2, name: 'FAC board', location: { projectKey: 'FAC' } }, { id: 179, name: 'HL Sprint Test', location: { projectKey: 'PLAT' } }] });
    const p7 = await e7.h.planSprint({ project: 'FAC', op: 'create', name: 'HL Live', board: 'HL Sprint Test' }, e7.ctx);
    const a7 = await e7.h.planSprint({ project: 'FAC', op: 'create', name: 'HL Live', board: 'No Such Board' }, e7.ctx);
    check('SJ7 a named board in another project wins over the guessed project; an unknown board name still asks', /^Create sprint "HL Live" on board HL Sprint Test \(PLAT\)/.test(p7.card || '') && !a7.planId, `${S(p7)} / ${S(a7)}`);
  }
  return results;
}

// ---------- CL: v12 backlog cleanup (read-only analysis) ----------
async function runCleanSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const e = await v7Env(modulePath, { n: 12 });
  const old = new Date(Date.now() - 200 * 86400000).toISOString();
  const ann = { accountId: 'a1', displayName: 'Ann' };
  e.jira.issues.forEach((i, n) => { if (n >= 3 && n !== 5) i.assignee = ann; });
  for (const n of [0, 1, 2]) e.jira.issues[n].updated = old;
  e.jira.issues[4].summary = 'Printer on floor 2 is broken';
  e.jira.issues[7].summary = 'printer on floor 2 broken!';
  e.jira.issues[8].summary = 'Fix login page';
  e.jira.issues[9].summary = 'Update pricing page';
  e.jira.issues[10].summary = 'Printer on floor 2 is broken'; e.jira.issues[10].status = 'Closed';
  const r = await e.h.backlogCleanup({ jql: 'project = FAC', staleDays: '90' });
  const st = r.stale || {}, du = r.duplicates || {}, un = r.unowned || {};
  check('CL1 stale: exactly FAC-1..3 (not updated for 200 days) found, with a job JQL', st.count === 3 && /FAC-1 \|/.test(st.sample || '') && /FAC-3 \|/.test(st.sample || '') && !/FAC-4 \|/.test(st.sample || '') && /updated <= -90d/.test(st.jqlForJob || ''), S(r));
  const dupText = JSON.stringify(du.list || []);
  check('CL2 duplicates: FAC-5/FAC-8 grouped (FAC-5 the original); look-alikes FAC-9/FAC-10 and the Done FAC-11 not', du.groups === 1 && du.duplicateItems === 1 && /"original":"FAC-5 /.test(dupText) && /FAC-8 \(100% same words\)/.test(dupText) && !/FAC-9|FAC-10|FAC-11/.test(dupText) && du.jqlForJob === 'key in (FAC-8)', S(du));
  check('CL3 unowned: 4 open items with no assignee; read-only (nothing written, nothing stored)', un.count === 4 && /assignee is EMPTY/.test(un.jqlForJob || '') && r.openItemsRead === 11 && e.jira.log.puts.length === 0 && globalThis.__kvsStore.size === 0, S(un) + ' read=' + r.openItemsRead + ' puts=' + e.jira.log.puts.length + ' kvs=' + globalThis.__kvsStore.size);
  return results;
}

// ---------- CP: v13 bulk copy (a create job read from existing items) ----------
async function runCopySuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const created = (e) => e.jira.issues.filter((i) => Number(i.id) >= 30000);
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 8 && r && r.finished === false && !r.__threw; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  let e = await v7Env(modulePath, { n: 6 });
  e.jira.issues[0].summary = 'Onboard: laptop'; e.jira.issues[0].priority = 'High'; e.jira.issues[0].labels.add('onboarding');
  e.jira.issues[1].summary = 'Onboard: badge'; e.jira.issues[1].priority = 'Low';
  e.jira.issues[2].summary = 'Onboard: accounts | email';
  const p1 = await e.h.planCreate({ project: 'FAC', copyFrom: 'issue in (FAC-1,FAC-2,FAC-3)' }, e.ctx);
  const r1 = await go(e, p1);
  const c1 = created(e);
  const by = (s) => c1.find((i) => i.summary === s) || {};
  check('CP1 copies 3 items into the same project (same names allowed): summary, priority, labels carried; originals untouched',
    /Copying 3 work items \(FAC-1, FAC-2, FAC-3\)/.test(p1.card || p1.plan || '') && c1.length === 3 && by('Onboard: laptop').priority === 'High' && by('Onboard: laptop').labels && by('Onboard: laptop').labels.has('onboarding') && by('Onboard: badge').priority === 'Low' && by('Onboard: accounts / email').priority === 'Critical' && r1.finished === true && e.jira.issues[0].summary === 'Onboard: laptop' && e.jira.issues.length === 9,
    'plan=' + S(p1) + ' r=' + S(r1) + ' c=' + S(c1.map((i) => i.summary + '/' + i.priority)));

  e = await v7Env(modulePath, { n: 6 });
  e.jira.issues[3].type = 'Bug';
  const p2 = await e.h.planCreate({ project: 'FAC', copyFrom: 'issue in (FAC-1,FAC-4)' }, e.ctx);
  check('CP2 copying items of two work types asks which type (no guess), nothing created', /2 work types \(/.test(p2.ask || '') && !p2.planId && created(e).length === 0, S(p2));

  e = await v7Env(modulePath, { n: 6 });
  const p3 = await e.h.planCreate({ project: 'FAC', copyFrom: 'issue in (FAC-1,FAC-2)' }, e.ctx);
  await go(e, p3);
  const u3 = await e.h.planUndoJob({ fromPlanId: p3.planId }, e.ctx);
  await go(e, u3);
  const c3 = created(e);
  // CP4 a copy carries the original's files - each to ITS OWN copy - and the card says so
  e = await v7Env(modulePath, { n: 6 });
  e.jira.issues[0].summary = 'Alpha'; e.jira.issues[1].summary = 'Beta';
  e.jira.issues[0].attachments = [{ id: '601', filename: 'alpha.pdf', mimeType: 'application/pdf', size: 5, content: Buffer.from('AAAAA') }];
  e.jira.issues[1].attachments = [{ id: '602', filename: 'beta.txt', mimeType: 'text/plain', size: 4, content: Buffer.from('BBBB') }];
  const p4 = await e.h.planCreate({ project: 'FAC', copyFrom: 'issue in (FAC-1,FAC-2)' }, e.ctx);
  const r4 = await go(e, p4);
  const c4 = created(e);
  const files = (s) => ((c4.find((i) => i.summary === s) || {}).attachments || []).map((x) => x.filename + '=' + x.content.toString());
  check('CP4 copies carry their files: Alpha copy has alpha.pdf (same bytes), Beta copy has beta.txt; card and receipt say so',
    /and 2 attachments/.test(p4.card || '') && JSON.stringify(files('Alpha')) === '["alpha.pdf=AAAAA"]' && JSON.stringify(files('Beta')) === '["beta.txt=BBBB"]' && /Attachments: 2 of 2 on the copies/.test(r4.receipt || '') && r4.finished === true,
    'p=' + S(p4) + ' r=' + S(r4) + ' a=' + S(files('Alpha')) + ' b=' + S(files('Beta')));
  // CP5 Jira stored the file but the answer was lost: continue finds it on the copy - attached ONCE
  e = await v7Env(modulePath, { n: 6 });
  e.jira.issues[0].attachments = [{ id: '603', filename: 'gamma.pdf', mimeType: 'application/pdf', size: 3, content: Buffer.from('GGG') }];
  e.jira.cfg.attachLost = true;
  const p5 = await e.h.planCreate({ project: 'FAC', copyFrom: 'issue in (FAC-1)' }, e.ctx);
  const r5 = await go(e, p5);
  const g = (created(e)[0] || {}).attachments || [];
  check('CP5 lost upload answer: the file is on the copy exactly once; job finished', g.length === 1 && e.jira.log.attUploads === 1 && r5.finished === true, 'files=' + g.length + ' uploads=' + e.jira.log.attUploads + ' r=' + S(r5));

  check('CP3 undo of a copy archives the 2 copies; the originals stay', c3.length === 2 && c3.every((i) => i.archived) && !e.jira.issues[0].archived && !e.jira.issues[1].archived, 'u=' + S(u3) + ' c=' + S(c3.map((i) => i.key + ':' + !!i.archived)));
  return results;
}

// ---------- MV: v14 move work items between projects ----------
async function runMoveSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 8 && r && r.finished === false && !r.__threw && !r.refused; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const proj = (e, n) => e.jira.issues[n].project || 'FAC';
  let e = await v7Env(modulePath, { n: 6 });
  const p1 = await e.h.planMove({ jql: 'issue in (FAC-1,FAC-2,FAC-3,FAC-4)', project: 'PLAT' }, e.ctx);
  const r1 = await go(e, p1);
  check('MV1 4 items to PLAT as Task: 3 moved, the 1 Jira refused named; receipt read back by id; FAC-5 untouched',
    /Move 4 work items \(FAC-1, FAC-2, FAC-3, FAC-4\) from FAC to PLAT as Task/.test(p1.card || '') && [0, 1, 2].every((n) => proj(e, n) === 'PLAT') && proj(e, 3) === 'FAC' && proj(e, 4) === 'FAC' && r1.finished === true && /3 of 4 work items are in PLAT/.test(r1.receipt || '') && /Jira refused to move 1/.test(r1.receipt || ''),
    'p=' + S(p1) + ' r=' + S(r1));
  const u1 = await e.h.planUndoJob({ fromPlanId: p1.planId }, e.ctx);
  const ru = await go(e, u1);
  check('MV3 undo moves exactly the 3 moved items back to FAC as Task (not the refused one); receipt read back',
    /move 3 work items back to FAC as Task/.test(u1.card || '') && [0, 1, 2, 3].every((n) => proj(e, n) === 'FAC' && e.jira.issues[n].type === 'Task') && ru.finished === true && /3 of 3 work items are in FAC/.test(ru.receipt || ''),
    'u=' + S(u1) + ' r=' + S(ru));

  e = await v7Env(modulePath, { n: 6 });
  e.jira.cfg.moveSlow = true;
  const p2 = await e.h.planMove({ jql: 'issue in (FAC-1,FAC-2,FAC-3)', project: 'PLAT' }, e.ctx);
  const r2 = await go(e, p2);
  check('MV2 Jira still running the move: the job waits and asks again - the move is sent ONCE, all 3 arrive',
    e.jira.log.moveCalls === 1 && [0, 1, 2].every((n) => proj(e, n) === 'PLAT') && r2.finished === true, 'calls=' + e.jira.log.moveCalls + ' r=' + S(r2));

  e = await v7Env(modulePath, { n: 6 });
  e.jira.issues[1].type = 'Bug';
  e.jira.issues[2].type = 'Sub-task';
  const a4 = await e.h.planMove({ jql: 'issue in (FAC-1,FAC-2)', project: 'PLAT' }, e.ctx);
  const b4 = await e.h.planMove({ jql: 'issue in (FAC-3)', project: 'PLAT' }, e.ctx);
  check('MV4 two work types: asks which type (no guess); a sub-task: asks to move its parent; nothing planned or moved',
    /2 work types \(/.test(a4.ask || '') && /sub-task/.test(b4.ask || '') && !a4.planId && !b4.planId && !e.jira.log.moveCalls, 'a=' + S(a4) + ' b=' + S(b4));
  return results;
}

// ---------- JB: v16 job list (the admin page) ----------
async function runJobsSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 8 && r && r.finished === false && !r.__threw; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const e = await v7Env(modulePath, { n: 5 });
  const a = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x' }, e.ctx);
  await go(e, a);
  const cr = await e.h.planCreate({ project: 'FAC', items: 'New desk\nNew chair' }, e.ctx);
  await go(e, cr);
  const never = await e.h.planAddLabel({ jql: 'project = FAC', label: 'never-run' }, e.ctx);
  // make the order certain AND opposite to storage order: the job whose id sorts first ran two hours ago, the other one hour ago
  const [olderId, newerId] = [a.planId.split('.')[0], cr.planId.split('.')[0]].sort();
  const realWhen = {}; // v31k12: kept so JB3 can put each job's real time window back before its undo
  for (const [id, ago] of [[olderId, 7200000], [newerId, 3600000]]) { const k = 'plan:' + String(id).split('.')[0]; const s = JSON.parse(globalThis.__kvsStore.get(k)); realWhen[k] = s.lastAppliedAt; s.lastAppliedAt = Date.now() - ago; globalThis.__kvsStore.set(k, JSON.stringify(s)); }
  const l = await e.h.listJobs();
  const jobs = (l && l.jobs) || [];
  const labSt = JSON.parse(globalThis.__kvsStore.get('plan:' + a.planId.split('.')[0]));
  const labOpen = labSt.sealed ? await openSealedForTest(a.planId, labSt.sealed).catch(() => ({})) : labSt;
  const whatOf = (id) => (id === a.planId.split('.')[0] ? /^Add label "x"$/ : /^Create work items 2 in FAC/);
  check('JB1 job list: the 2 accepted jobs, newest first (order set opposite to storage order), each with its read-back result; the never-accepted plan left out',
    jobs.length === 2 && jobs[0].planId === newerId && jobs[1].planId === olderId && whatOf(newerId).test(jobs[0].what) && whatOf(olderId).test(jobs[1].what) && jobs.every((j) => j.status === 'Finished' && j.result.length > 10) && ((labOpen.lastReceipt || {}).receipt || '').length > 10 && !jobs.some((j) => j.planId === never.planId),
    S(jobs.map((j) => j.what.slice(0, 40) + '|' + j.status + '|' + j.result.length)));
  check('JB2 the job list carries no account id or person: nothing about who ran a job', !/user-1|accountId/.test(JSON.stringify(l)), S(l));
  // JB3 undo the label job FROM THE CHAT: the page must show it Undone, and the undo itself is marked isUndo (no button).
  // v31k12 (found by the not-ours fix): JB1 moved each job's lastAppliedAt 1-2 hours into the past to test the order,
  // which put the job's own Jira history OUTSIDE its time window - the undo then matched nothing (done=0, notOurs=4) and
  // the old code still showed "Undone". The real window is put back first, so this undo really puts the items back.
  for (const [k, t] of Object.entries(realWhen)) { const s = JSON.parse(globalThis.__kvsStore.get(k)); s.lastAppliedAt = t; globalThis.__kvsStore.set(k, JSON.stringify(s)); }
  const u = await e.h.planUndoJob({ fromPlanId: a.planId }, e.ctx);
  await go(e, u);
  const l3 = await e.h.listJobs();
  const lab = ((l3 && l3.jobs) || []).find((j) => j.planId === a.planId.split('.')[0]) || {};
  const und = ((l3 && l3.jobs) || []).find((j) => j.planId === u.planId.split('.')[0]) || {};
  const jb3Labels = e.jira.issues.filter((i) => i.labels.has('x')).length;
  check('JB3 a job undone from the chat shows Undone on the page; the undo row is marked isUndo; the label is really gone', lab.undone === true && und.isUndo === true && und.status === 'Finished' && jb3Labels === 0, S({ lab, und, jb3Labels }));
  return results;
}

// ---------- AT: v17 read a file attached to a work item ----------
function tinyPdf(words) {
  const stream = 'BT /F1 18 Tf 20 100 Td (' + words + ') Tj ET';
  return Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n4 0 obj << /Length ' + stream.length + ' >> stream\n' + stream + '\nendstream endobj\n5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');
}
async function runAttachSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const e = await v7Env(modulePath, { n: 5 });
  const csv = Buffer.from('key,summary\nA-1,Order chairs\nA-2,Fix lights\n', 'utf8');
  const pdf = tinyPdf('Hello Heavy Lifter');
  e.jira.issues[0].attachments = [{ id: '501', filename: 'items.csv', mimeType: 'text/csv', size: csv.length, content: csv }];
  e.jira.issues[1].attachments = [{ id: '502', filename: 'guide.pdf', mimeType: 'application/pdf', size: pdf.length, content: pdf }];
  e.jira.issues[2].attachments = [
    { id: '503', filename: 'photo.png', mimeType: 'image/png', size: 10, content: Buffer.from('x') },
    { id: '504', filename: 'huge.pdf', mimeType: 'application/pdf', size: 3 * 1024 * 1024, content: Buffer.from('x') }];
  const r1 = await e.h.readAttachment({ issueKey: 'FAC-1' });
  check('AT1 a CSV attachment is read as text: 2 rows, its header, its lines', r1.rows === 2 && r1.header === 'key,summary' && /A-2,Fix lights/.test(r1.text || ''), S(r1));
  const r2 = await e.h.readAttachment({ issueKey: 'FAC-2' });
  check('AT2 a PDF attachment is read by the real PDF reader: 1 page, its words', r2.pages === 1 && r2.pagesRead === 1 && /Hello Heavy Lifter/.test(r2.text || '') && !r2.note, S(r2));
  const before = e.jira.log.attDownloads || 0;
  const a3 = await e.h.readAttachment({ issueKey: 'FAC-3' });
  const b3 = await e.h.readAttachment({ issueKey: 'FAC-3', file: 'photo' });
  const c3 = await e.h.readAttachment({ issueKey: 'FAC-3', file: 'huge' });
  check('AT3 two files: asks which (both listed); an image: says it cannot read it; a 3 MB file: refused BEFORE any download',
    /has 2 attachments/.test(a3.ask || '') && (a3.files || []).length === 2 && /cannot read/.test(b3.note || '') && /up to 2 MB/.test(c3.note || '') && (e.jira.log.attDownloads || 0) === before,
    S({ a3, b3, c3, downloads: (e.jira.log.attDownloads || 0) - before }));
  return results;
}

// ---------- EX: v18 CSV export attached to a work item ----------
async function runExportSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 8 && r && r.finished === false && !r.__threw && !r.refused; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const csvOf = (e, n) => ((e.jira.issues[n].attachments || []).filter((x) => /^heavy-lifter-export-/.test(x.filename)));
  let e = await v7Env(modulePath, { n: 5 });
  e.jira.issues[2].summary = 'Fix "A", then B';
  const p1 = await e.h.planExport({ jql: 'project = FAC', attachTo: 'FAC-1' }, e.ctx);
  const r1 = await go(e, p1);
  const files = csvOf(e, 0);
  const text = files.length ? files[0].content.toString('utf8') : '';
  const lines = text.split('\r\n').filter(Boolean);
  check('EX1 export of 5 items: one card, ONE csv on FAC-1 with a header + 5 rows, quotes/commas escaped, receipt read back',
    /Export 5 work items/.test(p1.card || '') && files.length === 1 && lines.length === 6 && /^Key,Summary,Type,Status/.test(lines[0]) && text.includes('"Fix ""A"", then B"') && r1.finished === true && /with 5 work items .* is attached to FAC-1/.test(r1.receipt || ''),
    'p=' + S(p1) + ' r=' + S(r1) + ' lines=' + lines.length);
  const u = await e.h.planUndoJob({ fromPlanId: p1.planId }, e.ctx);
  const ru = await go(e, u);
  check('EX2 undo deletes the exported file (read back: gone)', /Undo the export: remove the exported file "heavy-lifter-export-/.test(u.card || '') && csvOf(e, 0).length === 0 && /no longer attached/.test(ru.receipt || ''), 'u=' + S(u) + ' r=' + S(ru));

  e = await v7Env(modulePath, { n: 2001 });
  const big = await e.h.planExport({ jql: 'project = FAC', attachTo: 'FAC-1' }, e.ctx);
  const nokey = await e.h.planExport({ jql: 'project = FAC' }, e.ctx);
  check('EX3 over 2000 items: refused with the count; no target item: asks; nothing planned', /2001 items match; I export up to 2000/.test(big.tooBig || '') && /Which work item should the CSV/.test(nokey.ask || '') && !big.planId && !nokey.planId, S({ big, nokey }));

  e = await v7Env(modulePath, { n: 5 });
  e.jira.cfg.attachLost = true;
  const p4 = await e.h.planExport({ jql: 'project = FAC', attachTo: 'FAC-1' }, e.ctx);
  const r4 = await go(e, p4);
  check('EX4 Jira attached the file but the answer was lost: continue finds it - the file exists ONCE', csvOf(e, 0).length === 1 && e.jira.log.attUploads === 1 && r4.finished === true, 'uploads=' + e.jira.log.attUploads + ' files=' + csvOf(e, 0).length + ' r=' + S(r4));
  return results;
}

// ---------- TW: v20 team words (Jira saved filters) ----------
async function runWordsSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 8 && r && r.finished === false && !r.__threw && !r.refused; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const e = await v7Env(modulePath, { n: 5 });
  const word = () => (e.jira.log.filters || []).find((f) => /urgent$/.test(f.name)) || {};
  const p1 = await e.h.planTeamWord({ phrase: 'urgent', meaning: 'priority = Critical' }, e.ctx);
  const r1 = await go(e, p1);
  check('TW1 teach: one card (only you, live count); a PRIVATE Jira filter "Team word: urgent" with that JQL; read back',
    /Remember the team word "urgent" = priority = Critical \(5 work items match it now\).*only you/.test(p1.card || '') && word().name === 'Team word: urgent' && word().jql === 'priority = Critical' && JSON.stringify(word().sharePermissions) === '[]' && r1.finished === true,
    'p=' + S(p1) + ' f=' + S(word()));
  e.jira.log.filters.push({ id: '9500', name: 'Team word: rush', jql: 'priority = Low', owner: { accountId: 'other-9', displayName: 'Mitch' }, sharePermissions: [{ type: 'loggedin' }] });
  const l2 = await e.h.teamWords({}, e.ctx);
  check('TW2 list: your word is in "yours"; another person\'s shared word is only in "fromOthers" (never auto-used)',
    (l2.yours || []).length === 1 && l2.yours[0].phrase === 'urgent' && (l2.fromOthers || []).length === 1 && l2.fromOthers[0].madeBy === 'Mitch', S(l2));
  const p3 = await e.h.planTeamWord({ phrase: 'urgent', meaning: 'priority in (Critical, High)' }, e.ctx);
  await go(e, p3);
  const changed = { ...word() };
  const u3 = await e.h.planUndoJob({ fromPlanId: p3.planId }, e.ctx);
  await go(e, u3);
  check('TW3 change: card shows from/to; new JQL saved with the old meaning in its history; undo puts the old meaning back',
    /Change the team word "urgent" from: priority = Critical - to: priority in \(Critical, High\)/.test(p3.card || '') && changed.jql === 'priority in (Critical, High)' && /was priority = Critical/.test(changed.description || '') && word().jql === 'priority = Critical',
    'p=' + S(p3) + ' changed=' + S(changed) + ' now=' + S(word()));
  const p4 = await e.h.planTeamWord({ phrase: 'urgent', forget: 'true' }, e.ctx);
  await go(e, p4);
  const retired = { ...word() };
  const l4 = await e.h.teamWords({}, e.ctx);
  const u4 = await e.h.planUndoJob({ fromPlanId: p4.planId }, e.ctx);
  await go(e, u4);
  check('TW4 forget RETIRES (filter kept, renamed, meaning kept; not in "yours"); undo brings it back',
    retired.name === 'Team word (retired): urgent' && retired.jql === 'priority = Critical' && !(l4.yours || []).length && word().name === 'Team word: urgent',
    'retired=' + S(retired) + ' list=' + S(l4) + ' now=' + S(word()));
  const bad = await e.h.planTeamWord({ phrase: 'broken', meaning: 'priority = = x' }, e.ctx);
  const none = await e.h.planTeamWord({ phrase: '', meaning: 'priority = High' }, e.ctx);
  check('TW5 a meaning Jira cannot read is refused before any card; an empty phrase is asked for', /does not understand that meaning/.test(bad.ask || '') && !bad.planId && /Which word or phrase/.test(none.ask || '') && !none.planId, S({ bad, none }));
  return results;
}

// ---------- FM: v21 read the forms on a work item ----------
async function runFormsSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const e = await v7Env(modulePath, { n: 4 });
  e.jira.issues[0].forms = [{ id: 'f-1', name: 'Laptop request', submitted: true, answers: [{ label: 'Which laptop?', answer: '', choice: 'MacBook Pro', fieldKey: 'q1' }, { label: 'Needed by', answer: '2026-12-20', fieldKey: 'q2' }] },
    { id: 'f-2', name: 'Security check', submitted: false, answers: [{ label: 'Badge photo taken?', answer: 'No', fieldKey: 'q9' }] }];
  const r1 = await e.h.readForms({ issueKey: 'FAC-1' });
  const lap = (r1.results || []).find((x) => x.form === 'Laptop request') || {};
  check('FM1 both forms read: names, submitted flag, every question with its answer (a choice answer included)',
    r1.forms === 2 && r1.read === 2 && lap.submitted === true && JSON.stringify(lap.answers) === JSON.stringify([{ question: 'Which laptop?', answer: 'MacBook Pro' }, { question: 'Needed by', answer: '2026-12-20' }]), S(r1));
  const r2 = await e.h.readForms({ issueKey: 'FAC-1', form: 'security' });
  const r3 = await e.h.readForms({ issueKey: 'FAC-2' });
  check('FM2 a named form only; an item with no forms says so', r2.read === 1 && r2.results[0].form === 'Security check' && /has no forms/.test(r3.note || ''), S({ r2, r3 }));
  return results;
}

// ---------- PV: v22 privacy - the job's own words are stored only sealed, under a key that lives in the planId ----------
// Known-good: names typed into JQL, comments, create lines and text edits never appear in storage; a planId without its
// key or with a changed key runs nothing; the job page can undo a label job but sends a comment undo back to the chat.
// Known-bad controls below (no seal / no missing-key refusal / wrong key accepted / page undo of a comment) must go red.
const openSealedForTest = async (planId, blob) => {
  const { createDecipheriv } = await import('node:crypto');
  const tok = JSON.parse(Buffer.from(String(planId).split('.')[1], 'base64url').toString('utf8'));
  const k = Buffer.from(tok.k, 'base64url'); const b = Buffer.from(blob, 'base64url');
  const d = createDecipheriv('aes-256-gcm', k, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
};
async function runPrivacySuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 8 && r && r.finished === false && !r.__threw; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const e = await v7Env(modulePath, { n: 4, directory: [{ accountId: 'acc-dana-s', displayName: 'Dana Smith' }] });
  const lab = await e.h.planAddLabel({ jql: 'project = FAC AND assignee = "acc-dana-s"', label: 'x' }, e.ctx);
  const com = await e.h.planComment({ jql: 'project = FAC', text: 'Call Dana Smith about this' }, e.ctx);
  const cre = await e.h.planCreate({ project: 'FAC', items: 'Call Dana Smith about the printer\nOrder Dana Smith a chair' }, e.ctx);
  const txt = await e.h.planEditText({ jql: 'project = FAC', field: 'summary', op: 'set', text: 'Ask Dana Smith' }, e.ctx);
  const rl = await go(e, lab); const rc = await go(e, com);
  const dump = () => [...globalThis.__kvsStore.entries()].map(([k, v]) => k + '=' + v).join('\n');
  const all = [lab, com, cre, txt];
  check('PV1 names typed into a job (JQL with an account id, comment text, create lines, a text edit) are nowhere in storage - run or only planned; every planId carries its key',
    all.every((j) => j && j.planId && j.planId.includes('.') && j.card) && rl && !rl.__threw && rc && !rc.__threw && !/Dana|acc-dana/.test(dump()),
    S({ ids: all.map((j) => j && j.planId && j.planId.length), rl: rl && rl.receipt, leak: (dump().match(/.{0,60}(Dana|acc-dana).{0,20}/) || [''])[0] }));
  // the words are really there, sealed: the planId's key opens them (so the job can run and be undone)
  const raw = JSON.parse(globalThis.__kvsStore.get('plan:' + cre.planId.split('.')[0]));
  const shard = JSON.parse(globalThis.__kvsStore.get('plan:' + cre.planId.split('.')[0] + ':items:0'));
  const lines = await openSealedForTest(cre.planId, shard.sealed).catch(() => null);
  check('PV1b the create lines are kept sealed, and only the planId key opens them', typeof raw.sealed === 'string' && Array.isArray(lines) && lines[0] === 'Call Dana Smith about the printer', S({ sealed: typeof raw.sealed, lines }));
  const before = e.jira.issues.length;
  const r2 = await e.h.continuePlan({ planId: com.planId.split('.')[0] }, e.ctx);
  const r2b = await e.h.runPlan({ planId: cre.planId.split('.')[0], whatWillHappen: cre.card }, e.ctx);
  check('PV2 a planId missing its key runs nothing (continue and run both refused, nothing created)', /missing its last part/.test((r2 && r2.blocked) || '') && /missing its last part|did not show/.test((r2b && r2b.blocked) || '') && e.jira.issues.length === before, S({ r2, r2b }));
  let tok = {}; try { tok = JSON.parse(Buffer.from(cre.planId.split('.')[1] || '', 'base64url').toString('utf8')); } catch (err) { tok = {}; }
  const forged = cre.planId.split('.')[0] + '.' + Buffer.from(JSON.stringify({ ...tok, k: Buffer.alloc(32, 7).toString('base64url') })).toString('base64url');
  const r3 = await e.h.continuePlan({ planId: forged }, e.ctx);
  check('PV3 a planId with a changed key runs nothing', /incomplete or was changed/.test((r3 && r3.blocked) || '') && e.jira.issues.length === before, S(r3));
  // The job page passes only the storage id (no key): a label undo works, a comment undo is sent back to the chat.
  const pu = await e.h.planUndoJob({ fromPlanId: com.planId.split('.')[0] }, e.ctx);
  const pl = await e.h.planUndoJob({ fromPlanId: lab.planId.split('.')[0] }, e.ctx);
  const ru = pl && pl.planId ? await go(e, pl) : null;
  check('PV4 from the job page (no key): a label job undoes fully; a comment job is sent back to the chat that holds its key',
    /sealed/.test((pu && pu.ask) || '') && ru && !ru.__threw && ru.undone === 3, S({ pu, ru }));
  const l = await e.h.listJobs();
  const labRow = ((l && l.jobs) || []).find((j) => j.planId === lab.planId.split('.')[0]) || {};
  check('PV5 the job page shows sealed jobs with numbers only - no names', !/Dana|acc-dana/.test(JSON.stringify(l)) && /Details are sealed/.test(labRow.result || ''), S(labRow));
  return results;
}

// ---------- AK: v22d fixes for the Codex review of 2026-12-12 (research/codex-v22-attack.txt) ----------
async function runAttackFixSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 8 && r && r.finished === false && !r.__threw; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const dump = () => [...globalThis.__kvsStore.entries()].map(([k, v]) => k + '=' + v).join('\n');

  // AK1 (#3) an undo plan copies the job's field values; they stay sealed.
  let e = await v7Env(modulePath, { n: 4 });
  e.jira.cfg.resolutions = [{ id: '4', name: 'Fixed' }];
  const st = await e.h.planMoveStatus({ jql: 'project = FAC', status: 'Done', fields: 'Resolution = Fixed; Root cause = Dana Smith broke it' }, e.ctx);
  await go(e, st);
  const un = await e.h.planUndoJob({ fromPlanId: st.planId }, e.ctx);
  check('AK1 an undo plan of a status job with field values stores none of those words readable', st.planId && un && un.planId && !/Dana/.test(dump()), S({ un, leak: (dump().match(/.{0,60}Dana.{0,20}/) || [''])[0] }));

  // AK2 (#5) a status check while a part runs answers "busy" and writes nothing; a planId without its key writes nothing.
  e = await v7Env(modulePath, { n: 4 });
  const lb = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x' }, e.ctx);
  await go(e, lb);
  const rand = lb.planId.split('.')[0];
  const before = globalThis.__kvsStore.get('plan:' + rand);
  globalThis.__kvsStore.set('lock:' + rand, JSON.stringify(Date.now() + 20000)); // a live call holds the job
  const s1 = await e.h.jobStatus({ planId: lb.planId }, e.ctx);
  const same1 = globalThis.__kvsStore.get('plan:' + rand) === before;
  globalThis.__kvsStore.delete('lock:' + rand);
  const s2 = await e.h.jobStatus({ planId: rand }, e.ctx);
  const same2 = globalThis.__kvsStore.get('plan:' + rand) === before;
  check('AK2 status during a running part says busy and saves nothing; a status with a truncated planId saves nothing', s1 && s1.busy === true && same1 && s2 && same2, S({ s1, s2, same1, same2 }));

  // AK3 (#6) two callers that both saw the same expired lock: exactly one gets it.
  e = await v7Env(modulePath, { n: 2 });
  const lp = await e.h.planAddLabel({ jql: 'project = FAC', label: 'y' }, e.ctx);
  const r3 = lp.planId.split('.')[0];
  const planObj = JSON.parse(globalThis.__kvsStore.get('plan:' + r3));
  globalThis.__kvsStore.set('lock:' + r3, JSON.stringify(Date.now() - 1000)); // left by a crashed call
  let release; const wait = new Promise((res) => { release = res; });
  globalThis.__kvsGate = { key: 'lock:' + r3, wait, used: false };   // B reads the expired lock, then pauses
  const pB = e.h.__test.takeLock(lp.planId, planObj);
  await new Promise((res) => setTimeout(res, 5));
  const a = await e.h.__test.takeLock(lp.planId, planObj);            // A runs to the end meanwhile
  release();
  const b = await pB;
  globalThis.__kvsGate = null;
  check('AK3 two callers that saw the same expired lock: exactly one of them gets the job', (a === true) !== (b === true), S({ a, b }));

  // AK4 (#2) a new plan's words are never written readable - not even before planOnly finishes.
  e = await v7Env(modulePath, { n: 3 });
  globalThis.__kvsWrites = [];
  await e.h.planComment({ jql: 'project = FAC', text: 'Call Dana Smith' }, e.ctx);
  await e.h.planCreate({ project: 'FAC', items: 'Ask Dana Smith\nBook room' }, e.ctx);
  const leaked = (globalThis.__kvsWrites || []).filter((w) => /Dana/.test(w));
  check('AK4 no storage write of a new plan ever holds its words readable (sealed at the first write)', globalThis.__kvsWrites.length > 0 && leaked.length === 0, S({ writes: globalThis.__kvsWrites.length, leak: leaked[0] && leaked[0].slice(0, 120) }));

  // AK5 (#2) a create list too big to store safely is refused before anything is stored.
  e = await v7Env(modulePath, { n: 1 });
  const big = Array.from({ length: 700 }, (_, i) => `Item ${i} ` + 'x'.repeat(240)).join('\n');
  const keysBefore = globalThis.__kvsStore.size;
  const bp = await e.h.planCreate({ project: 'FAC', items: big }, e.ctx);
  check('AK5 a create list over the safe size asks to split it and stores nothing', /too long to keep safely/.test((bp && bp.ask) || '') && !bp.planId && globalThis.__kvsStore.size === keysBefore, S(bp));

  // AK6 (#12, round 2) every page of boards is read before "exactly one": a second "Shared" board on page 2 makes it ask,
  // by name alone and through the project.
  e = await v7Env(modulePath, { n: 2, boardPages: [[{ id: 179, name: 'Shared', location: { projectKey: 'PLAT' } }], [{ id: 180, name: 'Shared', location: { projectKey: 'OPS' } }]] });
  const p6 = await e.h.planSprint({ op: 'create', name: 'Z', board: 'Shared' }, e.ctx);
  e = await v7Env(modulePath, { n: 2, boardPages: [[{ id: 2, name: 'Shared', location: { projectKey: 'FAC' } }], [{ id: 3, name: 'Shared', location: { projectKey: 'FAC' } }]] });
  const p6b = await e.h.planSprint({ project: 'FAC', op: 'create', name: 'Z', board: 'Shared' }, e.ctx);
  check('AK6 a board name is trusted only after every page of boards was read (named and project paths)', !p6.planId && /2 scrum boards are called/.test(p6.ask || '') && !p6b.planId, S({ p6, p6b }));

  // AK7 (#5, round 2) a status check that read the plan, then waited, cannot save that stale copy over an undo plan made meanwhile.
  e = await v7Env(modulePath, { n: 4 });
  const lb7 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'z' }, e.ctx);
  await go(e, lb7);
  const r7 = lb7.planId.split('.')[0];
  let rel7; const w7 = new Promise((res) => { rel7 = res; });
  globalThis.__kvsGate = { key: 'plan:' + r7, wait: w7, used: false };
  const pS = e.h.jobStatus({ planId: lb7.planId }, e.ctx);
  await new Promise((res) => setTimeout(res, 5));
  const u7 = await e.h.planUndoJob({ fromPlanId: lb7.planId }, e.ctx);
  rel7(); const s7 = await pS; globalThis.__kvsGate = null;
  const st7 = JSON.parse(globalThis.__kvsStore.get('plan:' + r7));
  check('AK7 a status check paused after its read does not erase an undo plan made meanwhile', u7 && u7.planId && st7.undoPlanId === u7.planId.split('.')[0], S({ s7: s7 && s7.status, undoPlanId: st7.undoPlanId, u7: u7 && u7.planId }));

  // AK8 (#6, round 2) Forge expired A's lock key and B took it: A finishing late must not delete B's lock.
  e = await v7Env(modulePath, { n: 2 });
  const lp8 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'q' }, e.ctx);
  const r8 = lp8.planId.split('.')[0];
  const p8 = JSON.parse(globalThis.__kvsStore.get('plan:' + r8));
  const modB = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  const a8 = await e.h.__test.takeLock(lp8.planId, p8);
  globalThis.__kvsStore.delete('lock:' + r8);
  const b8 = await modB.__test.takeLock(lp8.planId, p8);
  await e.h.__test.dropLock(lp8.planId);
  check('AK8 a lock re-taken by another call after expiry is not deleted by its old owner', a8 === true && b8 === true && globalThis.__kvsStore.has('lock:' + r8), S({ a8, b8, has: globalThis.__kvsStore.has('lock:' + r8) }));

  // AK9 (v31k17, third review) E reads a crashed call's lock and pauses; storage drops that lock and D takes the job's
  // FIRST lock key fresh; then E carries on and steps over. Exactly one of D and E may hold the job.
  e = await v7Env(modulePath, { n: 2 });
  const lp9 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'w' }, e.ctx);
  const r9 = lp9.planId.split('.')[0];
  const p9 = JSON.parse(globalThis.__kvsStore.get('plan:' + r9));
  globalThis.__kvsStore.set('lock:' + r9, JSON.stringify(Date.now() - 1000)); // left by a crashed call
  let rel9; const w9 = new Promise((res) => { rel9 = res; });
  globalThis.__kvsGate = { key: 'lock:' + r9, wait: w9, used: false };       // E reads the crashed lock, then pauses
  const pE = e.h.__test.takeLock(lp9.planId, p9);
  await new Promise((res) => setTimeout(res, 5));
  globalThis.__kvsStore.delete('lock:' + r9);                                // storage drops the crashed lock
  const modD = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  const d9 = await modD.__test.takeLock(lp9.planId, p9);                     // D takes the first key fresh
  rel9();
  const e9 = await pE;
  globalThis.__kvsGate = null;
  check('AK9 a caller that paused on a crashed lock while another took the job fresh does not also get it', (d9 === true) !== (e9 === true), S({ d9, e9, keys: [...globalThis.__kvsStore.keys()].filter((k) => k.startsWith('lock:')) }));

  // ---- AK10-AK18: the third Codex audit of 2026-12-14 (research/codex-audit3-full-20261214.md), its probes ported ----
  const readP = (p) => JSON.parse(globalThis.__kvsStore.get('plan:' + p.split('.')[0]));
  // v31k24: a comment job started before v31k24 has no stamp and keeps the text-and-time rule; AK32/38/40/41 test that rule.
  const legacy = (p) => { const k = 'plan:' + p.planId.split('.')[0]; const st = JSON.parse(globalThis.__kvsStore.get(k)); delete st.commentStamp; globalThis.__kvsStore.set(k, JSON.stringify(st)); };
  const cbody = (t) => JSON.stringify({ body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] } });
  const labelN = (env, l) => env.jira.issues.filter((x) => x.labels.has(l)).length;
  const editL = (env, ref, l, op = 'add') => env.jira.request('/rest/api/3/issue/' + ref, { method: 'PUT', body: JSON.stringify({ update: { labels: [{ [op]: l }] } }) }, 'user');
  const tick = () => new Promise((res) => setTimeout(res, 10));

  // AK10 (#5) A holds slot 1 (slot 0 was a crashed lock, since dropped); B takes slot 0 fresh but cannot READ slot 1:
  // B must step back, not assume nobody holds it.
  e = await v7Env(modulePath, { n: 2 });
  const lp10 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'l10' }, e.ctx);
  const r10 = lp10.planId.split('.')[0]; const s10 = readP(lp10.planId);
  globalThis.__kvsStore.set('lock:' + r10, JSON.stringify(Date.now() - 1000));
  const a10 = await e.h.__test.takeLock(lp10.planId, s10);
  globalThis.__kvsStore.delete('lock:' + r10);
  const mod10 = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  globalThis.__kvsGetFail = 'lock:' + r10 + ':1';
  const b10 = await mod10.__test.takeLock(lp10.planId, s10);
  globalThis.__kvsGetFail = null;
  check('AK10 a lock slot that cannot be read counts as held: the second caller steps back', a10 === true && b10 === false, S({ a10, b10 }));

  // AK11 (#9) six crashed calls left six expired lock keys (Forge may keep them up to 48 h): the job can still be taken.
  e = await v7Env(modulePath, { n: 2 });
  const lp11 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'l11' }, e.ctx);
  const r11 = lp11.planId.split('.')[0];
  for (let i = 0; i < 6; i++) globalThis.__kvsStore.set('lock:' + r11 + (i ? ':' + i : ''), JSON.stringify((Date.now() - 3600000) + '|crashed' + i));
  const t11 = await e.h.__test.takeLock(lp11.planId, readP(lp11.planId));
  check('AK11 six expired lock keys left by crashed calls do not lock the job out', t11 === true, S({ t11 }));

  // AK12 (#2) undo ran (1 item left: changed later); a NEW undo is only shown; "continue" on the job must still be refused.
  e = await v7Env(modulePath, { n: 5 });
  const p12 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'l12' }, e.ctx); await go(e, p12);
  await editL(e, 'FAC-1', 'unrelated');
  const u12 = await e.h.planUndoJob({ fromPlanId: p12.planId }, e.ctx); await go(e, u12);
  const left12 = labelN(e, 'l12'); await e.h.jobStatus({ planId: p12.planId }, e.ctx);
  const n12 = await e.h.planUndoJob({ fromPlanId: p12.planId }, e.ctx);
  const c12 = await e.h.continuePlan({ planId: p12.planId }, e.ctx);
  check('AK12 a second undo that is only shown does not reopen an undone job: continue refused, no label comes back', /has been undone/.test((c12 && c12.blocked) || '') && labelN(e, 'l12') === left12, S({ n12: n12 && (n12.planId || n12.cannotUndo || n12.ask), c12, left12, now: labelN(e, 'l12') }));

  // AK13 (#3) "continue" read the job's undo as only shown, paused; the undo then ran to the end; continue resumes.
  e = await v7Env(modulePath, { n: 5 });
  const p13 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'l13' }, e.ctx); await go(e, p13);
  await editL(e, 'FAC-1', 'l13', 'remove'); await e.h.jobStatus({ planId: p13.planId }, e.ctx);
  const u13 = await e.h.planUndoJob({ fromPlanId: p13.planId }, e.ctx);
  let rel13; globalThis.__kvsGate = { key: 'plan:' + u13.planId.split('.')[0], used: false, wait: new Promise((res) => { rel13 = res; }) };
  const pc13 = e.h.continuePlan({ planId: p13.planId }, e.ctx); await tick();
  const gated13 = globalThis.__kvsGate.used;
  const ur13 = await go(e, u13); const after13 = labelN(e, 'l13');
  rel13(); const c13 = await pc13; globalThis.__kvsGate = null;
  check('AK13 an undo that starts while "continue" is between its check and its run: no label comes back', gated13 && ur13 && ur13.finished === true && after13 === 0 && labelN(e, 'l13') === 0, S({ gated13, after13, now: labelN(e, 'l13'), c13: c13 && (c13.blocked || c13.note || c13.receipt) }));

  // AK14 (#4) undo planner A read the job, paused; B planned AND finished an undo; A resumes: no new plan over B's.
  e = await v7Env(modulePath, { n: 5 });
  const p14 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'l14' }, e.ctx); await go(e, p14);
  let rel14; globalThis.__kvsGate = { key: 'plan:' + p14.planId.split('.')[0], used: false, wait: new Promise((res) => { rel14 = res; }) };
  const pa14 = e.h.planUndoJob({ fromPlanId: p14.planId }, e.ctx); await tick();
  const b14 = await e.h.planUndoJob({ fromPlanId: p14.planId }, e.ctx); const rb14 = await go(e, b14);
  rel14(); const a14 = await pa14; globalThis.__kvsGate = null;
  const ptr14 = readP(p14.planId).undoPlanId;
  check('AK14 a planner that read the job before another undo was made and finished makes no new plan over it', rb14 && rb14.finished === true && !(a14 && a14.planId) && ptr14 === b14.planId.split('.')[0] && labelN(e, 'l14') === 0, S({ a14, ptr14, b: b14.planId && b14.planId.split('.')[0] }));

  // AK15 (#6; v31k20) every progress check of a 700-item Jira task fails. Undo WAITS while Jira may still report it (a day
  // later too); after 14 days (Jira no longer keeps the task) undo covers every item the task changed - and leaves alone
  // a label the user put on by hand 12 hours after the task (FAC-4, which the task itself was refused).
  e = await bulkScenario(modulePath, { n: 700, bulk: 'running' });
  for (const t of Object.values(e.jira.log.tasks)) e.jira.finish(t);
  { const orig = e.jira.request; e.jira.request = (p, o, m) => (p.startsWith('/rest/api/3/bulk/queue/') ? Promise.resolve({ ok: false, status: 503, json: async () => ({}), text: async () => '' }) : orig(p, o, m)); }
  const w15 = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx);
  const since15 = readP(e.plan.planId).tasks[0].unknownSince; const fac4_15 = e.jira.issues.find((i) => i.key === 'FAC-4');
  let d15, u15, ur15; { const realNow = Date.now; try {
    Date.now = () => since15 + 12 * 3600000; e.jira.refuse.delete('FAC-4'); await editL(e, 'FAC-4', 'x');
    Date.now = () => since15 + 25 * 3600000; d15 = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx);
    Date.now = () => since15 + 15 * 24 * 3600000; u15 = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx); ur15 = u15 && u15.planId ? await go(e, u15) : null;
  } finally { Date.now = realNow; } }
  check('AK15 a task Jira never reports on: undo waits (also a day later); after 14 days it covers the task\'s items, and a hand edit 12 h later stays', /still working/.test((w15 && w15.ask) || '') && /still working/.test((d15 && d15.ask) || '') && u15 && u15.planId && ur15 && ur15.finished === true && labelN(e, 'x') === 1 && fac4_15.labels.has('x'), S({ d15: d15 && (d15.ask || d15.plan), u15: u15 && (u15.plan || u15.nothingToUndo), left: labelN(e, 'x'), fac4: fac4_15.labels.has('x') }));

  // AK16 (#8) a Jira task finishes 20 minutes after the call that sent it, with no item list: undo still finds its changes.
  e = await bulkScenario(modulePath, { n: 700, bulk: 'running' });
  const last16 = readP(e.plan.planId).lastAppliedAt; let before16, ur16;
  { const realNow = Date.now; Date.now = () => last16 + 20 * 60000; try { e.jira.cfg.bulkPartialNoList = true; for (const t of Object.values(e.jira.log.tasks)) e.jira.finish(t); before16 = labelN(e, 'x'); const u16 = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx); ur16 = u16 && u16.planId ? await go(e, u16) : u16; } finally { Date.now = realNow; } }
  check('AK16 a task that finished long after its call: undo matches its changes (0 left)', before16 > 0 && ur16 && ur16.finished === true && labelN(e, 'x') === 0, S({ before16, left: labelN(e, 'x'), ur16: ur16 && (ur16.receipt || ur16.nothingToUndo) }));

  // AK17 (#10) items recorded by a no-list task (ids) and then edited one by one (were keys): each item counted once.
  e = await bulkScenario(modulePath, { n: 700, bulk: 'running' }); e.jira.cfg.bulkPartialNoList = true;
  for (const t of Object.values(e.jira.log.tasks)) e.jira.finish(t);
  e.jira.cfg.bulk = 'ok'; { let r = await e.h.jobStatus({ planId: e.plan.planId }); for (let i = 0; i < 20 && !r.finished; i++) r = await e.h.bulkAddLabel({ planId: e.plan.planId, dryRun: 'false' }, e.ctx); }
  const u17 = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx);
  check('AK17 an item recorded both by a Jira task and by the item-by-item editor is counted once (undo plan: 700 items)', /on 700 items/.test((u17 && u17.plan) || ''), S(u17 && (u17.plan || u17)));

  // AK18 (#7) the job recorded more changes AFTER its undo was planned and run: a fresh undo is made, never "already undone".
  e = await v7Env(modulePath, { n: 5 });
  const p18 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'l18' }, e.ctx); await go(e, p18);
  const u18 = await e.h.planUndoJob({ fromPlanId: p18.planId }, e.ctx); await go(e, u18);
  { const k = 'plan:' + p18.planId.split('.')[0]; const st = JSON.parse(globalThis.__kvsStore.get(k)); st.changedCount = (st.changedCount || 0) + 1; globalThis.__kvsStore.set(k, JSON.stringify(st)); }
  const a18 = await e.h.planUndoJob({ fromPlanId: p18.planId }, e.ctx);
  check('AK18 changes recorded after an undo was planned: a new undo plan is made, not "already undone"', a18 && a18.planId && !a18.cannotUndo, S(a18 && (a18.cannotUndo || a18.plan || a18)));

  // ---- AK19-AK23: the fourth Codex audit (research/codex-audit4-full-20261214.md) ----
  // AK19 (#1) Jira's "updated" is epoch MILLISECONDS: the job's end is that time - not the time of a later status check.
  e = await bulkScenario(modulePath, { n: 700, bulk: 'running' });
  const old19 = readP(e.plan.planId).lastAppliedAt; const fin19 = old19 + 2 * 60000; let end19;
  { const realNow = Date.now; Date.now = () => old19 + 60 * 60000; try { e.jira.cfg.queueUpdated = fin19; for (const t of Object.values(e.jira.log.tasks)) e.jira.finish(t); await e.h.jobStatus({ planId: e.plan.planId }, e.ctx); end19 = readP(e.plan.planId).lastAppliedAt; } finally { Date.now = realNow; } }
  check('AK19 a task\'s finish time from Jira (epoch ms) ends the job\'s window - a status check an hour later does not move it', end19 === fin19, S({ old19, fin19, end19 }));

  // AK20 (v31k19, fifth Codex audit #1; replaces the v31k18b "zero-write undo leaves the job open" check - the contract is
  // now: accepting an undo closes its job) an undo plan made BEFORE the job ran forward again is refused as stale when it
  // is accepted (it may not cover the new changes); nothing is written; a new undo plan puts everything back.
  e = await v7Env(modulePath, { n: 5 });
  const p20 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'l20' }, e.ctx); await go(e, p20);
  const u20 = await e.h.planUndoJob({ fromPlanId: p20.planId }, e.ctx);
  Object.assign(e.jira.cfg, { actor: 'acc-other' }); await editL(e, 'FAC-1', 'l20', 'remove'); await editL(e, 'FAC-2', 'l20', 'remove'); delete e.jira.cfg.actor;
  await e.h.jobStatus({ planId: p20.planId }, e.ctx);
  const f20 = await e.h.continuePlan({ planId: p20.planId }, e.ctx); // allowed: the undo was only shown
  const mid20 = labelN(e, 'l20');
  const r20 = await e.h.runPlan({ planId: u20.planId, whatWillHappen: u20.card }, e.ctx);
  const after20 = labelN(e, 'l20');
  // The new undo puts back what the job did once, and names the items the job changed AGAIN after someone else (the job's
  // own change is its OLDEST in its window - 2026-12-11 review); "put back anyway" then takes those off too: 0 left.
  const n20 = await e.h.planUndoJob({ fromPlanId: p20.planId }, e.ctx); const rn20 = n20 && n20.planId ? await go(e, n20) : null;
  const fp20 = rn20 && rn20.changedLater ? await e.h.planUndoJob({ fromPlanId: n20.planId, putBackChangedLater: 'true' }, e.ctx) : null;
  let fr20 = fp20 && fp20.planId ? await e.h.undoJobAction({ planId: fp20.planId, dryRun: 'false' }) : null; for (let i = 0; i < 6 && fr20 && fr20.finished === false; i++) fr20 = await e.h.undoJobAction({ planId: fp20.planId, dryRun: 'false' });
  check('AK20 an undo plan made before the job ran again is refused as stale (nothing written); a new undo + "put back anyway" leaves 0', /ran again after this undo was planned/.test((r20 && r20.blocked) || '') && after20 === mid20 && mid20 > 0 && rn20 && rn20.finished === true && (rn20.undone + rn20.changedLater) === mid20 && labelN(e, 'l20') === 0, S({ r20: r20 && r20.blocked, mid20, after20, rn20: rn20 && [rn20.undone, rn20.changedLater], fr20: fr20 && fr20.receipt, left: labelN(e, 'l20') }));

  // AK21 (#3) the job's record cannot be READ when the undo is about to write: nothing is written, the job is not marked
  // closed by mistake; once storage answers, the undo finishes and closes the job.
  e = await v7Env(modulePath, { n: 5 });
  const p21 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'l21' }, e.ctx); await go(e, p21);
  const u21 = await e.h.planUndoJob({ fromPlanId: p21.planId }, e.ctx); const before21 = labelN(e, 'l21');
  globalThis.__kvsGetFail = 'plan:' + p21.planId.split('.')[0];
  const ur21a = await go(e, u21); const mid21 = labelN(e, 'l21'); const closed21 = readP(u21.planId).closedSource === true;
  globalThis.__kvsGetFail = null;
  let ur21 = await e.h.continuePlan({ planId: u21.planId }, e.ctx); for (let i = 0; i < 8 && ur21 && ur21.finished === false; i++) ur21 = await e.h.continuePlan({ planId: u21.planId }, e.ctx);
  const mark21 = globalThis.__kvsStore.has('undone:' + p21.planId.split('.')[0]);
  check('AK21 a failed read of the job\'s record: the undo writes nothing and does not count the job as closed; later it finishes and closes it', before21 > 0 && mid21 === before21 && !closed21 && ur21 && ur21.finished === true && labelN(e, 'l21') === 0 && mark21, S({ mid21, closed21, ur21a: ur21a && (ur21a.receipt || ur21a.note), left: labelN(e, 'l21'), mark21 }));

  // AK22 (#4) the "failed for a day" clock counts failed checks IN A ROW: one failure, a good answer, then a failure a
  // day later - undo still waits for the task.
  e = await bulkScenario(modulePath, { n: 700, bulk: 'running' });
  const tid22 = Object.keys(e.jira.log.tasks)[0];
  e.jira.cfg.queue429 = new Set([tid22]); await e.h.jobStatus({ planId: e.plan.planId }, e.ctx);
  const had22 = !!readP(e.plan.planId).tasks.find((t) => String(t.taskId) === tid22).unknownSince;
  await e.h.jobStatus({ planId: e.plan.planId }, e.ctx);
  const reset22 = !readP(e.plan.planId).tasks.find((t) => String(t.taskId) === tid22).unknownSince;
  // v31k21: the 14 days count from when the task was SENT (Jira's own retention), so a failure on day 2 still waits.
  let u22; { const realNow = Date.now, t0 = Date.now(); Date.now = () => t0 + 2 * 24 * 3600000; try { e.jira.cfg.queue429 = new Set([tid22]); u22 = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx); } finally { Date.now = realNow; } }
  check('AK22 one failed check, a good answer, a failure 2 days after the task was sent: it still counts as running (undo waits)', had22 && reset22 && /still working/.test((u22 && u22.ask) || ''), S({ had22, reset22, u22 }));

  // AK23 (#4) after a day of failed checks the task's items are recorded - but when Jira answers again, its REAL status is
  // taken (Jira keeps it 14 days): never closed as DEAD after one day.
  e = await bulkScenario(modulePath, { n: 700, bulk: 'running' }); e.jira.refuse.clear();
  for (const t of Object.values(e.jira.log.tasks)) e.jira.finish(t);
  let fail23 = true; { const orig = e.jira.request; e.jira.request = (p, o, m) => (fail23 && p.startsWith('/rest/api/3/bulk/queue/') ? Promise.resolve({ ok: false, status: 503, json: async () => ({}), text: async () => '' }) : orig(p, o, m)); }
  await e.h.jobStatus({ planId: e.plan.planId }, e.ctx);
  const since23 = readP(e.plan.planId).tasks[0].unknownSince; let st23, u23;
  let w23; { const realNow = Date.now; Date.now = () => since23 + 25 * 3600000; try { w23 = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx); fail23 = false; await e.h.jobStatus({ planId: e.plan.planId }, e.ctx); st23 = readP(e.plan.planId).tasks.map((t) => t.status); u23 = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx); } finally { Date.now = realNow; } }
  check('AK23 a day of failed checks: undo waits; when Jira answers again the task gets its real status (COMPLETE), and undo is planned', /still working/.test((w23 && w23.ask) || '') && u23 && u23.planId && st23 && st23.every((s) => s === 'COMPLETE'), S({ w23: w23 && (w23.ask || w23.plan), u23: u23 && (u23.plan || u23.ask || u23.nothingToUndo), st23 }));

  // ---- AK24-AK28: the fifth Codex audit (research/codex-audit5-full-20261214.md, probes research/audit5-v31k18b/) ----
  const resp = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  // AK24 (R1) every item was changed by someone else after the job; undo leaves all 3; "put back anyway" overwrites them;
  // the job can still never run forward again.
  e = await v7Env(modulePath, { n: 3 });
  const p24 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'l24' }, e.ctx); await go(e, p24);
  Object.assign(e.jira.cfg, { actor: 'acc-other' }); for (const it of e.jira.issues) await editL(e, it.key, 'zz24'); delete e.jira.cfg.actor;
  const u24 = await e.h.planUndoJob({ fromPlanId: p24.planId }, e.ctx); const ur24 = await go(e, u24);
  const f24 = await e.h.planUndoJob({ fromPlanId: u24.planId, putBackChangedLater: 'true' }, e.ctx);
  let fr24 = await e.h.undoJobAction({ planId: f24.planId, dryRun: 'false' }); for (let i = 0; i < 6 && fr24 && fr24.finished === false; i++) fr24 = await e.h.undoJobAction({ planId: f24.planId, dryRun: 'false' });
  const after24 = labelN(e, 'l24'); await e.h.jobStatus({ planId: p24.planId }, e.ctx);
  const c24 = await e.h.continuePlan({ planId: p24.planId }, e.ctx);
  check('AK24 after a "put back anyway" undo the job still never runs forward: labels stay off', ur24 && ur24.changedLater === 3 && after24 === 0 && labelN(e, 'l24') === 0 && /has been undone/.test((c24 && c24.blocked) || '') && !!readP(f24.planId).srcRand, S({ ur24: ur24 && ur24.receipt, fr24: fr24 && fr24.receipt, after24, now: labelN(e, 'l24'), c24 }));

  // AK25 (R2) a removal (archive) job whose last answer was lost keeps items to retry; its undo (restore) brings all 3 back;
  // "continue" on the removal job must not archive them again.
  e = await v7Env(modulePath, { n: 3 });
  { const orig = e.jira.request; let lose = true; e.jira.request = async (p, o, m) => { const r = await orig(p, o, m); if (lose && p === '/rest/api/3/issue/archive' && o && o.method === 'PUT') { lose = false; return resp(503); } return r; }; }
  const p25 = await e.h.planDelete({ jql: 'project = FAC' }, e.ctx); await e.h.runPlan({ planId: p25.planId, whatWillHappen: p25.card }, e.ctx);
  const arch25 = e.jira.issues.filter((i) => i.archived).length; const retry25 = (readP(p25.planId).retry || []).length;
  const u25 = await e.h.planUndoJob({ fromPlanId: p25.planId }, e.ctx); await e.h.runPlan({ planId: u25.planId, whatWillHappen: u25.card }, e.ctx);
  const back25 = e.jira.issues.filter((i) => i.archived).length;
  const c25 = await e.h.continuePlan({ planId: p25.planId }, e.ctx);
  check('AK25 after a removal job is restored, "continue" on it archives nothing again', arch25 === 3 && retry25 === 3 && back25 === 0 && e.jira.issues.filter((i) => i.archived).length === 0 && globalThis.__kvsStore.has('undone:' + p25.planId.split('.')[0]), S({ arch25, retry25, back25, now: e.jira.issues.filter((i) => i.archived).length, c25 }));

  // AK26 (R6) undo shown; someone removes 650 labels; "continue" on the job hands Jira new bulk tasks; THEN the shown undo is
  // accepted: refused as stale (nothing written). When those tasks land, a new undo plan puts every label back.
  e = await v7Env(modulePath, { n: 700, bulk: 'running' }); e.jira.refuse.clear();
  const p26 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x' }, e.ctx); await e.h.runPlan({ planId: p26.planId, whatWillHappen: p26.card }, e.ctx);
  for (const t of Object.values(e.jira.log.tasks)) e.jira.finish(t); await e.h.jobStatus({ planId: p26.planId }, e.ctx);
  const u26 = await e.h.planUndoJob({ fromPlanId: p26.planId }, e.ctx);
  for (const it of e.jira.issues.slice(0, 650)) await editL(e, it.key, 'x', 'remove');
  await e.h.jobStatus({ planId: p26.planId }, e.ctx); await e.h.continuePlan({ planId: p26.planId }, e.ctx);
  const pend26 = Object.values(e.jira.log.tasks).filter((t) => t.status !== 'COMPLETE');
  const r26 = await e.h.runPlan({ planId: u26.planId, whatWillHappen: u26.card }, e.ctx);
  for (const t of pend26) e.jira.finish(t); await e.h.jobStatus({ planId: p26.planId }, e.ctx);
  const full26 = labelN(e, 'x');
  const n26 = await e.h.planUndoJob({ fromPlanId: p26.planId }, e.ctx); let rn26 = n26 && n26.planId ? await go(e, n26) : null;
  for (let i = 0; i < 20 && rn26 && rn26.finished === false; i++) rn26 = await e.h.continuePlan({ planId: n26.planId }, e.ctx);
  const fp26 = rn26 && rn26.changedLater ? await e.h.planUndoJob({ fromPlanId: n26.planId, putBackChangedLater: 'true' }, e.ctx) : null;
  let fr26 = fp26 && fp26.planId ? await e.h.undoJobAction({ planId: fp26.planId, dryRun: 'false' }) : null; for (let i = 0; i < 20 && fr26 && fr26.finished === false; i++) fr26 = await e.h.undoJobAction({ planId: fp26.planId, dryRun: 'false' });
  check('AK26 a shown undo accepted after the job handed Jira new tasks is refused as stale; a new undo + "put back anyway" leaves 0', pend26.length > 0 && /ran again after this undo was planned/.test((r26 && r26.blocked) || '') && full26 === 700 && rn26 && rn26.finished === true && labelN(e, 'x') === 0, S({ pend: pend26.length, full26, rn26: rn26 && [rn26.undone, rn26.changedLater, rn26.finished], fr26: fr26 && fr26.receipt, left: labelN(e, 'x') }));

  // AK27 (R4, R4b) a task's progress could not be read for a day, then Jira answers again with its real finish time: that
  // time decides the job's end (not "a day later"), and an edit the user made by hand 12 hours later is NOT undone.
  e = await bulkScenario(modulePath, { n: 700, bulk: 'running' });
  const act27 = readP(e.plan.planId).lastAppliedAt + 120000; let end27, u27r; const fac4 = e.jira.issues.find((i) => i.key === 'FAC-4');
  { const realNow = Date.now; try {
    Date.now = () => act27; for (const t of Object.values(e.jira.log.tasks)) e.jira.finish(t); e.jira.cfg.queueUpdated = act27;
    const orig = e.jira.request; let fail = true; e.jira.request = (p, o, m) => (fail && p.startsWith('/rest/api/3/bulk/queue/') ? Promise.resolve(resp(503)) : orig(p, o, m));
    await e.h.jobStatus({ planId: e.plan.planId }); const since = readP(e.plan.planId).tasks[0].unknownSince;
    Date.now = () => act27 + 12 * 3600000; e.jira.refuse.delete('FAC-4'); await editL(e, 'FAC-4', 'x');
    Date.now = () => since + 25 * 3600000; await e.h.jobStatus({ planId: e.plan.planId });
    fail = false; await e.h.jobStatus({ planId: e.plan.planId }); end27 = readP(e.plan.planId).lastAppliedAt;
    const u = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx); u27r = u && u.planId ? await go(e, u) : u;
  } finally { Date.now = realNow; } }
  check('AK27 a task Jira answers about again after a day: its real finish time ends the job; a hand edit 12 h later stays', end27 === act27 && fac4.labels.has('x') && u27r && u27r.finished === true, S({ act27, end27, fac4: fac4.labels.has('x'), u27r: u27r && (u27r.receipt || u27r) }));

  // AK28 (R5, R5b) four tasks Jira has not answered about for a day: "continue" hands Jira no fifth task, and status does not
  // say Jira's tasks are done.
  e = await bulkScenario(modulePath, { n: 5000, bulk: 'running' });
  const t28 = Object.keys(e.jira.log.tasks).length; let s28, n28;
  { const orig = e.jira.request; e.jira.request = (p, o, m) => (p.startsWith('/rest/api/3/bulk/queue/') ? Promise.resolve(resp(503)) : orig(p, o, m)); }
  await e.h.jobStatus({ planId: e.plan.planId }); const since28 = readP(e.plan.planId).tasks[0].unknownSince;
  for (const it of e.jira.issues.filter((i) => i.labels.has('x'))) await editL(e, it.key, 'x', 'remove');
  { const realNow = Date.now; try { Date.now = () => since28 + 25 * 3600000; s28 = await e.h.jobStatus({ planId: e.plan.planId }); await e.h.bulkAddLabel({ planId: e.plan.planId, dryRun: 'false' }, e.ctx); n28 = Object.keys(e.jira.log.tasks).length; } finally { Date.now = realNow; } }
  check('AK28 tasks Jira has not answered about still hold their bulk slots (no 5th task) and status does not call them done', t28 === 4 && n28 === 4 && !/tasks are done/.test((s28 && s28.next) || ''), S({ t28, n28, next: s28 && s28.next }));

  // ---- AK29-AK31: the sixth Codex audit (research/codex-audit6-full-20261214.md, probes research/audit6-v31k19/) ----
  // AK29 (S1) a create job made 50 of 100 items; its undo archived those 50; "continue" on the create job creates nothing.
  e = await v7Env(modulePath, { n: 3 });
  let tick29 = Date.now(); let c29, u29r, a29, v29;
  { const realNow = Date.now; try {
    Date.now = () => tick29;
    const p = await e.h.planCreate({ project: 'FAC', items: Array.from({ length: 100 }, (_, i) => 'Item ' + i).join('\n') }, e.ctx);
    { const orig = e.jira.request; let once = true; e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (once && q === '/rest/api/3/issue/bulk' && o && o.method === 'POST') { once = false; tick29 += 11000; } return r; }; }
    await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); u29r = await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx);
    const made = () => e.jira.issues.filter((i) => Number(i.id) >= 30000);
    a29 = made().filter((i) => i.archived).length;
    c29 = await e.h.continuePlan({ planId: p.planId }, e.ctx);
    v29 = made().filter((i) => !i.archived).length;
  } finally { Date.now = realNow; } }
  check('AK29 after the undo of a part-done create job, "continue" on the create job makes no more items', a29 === 50 && v29 === 0 && /has been undone/.test((c29 && c29.blocked) || ''), S({ a29, v29, c29: c29 && (c29.blocked || c29.receipt) }));

  // AK30 (S5) a comment job posted 25 of 30; 12 hours later the user posts the same text by hand on one of those items; a
  // "continue" that writes nothing (all refused) must not stretch the job's window: undo removes the job's comment, keeps
  // the user's.
  e = await v7Env(modulePath, { n: 30 }); e.jira.refuse.clear();
  let tick30 = Date.now(); let keep30, gone30;
  { const realNow = Date.now; try {
    Date.now = () => tick30;
    const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit note' }, e.ctx);
    const orig = e.jira.request; let first = true, deny = false;
    e.jira.request = async (q, o, m) => { if (deny && /\/comment$/.test(q) && o && o.method === 'POST') return resp(403); const r = await orig(q, o, m); if (first && /\/comment$/.test(q) && o && o.method === 'POST') { first = false; tick30 += 11000; } return r; };
    await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p); // v31k28: the window rule is the legacy rule (stamped jobs ignore it) - fourteenth Codex audit #4
    const item = e.jira.issues.find((i) => i.comments.length > 0); const jobId = item.comments[0].id;
    tick30 += 12 * 3600000;
    await orig('/rest/api/3/issue/' + item.id + '/comment', { method: 'POST', body: JSON.stringify({ body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Audit note' }] }] } }) }, 'user');
    const handId = item.comments[item.comments.length - 1].id;
    deny = true; await e.h.continuePlan({ planId: p.planId }, e.ctx);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await go(e, u);
    const ids = item.comments.map((c) => c.id); keep30 = ids.includes(handId); gone30 = !ids.includes(jobId);
  } finally { Date.now = realNow; } }
  check('AK30 a "continue" that wrote nothing does not widen the job\'s window: undo removes the job\'s comment and keeps the user\'s', keep30 === true && gone30 === true, S({ keep30, gone30 }));

  // AK31 (S6) a removal (archive) job is paused after its first 250 of 500; its restore is SHOWN then; the job's step
  // finishes all 500; the restore is accepted: refused as stale (nothing restored); a new restore brings back all 500.
  e = await v7Env(modulePath, { n: 500 }); e.jira.refuse.clear();
  let r31, left31, done31;
  { const realNow = Date.now; const t31 = Date.now(); try {
    Date.now = () => t31;
    const p = await e.h.planDelete({ jql: 'project = FAC' }, e.ctx);
    const orig = e.jira.request; let release, entered; const wait = new Promise((res) => { release = res; }); const inside = new Promise((res) => { entered = res; }); let once = true;
    e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (once && q === '/rest/api/3/issue/archive' && o && o.method === 'PUT') { once = false; entered(); await wait; } return r; };
    const pending = e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); await inside;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx);
    release(); await pending;
    r31 = await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx);
    left31 = e.jira.issues.filter((i) => i.archived).length;
    const u2 = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); let d = u2 && u2.planId ? await e.h.runPlan({ planId: u2.planId, whatWillHappen: u2.card }, e.ctx) : u2;
    for (let i = 0; i < 10 && d && d.finished === false; i++) d = await e.h.continuePlan({ planId: u2.planId }, e.ctx);
    done31 = e.jira.issues.filter((i) => i.archived).length;
  } finally { Date.now = realNow; } }
  check('AK31 a restore shown while its removal job was mid-step is refused as stale once accepted; a new restore brings back all 500', /ran again after this undo was planned/.test((r31 && r31.blocked) || '') && left31 === 500 && done31 === 0, S({ r31: r31 && (r31.blocked || r31.receipt), left31, done31 }));

  // ---- AK32-AK37: the seventh Codex audit (research/codex-audit7-full-20261214.md, probes research/audit7-v31k20/) ----
  // AK32 (#4/T1) a comment job posts 25 of 30; 12 hours later "continue" posts the other 5; undo removes all 30.
  e = await v7Env(modulePath, { n: 30 }); e.jira.refuse.clear(); let u32r, left32;
  { const realNow = Date.now; let tick = Date.now(); try {
    Date.now = () => tick;
    const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit seven note' }, e.ctx);
    const orig = e.jira.request; let stop = true; e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (stop && /\/comment$/.test(q) && o && o.method === 'POST') { stop = false; tick += 11000; } return r; };
    await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    tick += 12 * 3600000; await e.h.continuePlan({ planId: p.planId }, e.ctx);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); u32r = await go(e, u);
    left32 = e.jira.issues.filter((i) => i.comments.length).length;
  } finally { Date.now = realNow; } }
  check('AK32 comments posted by a later "continue" are undone too: 0 left', u32r && u32r.finished === true && left32 === 0, S({ left32, u32r: u32r && u32r.receipt }));

  // AK33 (#5/T2) a task that finished long ago is first checked on day 15 and Jira no longer knows it: it is closed at once
  // (Jira keeps tasks 14 days from when they were SENT) and undo can go ahead - no second 14-day wait.
  e = await bulkScenario(modulePath, { n: 700, bulk: 'running' }); e.jira.refuse.clear(); let u33;
  { const realNow = Date.now; try {
    const sent = Date.parse(readP(e.plan.planId).tasks[0].submittedAt); let tick = sent + 120000; Date.now = () => tick;
    for (const t of Object.values(e.jira.log.tasks)) e.jira.finish(t);
    const orig = e.jira.request; e.jira.request = (q, o, m) => (q.startsWith('/rest/api/3/bulk/queue/') ? Promise.resolve(resp(404)) : orig(q, o, m));
    tick = sent + 15 * 86400000; await e.h.jobStatus({ planId: e.plan.planId }); u33 = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx);
  } finally { Date.now = realNow; } }
  check('AK33 a task Jira no longer knows, first checked on day 15: undo is planned at once (14 days count from when it was sent)', u33 && u33.planId, S(u33 && (u33.plan || u33.ask)));

  // AK34 (#2/F4) the first Jira task ends with no item list (every item it was given is recorded) and changed nothing on its
  // first item; the user labels that item by hand at 12 h; the second task ends at 13 h having changed NOTHING (empty list).
  // That empty task must not stretch the job's window: undo leaves the hand-made label alone.
  e = await bulkScenario(modulePath, { n: 1400, bulk: 'running' }); let keep34;
  { const realNow = Date.now; try {
    const sent = Date.parse(readP(e.plan.planId).tasks[0].submittedAt); let tick = sent + 120000; Date.now = () => tick;
    const entries = Object.entries(e.jira.log.tasks); e.jira.cfg.bulkGenericFail = 'always'; e.jira.finish(entries[0][1]); entries[0][1].noList = true;
    const target = e.jira.issues.find((i) => i.id === String(entries[0][1].ids[0])); e.jira.refuse.delete(target.key);
    const ends = { [entries[0][0]]: tick }; const orig = e.jira.request;
    e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (q.startsWith('/rest/api/3/bulk/queue/') && r.ok) { const b = await r.json(); b.updated = ends[q.split('/').at(-1)] || tick; return resp(200, b); } return r; };
    await e.h.jobStatus({ planId: e.plan.planId });
    tick = sent + 12 * 3600000; await editL(e, target.key, 'x');
    tick = sent + 13 * 3600000; e.jira.finish(entries[1][1]); ends[entries[1][0]] = tick;
    await e.h.jobStatus({ planId: e.plan.planId }); const u = await e.h.planUndoJob({ fromPlanId: e.plan.planId }, e.ctx); let r = u && u.planId ? await go(e, u) : u; for (let i = 0; i < 20 && r && r.finished === false; i++) r = await e.h.continuePlan({ planId: u.planId }, e.ctx);
    keep34 = target.labels.has('x');
  } finally { Date.now = realNow; } }
  check('AK34 a Jira task that changed nothing does not stretch the job\'s window: a hand edit made after the real work stays', keep34 === true, S({ keep34 }));

  // AK35 (#6/T5) a create job made 100 of 150; the reply for the last 50 was lost. Undo settles them by the stamp (never by
  // creating the rest): once settled, undo archives the 100 made - and no more items are ever created.
  e = await v7Env(modulePath, { n: 3 }); let made35, arch35, u35a, u35;
  { const realNow = Date.now; let tick = Date.now(); try {
    Date.now = () => tick;
    const p = await e.h.planCreate({ project: 'FAC', items: Array.from({ length: 150 }, (_, i) => 'Audit seven create ' + i).join('\n') }, e.ctx);
    const orig = e.jira.request; let posts = 0; e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (q === '/rest/api/3/issue/bulk' && o && o.method === 'POST' && ++posts === 2) { tick += 11000; throw new Error('lost create reply'); } return r; };
    await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    u35a = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); tick += 120000;
    u35 = u35a && u35a.planId ? u35a : await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx);
    if (u35 && u35.planId) { let r = await e.h.runPlan({ planId: u35.planId, whatWillHappen: u35.card }, e.ctx); for (let i = 0; i < 10 && r && r.finished === false; i++) r = await e.h.continuePlan({ planId: u35.planId }, e.ctx); }
    const made = e.jira.issues.filter((i) => Number(i.id) >= 30000); made35 = made.length; arch35 = made.filter((i) => i.archived).length;
  } finally { Date.now = realNow; } }
  check('AK35 undo of a create job with lost replies settles them itself: undo of the 100 made, never more created', made35 === 100 && arch35 === 100 && u35 && u35.planId, S({ made35, arch35, u35a: u35a && (u35a.ask || u35a.plan), u35: u35 && (u35.plan || u35.ask) }));

  // AK36 (#3/F5) a move job's progress read fails (503): "continue" waits - it never takes the task as finished and sends
  // the items again (a second task could move them back after an undo).
  e = await v7Env(modulePath, { n: 3, moveSlow: true }); e.jira.refuse.clear(); let n36, c36;
  { const p = await e.h.planMove({ jql: 'project = FAC', project: 'PLAT' }, e.ctx); const orig = e.jira.request; const fail = new Set();
    e.jira.request = (q, o, m) => (q.startsWith('/rest/api/3/bulk/queue/') && fail.has(q.split('/').at(-1)) ? Promise.resolve(resp(503)) : orig(q, o, m));
    await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); const tasks = Object.keys(e.jira.log.tasks); fail.add(tasks[0]);
    c36 = await e.h.continuePlan({ planId: p.planId }, e.ctx); n36 = Object.keys(e.jira.log.tasks).length; }
  check('AK36 a failed progress read of a move task never sends the move again', n36 === 1 && c36 && c36.finished !== true, S({ n36, c36: c36 && (c36.receipt || c36) }));

  // AK37 (F6) a create job made 50 of 150, then Jira said "too many requests" (definitely not created): undo of the 50 is
  // planned at once - no "continue first".
  e = await v7Env(modulePath, { n: 3 }); let u37;
  { const p = await e.h.planCreate({ project: 'FAC', items: Array.from({ length: 150 }, (_, i) => 'Rate limited ' + i).join('\n') }, e.ctx); const orig = e.jira.request; let posts = 0;
    e.jira.request = (q, o, m) => (q === '/rest/api/3/issue/bulk' && o && o.method === 'POST' && ++posts > 1 ? Promise.resolve(resp(429)) : orig(q, o, m));
    await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); u37 = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); }
  check('AK37 lines Jira refused with "too many requests" (not created) do not block undo of the items that were made', u37 && u37.planId && /50 work items/.test(u37.plan || ''), S(u37 && (u37.plan || u37.ask)));

  // ---- AK38-AK39: the eighth Codex audit (research/codex-audit8-full-20261214.md, probes research/audit8-v31k21/) ----
  // AK38 (P1) a comment job: Jira lost one reply (the comment WAS posted). 12 hours later the user posts the same text by hand
  // on another item; "continue" only confirms the lost one (posts nothing) - undo removes the job's comments, keeps the user's.
  e = await v7Env(modulePath, { n: 3, fail: { 'FAC-1': ['lost'] } }); e.jira.refuse.clear(); let keep38, posts38;
  { const realNow = Date.now; let tick = Date.now(); try {
    Date.now = () => tick;
    const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit eight note' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    tick += 12 * 3600000;
    await e.jira.request('/rest/api/3/issue/' + e.jira.issues[1].id + '/comment', { method: 'POST', body: JSON.stringify({ body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Audit eight note' }] }] } }) }, 'user');
    const hand = e.jira.issues[1].comments[e.jira.issues[1].comments.length - 1].id;
    const before = e.jira.log.comments; await e.h.continuePlan({ planId: p.planId }, e.ctx); posts38 = e.jira.log.comments - before;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await go(e, u);
    keep38 = e.jira.issues[1].comments.some((c) => c.id === hand) && e.jira.issues[1].comments.length === 1;
  } finally { Date.now = realNow; } }
  check('AK38 a "continue" that only confirms an earlier comment does not widen the window: the user\'s same-text comment stays and the job\'s goes', posts38 === 0 && keep38 === true, S({ posts38, keep38 }));

  // AK39 (P2) a move task saved before v31k21 (no send time): a failed progress read must not send the move again.
  e = await v7Env(modulePath, { n: 3, moveSlow: true }); e.jira.refuse.clear(); let n39;
  { const p = await e.h.planMove({ jql: 'project = FAC', project: 'PLAT' }, e.ctx); const orig = e.jira.request; const fail = new Set();
    e.jira.request = (q, o, m) => (q.startsWith('/rest/api/3/bulk/queue/') && fail.has(q.split('/').at(-1)) ? Promise.resolve(resp(503)) : orig(q, o, m));
    await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    { const k = 'plan:' + p.planId.split('.')[0]; const st = JSON.parse(globalThis.__kvsStore.get(k)); for (const t of Object.values(st.moveTasks || {})) delete t.at; globalThis.__kvsStore.set(k, JSON.stringify(st)); }
    fail.add(Object.keys(e.jira.log.tasks)[0]); await e.h.continuePlan({ planId: p.planId }, e.ctx); n39 = Object.keys(e.jira.log.tasks).length; }
  check('AK39 a move task from before v31k21 (no send time) is not sent again after a failed progress read', n39 === 1, S({ n39 }));

  // ---- AK40-AK42: the ninth Codex audit (research/codex-audit9-full-20261214.md) ----
  // AK40 (#1) a comment job posts its first batch; 12 hours later "continue" posts the rest but every answer is lost; the
  // next "continue" only confirms them. Undo removes all 30: the window reaches the late comments Jira really made.
  e = await v7Env(modulePath, { n: 30 }); e.jira.refuse.clear(); let u40r, left40;
  { const realNow = Date.now; let tick = Date.now(); try {
    Date.now = () => tick;
    const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit nine note' }, e.ctx);
    const orig = e.jira.request; let stop = true; e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (stop && /\/comment$/.test(q) && o && o.method === 'POST') { stop = false; tick += 11000; } return r; };
    await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    tick += 12 * 3600000; e.jira.cfg.fail = Object.fromEntries(e.jira.issues.filter((i) => !i.comments.length).map((i) => [i.key, ['lost']]));
    await e.h.continuePlan({ planId: p.planId }, e.ctx);
    tick += 60000; await e.h.continuePlan({ planId: p.planId }, e.ctx);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); u40r = await go(e, u);
    left40 = e.jira.issues.filter((i) => i.comments.length).length;
  } finally { Date.now = realNow; } }
  check('AK40 comments whose answer was lost in a late "continue" are inside the undo window: 0 left', u40r && u40r.finished === true && left40 === 0, S({ left40, u40r: u40r && u40r.receipt }));

  // AK41 (#2) the first call dies after Jira posted all 3 comments, before its last save (no end time stored). 12 hours
  // later the user posts the same text by hand; "continue" only confirms the 3. Undo removes the job's 3, keeps the user's.
  e = await v7Env(modulePath, { n: 3 }); e.jira.refuse.clear(); let keep41, posts41, gone41;
  { const realNow = Date.now; let tick = Date.now(); try {
    Date.now = () => tick;
    const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit nine twin' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    const k = 'plan:' + p.planId.split('.')[0]; const st = JSON.parse(globalThis.__kvsStore.get(k));
    st.inflight = e.jira.issues.map((i) => i.id); st.done = 0; delete st.lastAppliedAt; st.leaseUntil = 0; st.status = 'partial'; globalThis.__kvsStore.set(k, JSON.stringify(st));
    tick += 12 * 3600000;
    await e.jira.request('/rest/api/3/issue/' + e.jira.issues[1].id + '/comment', { method: 'POST', body: JSON.stringify({ body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Audit nine twin' }] }] } }) }, 'user');
    const hand = e.jira.issues[1].comments[e.jira.issues[1].comments.length - 1].id;
    const before = e.jira.log.comments; await e.h.continuePlan({ planId: p.planId }, e.ctx); posts41 = e.jira.log.comments - before;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur41 = await go(e, u);
    keep41 = e.jira.issues[1].comments.some((c) => c.id === hand);
    // v31k25: item 2 holds the job's comment AND the user's twin, both by me inside the job's time: undo cannot tell them
    // apart, so it deletes neither and names the item; the other two job comments go.
    gone41 = !e.jira.issues[0].comments.length && !e.jira.issues[2].comments.length && e.jira.issues[1].comments.length === 2 && /could not tell which one the job wrote/.test((ur41 && ur41.receipt) || '');
  } finally { Date.now = realNow; } }
  check('AK41 a first call that died before saving (job from before v31k24): the user\'s twin is never deleted; an item with two same-text comments is left and named', posts41 === 0 && keep41 === true && gone41 === true, S({ posts41, keep41, gone41 }));

  // AK42 (#4) a work log whose answer was lost, confirmed 12 hours later: the job's end stays when Jira made it, not "now".
  e = await v7Env(modulePath, { n: 3 }); e.jira.refuse.clear(); e.jira.cfg.worklogLost = new Set(['FAC-2']); let end42, t42, n42;
  { const realNow = Date.now; let tick = Date.now(); try {
    Date.now = () => tick;
    const p = await e.h.bulkLogWork({ jql: 'project = FAC', timeSpent: '2h' }, e.ctx); await e.h.bulkLogWork({ planId: p.planId, dryRun: 'false' }, e.ctx);
    t42 = tick; tick += 12 * 3600000; await e.h.bulkLogWork({ planId: p.planId, dryRun: 'false' }, e.ctx);
    end42 = readP(p.planId).lastAppliedAt; n42 = e.jira.issues.reduce((a, i) => a + (i.worklogs || []).length, 0);
  } finally { Date.now = realNow; } }
  check('AK42 confirming a lost work log 12 hours later does not move the job\'s end to now (and logs nothing twice)', n42 === 3 && end42 > 0 && end42 < t42 + 3600000, S({ end42, t42, n42 }));

  // ---- AK43-AK45: the tenth Codex audit (research/codex-audit10-full-20261214.md) - v31k24 stamps a job's comments ----
  // AK43 (#2) the user writes the same text by hand one minute in - on an item the job already did AND on one it has not
  // reached; 12 hours later the job posts there (answers lost), confirms, then is undone. Only the job's 30 go; both twins stay.
  e = await v7Env(modulePath, { n: 30 }); e.jira.refuse.clear(); let keep43, left43, u43r;
  { const realNow = Date.now; let tick = Date.now(); try {
    Date.now = () => tick;
    const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit ten note' }, e.ctx);
    const orig = e.jira.request; let stop = true; e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (stop && /\/comment$/.test(q) && o && o.method === 'POST') { stop = false; tick += 11000; } return r; };
    await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const unposted = e.jira.issues.filter((i) => !i.comments.length), early = e.jira.issues.find((i) => i.comments.length);
    tick += 60000;
    await e.jira.request('/rest/api/3/issue/' + early.id + '/comment', { method: 'POST', body: cbody('Audit ten note') }, 'user');
    await e.jira.request('/rest/api/3/issue/' + unposted[0].id + '/comment', { method: 'POST', body: cbody('Audit ten note') }, 'user');
    const hands = [early.comments.at(-1).id, unposted[0].comments.at(-1).id];
    tick += 12 * 3600000; e.jira.cfg.fail = Object.fromEntries(unposted.map((i) => [i.key, ['lost']]));
    await e.h.continuePlan({ planId: p.planId }, e.ctx);
    tick += 60000; await e.h.continuePlan({ planId: p.planId }, e.ctx);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); u43r = await go(e, u);
    const all = e.jira.issues.flatMap((i) => i.comments);
    keep43 = hands.every((h) => all.some((c) => c.id === h)); left43 = all.filter((c) => !hands.includes(c.id)).length;
  } finally { Date.now = realNow; } }
  check('AK43 the job\'s stamp decides: both hand-written twins stay, all 30 job comments go', keep43 === true && left43 === 0 && u43r && u43r.finished === true, S({ keep43, left43, u43r: u43r && u43r.receipt }));

  // AK44 (#3) all three answers lost; the look-up for the second throws once. Nothing is counted twice: 3 of 3, never 4 of 3.
  e = await v7Env(modulePath, { n: 3 }); e.jira.refuse.clear(); e.jira.cfg.fail = Object.fromEntries(e.jira.issues.map((i) => [i.key, ['lost']])); let done44, n44, rec44;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit ten count' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const orig = e.jira.request; let gets = 0; e.jira.request = async (q, o, m) => { if (/\/comment\?/.test(q) && ++gets === 2) throw new Error('socket hang up'); return orig(q, o, m); };
    await e.h.continuePlan({ planId: p.planId }, e.ctx).catch(() => null); e.jira.request = orig;
    const r = await e.h.continuePlan({ planId: p.planId }, e.ctx);
    done44 = readP(p.planId).done; n44 = e.jira.issues.reduce((a, i) => a + i.comments.length, 0); rec44 = (r && r.receipt) || ''; }
  check('AK44 a look-up that fails mid-way is retried, never half-counted: 3 comments, done 3', done44 === 3 && n44 === 3 && !/4 of 3/.test(rec44), S({ done44, n44, rec44 }));

  // AK45 Jira did NOT save one post (5xx), and the user wrote the same text on that item by hand. The twin is not taken as
  // the job's: "continue" posts the job's own comment there.
  e = await v7Env(modulePath, { n: 3 }); e.jira.refuse.clear(); e.jira.cfg.fail = { 'FAC-2': ['drop'] }; let mine45, hand45;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit ten drop' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues.find((i) => i.key === 'FAC-2');
    await e.jira.request('/rest/api/3/issue/' + it.id + '/comment', { method: 'POST', body: cbody('Audit ten drop') }, 'user');
    const hand = it.comments.at(-1).id;
    await e.h.continuePlan({ planId: p.planId }, e.ctx);
    mine45 = it.comments.filter((c) => c.id !== hand).length; hand45 = it.comments.some((c) => c.id === hand); }
  check('AK45 a post Jira did not save is posted again even when a hand-written twin sits on the item', mine45 === 1 && hand45 === true, S({ mine45, hand45 }));

  // ---- AK46-AK49: v31k25 (the eleventh Codex audit, research/codex-audit11-full-20261214.md, and a live edit test) ----
  // AK46 the user edited one of the job's (stamped) comments after the job: undo leaves it and names it as changed after the
  // job; "put back anyway" keeps it too. The other two are removed.
  e = await v7Env(modulePath, { n: 3 }); e.jira.refuse.clear(); let kept46, rec46, pb46;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit eleven note' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const c = it.comments.at(-1); c.body = JSON.parse(cbody('Audit eleven note, edited')).body;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); rec46 = (ur && ur.receipt) || '';
    pb46 = await e.h.planUndoJob({ fromPlanId: u.planId, putBackChangedLater: 'true' }, e.ctx);
    kept46 = it.comments.some((x) => x.id === c.id) && e.jira.issues.slice(1).every((i) => !i.comments.length) && !/putBackChangedLater/.test((ur && ur.next) || ''); }
  check('AK46 an edited job comment is left and named by undo, "put back anyway" keeps it, and the undo never offers it', kept46 === true && /1 was changed after the job/.test(rec46) && /kept as they are/.test((pb46 && pb46.nothingToUndo) || ''), S({ kept46, rec46, pb46 }));

  // AK47 (#3) a job from before v31k24: FAC-2's first post is refused for now (429); the user writes the same text on FAC-2
  // by hand a minute later; 12 hours later the job posts there (answer lost) and confirms it. Undo never deletes the twin.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); e.jira.cfg.fail = { 'FAC-2': ['429'] }; let twin47, other47;
  { const realNow = Date.now; let tick = Date.now(); try {
    Date.now = () => tick;
    const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit eleven old' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    const it = e.jira.issues.find((i) => i.key === 'FAC-2'); tick += 60000;
    await e.jira.request('/rest/api/3/issue/' + it.id + '/comment', { method: 'POST', body: cbody('Audit eleven old') }, 'user');
    const hand = it.comments.at(-1).id;
    tick += 12 * 3600000; e.jira.cfg.fail = { 'FAC-2': ['lost'] };
    await e.h.continuePlan({ planId: p.planId }, e.ctx); tick += 60000; await e.h.continuePlan({ planId: p.planId }, e.ctx);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await go(e, u);
    twin47 = it.comments.some((c) => c.id === hand); other47 = e.jira.issues.find((i) => i.key === 'FAC-1').comments.length;
  } finally { Date.now = realNow; } }
  check('AK47 a hand-written twin written before the job\'s delayed post is never deleted by undo (job from before v31k24)', twin47 === true && other47 === 0, S({ twin47, other47 }));

  // AK48 (#1) a stamped comment whose answer was lost, then 60 newer comments by others on that item: "continue" reads every
  // page - finds it, posts nothing again - and undo removes it.
  e = await v7Env(modulePath, { n: 3 }); e.jira.refuse.clear(); e.jira.cfg.fail = { 'FAC-1': ['lost'] }; let posts48, left48;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit eleven page' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues.find((i) => i.key === 'FAC-1');
    for (let k = 0; k < 150; k++) it.comments.push({ id: String(70000 + k), body: JSON.parse(cbody('other ' + k)).body, created: Date.now() + 1000 + k, author: 'other-9', properties: [] });
    const before = e.jira.log.comments; await e.h.continuePlan({ planId: p.planId }, e.ctx); posts48 = e.jira.log.comments - before;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await go(e, u);
    left48 = e.jira.issues.flatMap((i) => i.comments).filter((c) => c.author !== 'other-9').length; }
  check('AK48 a job comment pushed past the first page of comments is still found: not posted again, and undone', posts48 === 0 && left48 === 0, S({ posts48, left48 }));

  // AK49 (#2) an undo planned by an older version (no stamp copied): the undo reads the stamp from the job itself - the
  // user's same-text comment inside the job's time stays, the job's comments go.
  e = await v7Env(modulePath, { n: 3 }); e.jira.refuse.clear(); let twin49, left49;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit eleven planner' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[1];
    await e.jira.request('/rest/api/3/issue/' + it.id + '/comment', { method: 'POST', body: cbody('Audit eleven planner') }, 'user');
    const hand = it.comments.at(-1).id;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx);
    { const k = 'plan:' + u.planId.split('.')[0]; const st = JSON.parse(globalThis.__kvsStore.get(k)); delete st.source.commentStamp; globalThis.__kvsStore.set(k, JSON.stringify(st)); }
    await go(e, u);
    twin49 = it.comments.some((c) => c.id === hand); left49 = e.jira.issues.flatMap((i) => i.comments).filter((c) => c.id !== hand).length; }
  check('AK49 an undo planned without the job\'s stamp still undoes by the stamp: the twin stays, the job\'s 3 go', twin49 === true && left49 === 0, S({ twin49, left49 }));

  // ---- AK50-AK54: v31k26 (the twelfth Codex audit, research/codex-audit12-full-20261214.md) ----
  // AK50 (#1) a stamped comment whose answer was lost sits under 150 newer comments; one newer comment is deleted between
  // the first and second page of the look-up. The shifting read is not taken as "not there": nothing posted twice, undone.
  e = await v7Env(modulePath, { n: 3 }); e.jira.refuse.clear(); e.jira.cfg.fail = { 'FAC-1': ['lost'] }; let posts50, left50;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit twelve shift' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues.find((i) => i.key === 'FAC-1');
    for (let k = 0; k < 99; k++) it.comments.push({ id: String(80000 + k), body: JSON.parse(cbody('other ' + k)).body, created: Date.now() + 1000 + k, author: 'other-9', properties: [] }); // v31k29d: 99 + the one that arrives before each first page = ours at index 100, the page boundary
    const orig = e.jira.request; // v31k29b: the list shifts after EVERY first page (not just once), so a second look-up cannot rescue a scan that trusts a short read
    let extra = 0; // v31k29c: a newer comment arrives before each first page and one is deleted after it, so ours sits on the page boundary at EVERY read
    e.jira.request = async (q, o, m) => { const first = q.includes('/issue/' + it.id + '/comment?') && /startAt=0\b/.test(q); if (first) it.comments.push({ id: String(90000 + extra++), body: JSON.parse(cbody('later ' + extra)).body, created: Date.now() + 5000 + extra, author: 'other-9', properties: [] }); const r = await orig(q, o, m); if (first) { it.comments.splice(it.comments.length - 5, 1); } return r; };
    const before = e.jira.log.comments; await e.h.continuePlan({ planId: p.planId }, e.ctx); e.jira.request = orig; await e.h.continuePlan({ planId: p.planId }, e.ctx); posts50 = e.jira.log.comments - before;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await go(e, u);
    left50 = e.jira.issues.flatMap((i) => i.comments).filter((c) => c.author !== 'other-9').length; }
  check('AK50 a comment list that shifts between pages is never taken as "not there": nothing posted twice, and undone', posts50 === 0 && left50 === 0, S({ posts50, left50 }));

  // AK51 (#2) an undo planned without the stamp, and the read of the job fails on that step: nothing is undone by guessing.
  // FAC-2's job comment was edited by the user, who also wrote the job's text again by hand; that twin must never be deleted.
  e = await v7Env(modulePath, { n: 3 }); e.jira.refuse.clear(); let twin51, edited51, left51;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit twelve read' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[1]; const mineC = it.comments.at(-1); mineC.body = JSON.parse(cbody('Audit twelve read, edited')).body;
    await e.jira.request('/rest/api/3/issue/' + it.id + '/comment', { method: 'POST', body: cbody('Audit twelve read') }, 'user');
    const hand = it.comments.at(-1).id;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx);
    let srcKey;
    { const k = 'plan:' + u.planId.split('.')[0]; const st = JSON.parse(globalThis.__kvsStore.get(k)); delete st.source.commentStamp; globalThis.__kvsStore.set(k, JSON.stringify(st)); srcKey = 'plan:' + String(st.srcRand).split('.')[0]; }
    // only the undo's own read of the job (loadPlan called straight from undoJob) fails - the source lock / close succeed
    let reads51 = 0, failed51 = 0;
    globalThis.__ak51keys = [];
    globalThis.__kvsGetFail = (k) => { globalThis.__ak51keys.push(k); if (k !== srcKey) return false; reads51++; const st = new Error().stack || ''; const f = !/closeSource/.test(st) && /loadPlan[^\n]*\n[^\n]*undoJob/.test(st); if (f) failed51++; else globalThis.__ak51stack = st.split('\n').slice(1, 5).join(' | '); return f; };
    let r51;
    try { r51 = await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx).catch((x) => ({ threw: String(x) })); } finally { globalThis.__kvsGetFail = null; }
    globalThis.__ak51r = JSON.stringify(r51 || null).slice(0, 300);
    await go(e, u);
    twin51 = it.comments.some((c) => c.id === hand); edited51 = it.comments.some((c) => c.id === mineC.id);
    left51 = [e.jira.issues[0], e.jira.issues[2]].flatMap((i) => i.comments).length;
    globalThis.__ak51 = { reads51, failed51, srcKey, keys: [...new Set(globalThis.__ak51keys)].join(' ') }; }
  check('AK51 a failed read of the job never falls back to guessing: the hand-written twin and the edited job comment stay; the other two go', twin51 === true && edited51 === true && left51 === 0 && globalThis.__ak51.failed51 > 0, S({ twin51, edited51, left51, ...globalThis.__ak51, stack: globalThis.__ak51stack }));

  // AK52 (#3) a job from before v31k24: its comment, then 49 other comments, then the user's same-text comment inside the
  // job's time - 51 in all. Every comment is read: two same-text comments -> neither deleted, the item named.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let both52, rec52;
  { const realNow = Date.now; let tick = Date.now(); try {
    Date.now = () => tick;
    const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit twelve old' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    const it = e.jira.issues[0]; const job = it.comments.at(-1).id;
    for (let k = 0; k < 49; k++) { tick += 1000; it.comments.push({ id: String(90000 + k), body: JSON.parse(cbody('other ' + k)).body, created: tick, author: 'other-9', properties: [] }); }
    tick += 1000; await e.jira.request('/rest/api/3/issue/' + it.id + '/comment', { method: 'POST', body: cbody('Audit twelve old') }, 'user');
    const hand = it.comments.at(-1).id;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); rec52 = (ur && ur.receipt) || '';
    both52 = it.comments.some((c) => c.id === job) && it.comments.some((c) => c.id === hand);
  } finally { Date.now = realNow; } }
  check('AK52 two same-text comments 51 deep are both seen: neither is deleted, the item is named', both52 === true && /could not tell which one the job wrote/.test(rec52), S({ both52, rec52 }));

  // AK53 (#4) the user made the job's comment bold without changing a word: that is an edit - left and named.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); let kept53, rec53;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit twelve bold' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const c = it.comments.at(-1); c.body = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Audit twelve bold', marks: [{ type: 'strong' }] }] }] };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); rec53 = (ur && ur.receipt) || '';
    kept53 = it.comments.some((x) => x.id === c.id) && !e.jira.issues[1].comments.length; }
  check('AK53 a formatting-only edit (bold) counts as an edit: that comment is left and named, the other goes', kept53 === true && /1 was changed after the job/.test(rec53), S({ kept53, rec53 }));

  // AK54 (#5) a stamped job comment under 2,050 newer comments: past Heavy Lifter's 2,000-comment read, the item is named as
  // Heavy Lifter's own limit (never "Jira refused"), the job comment stays, the other one goes.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); let rec54, kept54;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit twelve many' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const job = it.comments.at(-1).id;
    for (let k = 0; k < 2050; k++) it.comments.push({ id: String(100000 + k), body: JSON.parse(cbody('x')).body, created: Date.now() + 1000 + k, author: 'other-9', properties: [] });
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); rec54 = (ur && ur.receipt) || '';
    kept54 = it.comments.some((c) => c.id === job) && !e.jira.issues[1].comments.length; }
  check('AK54 an item past the 2,000-comment read is named as Heavy Lifter\'s limit, not as Jira refusing', kept54 === true && new RegExp('more comments than Heavy Lifter reads on one item.*' + e.jira.issues[0].key).test(rec54) && !/Jira refused/.test(rec54), S({ kept54, rec54 }));

  // ---- AK55-AK58: v31k27 (the thirteenth Codex audit, research/codex-audit13-full-20261214.md) ----
  const stampedC = (p, text) => ({ id: String(200000 + Math.floor(Math.random() * 1e6)), body: JSON.parse(cbody(text)).body, created: Date.now() + 999999, author: 'user-1', properties: [{ key: 'heavy-lifter-job', value: { job: readP(p.planId).commentStamp } }] });
  // AK55 (#1) FAC-1's post got no answer; 200 other comments; while the look-up pages, the lost post comes into view as the
  // newest comment and one already-read comment is deleted (same total, no id twice). The job never posts a second copy.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); e.jira.cfg.fail = { 'FAC-1': ['drop'] }; let copies55, left55;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit thirteen late' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues.find((i) => i.key === 'FAC-1');
    for (let k = 0; k < 200; k++) it.comments.push({ id: String(110000 + k), body: JSON.parse(cbody('other ' + k)).body, created: Date.now() + 1000 + k, author: 'other-9', properties: [] });
    const orig = e.jira.request; let done = false;
    e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (!done && q.includes('/issue/' + it.id + '/comment?') && /startAt=0\b/.test(q)) { done = true; it.comments.push(stampedC(p, 'Audit thirteen late')); it.comments.splice(it.comments.length - 2, 1); } return r; };
    await e.h.continuePlan({ planId: p.planId }, e.ctx); e.jira.request = orig;
    copies55 = it.comments.filter((c) => (c.properties || []).length).length;
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await go(e, u);
    left55 = e.jira.issues.flatMap((i) => i.comments).filter((c) => c.author !== 'other-9').length; }
  check('AK55 a lost post that comes into view mid-read is found by the second read: one copy only, then undone', copies55 === 1 && left55 === 0, S({ copies55, left55 }));

  // AK56 (#1) an item holds two copies carrying the job's stamp: undo removes both, never "undone" with one left.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); let left56, rec56;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit thirteen copy' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    e.jira.issues[0].comments.push(stampedC(p, 'Audit thirteen copy'));
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); rec56 = (ur && ur.receipt) || '';
    left56 = e.jira.issues.flatMap((i) => i.comments).length; }
  check('AK56 two copies with the job\'s stamp on one item: undo removes both and says so', left56 === 0 && /At least 3 comments carrying the job's stamp were removed/.test(rec56), S({ left56, rec56 }));

  // AK57 (#2) undo skipped an item past the comment read limit; the other comments are cleared; asking to undo again works
  // on that item - it is never answered "already undone".
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let again57, left57;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit thirteen again' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0];
    for (let k = 0; k < 2050; k++) it.comments.push({ id: String(120000 + k), body: JSON.parse(cbody('x')).body, created: Date.now() + 1000 + k, author: 'other-9', properties: [] });
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await go(e, u);
    it.comments = it.comments.filter((c) => c.author !== 'other-9');
    const u2 = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); again57 = u2;
    if (u2 && u2.planId) await go(e, u2);
    left57 = it.comments.length; }
  check('AK57 an item skipped for too many comments can be undone later - never "already undone"', !/already undone/.test(JSON.stringify(again57 || {})) && left57 === 0, S({ left57, again57: JSON.stringify(again57 || {}).slice(0, 200) }));

  // AK58 (#3) a job from before v31k24: the user made its comment bold without changing a word - left and named, not deleted.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); let kept58, rec58;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit thirteen old bold' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    const it = e.jira.issues[0]; const c = it.comments.at(-1); c.body = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Audit thirteen old bold', marks: [{ type: 'strong' }] }] }] };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); rec58 = (ur && ur.receipt) || '';
    kept58 = it.comments.some((x) => x.id === c.id) && !e.jira.issues[1].comments.length; }
  check('AK58 a formatting-only edit on a job from before v31k24 is left and named', kept58 === true && /1 was changed after the job/.test(rec58), S({ kept58, rec58 }));

  // ---- AK59-AK60: v31k28 (the fourteenth Codex audit, research/codex-audit14-full-20261214.md) ----
  // AK59 (#1) an item holds two copies with the job's stamp; deleting the second one fails once (503). The item is never
  // counted as undone with a copy left: "continue" removes it, and the undo ends with none left.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); let mid59, left59, rec59;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit fourteen fail' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; it.comments.push(stampedC(p, 'Audit fourteen fail'));
    const orig = e.jira.request; let dels = 0;
    e.jira.request = async (q, o, m) => { if (o && o.method === 'DELETE' && q.startsWith('/rest/api/3/issue/' + it.id + '/comment/') && ++dels === 2) return resp(503); return orig(q, o, m); };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const r1 = await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx);
    mid59 = { finished: r1 && r1.finished, left: it.comments.length };
    e.jira.request = orig; const rf59 = await go(e, u);
    left59 = e.jira.issues.flatMap((i) => i.comments).length; rec59 = [r1 && r1.receipt, rf59 && rf59.receipt].filter(Boolean).join(' || '); }
  check('AK59 a failed delete of a second copy: never finished with a copy left, ends with none left, and the receipt counts all 3 removed', (mid59.finished !== true || mid59.left === 0) && left59 === 0 && /At least 3 comments carrying the job's stamp were removed/.test(rec59), S({ mid59, left59, rec59 }));

  // AK60 (#1) copies on one item, newest first: unedited, then one the user edited, then an older unedited one. Undo removes
  // both unedited copies, keeps the edited one, and names the item as changed after the job.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left60, rec60;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit fourteen mix' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0];
    const ed = stampedC(p, 'Audit fourteen mix'); ed.body = JSON.parse(cbody('Audit fourteen mix, edited')).body; ed.created = Date.now() + 5000; it.comments.push(ed);
    const nw = stampedC(p, 'Audit fourteen mix'); nw.created = Date.now() + 9000; it.comments.push(nw);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); rec60 = (ur && ur.receipt) || '';
    left60 = it.comments.map((c) => c.id === ed.id ? 'edited' : 'other'); }
  check('AK60 unedited copies go, an edited copy stays and the item is named, and both removals are counted', left60.length === 1 && left60[0] === 'edited' && /1 was changed after the job/.test(rec60) && /At least 2 comments carrying the job's stamp were removed/.test(rec60), S({ left60, rec60 }));

  // ---- AK61: v31k29 (the fifteenth Codex audit, research/codex-audit15-full-20261214.md) ----
  // AK61 (#1) an item holds two copies; the second delete happens in Jira but its answer is lost. The next pass finds no
  // copy there: the item counts as undone - never "no change by that job, so I left it alone".
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left61, rec61;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit fifteen lost' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; it.comments.push(stampedC(p, 'Audit fifteen lost'));
    const orig = e.jira.request; let dels = 0;
    e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (o && o.method === 'DELETE' && q.startsWith('/rest/api/3/issue/' + it.id + '/comment/') && ++dels === 2) throw new Error('socket hang up'); return r; };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx).catch(() => null);
    e.jira.request = orig; const ur = await go(e, u); rec61 = (ur && ur.receipt) || '';
    left61 = it.comments.length; }
  check('AK61 a delete whose answer was lost: the next pass finds nothing - named "could not be confirmed", never counted undone and never "no change by that job"', left61 === 0 && /Undone: 0 of 1/.test(rec61) && /could not be confirmed as removed/.test(rec61) && !/no change by that job/.test(rec61), S({ left61, rec61 })); // v31k33: only Jira's own "deleted" answer counts (nineteenth Codex audit #2)
  // ---- AK62-AK63: v31k31 (the seventeenth Codex audit, research/codex-audit17-full-20261214.md) ----
  // AK62 (#1) a stamped job comment is edited by its user AFTER undo read the item's comment list and BEFORE the delete.
  // The edit is kept, and the item is named as changed after the job - never erased and reported undone.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left62, rec62;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit seventeen race' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const orig = e.jira.request; let undoing = false;
    e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (undoing && q.startsWith('/rest/api/3/issue/' + it.id + '/comment?')) for (const c of it.comments) c.body = JSON.parse(cbody('Audit seventeen race, my edit')).body; return r; };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); undoing = true; const ur = await go(e, u); e.jira.request = orig; rec62 = (ur && ur.receipt) || '';
    left62 = it.comments.map((c) => JSON.stringify(c.body)); }
  check('AK62 an edit made between undo\'s read and its delete is kept and named, never erased', left62.length === 1 && /my edit/.test(left62[0]) && /changed after the job/.test(rec62), S({ left62, rec62 }));
  // AK63 (#1) the same race on a job from before comment stamps (matched by text and time).
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left63, rec63;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit seventeen old race' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    const it = e.jira.issues[0]; const orig = e.jira.request; let undoing = false;
    e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (undoing && q.startsWith('/rest/api/3/issue/' + it.id + '/comment?')) for (const c of it.comments) c.body = JSON.parse(cbody('Audit seventeen old race, my edit')).body; return r; };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); undoing = true; const ur = await go(e, u); e.jira.request = orig; rec63 = (ur && ur.receipt) || '';
    left63 = it.comments.map((c) => JSON.stringify(c.body)); }
  check('AK63 the same race on an older (unstamped) job: the edit is kept and named', left63.length === 1 && /my edit/.test(left63[0]) && /changed after the job/.test(rec63), S({ left63, rec63 }));
  // ---- AK64-AK67: v31k32 (the eighteenth Codex audit, research/codex-audit18-full-20261214.md) ----
  // AK64 (#1) the job comment is listed, but reading it on its own answers 404 (Jira's answer for 'you may not see it' too).
  // Never counted undone: the comment stays, and the receipt does not say Jira confirmed it.
  const one = (it) => (q, o) => q.startsWith('/rest/api/3/issue/' + it.id + '/comment/') && !(o && o.method);
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left64, rec64;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit eighteen hidden' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const orig = e.jira.request; const isOne = one(it);
    e.jira.request = async (q, o, m) => isOne(q, o) ? resp(404) : orig(q, o, m);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); e.jira.request = orig; rec64 = (ur && ur.receipt) || ''; left64 = it.comments.length; }
  check('AK64 a stamped comment Jira answers 404 for on its own is never counted undone, and is named', left64 === 1 && !/Undone: 1 of 1/.test(rec64) && /could not be confirmed as removed/.test(rec64), S({ left64, rec64 }));
  // AK65 (#1) the same on a job from before comment stamps.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left65, rec65;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit eighteen old hidden' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    const it = e.jira.issues[0]; const orig = e.jira.request; const isOne = one(it);
    e.jira.request = async (q, o, m) => isOne(q, o) ? resp(404) : orig(q, o, m);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); e.jira.request = orig; rec65 = (ur && ur.receipt) || ''; left65 = it.comments.length; }
  check('AK65 an older (unstamped) job comment Jira answers 404 for on its own is never counted undone, and is named', left65 === 1 && !/Undone: 1 of 1/.test(rec65) && /could not be confirmed as removed/.test(rec65), S({ left65, rec65 }));
  // AK66 (#2) the re-read fails (503) before any delete; then the comment is hidden from the list too. The next pass must
  // not credit an earlier 'cleanup' that never sent a delete.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left66, rec66, dels66 = 0;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit eighteen failed read' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const orig = e.jira.request; const isOne = one(it); let phase = 1;
    e.jira.request = async (q, o, m) => {
      if (o && o.method === 'DELETE') dels66++;
      if (isOne(q, o)) return phase === 1 ? resp(503) : resp(404);
      const r = await orig(q, o, m);
      if (phase === 2 && q.startsWith('/rest/api/3/issue/' + it.id + '/comment?')) { const b = await r.json(); return resp(200, { ...b, total: 0, comments: [] }); }
      return r; };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const r1 = await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx);
    phase = 2; const ur = await go(e, u); e.jira.request = orig; rec66 = [r1 && r1.receipt, ur && ur.receipt].filter(Boolean).join(' || '); left66 = it.comments.length; }
  check('AK66 a failed re-read sends no delete, and a comment hidden later is not counted undone', left66 === 1 && dels66 === 0 && !/Undone: 1 of 1/.test(rec66), S({ left66, dels66, rec66 }));
  // AK67 (#3) the re-read takes 26 s: no delete starts past the 25 s budget in that call; 'continue' finishes it.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let mid67, left67;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit eighteen slow read' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const orig = e.jira.request; const isOne = one(it); const realNow = Date.now; let skew = 0, slowOnce = true;
    Date.now = () => realNow() + skew;
    try {
      e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (slowOnce && isOne(q, o)) { slowOnce = false; skew += 26000; } return r; };
      const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx);
      mid67 = it.comments.length; await go(e, u); left67 = it.comments.length;
    } finally { Date.now = realNow; e.jira.request = orig; } }
  check('AK67 no delete starts after the 25 s budget is spent; continue removes it', mid67 === 1 && left67 === 0, S({ mid67, left67 }));
  // ---- AK68-AK72: v31k33 (the nineteenth Codex audit, research/codex-audit19-full-20261214.md) ----
  // AK68 (#1) the re-read is fine, then the DELETE answers 404 WITHOUT deleting (Jira's answer for "you may not see it").
  const delOne = (it) => (q, o) => q.startsWith('/rest/api/3/issue/' + it.id + '/comment/') && o && o.method === 'DELETE';
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left68, rec68;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit nineteen delete 404' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const orig = e.jira.request; const isDel = delOne(it);
    e.jira.request = async (q, o, m) => isDel(q, o) ? resp(404) : orig(q, o, m);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); e.jira.request = orig; rec68 = (ur && ur.receipt) || ''; left68 = it.comments.length; }
  check('AK68 a stamped comment whose DELETE answers 404 without deleting is never counted undone, and is named', left68 === 1 && !/Undone: 1 of 1/.test(rec68) && !/At least 1/.test(rec68) && /could not be confirmed as removed/.test(rec68), S({ left68, rec68 }));
  // AK69 (#1) the same on a job from before comment stamps.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left69, rec69;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit nineteen old delete 404' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    const it = e.jira.issues[0]; const orig = e.jira.request; const isDel = delOne(it);
    e.jira.request = async (q, o, m) => isDel(q, o) ? resp(404) : orig(q, o, m);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); e.jira.request = orig; rec69 = (ur && ur.receipt) || ''; left69 = it.comments.length; }
  check('AK69 an older-job comment whose DELETE answers 404 without deleting is never counted undone, and is named', left69 === 1 && !/Undone: 1 of 1/.test(rec69) && /could not be confirmed as removed/.test(rec69), S({ left69, rec69 }));
  // AK70 (#2) the DELETE fails (503, nothing deleted); then the comment is hidden from the list and from a direct read.
  // "Nothing left" is not proof: never counted undone.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left70, rec70;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit nineteen failed delete' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const orig = e.jira.request; const isDel = delOne(it); const isOne = one(it); let phase = 1;
    e.jira.request = async (q, o, m) => {
      if (phase === 1 && isDel(q, o)) return resp(503);
      if (phase === 2 && isOne(q, o)) return resp(404);
      const r = await orig(q, o, m);
      if (phase === 2 && q.startsWith('/rest/api/3/issue/' + it.id + '/comment?')) { const b = await r.json(); return resp(200, { ...b, total: 0, comments: [] }); }
      return r; };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const r1 = await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx);
    phase = 2; const ur = await go(e, u); e.jira.request = orig; rec70 = [r1 && r1.receipt, ur && ur.receipt].filter(Boolean).join(' || '); left70 = it.comments.length; }
  check('AK70 a failed DELETE then a hidden comment is never counted undone, and is named', left70 === 1 && !/Undone: 1 of 1/.test(rec70) && /could not be confirmed as removed/.test(rec70), S({ left70, rec70 }));
  // AK71 (#3) two stamped copies: the first is deleted (Jira says so), the second answers 404 on its re-read. The receipt
  // counts the one removal and names the item - it never says nothing was deleted there.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left71, rec71;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit nineteen partial' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; it.comments.push(stampedC(p, 'Audit nineteen partial'));
    const orig = e.jira.request; const isOne = one(it); let gets = 0;
    e.jira.request = async (q, o, m) => (isOne(q, o) && ++gets === 2) ? resp(404) : orig(q, o, m);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); e.jira.request = orig; rec71 = (ur && ur.receipt) || ''; left71 = it.comments.length; }
  check('AK71 a partial removal is counted and the item named, never "deleted nothing"', left71 === 1 && /At least 1 comments carrying the job's stamp were removed/.test(rec71) && /could not be confirmed as removed/.test(rec71) && !/deleted nothing/.test(rec71) && !/Undone: 1 of 1/.test(rec71), S({ left71, rec71 }));
  // AK72 (#4) an older-job comment whose re-read takes 26 s: no DELETE in that call; "continue" removes it.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let mid72, left72;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit nineteen old slow' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx); legacy(p);
    const it = e.jira.issues[0]; const orig = e.jira.request; const isOne = one(it); const realNow = Date.now; let skew = 0, slowOnce = true;
    Date.now = () => realNow() + skew;
    try {
      e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (slowOnce && isOne(q, o)) { slowOnce = false; skew += 26000; } return r; };
      const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx);
      mid72 = it.comments.length; await go(e, u); left72 = it.comments.length;
    } finally { Date.now = realNow; e.jira.request = orig; } }
  check('AK72 an older-job undo starts no DELETE after the 25 s budget; continue removes it', mid72 === 1 && left72 === 0, S({ mid72, left72 }));
  // ---- AK73-AK76: v31k34 (the twentieth Codex audit, research/codex-audit20-full-20261214.md) ----
  // AK73 (#1) two stamped copies: Jira deletes the first but the answer is lost; the next pass removes the second with a
  // 204. The first delete was never confirmed, so the item is never counted undone - it is named.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left73, rec73;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit twenty lost first' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; it.comments.push(stampedC(p, 'Audit twenty lost first'));
    const orig = e.jira.request; let dels = 0;
    e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (delOne(it)(q, o) && ++dels === 1) throw new Error('socket hang up'); return r; };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx).catch(() => null);
    e.jira.request = orig; const ur = await go(e, u); rec73 = (ur && ur.receipt) || ''; left73 = it.comments.length; }
  check('AK73 a lost first delete is not hidden by a confirmed second one: never "Undone: 1 of 1", named', left73 === 0 && /Undone: 0 of 1/.test(rec73) && /could not be confirmed as removed/.test(rec73), S({ left73, rec73 }));
  // AK74 (#2) a work-log undo whose DELETE answers 404 without deleting: never counted undone, named.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left74, rec74;
  { const lp = await e.h.bulkLogWork({ jql: 'project = FAC', timeSpent: '1h' }, e.ctx); await e.h.bulkLogWork({ planId: lp.planId, dryRun: 'false' }, e.ctx);
    const it = e.jira.issues[0]; const orig = e.jira.request;
    e.jira.request = async (q, o, m) => (o && o.method === 'DELETE' && q.startsWith('/rest/api/3/issue/' + it.id + '/worklog/')) ? resp(404) : orig(q, o, m);
    const u = await e.h.planUndoJob({ fromPlanId: lp.planId }, e.ctx); const ur = await go(e, u); e.jira.request = orig; rec74 = (ur && ur.receipt) || ''; left74 = (it.worklogs || []).length; }
  check('AK74 a work log whose DELETE answers 404 is never counted undone, and is named', left74 === 1 && /Undone: 0 of 1/.test(rec74) && /could not be confirmed as removed/.test(rec74) && /work log/.test(rec74), S({ left74, rec74 }));
  // AK75 (#2) a link undo whose DELETE answers 404 without deleting: never counted undone, named.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); let rec75, done75;
  { const lp = await e.h.planLink({ jql: 'project = FAC', linkType: 'blocks', target: 'FAC-1' }, e.ctx); await go(e, lp);
    const orig = e.jira.request;
    e.jira.request = async (q, o, m) => (o && o.method === 'DELETE' && q.startsWith('/rest/api/3/issueLink/')) ? resp(404) : orig(q, o, m);
    const u = await e.h.planUndoJob({ fromPlanId: lp.planId }, e.ctx); const ur = await go(e, u); e.jira.request = orig; rec75 = (ur && ur.receipt) || ''; done75 = ur && ur.undone; }
  check('AK75 a link whose DELETE answers 404 is never counted undone, and is named', done75 === 0 && /could not be confirmed as removed/.test(rec75) && /link/.test(rec75), S({ done75, rec75 }));
  // AK76 (#3) asking to put back the "changed later" ones after an undo that left an item unconfirmed: never "left nothing out".
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let pb76;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit twenty put back' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const orig = e.jira.request; const isDel = delOne(it);
    e.jira.request = async (q, o, m) => isDel(q, o) ? resp(404) : orig(q, o, m);
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await go(e, u); e.jira.request = orig;
    const pb = await e.h.planUndoJob({ fromPlanId: u.planId, putBackChangedLater: 'true' }, e.ctx); pb76 = JSON.stringify(pb || {}); }
  check('AK76 put-back after an unconfirmed removal names it, never "left nothing out"', !/left nothing out/.test(pb76) && /could not be confirmed as removed/.test(pb76) && /FAC-1/.test(pb76), S({ pb76 }));
  // ---- AK77-AK78: v31k35 (found while checking the twentieth audit's question 1: a call killed mid-batch) ----
  // AK77 a call dies mid-batch after Jira deleted one of two stamped copies (the answer never recorded); the next pass
  // removes the other copy with a 204. Never "Undone: 1 of 1": named.
  const killMid = (u, ref) => { const k = `plan:${u.planId.split('.')[0]}`; const st = JSON.parse(globalThis.__kvsStore.get(k)); st.inflight = [String(ref)]; st.pos = 1; globalThis.__kvsStore.set(k, JSON.stringify(st)); };
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left77, rec77;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Killed mid batch' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; it.comments.push(stampedC(p, 'Killed mid batch'));
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx);
    it.comments.shift(); killMid(u, it.id); // the dead call's delete went through in Jira
    const ur = await go(e, u); rec77 = (ur && ur.receipt) || ''; left77 = it.comments.length; }
  check('AK77 a call killed mid-batch: a later confirmed delete never makes the item "Undone", it is named', left77 === 0 && /Undone: 0 of 1/.test(rec77) && /could not be confirmed as removed/.test(rec77), S({ left77, rec77 }));
  // AK78 the same with one copy: the next pass finds nothing - named, never "no change by that job".
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left78, rec78;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Killed single' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx);
    it.comments.length = 0; killMid(u, it.id);
    const ur = await go(e, u); rec78 = (ur && ur.receipt) || ''; left78 = it.comments.length; }
  check('AK78 a call killed after removing the only copy: named "could not be confirmed", never "no change by that job"', left78 === 0 && /could not be confirmed as removed/.test(rec78) && !/no change by that job/.test(rec78) && !/Undone: 1 of 1/.test(rec78), S({ left78, rec78 }));
  // ---- AK79-AK80: v31k36 (the twenty-first Codex audit, research/codex-audit21-full-20261215.md) ----
  // AK79 (#2) undo 1: copy A is deleted but the answer is lost, copy B answers 404 without being deleted - named. A FRESH
  // undo then removes B with a 204: A's delete was still never answered, so the item is never counted undone.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left79, rec79;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit twentyone fresh' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; it.comments.push(stampedC(p, 'Audit twentyone fresh'));
    const orig = e.jira.request; let dels = 0; const isDel = delOne(it);
    e.jira.request = async (q, o, m) => { if (isDel(q, o)) { dels++; if (dels === 1) { await orig(q, o, m); throw new Error('socket hang up'); } return resp(404); } return orig(q, o, m); };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx).catch(() => null); await go(e, u);
    e.jira.request = orig;
    const u2 = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u2); rec79 = (ur && ur.receipt) || JSON.stringify(u2); left79 = it.comments.length; }
  check('AK79 a fresh undo keeps what the earlier undo could not confirm: never "Undone: 1 of 1"', left79 === 0 && /Undone: 0 of 1/.test(rec79) && /could not be confirmed as removed/.test(rec79), S({ left79, rec79 }));
  // AK80 (#3) copy A deleted with its answer lost; copy B is edited before the next pass. Both facts are named.
  e = await v7Env(modulePath, { n: 1 }); e.jira.refuse.clear(); let left80, rec80;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit twentyone edited' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; it.comments.push(stampedC(p, 'Audit twentyone edited'));
    const orig = e.jira.request; let dels = 0;
    // the answer to A's delete is lost, and at that moment someone edits B
    e.jira.request = async (q, o, m) => { const r = await orig(q, o, m); if (delOne(it)(q, o) && ++dels === 1) { it.comments[it.comments.length - 1].body = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Edited by hand' }] }] }; throw new Error('socket hang up'); } return r; };
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); await e.h.runPlan({ planId: u.planId, whatWillHappen: u.card }, e.ctx).catch(() => null);
    e.jira.request = orig; const ur = await go(e, u); rec80 = (ur && ur.receipt) || ''; left80 = it.comments.length; }
  // AK89 (v31k42, found live 2026-12-15): a work log a teammate edited after the job (Jira stamps "updated") is left as it is
  // and named on undo - never deleted.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); let left89, rec89;
  { const lp = await e.h.bulkLogWork({ jql: 'project = FAC', timeSpent: '30m' }, e.ctx); await e.h.bulkLogWork({ planId: lp.planId, dryRun: 'false' }, e.ctx);
    const it = e.jira.issues[0]; it.worklogs[0].updated = it.worklogs[0].created + 12000; it.worklogs[0].timeSpentSeconds = 2700; // edited 12 s later
    const u = await e.h.planUndoJob({ fromPlanId: lp.planId }, e.ctx); const ur = await go(e, u); rec89 = (ur && ur.receipt) || ''; left89 = [(it.worklogs || []).length, (e.jira.issues[1].worklogs || []).length]; }
  check('AK89 an edited work log is kept and named; the unedited one is removed', left89[0] === 1 && left89[1] === 0 && /Undone: 1 of 2/.test(rec89) && /changed after the job/.test(rec89), S({ left89, rec89 }));
  // AK90 (v31k46, measured live 2026-12-15): a job comment whose ONLY change is its text colour reads the same words and
  // marks, but Jira moved its "updated" time. Undo keeps it and names it; the untouched one is removed.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); let kept90, rec90;
  { const p = await e.h.planComment({ jql: 'project = FAC', text: 'Audit thirtyone colour' }, e.ctx); await e.h.runPlan({ planId: p.planId, whatWillHappen: p.card }, e.ctx);
    const it = e.jira.issues[0]; const c = it.comments.at(-1); c.updated = c.created + 11000; // colour-only edit 11 s later
    const u = await e.h.planUndoJob({ fromPlanId: p.planId }, e.ctx); const ur = await go(e, u); rec90 = (ur && ur.receipt) || '';
    kept90 = it.comments.some((x) => x.id === c.id) && !e.jira.issues[1].comments.length; }
  check('AK90 a job comment changed only in colour (Jira moved "updated") is kept and named; the other is removed', kept90 === true && /1 was changed after the job/.test(rec90), S({ kept90, rec90 }));
  // AK91 (v31k46, live: work logs keep a stamp set at creation): a hand-written entry by the same person with the job's exact
  // start time is never taken for the job's - undo removes only the stamped entry.
  e = await v7Env(modulePath, { n: 2 }); e.jira.refuse.clear(); let left91, rec91;
  { const lp = await e.h.bulkLogWork({ jql: 'project = FAC', timeSpent: '30m' }, e.ctx); await e.h.bulkLogWork({ planId: lp.planId, dryRun: 'false' }, e.ctx);
    const it = e.jira.issues[0]; const job = it.worklogs[0]; const t = Date.now();
    it.worklogs.unshift({ id: '9100', author: { accountId: job.author.accountId }, started: job.started, timeSpentSeconds: 600, created: t, updated: t }); // hand-written twin, listed first
    const u = await e.h.planUndoJob({ fromPlanId: lp.planId }, e.ctx); const ur = await go(e, u); rec91 = (ur && ur.receipt) || ''; left91 = (it.worklogs || []).map((w) => w.id); }
  check('AK91 a hand-written work log with the job\'s exact start time is kept; only the job\'s stamped entry is removed', S(left91) === '["9100"]' && /Undone: 2 of 2/.test(rec91), S({ left91, rec91 }));
  check('AK80 a lost delete plus an edited copy: the item is named as unconfirmed AND as changed after the job', left80 === 1 && /Undone: 0 of 1/.test(rec80) && /could not be confirmed as removed/.test(rec80) && /changed after the job/.test(rec80), S({ left80, rec80 }));
  return results;
}

// ---------- FZ: v23 frozen plans - the job touches exactly the items the user approved ----------
async function runFreezeSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 8 && r && r.finished === false && !r.__threw; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const has = (it, l) => it.labels.has(l);

  // FZ1 an item that starts matching AFTER the plan is not touched; the receipt says so.
  let e = await v7Env(modulePath, { n: 6 });
  const p1 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'fz' }, e.ctx);
  const src = e.jira.issues[1];
  e.jira.issues.push({ ...src, id: '39999', key: 'FAC-999', labels: new Set(), indexed: new Set(), comments: [], history: [] });
  const r1 = await go(e, p1);
  const late = e.jira.issues.find((i) => i.key === 'FAC-999');
  check('FZ1 an item that starts matching after the plan is left alone and named; the approved items are done',
    p1.frozen && /Only these \d+ items/.test(p1.frozen) && !has(late, 'fz') && /1 work item\(s\) started matching the query after you approved/.test(r1.receipt || '') && r1.finished === true, S({ frozen: p1.frozen, r1 }));

  // FZ2 an approved item that changed so it no longer matches is left alone and named.
  e = await v7Env(modulePath, { n: 6 });
  const p2 = await e.h.planAddLabel({ jql: 'project = FAC AND status = "Open"', label: 'fz2' }, e.ctx);
  const moved = e.jira.issues[e.jira.issues.length - 1];
  moved.status = 'Done';
  const r2 = await go(e, p2);
  check('FZ2 an approved item that changed so it no longer matches is left alone and named', !has(moved, 'fz2') && /1 approved item\(s\) changed after the plan/.test(r2.receipt || ''), S({ r2 }));
  // FZ4 the same count shows when the user asks for the job's status later (a fresh load, not the run path).
  const st2 = await e.h.jobStatus({ planId: p2.planId });
  check('FZ4 the job status names the approved item that changed after the plan', /1 approved item\(s\) changed after the plan/.test(st2.receipt || ''), S({ st2 }));

  // FZ3 the plan shows before -> after for the first items.
  e = await v7Env(modulePath, { n: 4 });
  const p3 = await e.h.planEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  const p3b = await e.h.planAddLabel({ jql: 'project = FAC', label: 'fz3' }, e.ctx);
  check('FZ3 the plan previews before -> after (priority Medium -> Low; labels (none) -> fz3)',
    Array.isArray(p3.preview) && p3.preview.length >= 1 && /: priority \S+ -> Low$/.test(p3.preview[0]) && Array.isArray(p3b.preview) && /: labels .* -> .*fz3/.test(p3b.preview[0]), S({ a: p3.preview, b: p3b.preview }));
  check('FZ5 the Accept card itself shows the first before -> after lines', /For example: FAC-\d+: priority \S+ -> Low/.test(p3.card || '') && /For example: FAC-\d+: labels .* -> .*fz3/.test(p3b.card || ''), S({ a: p3.card, b: p3b.card }));
  return results;
}

// ---------- TR: v24 the paper trail - one job's changes, read live from Jira's history, linked from every answer ----------
async function runTrailSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 8 && r && r.finished === false && !r.__threw; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const short = (id) => String(id).split('.')[0];
  const withSite = (e) => { const orig = e.jira.request.bind(e.jira); e.jira.request = (p, o, w) => (p === '/rest/api/3/serverInfo' ? Promise.resolve({ ok: true, status: 200, json: async () => ({ baseUrl: 'https://demo.atlassian.net' }) }) : orig(p, o, w)); };

  // TR1 a priority job: every item it changed is listed, before -> after from Jira's own history (FAC-4 is refused: not listed).
  let e = await v7Env(modulePath, { n: 6 });
  const p1 = await e.h.planEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  const r1 = await go(e, p1);
  const t1 = await e.h.jobChanges({ job: short(p1.planId) });
  const rows1 = t1.rows || [];
  check('TR1 the page lists every changed item with before -> after read from Jira\'s history',
    r1.finished === true && rows1.length === 5 && !rows1.some((x) => x.key === 'FAC-4') && rows1.every((x) => x.before === 'Critical' && x.after === 'Low' && x.now === 'Low' && x.undoneAt === null && !x.changedLater), S({ r1f: r1.finished, t1 }));

  // TR5 the job's query is not on the page: it gets only the short id, and the query stays sealed.
  check('TR5 the page never shows the job\'s query (it is sealed; the page has only the short id)', !JSON.stringify(t1).includes('project = FAC') && t1.job === short(p1.planId), S(t1));

  // TR3 an item the viewer can no longer open is counted, not shown.
  e.jira.issues.find((i) => i.key === 'FAC-2').gone = true;
  const t3 = await e.h.jobChanges({ job: short(p1.planId) });
  check('TR3 an item you cannot open is counted as hidden, never listed', t3.hidden === 1 && (t3.rows || []).length === 4 && !(t3.rows || []).some((x) => x.key === 'FAC-2'), S(t3));
  // TR8 someone who can open NONE of the job's items learns nothing about it (not even the field or counts)
  for (const it of e.jira.issues) it.gone = true;
  const t8 = await e.h.jobChanges({ job: short(p1.planId) });
  check('TR8 a viewer who can open none of the items sees nothing about the job', !!t8.notFound && !('what' in t8) && !('total' in t8) && !JSON.stringify(t8).includes('priority'), S(t8));

  // TR4 after the job is undone, each item shows when it was undone and what it holds now.
  e = await v7Env(modulePath, { n: 6 });
  const p4 = await e.h.planEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await go(e, p4);
  const up = await e.h.planUndoJob({ fromPlanId: p4.planId }, e.ctx);
  const ur = up.planId ? await go(e, up) : {};
  const t4 = await e.h.jobChanges({ job: short(p4.planId) });
  const rows4 = t4.rows || [];
  check('TR4 after an undo the page shows each item undone (with the time) and now back to its old value',
    ur.finished === true && rows4.length === 5 && rows4.every((x) => typeof x.undoneAt === 'number' && x.undoneAt >= x.at && x.now === 'Critical' && !x.changedLater), S({ ur, t4 }));
  const t4u = await e.h.jobChanges({ job: short(up.planId) });
  check('TR4b the undo job has its own trail: Low -> Critical on the same items', (t4u.rows || []).length === 5 && (t4u.rows || []).every((x) => x.before === 'Low' && x.after === 'Critical'), S(t4u));

  // TR2 every answer about an accepted job links to its trail: <site>/jira/apps/<app>/<env>/job/<short id>, never the full planId.
  e = await v7Env(modulePath, { n: 4 });
  withSite(e);
  globalThis.__appCtx = { appAri: { appId: 'app-1' }, environmentAri: { environmentId: 'env-1' } };
  const p2 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'tr2' }, e.ctx);
  const planLink = p2.changesPage;
  const r2 = await go(e, p2);
  const st2 = await e.h.jobStatus({ planId: p2.planId });
  globalThis.__appCtx = null;
  const want = `https://demo.atlassian.net/jira/apps/app-1/env-1/job/${short(p2.planId)}`;
  check('TR2 run and status answers link to the job\'s page by its short id (the plan, not yet accepted, has no link)',
    r2.changesPage === want && st2.changesPage === want && !planLink && !String(r2.changesPage).includes(p2.planId.split('.')[1] || '#none#'), S({ r2: r2.changesPage, st2: st2.changesPage, planLink }));

  // TR6 a comment job lists its items as "comment added" (Jira's field history has no comments).
  e = await v7Env(modulePath, { n: 5 });
  const p6 = await e.h.planComment({ jql: 'project = FAC', text: 'tr6 note' }, e.ctx);
  await go(e, p6);
  const t6 = await e.h.jobChanges({ job: short(p6.planId) });
  check('TR6 a comment job lists each item with "comment added"', (t6.rows || []).length >= 4 && (t6.rows || []).every((x) => x.action === 'comment added') && !JSON.stringify(t6).includes('tr6 note'), S(t6));

  // TR7 a made-up or malformed job id finds nothing.
  const t7 = await e.h.jobChanges({ job: '0123456789abcdef' }), t7b = await e.h.jobChanges({ job: '../plan:x' });
  check('TR7 an unknown or malformed job id finds nothing', !!t7.notFound && !!t7b.notFound, S({ t7, t7b }));
  // TR9 (v31k46) a permanent delete: the page says it was a permanent delete that cannot be listed or brought back - never
  // "you cannot open any" - and shows no count or item (nobody can open them any more; TR8's rule holds).
  e = await v7Env(modulePath, { n: 3 });
  const p9 = await e.h.bulkDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
  const r9 = await e.h.bulkDelete({ planId: p9.planId, dryRun: 'false', confirm: (((p9.confirmRequired || '').match(/"(DELETE [^"]+)"/) || [])[1] || '') }, e.ctx);
  const t9 = await e.h.jobChanges({ job: short(p9.planId) });
  check('TR9 a permanent delete\'s page says it cannot be listed or brought back, with no count and no items', r9.deleted === 3 && !t9.notFound && /permanent delete/.test(t9.note || '') && /cannot be listed here or brought back/.test(t9.note || '') && !(t9.rows || []).length && !/\b3\b/.test(t9.note || '') && !/FAC-/.test(S(t9)), S({ r9: { deleted: r9.deleted }, t9 }));
  return results;
}

// ---------- CX: v26 - cases PORTED from the Codex review of 2026-12-12 (research/review-20261212-codex/probes.mjs +
// extra-probes.mjs). Authored by another model family; each one failed on the v25 code. ----------
async function runCodexSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 12 && r && r.finished === false && !r.__threw; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const short = (p) => String(p.planId).split('.')[0];

  // CX1 a plan with 0 approved items stays frozen: an item that starts matching later is not changed
  let e = await v7Env(modulePath, { n: 2 });
  e.jira.issues.forEach((i) => { i.status = 'Done'; });
  const p1 = await e.h.planAddLabel({ jql: 'project = FAC AND status = "Open"', label: 'empty-freeze' }, e.ctx);
  e.jira.issues[0].status = 'Open';
  const r1 = p1.planId ? await go(e, p1) : {};
  check('CX1 a 0-item job gets no plan and no card, says nothing changed, and an item that matches later is not changed', !p1.planId && /Nothing was planned and nothing changed/.test(p1.nothingToDo || '') && !!p1.next && !e.jira.issues[0].labels.has('empty-freeze'), S({ p1, r1 }));

  // CX18/CX19 v29: a search Jira rejects comes back as a plain question with Jira's reason (read action and plan), never a raw error
  e = await v7Env(modulePath, { n: 2 });
  let c18, p18;
  const real18 = e.jira.request.bind(e.jira);
  e.jira.request = async (p, o, m) => (p.startsWith('/rest/api/3/search/jql') ? { ok: false, status: 500, json: async () => ({}), text: async () => 'boom' } : real18(p, o, m));
  try { c18 = await e.h.countWorkItems({ jql: 'project = FAC' }, e.ctx); } catch (x) { c18 = { threw: String(x && x.message) }; }
  try { p18 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x18' }, e.ctx); } catch (x) { p18 = { threw: String(x && x.message) }; }
  e.jira.request = real18;
  check('CX18 a search Jira fails (500) in a read action is a plain "try again", never a raw error', !!(c18 && c18.retryLater) && /Nothing was changed/.test(c18.retryLater), S(c18));
  check('CX19 a search Jira fails (500) while planning is a plain "try again", with no plan', !!(p18 && p18.retryLater) && !p18.planId, S(p18));

  // CX20 v29: a site that cannot archive stops the job for good - the answer says stopped, a status check keeps it stopped,
  // and continue tries nothing more. CONTROL: known-bad = 'status-unstops' below must FAIL CX20.
  e = await v7Env(modulePath, { n: 3 });
  const real20 = e.jira.request.bind(e.jira); let archiveCalls = 0;
  e.jira.request = async (p, o, m) => { if (/\/issue\/archive/.test(p)) { archiveCalls++; return { ok: false, status: 403, json: async () => ({}), text: async () => 'forbidden' }; } return real20(p, o, m); };
  const p20 = await e.h.planDelete({ jql: 'project = FAC' }, e.ctx);
  const r20 = p20.planId ? await e.h.runPlan({ planId: p20.planId, whatWillHappen: p20.card }, e.ctx) : {};
  const s20 = p20.planId ? await e.h.jobStatus({ planId: p20.planId }, e.ctx) : {};
  const calls20 = archiveCalls;
  const c20 = p20.planId ? await e.h.continuePlan({ planId: p20.planId }, e.ctx) : {};
  check('CX20 a refused archive is stopped for good: answer, status and continue all say stopped, and nothing more is tried', !!p20.planId && r20.stopped === true && !/permanent/i.test(r20.receipt || '') && s20.status === 'stopped' && s20.stopped === true && c20.stopped === true && archiveCalls === calls20, S({ r20, s20: { status: s20.status, stopped: s20.stopped }, c20, archiveCalls, calls20 }));

  // CX21 v29d: an export writes exactly the approved items - one that starts matching later is not in the file.
  // CONTROL: known-bad = 'export-live-query' below must FAIL CX21.
  e = await v7Env(modulePath, { n: 3 });
  e.jira.issues[2].status = 'Done';
  const p21 = await e.h.planExport({ jql: 'project = FAC AND status = "Open"', attachTo: 'FAC-1' }, e.ctx);
  e.jira.issues[2].status = 'Open';
  const r21 = p21.planId ? await go(e, p21) : {};
  const f21 = (e.jira.issues[0].attachments || []).filter((x) => /^heavy-lifter-export-/.test(x.filename));
  const rows21 = f21.length ? f21[0].content.toString('utf8').split('\r\n').filter(Boolean).length - 1 : -1;
  check('CX21 an export writes exactly the approved items: an item that starts matching later is not in the file', /Export 2 work items/.test(p21.card || '') && rows21 === 2 && r21.finished === true, S({ card: p21.card, rows21, r21: r21.receipt }));

  // CX22 v29d: a create where every line already exists gets no plan and no card. CONTROL: 'create-zero-card' must FAIL CX22.
  e = await v7Env(modulePath, { n: 3 });
  e.jira.issues[0].summary = 'Fix login'; e.jira.issues[1].summary = 'Order chairs';
  const p22 = await e.h.planCreate({ project: 'FAC', items: 'Fix login\nOrder chairs' }, e.ctx);
  check('CX22 a create where every line already exists gets no plan and no card', !p22.planId && /already exist/.test(p22.nothingToDo || ''), S(p22));

  // CX23 v29d: a team word whose check search is refused (403) says so - it is not asked to reword a valid meaning.
  // CONTROL: known-good = TW5 still asks to reword a meaning Jira cannot read; known-bad = 'word-403-as-meaning' must FAIL CX23.
  e = await v7Env(modulePath, { n: 2 });
  const real23 = e.jira.request.bind(e.jira);
  e.jira.request = async (p, o, m) => (p.startsWith('/rest/api/3/search/jql') ? { ok: false, status: 403, json: async () => ({}), text: async () => '{"errorMessages":["no"]}' } : real23(p, o, m));
  let p23; try { p23 = await e.h.planTeamWord({ phrase: 'urgent', meaning: 'priority = High' }, e.ctx); } catch (x) { p23 = { threw: String(x && x.message) }; }
  check('CX23 a refused team-word check says no permission, not "does not understand that meaning"', !!(p23 && p23.blocked) && !/does not understand/.test(S(p23)) && !p23.planId, S(p23));

  // CX24 v29d: an archive Jira stops part-way keeps its count, shows on the jobs page as stopped part-way (undo offered),
  // and undo brings back every item it did archive. CONTROL: 'partway-hidden' and 'partway-no-undo' must FAIL CX24.
  e = await v7Env(modulePath, { n: 260 });
  const real24 = e.jira.request.bind(e.jira); let arch24 = 0;
  e.jira.request = async (p, o, m) => { if (p === '/rest/api/3/issue/archive') { arch24++; if (arch24 > 1) return { ok: false, status: 403, json: async () => ({}), text: async () => 'forbidden' }; } return real24(p, o, m); };
  const p24 = await e.h.planDelete({ jql: 'project = FAC' }, e.ctx);
  const r24 = p24.planId ? await go(e, p24) : {};
  const l24 = await e.h.listJobs();
  const j24 = ((l24 && l24.jobs) || []).find((j) => j.planId === short(p24)) || {};
  e.jira.request = real24;
  const u24 = p24.planId ? await e.h.planUndoJob({ fromPlanId: p24.planId }, e.ctx) : {};
  const ru24 = u24.planId ? await go(e, u24) : {};
  const still24 = e.jira.issues.filter((i) => i.archived).length;
  check('CX24 an archive stopped part-way: receipt keeps "247 of 260" (3 refused, named) and says stopped, the page offers undo, undo brings all 247 back', r24.stopped === true && /Stopped part-way/.test(r24.receipt || '') && /247 of 260/.test(r24.receipt || '') && /Jira refused 3/.test(r24.receipt || '') && j24.status === 'Stopped part-way' && !!u24.planId && still24 === 0, S({ r24: r24.receipt, j24: j24.status, u24: u24.plan || u24, ru24: ru24.receipt, still24 }));

  // CX25 v29d: an undo that left an item alone (changed since) marks the job partly undone, not undone, and keeps it undoable.
  // CONTROL: known-good = JB3 still shows a fully undone job as Undone; known-bad = 'partly-as-undone' must FAIL CX25.
  e = await v7Env(modulePath, { n: 3 });
  const p25 = await e.h.planEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await go(e, p25);
  e.jira.cfg.actor = 'someone-else';
  await e.jira.request('/rest/api/3/issue/FAC-2', { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '2' } } }) });
  e.jira.cfg.actor = undefined;
  const u25 = await e.h.planUndoJob({ fromPlanId: p25.planId }, e.ctx);
  const ur25 = await go(e, u25);
  const l25 = await e.h.listJobs();
  const j25 = ((l25 && l25.jobs) || []).find((j) => j.planId === short(p25)) || {};
  check('CX25 an undo that left an item alone marks the job partly undone, not undone', ur25.changedLater === 1 && j25.partlyUndone === true && j25.undone === false && j25.status === 'Finished', S({ ur25: ur25.receipt, j25 }));

  // CX26 v29h (live finding 2026-12-12): Jira answers 200 + nothing for a project that does not exist. Every query is
  // checked first: an unknown project is named - alone, or hidden in an OR - and a real project still gets its number.
  // CONTROL: known-good = g26 (FAC) counted, no note; known-bad = 'query-unchecked' must FAIL CX26.
  e = await v7Env(modulePath, { n: 4 });
  const c26 = await e.h.countWorkItems({ jql: 'project = ZZQX AND statusCategory != Done' }, e.ctx);
  const o26 = await e.h.countWorkItems({ jql: 'project = FAC OR project = ZZQX' }, e.ctx);
  const g26 = await e.h.countWorkItems({ jql: 'project = FAC' }, e.ctx);
  const z26 = await e.h.planAddLabel({ jql: 'project = ZZQX', label: 'x26' }, e.ctx);
  check('CX26 an unknown project is named, never counted (alone or inside an OR, count and plan); a real project still gets its number', /The value 'ZZQX' does not exist for the field 'project'/.test((c26 && c26.ask) || '') && c26.exactCount === undefined && /ZZQX/.test((o26 && o26.ask) || '') && o26.exactCount === undefined && g26.exactCount === 4 && !g26.queryCheck && /ZZQX/.test((z26 && z26.ask) || '') && !z26.planId, S({ c26, o26, g26: g26.exactCount, z26 }));

  // CX27 v29h: a move to a status that does not exist is asked about. CONTROL: 'status-unchecked' must FAIL CX27.
  const s27 = await e.h.planMoveStatus({ jql: 'project = FAC', status: 'Nopez' }, e.ctx);
  check('CX27 a move to an unknown status is asked about, with no plan', /does not know a status called "Nopez"/.test((s27 && s27.ask) || '') && !s27.planId, S(s27));

  // CX28 v29h: an unknown sprint name or number is asked about - never "exists but has no work items", never trusted.
  // CONTROL: 'sprint-unchecked' and 'sprint-number-trusted' must FAIL CX28.
  const s28 = await e.h.planEditField({ jql: 'project = FAC', field: 'sprint', value: 'Nopez' }, e.ctx);
  const n28 = await e.h.planEditField({ jql: 'project = FAC', field: 'sprint', value: '999999' }, e.ctx);
  check('CX28 an unknown sprint name or number is asked about, never "exists but has no work items"', /no sprint called "Nopez" that you can see/.test((s28 && s28.ask) || '') && !/exists but/.test(S(s28)) && !s28.planId && /no sprint number 999999/.test((n28 && n28.ask) || '') && !n28.planId, S({ s28, n28 }));

  // CX29 v29h: when Jira's query check itself is down, the count still comes but SAYS it was not checked, and a name
  // check asks to retry - an outage is never read as "fine". CONTROL: 'outage-as-ok' must FAIL CX29.
  e.jira.cfg.parseDown = 503;
  const c29 = await e.h.countWorkItems({ jql: 'project = FAC' }, e.ctx);
  const s29 = await e.h.planMoveStatus({ jql: 'project = FAC', status: 'Nopez' }, e.ctx);
  delete e.jira.cfg.parseDown;
  check('CX29 the query check being down is said, never read as fine (count says unchecked; a name check asks to retry)', c29.exactCount === 4 && /could not check this query/.test(c29.queryCheck || '') && /have not planned the change/.test((s29 && s29.retryLater) || '') && !s29.planId, S({ c29, s29 }));

  // CX30 v29h: the whole query is checked - a phrase with "order by" inside quotes is not cut.
  // CONTROL: 'parse-strips-order' must FAIL CX30.
  e.jira.log.parses = [];
  const c30 = await e.h.countWorkItems({ jql: 'project = FAC AND summary ~ "purchase order by vendor"' }, e.ctx);
  check('CX30 the query is checked whole: a quoted phrase containing "order by" is not cut', (e.jira.log.parses || []).some((x) => x.includes('purchase order by vendor"')) && !(c30 && c30.ask), S({ parses: e.jira.log.parses, c30 }));

  // CX31 v29h: a copy source and a team word's meaning are checked too. CONTROL: 'query-keys-jql-only' must FAIL CX31.
  const k31 = await e.h.planCreate({ project: 'FAC', copyFrom: 'status = "Nopez"' }, e.ctx);
  const w31 = await e.h.planTeamWord({ phrase: 'ghosts', meaning: 'status = "Nopez"' }, e.ctx);
  check('CX31 a copy source and a team word meaning naming an unknown status are asked about, with no plan', /Nopez/.test((k31 && k31.ask) || '') && !k31.planId && /does not understand that meaning/.test((w31 && w31.ask) || '') && /Nopez/.test((w31 && w31.ask) || '') && !w31.planId, S({ k31, w31 }));

  // CX32 v29j: two exports in one minute get their own files, and an approved item that left the search is left out
  // and counted. CONTROL: 'export-shared-name' and 'export-departed-included' must FAIL CX32.
  e = await v7Env(modulePath, { n: 3 });
  const p32 = await e.h.planExport({ jql: 'project = FAC AND status = "Open"', attachTo: 'FAC-1' }, e.ctx);
  const q32 = await e.h.planExport({ jql: 'project = FAC', attachTo: 'FAC-1' }, e.ctx);
  e.jira.issues[1].status = 'Done';
  const r32 = p32.planId ? await go(e, p32) : {};
  const s32 = q32.planId ? await go(e, q32) : {};
  const files32 = (e.jira.issues[0].attachments || []).filter((x) => /^heavy-lifter-export-/.test(x.filename));
  const rows32 = files32.map((f) => f.content.toString('utf8').split('\r\n').filter(Boolean).length - 1).sort();
  check('CX32 two exports in one minute get their own files; an approved item that left the search is left out and counted', files32.length === 2 && new Set(files32.map((f) => f.filename)).size === 2 && rows32.join(',') === '2,3' && /1 of the approved items are not in the file/.test(r32.receipt || '') && s32.finished === true, S({ names: files32.map((f) => f.filename), rows32, r32: r32.receipt }));

  // CX33 v29j: a quoted phrase containing "order by" survives into the actions (no false "unbalanced").
  // CONTROL: 'order-by-naive' must FAIL CX33.
  const p33 = await e.h.planAddLabel({ jql: 'project = FAC AND summary ~ "purchase order by vendor"', label: 'x33' }, e.ctx);
  const b33 = await e.h.backlogCleanup({ jql: 'project = FAC AND summary ~ "purchase order by vendor"' }, e.ctx);
  check('CX33 a quoted phrase containing "order by" survives into the actions (no false "unbalanced")', !!(p33 && p33.planId) && !/unbalanced/.test(S(p33)) && !/unbalanced/.test(S(b33)), S({ p33: (p33 && p33.plan) || p33, b33 }));

  // CX34 v29j: a sprint search Jira fails is "try again" - never "no sprint called". CONTROL: 'sprint-outage-absent' must FAIL CX34.
  e = await v7Env(modulePath, { n: 3 });
  const real34 = e.jira.request.bind(e.jira);
  e.jira.request = async (p, o, m) => (p.startsWith('/rest/api/3/search/jql') && /sprint = "Sprint 2"/.test((JSON.parse((o && o.body) || '{}') || {}).jql || '') ? { ok: false, status: 503, json: async () => ({}), text: async () => 'busy' } : real34(p, o, m));
  const s34 = await e.h.planEditField({ jql: 'project = FAC', field: 'sprint', value: 'Sprint 2' }, e.ctx);
  e.jira.request = real34;
  check('CX34 a sprint search Jira fails is "try again", never "no sprint called"', !!(s34 && s34.retryLater) && !/No sprint called/.test(S(s34)) && !s34.planId, S(s34));

  // CX35 v29j: an item the undo could not read is named as unread - never "not changed by that job" - and the job is
  // partly undone, not undone. CONTROL: 'unread-as-not-ours' must FAIL CX35.
  e = await v7Env(modulePath, { n: 3 });
  const p35 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x35' }, e.ctx);
  await go(e, p35);
  e.jira.issues[1].archived = true;
  const u35 = await e.h.planUndoJob({ fromPlanId: p35.planId }, e.ctx);
  const ur35 = u35.planId ? await go(e, u35) : {};
  const l35 = await e.h.listJobs();
  const j35 = ((l35 && l35.jobs) || []).find((j) => j.planId === short(p35)) || {};
  check('CX35 an item the undo could not read is named as unread, never "not changed by that job"; the job is partly undone', /1 could not be read/.test(ur35.receipt || '') && !/not changed by that job/.test(ur35.receipt || '') && j35.partlyUndone === true && j35.undone === false, S({ ur35: ur35.receipt, j35 }));

  // CX36 v29l: the optional lock scan stops at the planning deadline - planning still answers with a plan (items stay
  // safe: each is checked one by one when the job runs). CONTROL: 'scan-ignores-deadline' must FAIL CX36.
  globalThis.__HL_PLAN_SCAN_MS = -1000; // already past at the first check: a 1 ms deadline raced on fast runs (v31k22b CX36)
  e = await v7Env(modulePath, { n: 3 });
  const p36 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x36' }, e.ctx);
  delete globalThis.__HL_PLAN_SCAN_MS;
  check('CX36 past the planning deadline the lock scan is skipped (no edit-screen checks) and the plan still comes', !!(p36 && p36.planId) && !(e.jira.log.editmeta > 0) && /not all checked in time/.test((p36 && p36.lockCheck) || '') && /not all checked in time/.test((p36 && p36.card) || ''), S({ p36: (p36 && p36.plan) || p36, editmeta: e.jira.log.editmeta }));

  // CX37 v29l: once an item the undo could not read is readable again, the undo can be retried and puts it back.
  // CONTROL: 'unread-not-left-behind' must FAIL CX37.
  e = await v7Env(modulePath, { n: 3 });
  const p37 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x37' }, e.ctx);
  await go(e, p37);
  e.jira.issues[1].archived = true;
  const u37 = await e.h.planUndoJob({ fromPlanId: p37.planId }, e.ctx);
  if (u37.planId) await go(e, u37);
  e.jira.issues[1].archived = false;
  const v37 = await e.h.planUndoJob({ fromPlanId: p37.planId }, e.ctx);
  const vr37 = v37.planId ? await go(e, v37) : {};
  check('CX37 once the unread item can be read again, the undo can be retried and puts it back', !!v37.planId && !e.jira.issues[1].labels.has('x37') && !e.jira.issues[0].labels.has('x37'), S({ v37: v37.plan || v37, vr37: vr37.receipt }));

  // CX38 v29n: locked groups found by a check that ran past the deadline are left out WITHOUT counting them after it
  // ("Some more items"), and the plan still comes. CONTROL: 'count-past-deadline' must FAIL CX38.
  globalThis.__HL_PLAN_SCAN_MS = 150;
  e = await v7Env(modulePath, { n: 12, locked: 3 });
  e.jira.cfg.editmetaDelayMs = 300;
  const p38 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x38' }, e.ctx);
  delete globalThis.__HL_PLAN_SCAN_MS;
  delete e.jira.cfg.editmetaDelayMs;
  check('CX38 locked groups found after the deadline are left out uncounted ("Some more items"), and the plan still comes', !!(p38 && p38.planId) && /^Some more items match/.test((p38 && p38.lockedByJiraWorkflow) || ''), S({ plan: p38 && p38.plan, locked: p38 && p38.lockedByJiraWorkflow }));

  // CX39 v29o (cold judge walk on production): the user's OWN hand edit after the job is never called "someone else".
  // CONTROL: known-bad = 'later-blames-others' must FAIL CX39.
  e = await v7Env(modulePath, { n: 3 });
  const p39 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x39' }, e.ctx);
  await go(e, p39);
  await e.jira.request('/rest/api/3/issue/FAC-2', { method: 'PUT', body: JSON.stringify({ update: { labels: [{ add: 'keep-me' }] } }) }, 'user');
  const u39 = await e.h.planUndoJob({ fromPlanId: p39.planId }, e.ctx);
  const ur39 = u39.planId ? await go(e, u39) : {};
  check('CX39 your own later hand edit is named as changed after the job - never "someone else"', ur39.changedLater === 1 && /changed after the job/.test(ur39.receipt || '') && !/someone else after/.test(ur39.receipt || '') && /FAC-2/.test(ur39.receipt || ''), S({ ur39: ur39.receipt }));

  // CX40 v29p (Codex sign-off review): (a) a job whose only matches are locked groups left out UNCOUNTED says "some",
  // never "none match"; (b) with a 200-character label the card still carries the lock-check warning.
  // CONTROL: 'zero-forgets-unknown' and 'card-drops-lockcheck' must FAIL CX40.
  globalThis.__HL_PLAN_SCAN_MS = 150;
  e = await v7Env(modulePath, { n: 12, locked: 3 });
  e.jira.cfg.editmetaDelayMs = 300;
  const a40 = await e.h.planAddLabel({ jql: 'project = FAC AND status = "Closed"', label: 'x40' }, e.ctx);
  delete e.jira.cfg.editmetaDelayMs;
  globalThis.__HL_PLAN_SCAN_MS = -1000; // already past (see CX36)
  e = await v7Env(modulePath, { n: 3 });
  const b40 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'L'.repeat(200) }, e.ctx);
  delete globalThis.__HL_PLAN_SCAN_MS;
  check('CX40 uncounted locked items are "some", never "none"; a long label never pushes the lock warning off the card', !(a40 && a40.planId) && /apart from some that Jira's workflow/.test((a40 && a40.nothingToDo) || '') && !!(b40 && b40.planId) && /not all checked in time/.test((b40 && b40.card) || ''), S({ a40, card: b40 && b40.card }));

  // CX41 v29q (Codex review of 4.7.0): the locked-items caveat reaches every surface - (a) the accept card names the
  // uncounted locked items, (b) the job page's result line counts them as left out, (c) a status read before the job
  // runs keeps the "locks not all checked" warning. CONTROLS: 'card-drops-locked', 'jobs-drop-locked' and
  // 'status-drops-lockcheck' must each FAIL CX41.
  globalThis.__HL_PLAN_SCAN_MS = 150;
  e = await v7Env(modulePath, { n: 12, locked: 3 });
  e.jira.cfg.editmetaDelayMs = 300;
  const p41 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x41' }, e.ctx);
  delete globalThis.__HL_PLAN_SCAN_MS;
  delete e.jira.cfg.editmetaDelayMs;
  if (p41 && p41.planId) await go(e, p41);
  const l41 = await e.h.listJobs();
  const j41 = ((l41 && l41.jobs) || []).find((j) => j.planId === short(p41)) || {};
  globalThis.__HL_PLAN_SCAN_MS = -1000; // already past (see CX36)
  e = await v7Env(modulePath, { n: 3 });
  const q41 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'y41' }, e.ctx);
  delete globalThis.__HL_PLAN_SCAN_MS;
  const s41 = q41 && q41.planId ? await e.h.jobStatus({ planId: q41.planId }) : {};
  check('CX41 the locked-items caveat reaches the card, the job page and a status read before the job runs', /Some more items match but are locked/.test((p41 && p41.card) || '') && /some more left out \(locked by Jira's workflow\)/.test(j41.result || '') && /not all checked when this was planned/.test((s41 && s41.lockCheck) || ''), S({ card: p41 && p41.card, result: j41.result, s41: s41 && s41.lockCheck }));

  // CX42 v29r (Codex review of 4.8.0): (a) a sealed job Jira is still running shows its locked items on the job page;
  // (b) a long receipt cut for the job page keeps the locked-items note; (c) with a 200-character label, the lock
  // warning and the locked note, the card still carries an example. CONTROLS: 'running-line-empty', 'cut-drops-locked'
  // and 'card-drops-example' must each FAIL CX42.
  e = await v7Env(modulePath, { n: 700, locked: 12, bulk: 'running' });
  const p42 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x42' }, e.ctx);
  if (p42 && p42.planId) await e.h.runPlan({ planId: p42.planId, whatWillHappen: p42.card }, e.ctx);
  const j42 = (((await e.h.listJobs()) || {}).jobs || []).find((j) => j.planId === short(p42)) || {};
  e = await v7Env(modulePath, { n: 250, locked: 5 });
  const q42 = await e.h.bulkAddLabel({ jql: 'project = FAC', label: 'L'.repeat(200), dryRun: 'true' }, e.ctx);
  let r42 = q42 && q42.planId ? await e.h.bulkAddLabel({ planId: q42.planId, dryRun: 'false' }, e.ctx) : {};
  for (let i = 0; i < 5 && r42 && r42.finished === false; i++) r42 = await e.h.bulkAddLabel({ planId: q42.planId, dryRun: 'false' }, e.ctx);
  const k42 = (((await e.h.listJobs()) || {}).jobs || []).find((j) => q42 && j.planId === String(q42.planId).split('.')[0]) || {};
  const c42 = { card: await e.h.cardTextForTests({ plan: `Add label "${'M'.repeat(200)}" to 12 work items that still need it`,
    lockCheck: 'Jira\'s edit locks were not all checked in time: any locked item will be refused and named, never forced.',
    lockedByJiraWorkflow: 'At least 1000 more items match, but Jira\'s workflow does not allow editing them in their current status, so they are left out: some Task in status Done.',
    preview: [`FAC-1: labels [] -> [${'M'.repeat(200)}]`] }) };
  check('CX42 a running job, a long receipt and a crowded card all keep the locked-items note (and the card an example)', /12 more left out \(locked by Jira's workflow\)/.test(j42.result || '') && (k42.result || '').length <= 400 && /5 more left out \(locked by Jira's workflow\)|5 matching items cannot be edited/.test(k42.result || '') && /For example:/.test((c42 && c42.card) || '') && /locked by Jira's workflow/.test((c42 && c42.card) || ''), S({ j42: j42.result, k42: k42.result, card: c42 && c42.card }));

  // CX43 v29s (live 5,955-item undo, 2026-12-13): when Jira rate-limits the undo (search 429), the reply says so and
  // asks the user to wait - never a silent "More remain. Say continue". CONTROLS: 'throttle-silent' and
  // 'throttle-next-silent' must each FAIL CX43.
  e = await v7Env(modulePath, { n: 3 });
  const p43 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x43' }, e.ctx);
  await go(e, p43);
  const u43 = await e.h.planUndoJob({ fromPlanId: p43.planId }, e.ctx);
  const real43 = e.jira.request;
  e.jira.request = async (p, o, m) => (p.startsWith('/rest/api/3/search/jql') ? { ok: false, status: 429, json: async () => ({}), text: async () => 'rate limited' } : real43(p, o, m));
  const r43 = u43 && u43.planId ? await e.h.runPlan({ planId: u43.planId, whatWillHappen: u43.card }, e.ctx) : {};
  e.jira.request = real43;
  check('CX43 a rate-limited undo says Jira asked to slow down - never a silent "more remain"', r43.finished === false && /rate limit/.test(r43.receipt || '') && /slow down/.test(r43.next || '') && !/^More remain/.test(r43.next || ''), S(r43));

  // CX46 v30 (2026-12-13: make it do what it says it can do): undo changes made by ANYONE. Sam (another user) adds
  // a label to FAC-1 and FAC-3; Pat adds one to FAC-2 and, AFTER Sam, to FAC-3. "Undo Sam's label changes" -> FAC-1 back to
  // its old set, FAC-2 untouched (Pat's), FAC-3 left alone and named (changed again after Sam); "Sam" alone resolves among
  // the people who changed these items; Sam's account id is never stored. CONTROLS: 'outside-ignores-person',
  // 'outside-overwrites-later', 'outside-stores-person' and 'label-set-ignored' must each FAIL CX46.
  e = await v7Env(modulePath, { n: 4 });
  const L46 = (k) => [...e.jira.issues.find((i) => i.key === k).labels].sort().join(',');
  for (const k of ['FAC-1', 'FAC-2', 'FAC-3']) { const it46 = e.jira.issues.find((i) => i.key === k); it46.labels = new Set(['base']); if (it46.indexed) it46.indexed = new Set(['base']); }
  const put46 = (k, add) => e.jira.request(`/rest/api/3/issue/${k}`, { method: 'PUT', body: JSON.stringify({ update: { labels: [{ add }] } }) }, 'user');
  e.jira.cfg.actor = 'user-2'; e.jira.cfg.actorName = 'Sam Other';
  await put46('FAC-1', 'bad46'); await put46('FAC-3', 'bad46');
  delete e.jira.cfg.actor; delete e.jira.cfg.actorName;
  await put46('FAC-2', 'pat46'); await put46('FAC-3', 'pat46');
  // v30e: the mock stamps history a few ms in the FUTURE (to keep order), so "up to now" could cut a just-made change out
  // of the window at random. AGE(env) moves every change made so far two minutes into the past instead (order kept) and
  // returns undefined, so the window ends at "now" exactly as for a real user. (v30d pinned until a minute AHEAD instead -
  // that let the undo's own writes fall inside the window and hid the CX50 control: Codex round 2 #8.)
  const AGE = (env, ms = 120000) => { for (const it of env.jira.issues) for (const h of it.history || []) h.created = Number(h.created) - ms; return undefined; };
  const p46 = await e.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e), person: 'Sam' }, e.ctx);
  const r46 = p46 && p46.planId ? await go(e, p46) : {};
  const stored46 = p46 && p46.planId ? String(globalThis.__kvsStore.get(`plan:${String(p46.planId).split('.')[0]}`) || '') : '';
  // v31k47 (4.43.0, 2026-12-19): labels are put back label by label. Pat's later change on FAC-3 touched a DIFFERENT label
  // (pat46), so Sam's bad46 comes off FAC-3 and Pat's pat46 stays. A later change to the SAME label still leaves the item
  // alone and named (CX81, CX78). CONTROL: 'outside-ignores-person' (FAC-2 loses pat46) and 'outside-stores-person' must FAIL CX46.
  check('CX46 undo of one person\'s changes (not a Heavy Lifter job): theirs put back label by label, others\' kept, no account id stored', !!(p46 && p46.planId) && /Sam Other's changes/.test(p46.plan || '') && L46('FAC-1') === 'base' && L46('FAC-2') === 'base,pat46' && L46('FAC-3') === 'base,pat46' && /Undone: 2 of 2 /.test(r46.receipt || '') && stored46.length > 0 && !stored46.includes('user-2') && !stored46.includes('Sam Other'), S({ p46: (p46 && (p46.plan || p46.ask || p46.nothingToDo)) || p46, r46: r46.receipt, l: [L46('FAC-1'), L46('FAC-2'), L46('FAC-3')], stored: stored46.slice(0, 200) }));

  // CX47 v30: two people called Sam changed these items -> "Sam" is asked about (both named), never guessed; with no
  // person, every change in the window is put back. CONTROL: 'first-sam-wins' must FAIL CX47.
  e = await v7Env(modulePath, { n: 3 });
  for (const k of ['FAC-1', 'FAC-2']) { const it47 = e.jira.issues.find((i) => i.key === k); it47.labels = new Set(); if (it47.indexed) it47.indexed = new Set(); }
  const put47 = (k, add) => e.jira.request(`/rest/api/3/issue/${k}`, { method: 'PUT', body: JSON.stringify({ update: { labels: [{ add }] } }) }, 'user');
  e.jira.cfg.actor = 'user-2'; e.jira.cfg.actorName = 'Sam Other'; await put47('FAC-1', 'a47');
  e.jira.cfg.actor = 'user-3'; e.jira.cfg.actorName = 'Sam Lee'; await put47('FAC-2', 'b47');
  delete e.jira.cfg.actor; delete e.jira.cfg.actorName;
  const a47 = await e.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e), person: 'Sam' }, e.ctx);
  const b47 = await e.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e) }, e.ctx);
  const rb47 = b47 && b47.planId ? await go(e, b47) : {};
  const L47 = (k) => [...e.jira.issues.find((i) => i.key === k).labels].join(',');
  // ---- v30d: Codex's 9 findings on v30 (research/codex-v30-review.md), each with a broken-copy control ----
  // Every undo-changes test ages the history it made (AGE above) right before planning.
  const tryCall = async (f) => { try { return await f(); } catch (err) { return { __threw: String((err && err.message) || err) }; } };
  const setLabels = (env, keys, set) => { for (const k of keys) { const it = env.jira.issues.find((i) => i.key === k); it.labels = new Set(set); if (it.indexed) it.indexed = new Set(set); } };
  const asSam = async (env, f, id = 'user-2', name = 'Sam Other') => { env.jira.cfg.actor = id; env.jira.cfg.actorName = name; try { await f(); } finally { delete env.jira.cfg.actor; delete env.jira.cfg.actorName; } };
  const addL = (env, k, add) => env.jira.request(`/rest/api/3/issue/${k}`, { method: 'PUT', body: JSON.stringify({ update: { labels: [{ add }] } }) }, 'user');
  const remL = (env, k, remove) => env.jira.request(`/rest/api/3/issue/${k}`, { method: 'PUT', body: JSON.stringify({ update: { labels: [{ remove }] } }) }, 'user');
  const labelsOf = (env, k) => [...env.jira.issues.find((i) => i.key === k).labels].sort().join(',');

  // CX48 (Codex #1): Pat adds a label to FAC-1 between the undo reading history and writing. The undo removes only Sam's
  // label, Pat's survives. CONTROL: 'labels-whole-set' must FAIL CX48.
  let e48 = await v7Env(modulePath, { n: 2 });
  setLabels(e48, ['FAC-1'], ['base']);
  await asSam(e48, () => addL(e48, 'FAC-1', 'bad48'));
  const p48 = await e48.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e48), person: 'Sam' }, e48.ctx);
  const real48 = e48.jira.request; let raced48 = false;
  e48.jira.request = async (p, o, m) => {
    if (!raced48 && o && o.method === 'PUT' && p === '/rest/api/3/issue/FAC-1' && /bad48/.test(String(o.body || ''))) { raced48 = true; e48.jira.cfg.actor = 'user-4'; e48.jira.cfg.actorName = 'Pat Racer'; await real48(p, { method: 'PUT', body: JSON.stringify({ update: { labels: [{ add: 'keep48' }] } }) }, 'user'); delete e48.jira.cfg.actor; delete e48.jira.cfg.actorName; }
    return real48(p, o, m);
  };
  const r48 = p48 && p48.planId ? await go(e48, p48) : {};
  e48.jira.request = real48;
  check('CX48 a label someone adds while the undo runs is kept (only the window\'s own label is removed)', raced48 && labelsOf(e48, 'FAC-1') === 'base,keep48' && r48.finished === true, S({ raced48, l: labelsOf(e48, 'FAC-1'), r48: r48.receipt, p48: p48 && (p48.plan || p48.ask || p48.nothingToDo) }));

  // CX49 (Codex #2): Sam moved FAC-1 Open -> Done. Since then the old status (ID "Open") was renamed "Ready" and a DIFFERENT
  // status is now called "Open". Undo goes back to the status with the old ID. CONTROL: 'status-by-name' must FAIL CX49.
  let e49 = await v7Env(modulePath, { n: 2 });
  e49.jira.cfg.workflow = { Open: [{ id: '61', name: 'Finish', to: { name: 'Done', id: 'done-id' }, fields: {} }], Done: [{ id: '71', name: 'To Open', to: { name: 'Open', id: 'other-id' }, fields: {} }, { id: '72', name: 'To Ready', to: { name: 'Ready', id: 'Open' }, fields: {} }], Ready: [] };
  const i49 = e49.jira.issues.find((i) => i.key === 'FAC-1'); i49.status = 'Open';
  await asSam(e49, () => e49.jira.request('/rest/api/3/issue/FAC-1/transitions', { method: 'POST', body: JSON.stringify({ transition: { id: '61' } }) }, 'user'));
  const p49 = await e49.h.planUndoChanges({ jql: 'key = FAC-1', field: 'status', since: '1h', until: AGE(e49) }, e49.ctx);
  const r49 = p49 && p49.planId ? await go(e49, p49) : {};
  check('CX49 status goes back by its ID (renamed "Ready"), not to another status that now has the old name', i49.statusId === 'Open' && i49.status === 'Ready' && r49.finished === true && r49.undone === 1, S({ st: [i49.status, i49.statusId], r49: r49.receipt, p49: p49 && (p49.plan || p49.ask || p49.nothingToDo) }));

  // CX50 (v31c, Codex rounds 2-4): Sam moved FAC-1 Open -> In Progress, and the workflow has NO direct step back to Open
  // (only a two-step route via Reopened). An undo of outside changes never takes a two-step route: FAC-1 is left as it is,
  // nothing is written, and the receipt names it. CONTROL: 'outside-two-step' must FAIL CX50.
  let e50 = await v7Env(modulePath, { n: 2 });
  e50.jira.cfg.workflow = WF;
  e50.jira.issues.push({ id: '20150', key: 'FAC-150', labels: new Set(), indexed: new Set(), type: 'Task', status: 'Reopened', priority: 'Critical', duedate: null, comments: [], gone: false });
  const i50 = e50.jira.issues.find((i) => i.key === 'FAC-1'); i50.status = 'Open';
  await asSam(e50, () => e50.jira.request('/rest/api/3/issue/FAC-1/transitions', { method: 'POST', body: JSON.stringify({ transition: { id: '11' } }) }, 'user'));
  const p50 = await e50.h.planUndoChanges({ jql: 'key = FAC-1', field: 'status', since: '1h', until: AGE(e50) }, e50.ctx);
  const posts50 = e50.jira.log.puts.length;
  const r50 = p50 && p50.planId ? await go(e50, p50) : {};
  check('CX50 an outside status undo with no direct step back leaves the item as it is (no two-step route), writes nothing, and names it', i50.status === 'In Progress' && e50.jira.log.puts.length === posts50 && r50.finished === true && /FAC-1/.test(r50.receipt || '') && (r50.refusedByJira || 0) === 1, S({ st: i50.status, puts: [posts50, e50.jira.log.puts.length], r50: r50.receipt, refused: r50.refusedByJira }));

  // CX51 (Codex #4, v31k): Sam added then removed a label on FAC-1 inside the window (already back: counted, nothing
  // written to it) and added one on FAC-2 (put back). After the undo, Pat edits FAC-1 and edits it back: the changes page
  // must NOT credit the undo with Pat's edit. CONTROLS: 'already-after-since', 'row-without-wrote' must FAIL CX51.
  let e51 = await v7Env(modulePath, { n: 3 });
  setLabels(e51, ['FAC-1', 'FAC-2'], ['base']);
  await asSam(e51, async () => { await addL(e51, 'FAC-1', 'bad51'); await remL(e51, 'FAC-1', 'bad51'); await addL(e51, 'FAC-2', 'bad51'); });
  const p51 = await e51.h.planUndoChanges({ jql: 'key in (FAC-1, FAC-2)', field: 'labels', since: '1h', until: AGE(e51) }, e51.ctx);
  const puts51 = e51.jira.log.puts.length;
  const r51 = p51 && p51.planId ? await go(e51, p51) : {};
  const fac1Writes51 = e51.jira.log.puts.slice(puts51).filter((k) => k === 'FAC-1').length;
  await asSam(e51, async () => { await addL(e51, 'FAC-1', 'manual51'); await remL(e51, 'FAC-1', 'manual51'); }, 'user-4', 'Pat Hand');
  const t51 = p51 && p51.planId ? await e51.h.jobChanges({ job: String(p51.planId).split('.')[0] }) : {};
  const row51 = ((t51 && t51.rows) || []).find((x) => x.key === 'FAC-1') || {};
  check('CX51 changed and changed back inside the window = already back: counted, nothing written to it; the changes page never credits the undo with a later hand edit', /1 is already back \(someone put it back since\): FAC-1/.test((p51 && p51.plan) || '') && fac1Writes51 === 0 && labelsOf(e51, 'FAC-1') === 'base' && labelsOf(e51, 'FAC-2') === 'base' && r51.finished === true && /wrote nothing/.test(String(row51.note || '')) && row51.before === undefined, S({ p51: p51 && (p51.plan || p51.ask || p51.nothingToDo), fac1Writes51, r51: r51.receipt, row51 }));

  // CX52 (Codex #5): the changes page of an outside undo shows the UNDO's own change (bad52 removed), never Sam's edit made
  // seconds before the undo ran. CONTROL: 'outside-row-generic' must FAIL CX52.
  // v30e (Codex round 2 #4): on FAC-2 Pat first added keep52, THEN Sam added bad52; "undo Sam's" removes only bad52, and
  // its row shows exactly that write (before has bad52 and keep52, after keeps keep52).
  let e52 = await v7Env(modulePath, { n: 3 });
  setLabels(e52, ['FAC-1', 'FAC-2'], ['base']);
  await asSam(e52, () => addL(e52, 'FAC-2', 'keep52'), 'user-4', 'Pat Hand');
  await asSam(e52, async () => { await addL(e52, 'FAC-1', 'bad52'); await addL(e52, 'FAC-2', 'bad52'); });
  const p52 = await e52.h.planUndoChanges({ jql: 'key in (FAC-1, FAC-2)', field: 'labels', since: '1h', until: AGE(e52, 2000), person: 'Sam' }, e52.ctx); // only 2 s back: Sam's edit is SECONDS before the undo runs
  const r52 = p52 && p52.planId ? await go(e52, p52) : {};
  const t52 = p52 && p52.planId ? await e52.h.jobChanges({ job: String(p52.planId).split('.')[0] }) : {};
  const row52 = ((t52 && t52.rows) || []).find((x) => x.key === 'FAC-1') || {};
  const row52b = ((t52 && t52.rows) || []).find((x) => x.key === 'FAC-2') || {};
  check('CX52 changes page of an outside undo: each row is the undo\'s own write (FAC-1 bad52 removed; FAC-2 bad52 removed, Pat\'s keep52 kept)', r52.finished === true && /bad52/.test(String(row52.before || '')) && String(row52.after || '') === 'base' && row52.changedLater === false && /bad52/.test(String(row52b.before || '')) && String(row52b.after || '') === 'base keep52' && labelsOf(e52, 'FAC-2') === 'base,keep52', S({ row52, row52b, r52: r52.receipt }));

  // CX53 (Codex #6): Jira returns the search one item per page: every page is followed, both items are put back.
  // CONTROL: 'one-search-page' must FAIL CX53.
  let e53 = await v7Env(modulePath, { n: 2 });
  setLabels(e53, ['FAC-1', 'FAC-2'], ['base']);
  await asSam(e53, async () => { await addL(e53, 'FAC-1', 'bad53'); await addL(e53, 'FAC-2', 'bad53'); });
  const real53 = e53.jira.request;
  e53.jira.request = async (p, o, m) => { if (p.startsWith('/rest/api/3/search/jql') && o && o.body) { const b = JSON.parse(o.body); if ((b.fields || []).length === 1 && b.fields[0] === 'id') b.maxResults = 1; return real53(p, { ...o, body: JSON.stringify(b) }, m); } return real53(p, o, m); };
  const p53 = await e53.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e53) }, e53.ctx);
  e53.jira.request = real53;
  const r53 = p53 && p53.planId ? await go(e53, p53) : {};
  // v30e (Codex round 2 #7): a search cursor that never moves (empty pages that keep pointing onward) stops with "ask again",
  // never a loop. The fake stops pointing onward after 50 pages so a broken copy ends too. CONTROL: 'paging-no-guard'.
  let calls53 = 0;
  e53.jira.request = async (p, o, m) => { if (p.startsWith('/rest/api/3/search/jql') && o && o.body && JSON.parse(o.body).fields?.[0] === 'id') { calls53++; return { ok: true, status: 200, json: async () => ({ issues: [], ...(calls53 < 50 ? { nextPageToken: 'same' } : {}) }), text: async () => '' }; } return real53(p, o, m); };
  const q53 = await tryCall(() => e53.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e53) }, e53.ctx));
  e53.jira.request = real53;
  check('CX53 every search page is followed: both changed items are put back; a stuck search cursor stops with "ask again"', labelsOf(e53, 'FAC-1') === 'base' && labelsOf(e53, 'FAC-2') === 'base' && r53.finished === true && !!(q53 && q53.retryLater) && calls53 <= 3, S({ l: [labelsOf(e53, 'FAC-1'), labelsOf(e53, 'FAC-2')], p53: p53 && (p53.plan || p53.ask || p53.nothingToDo), r53: r53.receipt, q53, calls53 }));

  // CX54 (Codex #7, round 2 #3): two different people are both called "Sam Lee". "Sam Lee" -> asked, each shown with a tag
  // made from their account ("Sam Lee [3f9a]") and an example item. A THIRD "Sam Lee" then edits FAC-3 before the answer;
  // the tag still picks the same person: only FAC-2 is put back. CONTROL: 'no-name-tags' must FAIL CX54.
  const { createHash: hash54 } = await import('node:crypto');
  const tag54 = (acc) => hash54('sha256').update(`hl-person:${acc}`).digest('hex').slice(0, 4);
  let e54 = await v7Env(modulePath, { n: 4 });
  setLabels(e54, ['FAC-1', 'FAC-2', 'FAC-3'], ['base']);
  await asSam(e54, () => addL(e54, 'FAC-1', 'bad54'), 'user-2', 'Sam Lee');
  await asSam(e54, () => addL(e54, 'FAC-2', 'bad54'), 'user-3', 'Sam Lee');
  const a54 = await e54.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e54), person: 'Sam Lee' }, e54.ctx);
  await asSam(e54, () => addL(e54, 'FAC-3', 'bad54'), 'user-0', 'Sam Lee');
  const b54 = await e54.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e54), person: `Sam Lee [${tag54('user-3')}]` }, e54.ctx);
  const r54 = b54 && b54.planId ? await go(e54, b54) : {};
  const ask54 = (a54 && a54.ask) || '';
  check('CX54 same display name: asked with account tags + example items; the tag still picks the same person after a third "Sam Lee" appears', !(a54 && a54.planId) && ask54.includes(`Sam Lee [${tag54('user-2')}]`) && ask54.includes(`Sam Lee [${tag54('user-3')}]`) && /FAC-2/.test(ask54) && !!(b54 && b54.planId) && labelsOf(e54, 'FAC-1') === 'bad54,base' && labelsOf(e54, 'FAC-2') === 'base' && labelsOf(e54, 'FAC-3') === 'bad54,base' && r54.finished === true, S({ ask54, b54: b54 && (b54.plan || b54.ask || b54.nothingToDo), l: ['FAC-1', 'FAC-2', 'FAC-3'].map((k) => labelsOf(e54, k)) }));

  // CX59 (Codex round 2 #1): Sam set FAC-1's priority to Low. The undo's first write never reaches Jira, and in that moment
  // the person running the undo sets FAC-1 to High BY HAND. The retry must leave their own edit alone and name it.
  // CONTROL: 'own-step-any-step' must FAIL CX59.
  let e59 = await v7Env(modulePath, { n: 2 });
  await asSam(e59, () => e59.jira.request('/rest/api/3/issue/FAC-1', { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '4' } } }) }, 'user'));
  const p59 = await e59.h.planUndoChanges({ jql: 'key = FAC-1', field: 'priority', since: '1h', until: AGE(e59) }, e59.ctx);
  const real59 = e59.jira.request; let failed59 = false;
  e59.jira.request = async (p, o, m) => {
    if (!failed59 && o && o.method === 'PUT' && p === '/rest/api/3/issue/FAC-1' && /priority/.test(String(o.body || ''))) { failed59 = true; await real59(p, { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '2' } } }) }, 'user'); throw new Error('socket hang up (ECONNRESET)'); }
    return real59(p, o, m);
  };
  const r59 = p59 && p59.planId ? await go(e59, p59) : {};
  e59.jira.request = real59;
  const prio59 = e59.jira.issues.find((i) => i.key === 'FAC-1').priority;
  check('CX59 a hand edit by the person running the undo, made while it retries, is left alone and named - never taken for the undo\'s own step', failed59 && prio59 === 'High' && /FAC-1/.test(r59.receipt || '') && /again after those changes/.test(r59.receipt || ''), S({ failed59, prio59, r59: r59.receipt }));


  // CX55 (Codex #8): Jira names no author on the change (no account id). With no person asked for it is still a change:
  // planned and put back, and the card says "someone Jira does not name". CONTROL: 'unnamed-is-nobody' must FAIL CX55.
  let e55 = await v7Env(modulePath, { n: 2 });
  setLabels(e55, ['FAC-1'], ['base']);
  await asSam(e55, () => addL(e55, 'FAC-1', 'bad55'));
  { const h55 = e55.jira.issues.find((i) => i.key === 'FAC-1').history; h55[h55.length - 1].author = { displayName: 'Anonymous' }; }
  const p55 = await e55.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e55) }, e55.ctx);
  const r55 = p55 && p55.planId ? await go(e55, p55) : {};
  check('CX55 a change with no named author still counts (planned, put back, said plainly)', !!(p55 && p55.planId) && /someone Jira does not name/.test(p55.plan || '') && labelsOf(e55, 'FAC-1') === 'base' && r55.finished === true, S({ p55: p55 && (p55.plan || p55.ask || p55.nothingToDo), r55: r55.receipt }));

  // CX56 (Codex #9): Feb 30 and an absurd "9999999999999d" are asked about - never turned into March 2, never a crash after
  // a write; nothing is stored. CONTROLS: 'feb30-accepted' and 'huge-span' must each FAIL CX56.
  let e56 = await v7Env(modulePath, { n: 2 });
  setLabels(e56, ['FAC-1'], ['base']);
  await asSam(e56, () => addL(e56, 'FAC-1', 'bad56'));
  const kv56 = globalThis.__kvsStore.size;
  const a56 = await tryCall(() => e56.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '2026-02-30T00:00:00Z' }, e56.ctx));
  const b56 = await tryCall(() => e56.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '9999999999999d' }, e56.ctx));
  check('CX56 impossible dates and absurd spans are asked about, nothing stored, no crash', !!(a56 && a56.ask) && !!(b56 && b56.ask) && !a56.__threw && !b56.__threw && globalThis.__kvsStore.size === kv56, S({ a56, b56, kv: [kv56, globalThis.__kvsStore.size] }));

  // ---- v31 what-changed: find the burst (read-only), then put it back with the exact undo-changes inputs it gives ----
  const prioOf = (env, k) => env.jira.issues.find((i) => i.key === k).priority;
  const setPrio = (env, k, id) => env.jira.request(`/rest/api/3/issue/${k}`, { method: 'PUT', body: JSON.stringify({ fields: { priority: { id } } }) }, 'user');
  // CX57: Sam sets FAC-1 then FAC-2 to Low; an automation account adds a label to FAC-3. what-changed names both groups
  // (the automation marked as an app), writes nothing, stores nothing, and its undo inputs for Sam put back exactly
  // FAC-1 and FAC-2. CONTROLS: 'wc-no-undo-hint', 'wc-hint-window-tight', 'wc-app-unmarked' must each FAIL CX57.
  let e57 = await v7Env(modulePath, { n: 4 });
  const before57 = ['FAC-1', 'FAC-2'].map((k) => prioOf(e57, k));
  await asSam(e57, async () => { await setPrio(e57, 'FAC-1', '4'); await setPrio(e57, 'FAC-2', '4'); });
  e57.jira.cfg.actorType = 'app'; await asSam(e57, () => addL(e57, 'FAC-3', 'auto57'), 'app-auto', 'Automation for Jira'); delete e57.jira.cfg.actorType;
  const puts57 = e57.jira.log.puts.length, kv57 = globalThis.__kvsStore.size;
  const w57 = await tryCall(() => e57.h.whatChanged({ jql: 'project = FAC', since: '1h', until: AGE(e57) }, e57.ctx));
  const g57 = ((w57 && w57.groups) || []).join(' | ');
  const readOnly57 = e57.jira.log.puts.length === puts57 && globalThis.__kvsStore.size === kv57;
  const h57 = ((w57 && w57.undo) || []).find((u) => u.person === 'Sam Other' && u.field === 'priority');
  const p57 = h57 ? await e57.h.planUndoChanges(h57, e57.ctx) : null;
  const r57 = p57 && p57.planId ? await go(e57, p57) : {};
  check('CX57 what-changed names who changed what (automation marked), writes and stores nothing; its undo inputs put back exactly those changes', readOnly57 && /Sam Other changed the priority on 2 work item/.test(g57) && /Automation for Jira \(an app or automation account, not a person\) changed the labels on 1 work item/.test(g57) && !!h57 && !!(p57 && p57.planId) && prioOf(e57, 'FAC-1') === before57[0] && prioOf(e57, 'FAC-2') === before57[1] && r57.finished === true, S({ g57, readOnly57, h57, p57: p57 && (p57.plan || p57.ask || p57.nothingToDo), prio: ['FAC-1', 'FAC-2'].map((k) => prioOf(e57, k)), before57 }));

  // CX58: two different "Sam Lee" accounts changed priority. what-changed names each with its account tag ("Sam Lee [3f9a]"),
  // the same tag undo-changes accepts, so each group's inputs plan without a question and touch only that person's item.
  // CONTROL: 'wc-label-plain' must FAIL CX58.
  let e58 = await v7Env(modulePath, { n: 3 });
  const before58 = prioOf(e58, 'FAC-2');
  await asSam(e58, () => setPrio(e58, 'FAC-1', '4'), 'user-2', 'Sam Lee');
  await asSam(e58, () => setPrio(e58, 'FAC-2', '4'), 'user-3', 'Sam Lee');
  const w58 = await tryCall(() => e58.h.whatChanged({ jql: 'project = FAC', field: 'priority', since: '1h', until: AGE(e58) }, e58.ctx));
  const { createHash: hash58 } = await import('node:crypto');
  const tag58 = hash58('sha256').update('hl-person:user-3').digest('hex').slice(0, 4);
  const h58 = ((w58 && w58.undo) || []).find((u) => u.person === `Sam Lee [${tag58}]`);
  const p58 = h58 ? await e58.h.planUndoChanges(h58, e58.ctx) : null;
  const r58 = p58 && p58.planId ? await go(e58, p58) : {};
  check('CX58 same display name: what-changed gives tagged "Sam Lee [tag]" inputs that plan directly and touch only that person\'s item', !!h58 && !!(p58 && p58.planId) && prioOf(e58, 'FAC-2') === before58 && prioOf(e58, 'FAC-1') === 'Low' && r58.finished === true, S({ undo: w58 && w58.undo, p58: p58 && (p58.plan || p58.ask || p58.nothingToDo), prio: [prioOf(e58, 'FAC-1'), prioOf(e58, 'FAC-2')] }));

  // ---- v31b: Codex round 3 (research/codex-v31-review.md) ----
  const { createHash: hashB } = await import('node:crypto');
  const tagB = (acc, n = 4) => hashB('sha256').update(`hl-person:${acc}`).digest('hex').slice(0, n);
  const lastHist = (env, k) => { const h = env.jira.issues.find((i) => i.key === k).history; return h[h.length - 1]; };

  // CX61 (round 3 #2): Sam set FAC-1 to Low half a second BEFORE the looked-at window and FAC-2 inside it. what-changed
  // shows one item; its undo inputs put back exactly that item - never the one just outside. CONTROL: 'wc-hint-padded'.
  let e61 = await v7Env(modulePath, { n: 3 });
  await asSam(e61, async () => { await setPrio(e61, 'FAC-1', '4'); await setPrio(e61, 'FAC-2', '4'); });
  const T61 = Date.now() - 600000;
  lastHist(e61, 'FAC-1').created = T61 - 500; lastHist(e61, 'FAC-2').created = T61 + 100;
  const w61 = await tryCall(() => e61.h.whatChanged({ jql: 'project = FAC', field: 'priority', since: new Date(T61).toISOString() }, e61.ctx));
  const h61 = ((w61 && w61.undo) || [])[0];
  const p61 = h61 ? await e61.h.planUndoChanges(h61, e61.ctx) : null;
  const r61 = p61 && p61.planId ? await go(e61, p61) : {};
  let e61b = await v7Env(modulePath, { n: 3 });
  await asSam(e61b, async () => { await setPrio(e61b, 'FAC-1', '4'); await setPrio(e61b, 'FAC-2', '4'); });
  const T61b = Date.now() - 600000;
  lastHist(e61b, 'FAC-1').created = T61b; lastHist(e61b, 'FAC-2').created = T61b + 1;
  const w61b = await tryCall(() => e61b.h.whatChanged({ jql: 'project = FAC', field: 'priority', since: new Date(T61b - 1000).toISOString(), until: new Date(T61b).toISOString() }, e61b.ctx));
  const h61b = ((w61b && w61b.undo) || [])[0];
  const p61b = h61b ? await e61b.h.planUndoChanges(h61b, e61b.ctx) : null;
  const r61b = p61b && p61b.planId ? await go(e61b, p61b) : {};
  const ok61b = !!(p61b && p61b.planId) && prioOf(e61b, 'FAC-1') === 'Critical' && prioOf(e61b, 'FAC-2') === 'Low' && r61b.finished === true;
  check('CX61 what-changed undo inputs cover exactly the shown group (an edit half a second, or 1 ms, outside the window is not swept in)', ok61b && /on 1 work item/.test(((w61 && w61.groups) || []).join(' ')) && !!(p61 && p61.planId) && prioOf(e61, 'FAC-2') === 'Critical' && prioOf(e61, 'FAC-1') === 'Low' && r61.finished === true, S({ g: w61 && w61.groups, h61, prio: [prioOf(e61, 'FAC-1'), prioOf(e61, 'FAC-2')], h61b, p61b: p61b && (p61b.plan || p61b.ask), prio61b: [prioOf(e61b, 'FAC-1'), prioOf(e61b, 'FAC-2')] }));

  // CX63 (rounds 3-6): another call holds FAC-1's item lock in the NEXT one-minute slot (its lock can still be held
  // then). This undo claims both slots, cannot get that one, so it leaves FAC-1 alone (unfinished, never overwritten)
  // and lets go of what it took. When that slot is free, it finishes, and no lock key is left behind.
  // CONTROLS: 'no-item-lock' and 'lock-one-slot' must each FAIL CX63.
  let e63 = await v7Env(modulePath, { n: 2 });
  setLabels(e63, ['FAC-1'], ['base']);
  await asSam(e63, () => addL(e63, 'FAC-1', 'bad63'));
  const p63 = await e63.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e63) }, e63.ctx);
  const id63 = e63.jira.issues.find((i) => i.key === 'FAC-1').id;
  const k63 = `lock:item:${id63}:${Math.floor(Date.now() / 60000) + 1}`;
  globalThis.__kvsStore.set(k63, JSON.stringify('other-call'));
  const r63a = p63 && p63.planId ? await go(e63, p63) : {};
  const held63 = labelsOf(e63, 'FAC-1');
  const kept63 = [...globalThis.__kvsStore.keys()].filter((k) => k.startsWith('lock:item:')).length;
  globalThis.__kvsStore.delete(k63);
  const r63 = p63 && p63.planId ? await e63.h.continuePlan({ planId: p63.planId }, e63.ctx) : {};
  check('CX63 an item another call may still hold is left alone (not finished, not overwritten, its own slot keys let go), then put back with no lock left', r63a.finished === false && held63 === 'bad63,base' && kept63 === 1 && labelsOf(e63, 'FAC-1') === 'base' && r63.finished === true && ![...globalThis.__kvsStore.keys()].some((k) => k.startsWith('lock:item:')), S({ r63a: r63a.receipt || r63a, held63, kept63, r63: r63.receipt, l: labelsOf(e63, 'FAC-1') }));

  // CX64 (round 3 #1, #8): two people named "Sam Lee" and a third whose REAL name is "Sam Lee [<Sam #1's short tag>]".
  // The two Sams get longer tags (no collision with the real name); asking for the third by real name picks the third.
  // CONTROL: 'tag-before-real-name' must FAIL CX64.
  let e64 = await v7Env(modulePath, { n: 4 });
  setLabels(e64, ['FAC-1', 'FAC-2', 'FAC-3'], ['base']);
  const odd64 = `Sam Lee [${tagB('user-2')}]`;
  await asSam(e64, () => addL(e64, 'FAC-1', 'bad64'), 'user-2', 'Sam Lee');
  await asSam(e64, () => addL(e64, 'FAC-2', 'bad64'), 'user-3', 'Sam Lee');
  await asSam(e64, () => addL(e64, 'FAC-3', 'bad64'), 'user-5', odd64);
  const a64 = await e64.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e64), person: 'Sam Lee' }, e64.ctx);
  const b64 = await e64.h.planUndoChanges({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e64), person: odd64 }, e64.ctx);
  const r64 = b64 && b64.planId ? await go(e64, b64) : {};
  e64.jira.issues.push({ id: '20164', key: 'FAC-164', labels: new Set(), indexed: new Set(), type: 'Task', status: 'Open', priority: 'Critical', duedate: null, comments: [], gone: false }); // FAC-4 is the mock's refuse-everything item
  await asSam(e64, () => addL(e64, 'FAC-164', 'bad64'), 'user-6', 'Constructor');
  const w64 = await tryCall(() => e64.h.whatChanged({ jql: 'project = FAC', field: 'labels', since: '1h', until: AGE(e64) }, e64.ctx));
  check('CX64 a real name wins over a tag; same-name tags grow so they never equal a real name', String((a64 && a64.ask) || '').includes(`Sam Lee [${tagB('user-2', 8)}]`) && !!(b64 && b64.planId) && labelsOf(e64, 'FAC-3') === 'base' && labelsOf(e64, 'FAC-1') === 'bad64,base' && labelsOf(e64, 'FAC-2') === 'bad64,base' && r64.finished === true && !(w64 && w64.__threw) && /Constructor changed the labels/.test(((w64 && w64.groups) || []).join(' ')), S({ w64: w64 && (w64.__threw || w64.groups),  a64: a64 && (a64.ask || a64.plan), b64: b64 && (b64.plan || b64.ask || b64.nothingToDo), l: ['FAC-1', 'FAC-2', 'FAC-3'].map((k) => labelsOf(e64, k)) }));

  // CX65 (round 3 #5, v31c): the undo moved FAC-1 straight back Done -> Open; then Pat moved it Open -> In Progress. The
  // changes page row states facts: before = Done (when the undo started), after = In Progress (now), and that it changed
  // more than once since - it never claims Pat's move as the undo's. CONTROL: 'row-hides-others' must FAIL CX65.
  let e65 = await v7Env(modulePath, { n: 2 });
  e65.jira.cfg.workflow = { Open: [{ id: '61', name: 'Finish', to: { name: 'Done' }, fields: {} }, { id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} }], Done: [{ id: '71', name: 'Reopen', to: { name: 'Open' }, fields: {} }], 'In Progress': [] };
  const i65 = e65.jira.issues.find((i) => i.key === 'FAC-1'); i65.status = 'Open';
  await asSam(e65, () => e65.jira.request('/rest/api/3/issue/FAC-1/transitions', { method: 'POST', body: JSON.stringify({ transition: { id: '61' } }) }, 'user'));
  const p65 = await e65.h.planUndoChanges({ jql: 'key = FAC-1', field: 'status', since: '1h', until: AGE(e65) }, e65.ctx);
  const r65 = p65 && p65.planId ? await go(e65, p65) : {};
  await asSam(e65, () => e65.jira.request('/rest/api/3/issue/FAC-1/transitions', { method: 'POST', body: JSON.stringify({ transition: { id: '11' } }) }, 'user'), 'user-4', 'Pat Hand');
  const t65 = p65 && p65.planId ? await e65.h.jobChanges({ job: String(p65.planId).split('.')[0] }) : {};
  const row65 = ((t65 && t65.rows) || []).find((x) => x.key === 'FAC-1') || {};
  check('CX65 the changes page states facts: how it was when the undo started, how it is now, and that it changed again since', r65.finished === true && String(row65.before || '') === 'Done' && String(row65.after || '') === 'In Progress' && row65.changedLater === true && /Changed 2 times/.test(String(row65.note || '')), S({ row65, r65: r65.receipt }));

  // CX66 (round 3 #6): the undo's write lands but the read-back right after fails on the network. The retry sees it back;
  // the changes page still shows the undo's own write (never "wrote nothing"). CONTROL: 'wrote-after-confirm' must FAIL CX66.
  let e66 = await v7Env(modulePath, { n: 2 });
  setLabels(e66, ['FAC-1'], ['base']);
  await asSam(e66, () => addL(e66, 'FAC-1', 'bad66'));
  const p66 = await e66.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e66) }, e66.ctx);
  const real66 = e66.jira.request; let failed66 = false;
  e66.jira.request = async (p, o, m) => { if (!failed66 && (!o || !o.method || o.method === 'GET') && /^\/rest\/api\/3\/issue\/FAC-1\?fields=labels/.test(p)) { failed66 = true; throw new Error('socket hang up (ECONNRESET)'); } return real66(p, o, m); };
  const r66 = p66 && p66.planId ? await go(e66, p66) : {};
  e66.jira.request = real66;
  const t66 = p66 && p66.planId ? await e66.h.jobChanges({ job: String(p66.planId).split('.')[0] }) : {};
  const row66 = ((t66 && t66.rows) || []).find((x) => x.key === 'FAC-1') || {};
  check('CX66 a write whose read-back failed is still recorded as written: the changes page shows it', failed66 && r66.finished === true && labelsOf(e66, 'FAC-1') === 'base' && /bad66/.test(String(row66.before || '')) && String(row66.after || '') === 'base' && !/not confirmed/.test(String(row66.note || '')), S({ failed66, row66, r66: r66.receipt }));

  // ---- v31d: Codex round 5 (research/codex-v31c-review.md) ----
  // CX67 (round 5 #3): Sam changed FAC-1's priority three times IN THE SAME MILLISECOND (Critical -> High -> Low -> Medium),
  // and Jira hands the history back oldest first. The undo still puts back Critical. CONTROL: 'tie-by-time-only'.
  let e67 = await v7Env(modulePath, { n: 2 });
  await asSam(e67, async () => { await setPrio(e67, 'FAC-1', '2'); await setPrio(e67, 'FAC-1', '4'); await setPrio(e67, 'FAC-1', '3'); });
  { const T67 = Date.now() - 300000; for (const h of e67.jira.issues.find((i) => i.key === 'FAC-1').history) h.created = T67; }
  const real67 = e67.jira.request;
  e67.jira.request = async (p, o, m) => {
    const r = await real67(p, o, m);
    if (!p.startsWith('/rest/api/3/changelog/bulkfetch')) return r;
    const body = await r.json();
    for (const l of body.issueChangeLogs || []) l.changeHistories = [...(l.changeHistories || [])].sort((a, b) => Number(a.id) - Number(b.id)); // oldest first, like Jira
    return { ok: r.ok, status: r.status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const p67 = await e67.h.planUndoChanges({ jql: 'key = FAC-1', field: 'priority', since: '1h' }, e67.ctx);
  const r67 = p67 && p67.planId ? await go(e67, p67) : {};
  e67.jira.request = real67;
  check('CX67 same-millisecond changes are read in Jira\'s order: the undo puts back the value before the FIRST of them', prioOf(e67, 'FAC-1') === 'Critical' && r67.finished === true, S({ prio: prioOf(e67, 'FAC-1'), p67: p67 && (p67.plan || p67.ask || p67.nothingToDo), r67: r67.receipt }));

  // CX68 (round 5 #2): Jira's history names the earlier status without its ID. An outside undo never guesses by name and
  // never takes a two-step route: nothing is written and the item is named. CONTROL: 'status-no-id-guess' must FAIL CX68.
  let e68 = await v7Env(modulePath, { n: 2 });
  e68.jira.cfg.workflow = WF;
  e68.jira.issues.push({ id: '20150', key: 'FAC-150', labels: new Set(), indexed: new Set(), type: 'Task', status: 'Reopened', priority: 'Critical', duedate: null, comments: [], gone: false });
  const i68 = e68.jira.issues.find((i) => i.key === 'FAC-1'); i68.status = 'Open';
  await asSam(e68, () => e68.jira.request('/rest/api/3/issue/FAC-1/transitions', { method: 'POST', body: JSON.stringify({ transition: { id: '11' } }) }, 'user'));
  lastHist(e68, 'FAC-1').items[0].from = null;
  const p68 = await e68.h.planUndoChanges({ jql: 'key = FAC-1', field: 'status', since: '1h', until: AGE(e68) }, e68.ctx);
  const puts68 = e68.jira.log.puts.length;
  const r68 = p68 && p68.planId ? await go(e68, p68) : {};
  const st68 = i68.status, putsAfter68 = e68.jira.log.puts.length;
  await asSam(e68, () => e68.jira.request('/rest/api/3/issue/FAC-1/transitions', { method: 'POST', body: JSON.stringify({ transition: { id: '31' } }) }, 'user'), 'user-4', 'Pat Hand');
  const t68 = p68 && p68.planId ? await e68.h.jobChanges({ job: String(p68.planId).split('.')[0] }) : {};
  const row68 = ((t68 && t68.rows) || []).find((x) => x.key === 'FAC-1') || {};
  check('CX68 an outside status undo with no earlier status ID writes nothing and names the item; the changes page says it wrote nothing (never "not confirmed")', st68 === 'In Progress' && putsAfter68 === puts68 && r68.finished === true && /FAC-1/.test(r68.receipt || '') && /does not guess a status by name/.test(r68.receipt || '') && !/Jira refused/.test(r68.receipt || '') && /wrote nothing/.test(String(row68.note || '')), S({ row68, st: i68.status, puts: [puts68, e68.jira.log.puts.length], r68: r68.receipt }));

  // CX69 (round 5 #6/#7): Jira TAKES the undo's label write but answers 502. The retry finds it back and finishes; the
  // changes page does not say "wrote nothing" - it says the write was not confirmed and does not claim whose change it was.
  // CONTROL: 'no-premark' must FAIL CX69.
  let e69 = await v7Env(modulePath, { n: 2 });
  setLabels(e69, ['FAC-1'], ['base']);
  await asSam(e69, () => addL(e69, 'FAC-1', 'bad69'));
  const p69 = await e69.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e69) }, e69.ctx);
  const real69 = e69.jira.request; let gw69 = false;
  e69.jira.request = async (p, o, m) => { if (!gw69 && o && o.method === 'PUT' && p === '/rest/api/3/issue/FAC-1' && /bad69/.test(String(o.body || ''))) { gw69 = true; await real69(p, o, m); return { ok: false, status: 502, json: async () => ({}), text: async () => 'bad gateway' }; } return real69(p, o, m); };
  const r69 = p69 && p69.planId ? await go(e69, p69) : {};
  e69.jira.request = real69;
  const t69 = p69 && p69.planId ? await e69.h.jobChanges({ job: String(p69.planId).split('.')[0] }) : {};
  const row69 = ((t69 && t69.rows) || []).find((x) => x.key === 'FAC-1') || {};
  check('CX69 a write Jira took but answered 5xx is never reported as "wrote nothing" nor credited without proof', gw69 && r69.finished === true && labelsOf(e69, 'FAC-1') === 'base' && /not confirmed/.test(String(row69.note || '')) && !/wrote nothing/.test(String(row69.note || '')), S({ gw69, row69, r69: r69.receipt }));

  // CX70 (round 6 #5): the undo removes bad70 from FAC-1, then - before its read-back - Pat puts bad70 back and adds
  // manual70. The read-back fails; the retry rightly leaves FAC-1 alone. The changes page still shows the undo's write
  // facts (it wrote), never just "the undo left it alone". CONTROL: 'leftalone-first' must FAIL CX70.
  let e70 = await v7Env(modulePath, { n: 2 });
  setLabels(e70, ['FAC-1'], ['base']);
  await asSam(e70, () => addL(e70, 'FAC-1', 'bad70'));
  const p70 = await e70.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e70) }, e70.ctx);
  const real70 = e70.jira.request; let hit70 = false;
  e70.jira.request = async (p, o, m) => {
    if (!hit70 && (!o || !o.method || o.method === 'GET') && /^\/rest\/api\/3\/issue\/FAC-1\?fields=labels/.test(p)) {
      hit70 = true;
      await asSam(e70, async () => { await real70('/rest/api/3/issue/FAC-1', { method: 'PUT', body: JSON.stringify({ update: { labels: [{ add: 'bad70' }, { add: 'manual70' }] } }) }, 'user'); }, 'user-4', 'Pat Hand');
      throw new Error('socket hang up (ECONNRESET)');
    }
    return real70(p, o, m);
  };
  const r70 = p70 && p70.planId ? await go(e70, p70) : {};
  e70.jira.request = real70;
  const t70 = p70 && p70.planId ? await e70.h.jobChanges({ job: String(p70.planId).split('.')[0] }) : {};
  const row70 = ((t70 && t70.rows) || []).find((x) => x.key === 'FAC-1') || {};
  check('CX70 an item the undo wrote but later left alone (changed again) still shows the undo\'s write facts on the changes page', hit70 && /FAC-1/.test(r70.receipt || '') && row70.before !== undefined && row70.changedLater === true && !/left it alone/.test(String(row70.note || '')), S({ hit70, row70, r70: r70.receipt }));

  // CX71 (round 7 #3): Jira TAKES the undo's write but answers 502; its history lags, so the retry tries again and Jira
  // refuses that (403). The changes page still lists FAC-1 (the undo may have written it) - it is never hidden as
  // "refused, the job did not change it". CONTROL: 'refused-hides-written' must FAIL CX71.
  let e71 = await v7Env(modulePath, { n: 2 });
  setLabels(e71, ['FAC-1'], ['base']);
  await asSam(e71, () => addL(e71, 'FAC-1', 'bad71'));
  const p71 = await e71.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e71) }, e71.ctx);
  const real71 = e71.jira.request; let puts71 = 0, lag71 = true; const t71 = Date.now();
  e71.jira.request = async (p, o, m) => {
    if (o && o.method === 'PUT' && p === '/rest/api/3/issue/FAC-1' && /bad71/.test(String(o.body || ''))) {
      puts71++;
      if (puts71 === 1) { await real71(p, o, m); return { ok: false, status: 502, json: async () => ({}), text: async () => 'bad gateway' }; }
      lag71 = false; return { ok: false, status: 403, json: async () => ({}), text: async () => 'forbidden' };
    }
    const r = await real71(p, o, m);
    if (lag71 && p.startsWith('/rest/api/3/changelog/bulkfetch')) { // Jira's history has not caught up with the undo's write yet
      const body = await r.json();
      for (const l of body.issueChangeLogs || []) l.changeHistories = (l.changeHistories || []).filter((h) => Number(h.created) < t71);
      return { ok: r.ok, status: r.status, json: async () => body, text: async () => JSON.stringify(body) };
    }
    return r;
  };
  const r71 = p71 && p71.planId ? await go(e71, p71) : {};
  e71.jira.request = real71;
  e71.jira.issues.find((i) => i.key === 'FAC-1').key = 'OTHER-71'; // moved after the undo (v31i: records are by id)
  const tc71 = p71 && p71.planId ? await e71.h.jobChanges({ job: String(p71.planId).split('.')[0] }) : {};
  const row71 = ((tc71 && tc71.rows) || [])[0] || {};
  check('CX71 an item the undo may have written stays on the changes page even after a later attempt on it was refused', puts71 === 2 && labelsOf(e71, 'OTHER-71') === 'base' && !!row71.key && /not confirmed/.test(String(row71.note || '')) && !/Jira refused/.test(String((tc71 && tc71.note) || '')), S({ puts71, row71, rows: tc71 && tc71.rows, note: tc71 && tc71.note, r71: r71.receipt }));

  // CX72 (rounds 7-9): Sam's change is stamped 1 s before the undo starts (clocks differ a little). The row counts from the
  // undo's own start (one change), does not claim the value at the start ("(not known)"), and names the change.
  // CONTROL: 'edge-counted' must FAIL CX72.
  let e72 = await v7Env(modulePath, { n: 2 });
  setLabels(e72, ['FAC-1'], ['base']);
  await asSam(e72, () => addL(e72, 'FAC-1', 'bad72'));
  const p72 = await e72.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e72) }, e72.ctx);
  lastHist(e72, 'FAC-1').created = Date.now() - 1000;
  const r72 = p72 && p72.planId ? await go(e72, p72) : {};
  const tc72 = p72 && p72.planId ? await e72.h.jobChanges({ job: String(p72.planId).split('.')[0] }) : {};
  const row72 = ((tc72 && tc72.rows) || []).find((x) => x.key === 'FAC-1') || {};
  check('CX72 a change stamped just before the undo started is not counted as after it, and is named as uncertain', r72.finished === true && String(row72.before || '') === '(not known)' && String(row72.after || '') === 'base' && row72.changedLater === null && /within 2 seconds/.test(String(row72.note || '')), S({ row72, r72: r72.receipt }));

  // CX73 (round 8 #1): undo B's writes to FAC-1 get 502 (outcome unknown, so they may still land). B stops unfinished and
  // leaves a "write pending" mark. Undo A of the same item leaves it alone until B settles it; then A finishes.
  // CONTROL: 'no-pend-mark' must FAIL CX73.
  let e73 = await v7Env(modulePath, { n: 2 });
  setLabels(e73, ['FAC-1'], ['base']);
  await asSam(e73, () => addL(e73, 'FAC-1', 'bad73'));
  const pB73 = await e73.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e73) }, e73.ctx);
  const pA73 = await e73.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e73) }, e73.ctx);
  const real73 = e73.jira.request; let puts73 = 0;
  e73.jira.request = async (p, o, m) => { if (o && o.method === 'PUT' && p === '/rest/api/3/issue/FAC-1') { puts73++; return { ok: false, status: 502, json: async () => ({}), text: async () => 'bad gateway' }; } return real73(p, o, m); };
  const rB73 = pB73 && pB73.planId ? await e73.h.runPlan({ planId: pB73.planId, whatWillHappen: pB73.card }, e73.ctx) : {};
  e73.jira.request = real73;
  const id73 = e73.jira.issues.find((i) => i.key === 'FAC-1').id;
  const pend73 = globalThis.__kvsStore.has(`pend:item:${id73}`);
  const putsBefore73 = e73.jira.log.puts.length;
  const rA73a = pA73 && pA73.planId ? await e73.h.runPlan({ planId: pA73.planId, whatWillHappen: pA73.card }, e73.ctx) : {};
  const aWrote73 = e73.jira.log.puts.length !== putsBefore73;
  const rB73b = pB73 && pB73.planId ? await go(e73, { planId: pB73.planId, card: pB73.card }) : {};
  // v31i (round 10 #1): B's later success settles only that attempt - its earlier 502 write may still land, so the mark
  // stays and A keeps waiting until the mark's own expiry passes.
  const stillPend73 = globalThis.__kvsStore.has(`pend:item:${id73}`);
  const rA73b = pA73 && pA73.planId ? await e73.h.continuePlan({ planId: pA73.planId }, e73.ctx) : {};
  globalThis.__kvsStore.set(`pend:item:${id73}`, JSON.stringify(`${Date.now() - 1000}|expired-mark`)); // the hour has passed
  const rA73 = pA73 && pA73.planId ? await go(e73, { planId: pA73.planId, card: pA73.card }) : {};
  check('CX73 a write whose outcome is unknown keeps other undos off the item - even after a later success of the same undo - until its mark expires', puts73 >= 1 && rB73.finished === false && pend73 && rA73a.finished === false && !aWrote73 && rB73b.finished === true && stillPend73 && rA73b.finished === false && rA73.finished === true && labelsOf(e73, 'FAC-1') === 'base', S({ stillPend73, rA73b: rA73b.receipt, puts73, rB73: rB73.receipt, pend73, rA73a: rA73a.receipt, aWrote73, rB73b: rB73b.receipt, rA73: rA73.receipt }));

  // CX74 (round 8 #3): after the undo wrote FAC-1, the item is moved and gets a new key. The changes page still shows the
  // undo's write (records hold item IDs, not keys). CONTROL: 'wrote-by-key' must FAIL CX74.
  let e74 = await v7Env(modulePath, { n: 2 });
  setLabels(e74, ['FAC-1'], ['base']);
  await asSam(e74, () => addL(e74, 'FAC-1', 'bad74'));
  const p74 = await e74.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e74) }, e74.ctx);
  const r74 = p74 && p74.planId ? await go(e74, p74) : {};
  e74.jira.issues.find((i) => i.key === 'FAC-1').key = 'OTHER-99';
  const tc74 = p74 && p74.planId ? await e74.h.jobChanges({ job: String(p74.planId).split('.')[0] }) : {};
  const row74 = ((tc74 && tc74.rows) || [])[0] || {};
  check('CX74 a moved item (new key) keeps the undo\'s write record on the changes page', r74.finished === true && row74.key === 'OTHER-99' && /bad74/.test(String(row74.before || '')) && String(row74.after || '') === 'base' && !/not confirmed/.test(String(row74.note || '')), S({ row74, r74: r74.receipt }));

  // CX75 (round 9 #2): undo B's write to FAC-1 gets 502 (it may still land); B's next attempt is refused (403). That refusal
  // does NOT settle the earlier write: the pending mark stays and undo A still leaves FAC-1 alone.
  // CONTROL: 'refusal-clears-pend' must FAIL CX75.
  let e75 = await v7Env(modulePath, { n: 2 });
  setLabels(e75, ['FAC-1'], ['base']);
  await asSam(e75, () => addL(e75, 'FAC-1', 'bad75'));
  const pB75 = await e75.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e75) }, e75.ctx);
  const pA75 = await e75.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e75) }, e75.ctx);
  const real75 = e75.jira.request; let n75 = 0;
  e75.jira.request = async (p, o, m) => { if (o && o.method === 'PUT' && p === '/rest/api/3/issue/FAC-1') { n75++; return n75 === 1 ? { ok: false, status: 502, json: async () => ({}), text: async () => 'bad gateway' } : { ok: false, status: 403, json: async () => ({}), text: async () => 'forbidden' }; } return real75(p, o, m); };
  const rB75 = pB75 && pB75.planId ? await go(e75, pB75) : {};
  e75.jira.request = real75;
  const id75 = e75.jira.issues.find((i) => i.key === 'FAC-1').id;
  const putsBefore75 = e75.jira.log.puts.length;
  const rA75 = pA75 && pA75.planId ? await e75.h.runPlan({ planId: pA75.planId, whatWillHappen: pA75.card }, e75.ctx) : {};
  check('CX75 a later refusal does not settle an earlier write of unknown outcome: the pending mark stays and the other undo waits', n75 >= 2 && globalThis.__kvsStore.has(`pend:item:${id75}`) && rA75.finished === false && e75.jira.log.puts.length === putsBefore75, S({ n75, rB75: rB75.receipt, rA75: rA75.receipt }));

  // CX76 (round 9 #4): a pending mark whose own expiry has passed (Forge has not deleted it yet) does not block anyone.
  // CONTROL: 'pend-expiry-ignored' must FAIL CX76.
  let e76 = await v7Env(modulePath, { n: 2 });
  setLabels(e76, ['FAC-1'], ['base']);
  await asSam(e76, () => addL(e76, 'FAC-1', 'bad76'));
  const p76 = await e76.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e76) }, e76.ctx);
  const id76 = e76.jira.issues.find((i) => i.key === 'FAC-1').id;
  globalThis.__kvsStore.set(`pend:item:${id76}`, JSON.stringify(`${Date.now() - 1000}|another-undo`));
  const r76 = p76 && p76.planId ? await go(e76, p76) : {};
  check('CX76 an expired pending mark (still readable) does not block the undo', r76.finished === true && labelsOf(e76, 'FAC-1') === 'base', S({ r76: r76.receipt, l: labelsOf(e76, 'FAC-1') }));

  // CX77 (round 11): B's first write to FAC-1 gets 502 (it may still land); the second write is answered ok but its
  // read-back fails; Jira's history lags, so a third write goes out (ok). The FIRST request is still unsettled: the pending
  // mark must stay. CONTROL: 'maybe-cleared-on-wrote' must FAIL CX77.
  let e77 = await v7Env(modulePath, { n: 2 });
  setLabels(e77, ['FAC-1'], ['base']);
  await asSam(e77, () => addL(e77, 'FAC-1', 'bad77'));
  const p77 = await e77.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: AGE(e77) }, e77.ctx);
  const real77 = e77.jira.request; let puts77 = 0, gets77 = 0; const t77 = Date.now();
  e77.jira.request = async (p, o, m) => {
    if (o && o.method === 'PUT' && p === '/rest/api/3/issue/FAC-1') { puts77++; if (puts77 === 1) return { ok: false, status: 502, json: async () => ({}), text: async () => 'bad gateway' }; return real77(p, o, m); }
    if ((!o || !o.method || o.method === 'GET') && p.startsWith('/rest/api/3/issue/FAC-1?fields=labels') && puts77 === 2 && gets77++ === 0) throw new Error('socket hang up (ECONNRESET)');
    const r = await real77(p, o, m);
    if (puts77 < 3 && p.startsWith('/rest/api/3/changelog/bulkfetch')) { const body = await r.json(); for (const l of body.issueChangeLogs || []) l.changeHistories = (l.changeHistories || []).filter((h) => Number(h.created) < t77); return { ok: r.ok, status: r.status, json: async () => body, text: async () => JSON.stringify(body) }; }
    return r;
  };
  const r77 = p77 && p77.planId ? await go(e77, p77) : {};
  e77.jira.request = real77;
  const id77 = e77.jira.issues.find((i) => i.key === 'FAC-1').id;
  check('CX77 an earlier write of unknown outcome keeps its pending mark through a later ok-but-unconfirmed write and a third write', puts77 >= 3 && labelsOf(e77, 'FAC-1') === 'base' && globalThis.__kvsStore.has(`pend:item:${id77}`), S({ puts77, gets77, r77: r77.receipt, pend: globalThis.__kvsStore.has(`pend:item:${id77}`) }));

  // CX81 (v31k6, Codex third standing): an automation (Sam) adds bad81 to FAC-1 and FAC-2; a teammate (Pat) removes it
  // from FAC-1 by hand. The plan puts back FAC-2 and NAMES FAC-1 as already back; the run leaves FAC-1 as Pat left it.
  // CONTROL: 'already-unnamed' must FAIL CX81.
  let e81 = await v7Env(modulePath, { n: 3 });
  setLabels(e81, ['FAC-1', 'FAC-2'], ['base']);
  await asSam(e81, async () => { await addL(e81, 'FAC-1', 'bad81'); await addL(e81, 'FAC-2', 'bad81'); });
  await asSam(e81, () => remL(e81, 'FAC-1', 'bad81'), 'user-4', 'Pat Hand');
  AGE(e81);
  const p81 = await e81.h.planUndoChanges({ jql: 'key in (FAC-1, FAC-2)', field: 'labels', since: '1h', person: 'Sam' }, e81.ctx);
  const r81 = p81 && p81.planId ? await go(e81, p81) : {};
  // v31k47 (4.43.0): Pat's removal is a later change to the SAME label, so FAC-1 is left alone and named as changed again
  // since (before the label-by-label rule it was reported as "already back"); the data outcome is unchanged.
  check('CX81 a teammate already fixed one item: the plan names it as left alone, the run puts back the other and leaves it as the teammate left it', !!(p81 && p81.planId) && /1 were changed again since, so they will be left alone and named/.test(String((p81 && p81.plan) || '')) && /\(FAC-1\)/.test(String((r81 && r81.receipt) || '')) && labelsOf(e81, 'FAC-1') === 'base' && labelsOf(e81, 'FAC-2') === 'base', S({ p81: p81 && (p81.plan || p81.nothingToDo || p81.ask), r81: r81 && r81.receipt, l: ['FAC-1', 'FAC-2'].map((k) => labelsOf(e81, k)) }));

  // CX78 (v31k, live test): the only change in the window was overwritten by Pat since. Nothing to put back: a plain
  // answer naming FAC-1, no plan and nothing stored. CONTROL: 'zero-plan-offered' must FAIL CX78.
  let e78 = await v7Env(modulePath, { n: 2 });
  setLabels(e78, ['FAC-1'], ['base']);
  await asSam(e78, () => addL(e78, 'FAC-1', 'bad78'));
  const u78 = AGE(e78);
  // v31k47 (4.43.0): the overwrite is now a later change to the SAME label (Pat removes bad78); a later DIFFERENT label no
  // longer blocks putting Sam's back (CX46).
  await asSam(e78, () => remL(e78, 'FAC-1', 'bad78'), 'user-4', 'Pat Hand');
  const kv78 = globalThis.__kvsStore.size;
  const p78 = await e78.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', until: new Date(Date.now() - 60000).toISOString(), person: 'Sam' }, e78.ctx);
  check('CX78 nothing to put back -> a plain answer naming the item left alone; no plan, no card, nothing stored', !(p78 && p78.planId) && /Nothing to put back/.test(String((p78 && p78.nothingToDo) || '')) && /FAC-1/.test(String((p78 && p78.nothingToDo) || '')) && globalThis.__kvsStore.size === kv78 && u78 === undefined, S({ p78, kv: [kv78, globalThis.__kvsStore.size] }));

  // CX79 (Codex round 13): Sam: +bad, -bad, +bad. The history read during PLANNING lags and misses the last edit, so the
  // item looks "already back" though bad79 is on it. That must not end in a terminal "nothing to put back": the plan's run
  // re-reads history and removes bad79. CONTROL: 'already-terminal' must FAIL CX79.
  let e79 = await v7Env(modulePath, { n: 2 });
  setLabels(e79, ['FAC-1'], ['base']);
  await asSam(e79, async () => { await addL(e79, 'FAC-1', 'bad79'); await remL(e79, 'FAC-1', 'bad79'); await addL(e79, 'FAC-1', 'bad79'); });
  AGE(e79);
  const it79 = e79.jira.issues.find((i) => i.key === 'FAC-1');
  it79.history[it79.history.length - 1].lag79 = true;
  const real79 = e79.jira.request;
  e79.jira.request = async (p, o, m) => {
    const r = await real79(p, o, m);
    if (p.startsWith('/rest/api/3/changelog/bulkfetch')) { const body = await r.json(); for (const l of body.issueChangeLogs || []) l.changeHistories = (l.changeHistories || []).filter((h) => !h.lag79); return { ok: r.ok, status: r.status, json: async () => body, text: async () => JSON.stringify(body) }; }
    return r;
  };
  const p79 = await e79.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', person: 'Sam' }, e79.ctx);
  e79.jira.request = real79;
  const r79 = p79 && p79.planId ? await go(e79, p79) : {};
  check('CX79 lagging history that makes an item look already back does not end in "nothing to put back"; the run removes the bad label', !(p79 && p79.nothingToDo) && !!(p79 && p79.planId) && labelsOf(e79, 'FAC-1') === 'base', S({ p79, r79: r79 && r79.receipt, l: labelsOf(e79, 'FAC-1') }));

  // CX80 (Codex round 14): Pat +bad, Pat -bad, Sam +bad, all in the SAME millisecond. Undo Sam. Whatever order Jira's
  // history lists those tied entries in, planning must never give a final "nothing to put back" (a tie is not proof that
  // Pat's change came later); it plans, and the run re-reads. All 6 orders are tried. CONTROL: 'witness-ignored' must FAIL CX80.
  let e80 = await v7Env(modulePath, { n: 2 });
  setLabels(e80, ['FAC-1'], ['base']);
  await asSam(e80, async () => { await addL(e80, 'FAC-1', 'bad80'); await remL(e80, 'FAC-1', 'bad80'); }, 'user-4', 'Pat Hand');
  await asSam(e80, () => addL(e80, 'FAC-1', 'bad80'));
  AGE(e80);
  const it80 = e80.jira.issues.find((i) => i.key === 'FAC-1');
  const t80 = Number(it80.history[0].created);
  for (const h of it80.history) h.created = t80;
  const real80 = e80.jira.request; const out80 = [];
  for (const perm of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    e80.jira.request = async (p, o, m) => {
      const r = await real80(p, o, m);
      if (p.startsWith('/rest/api/3/changelog/bulkfetch')) { const body = await r.json(); for (const l of body.issueChangeLogs || []) { const hs = l.changeHistories || []; if (hs.length === 3) l.changeHistories = perm.map((i) => hs[i]); } return { ok: r.ok, status: r.status, json: async () => body, text: async () => JSON.stringify(body) }; }
      return r;
    };
    const p80 = await e80.h.planUndoChanges({ jql: 'key = FAC-1', field: 'labels', since: '1h', person: 'Sam' }, e80.ctx);
    out80.push({ perm: perm.join(''), planned: !!(p80 && p80.planId), final: !!(p80 && p80.nothingToDo), say: p80 && (p80.nothingToDo || p80.ask) });
  }
  e80.jira.request = real80;
  check('CX80 same-millisecond ties never give a final "nothing to put back"; every order of the tied entries plans', it80.history.length === 3 && out80.length === 6 && out80.every((x) => x.planned && !x.final), S({ out80, n: it80.history.length }));

  check('CX47 two Sams -> asked which (both named); no person -> every change in the window put back', !(a47 && a47.planId) && /Sam Other/.test((a47 && a47.ask) || '') && /Sam Lee/.test((a47 && a47.ask) || '') && !!(b47 && b47.planId) && L47('FAC-1') === '' && L47('FAC-2') === '' && rb47.finished === true, S({ a47, b47: b47 && (b47.plan || b47.ask), rb47: rb47.receipt }));

  // CX2 approved items that left the query are NOT counted as done
  e = await v7Env(modulePath, { n: 6 });
  const p2 = await e.h.planAddLabel({ jql: 'project = FAC AND status = "Open"', label: 'drift' }, e.ctx);
  e.jira.issues[4].status = 'Done'; e.jira.issues[5].status = 'Done';
  const r2 = await go(e, p2);
  const got2 = e.jira.issues.filter((i) => i.labels.has('drift')).length;
  check('CX2 the receipt counts only items really changed (3 of 6), and names the 2 that left the query', got2 === 3 && /3 of the 6 planned work items are done/.test(r2.receipt || '') && /2 approved item\(s\) changed after the plan/.test(r2.receipt || '') && r2.finished === true, S({ got2, r2 }));

  // CX3 over 5000 approved items: if they all left the query, the receipt says so (it used to say "every item done")
  e = await v7Env(modulePath, { n: 5001 });
  const p3 = await e.h.planAddLabel({ jql: 'project = FAC AND status = "Open"', label: 'large-drift' }, e.ctx);
  e.jira.issues.forEach((i) => { i.status = 'Done'; });
  const r3 = await go(e, p3);
  check('CX3 5001 approved items that all left the query: "0 of the 5001 done", all 5001 named, nothing written', /0 of the 5001 planned work items are done/.test(r3.receipt || '') && /5001 approved item\(s\) changed after the plan/.test(r3.receipt || '') && e.jira.log.puts.length === 0, S({ r3, puts: e.jira.log.puts.length }));

  // CX4 a comment Jira refused is not listed on the page as "comment added"
  e = await v7Env(modulePath, { n: 5 });
  const p4 = await e.h.planComment({ jql: 'project = FAC', text: 'fixture comment' }, e.ctx);
  await go(e, p4);
  const t4 = await e.h.jobChanges({ job: short(p4) });
  check('CX4 a refused item is not listed as changed; the page says refused items are left out', !(t4.rows || []).some((x) => x.key === 'FAC-4') && /refused are not listed/.test(t4.note || ''), S(t4));

  // CX5 a teammate's later edit is not shown as "undone"; the undo's own page names the item it left alone
  e = await v7Env(modulePath, { n: 3 });
  const p5 = await e.h.planEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await go(e, p5);
  e.jira.cfg.actor = 'other-user'; e.jira.cfg.actorName = 'Other User';
  await e.jira.request('/rest/api/3/issue/FAC-2', { method: 'PUT', body: JSON.stringify({ fields: { priority: { id: '2' } } }) }, 'user');
  delete e.jira.cfg.actor; delete e.jira.cfg.actorName;
  const u5 = await e.h.planUndoJob({ fromPlanId: p5.planId }, e.ctx);
  await go(e, u5);
  const t5 = await e.h.jobChanges({ job: short(p5) }), ut5 = await e.h.jobChanges({ job: short(u5) });
  const s5 = (t5.rows || []).find((x) => x.key === 'FAC-2'), us5 = (ut5.rows || []).find((x) => x.key === 'FAC-2'), ok5 = (t5.rows || []).find((x) => x.key === 'FAC-1');
  check('CX5 a hand edit after the job is not called an undo; the undo page says it left that item alone',
    s5 && s5.undoneAt === null && s5.changedLater === true && us5 && /left it alone/.test(us5.note || '') && ok5 && typeof ok5.undoneAt === 'number', S({ s5, us5, ok5 }));


  // CX6 components are deltas: shown as without / with that one component, and what the item has now
  e = await v7Env(modulePath, { n: 2 });
  e.jira.issues.forEach((i) => { i.components = ['Intranet']; });
  const p6 = await e.h.planEditField({ jql: 'project = FAC', field: 'component', value: 'Web' }, e.ctx);
  await go(e, p6);
  const t6 = await e.h.jobChanges({ job: short(p6) });
  const r6 = (t6.rows || []).find((x) => x.key === 'FAC-1');
  check('CX6 a component change shows without "Web" -> with "Web", now has "Web" (not "(none)")', r6 && r6.before === 'without "Web"' && r6.after === 'with "Web"' && r6.now === 'has "Web"', S(r6));

  // CX7 a long preview still puts at least one example on the card
  e = await v7Env(modulePath, { n: 3 });
  e.jira.issues.forEach((i) => i.labels.add('existing-' + 'x'.repeat(50)));
  const p7 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'new' }, e.ctx);
  check('CX7 long preview lines are shortened, not dropped: the card still shows an example', /For example: FAC-\d+: labels/.test(p7.card || '') && (p7.card || '').length <= 420, S(p7.card));

  // CX8 a job that changed nothing shows nothing about itself (not its label)
  e = await v7Env(modulePath, { n: 4 });
  e.jira.issues.forEach((i) => { if (i.key !== 'FAC-4') i.status = 'Done'; });
  const p8 = await e.h.planAddLabel({ jql: 'project = FAC AND status = "Open"', label: 'fixture-private-label' }, e.ctx);
  if (p8.planId) await go(e, p8);
  const t8 = p8.planId ? await e.h.jobChanges({ job: short(p8) }) : { skipped: true };
  check('CX8 a job that changed nothing reveals nothing (no label, no counts)', !!p8.planId && !!t8.notFound && !JSON.stringify(t8).includes('fixture-private-label'), S({ p8: p8.plan, t8 }));

  // ---- round 2 (research/codex-review-v26-findings.md; ported from research/review-v26-codex/probes.mjs + extra.mjs) ----
  const prio = async (e2, key, id) => e2.jira.request(`/rest/api/3/issue/${key}`, { method: 'PUT', body: JSON.stringify({ fields: { priority: { id } } }) }, 'user');

  // CX9 (J1) a status check re-counts: a departed item someone labelled later is no longer called undone
  e = await v7Env(modulePath, { n: 2 });
  const p9 = await e.h.planAddLabel({ jql: 'project = FAC AND status = "Open"', label: 'cache' }, e.ctx);
  e.jira.issues.forEach((i) => { i.status = 'Done'; });
  const f9 = await go(e, p9);
  e.jira.issues[0].labels.add('cache');
  const s9 = await e.h.jobStatus({ planId: p9.planId });
  check('CX9 a status check counts fresh: 1 of the 2 done after someone labels one, not the cached 0', /0 of the 2 planned work items are done/.test(f9.receipt || '') && /1 of the 2 planned work items are done/.test(s9.receipt || '') && /1 approved item\(s\) changed after the plan/.test(s9.receipt || ''), S({ f9: f9.receipt, s9: s9.receipt }));

  // CX10 (extra) a refused item that also leaves the query is not counted as done
  e = await v7Env(modulePath, { n: 6 });
  const p10 = await e.h.planAddLabel({ jql: 'project = FAC AND status = "Open"', label: 'refused-drift' }, e.ctx);
  e.jira.issues[4].status = 'Done'; e.jira.issues[5].status = 'Done';
  const req10 = e.jira.request.bind(e.jira);
  e.jira.request = async (url, o, w) => { const r = await req10(url, o, w); if (url === '/rest/api/3/issue/FAC-4' && o && o.method === 'PUT') e.jira.issues[3].status = 'Done'; return r; };
  const r10 = await go(e, p10);
  const got10 = e.jira.issues.filter((i) => i.labels.has('refused-drift')).length;
  check('CX10 a refused item that left the query is not done: 3 of the 6, as Jira shows', got10 === 3 && /3 of the 6 planned work items are done/.test(r10.receipt || ''), S({ got10, r10: r10.receipt }));

  // CX11 (J3) a teammate who put it back and changed it again is not "undone" on the job's page
  e = await v7Env(modulePath, { n: 2 });
  const p11 = await e.h.planEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await go(e, p11);
  e.jira.cfg.actor = 'other-user'; await prio(e, 'FAC-1', '1'); await prio(e, 'FAC-1', '2'); delete e.jira.cfg.actor;
  const u11 = await e.h.planUndoJob({ fromPlanId: p11.planId }, e.ctx);
  await go(e, u11);
  const t11 = await e.h.jobChanges({ job: short(p11) });
  const s11 = (t11.rows || []).find((x) => x.key === 'FAC-1'), o11 = (t11.rows || []).find((x) => x.key === 'FAC-2');
  check('CX11 an item the undo left alone is never shown as undone (the other one is)', s11 && s11.undoneAt === null && o11 && typeof o11.undoneAt === 'number', S({ s11, o11 }));

  // CX12 (J4) a two-step status job (Open -> In Progress -> Done): before = Open, and its undo back to Open shows
  e = await v7Env(modulePath, { n: 2 });
  e.jira.cfg.workflow = { Open: [{ id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} }], 'In Progress': [{ id: '41', name: 'Finish', to: { name: 'Done' }, fields: {} }, { id: '42', name: 'Stop', to: { name: 'Open' }, fields: {} }], Done: [{ id: '71', name: 'Reopen', to: { name: 'Open' }, fields: {} }] };
  e.jira.issues.push({ id: '20150', key: 'FAC-150', labels: new Set(), indexed: new Set(), type: 'Task', status: 'In Progress', priority: 'Critical', duedate: null, comments: [], gone: false, components: [], fixVersions: [] });
  const p12 = await e.h.planMoveStatus({ jql: 'project = FAC AND status = "Open"', status: 'Done' }, e.ctx);
  await go(e, p12);
  const u12 = await e.h.planUndoJob({ fromPlanId: p12.planId }, e.ctx);
  const ur12 = await go(e, u12);
  const t12 = await e.h.jobChanges({ job: short(p12) }), ut12 = await e.h.jobChanges({ job: short(u12) });
  const s12 = (t12.rows || [])[0], us12 = (ut12.rows || [])[0];
  check('CX12 a two-step status move shows Open -> Done, and the undo back to Open is shown on both pages',
    e.jira.issues[0].status === 'Open' && s12 && s12.before === 'Open' && s12.after === 'Done' && typeof s12.undoneAt === 'number' && us12 && us12.before === 'Done' && us12.after === 'Open', S({ ur12: ur12.receipt, s12, us12 }));

  // CX13 (J5) a forced undo (the item was changed again after the job) is shown on the forced undo's page
  e = await v7Env(modulePath, { n: 2 });
  const p13 = await e.h.planEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await go(e, p13);
  e.jira.cfg.actor = 'other-user'; await prio(e, 'FAC-1', '2'); delete e.jira.cfg.actor;
  const u13 = await e.h.planUndoJob({ fromPlanId: p13.planId }, e.ctx);
  await go(e, u13);
  const f13 = await e.h.planUndoJob({ fromPlanId: u13.planId, putBackChangedLater: 'true' }, e.ctx);
  const rf13 = await go(e, f13);
  const t13 = await e.h.jobChanges({ job: short(f13) });
  const r13 = (t13.rows || [])[0];
  check('CX13 a forced undo shows High -> Critical (it starts from the later value)', e.jira.issues[0].priority === 'Critical' && r13 && r13.before === 'High' && r13.after === 'Critical', S({ rf13: rf13.receipt, r13 }));

  // CX14 (J6) a comment job whose only item was refused shows nothing about itself
  e = await v7Env(modulePath, { n: 4 });
  e.jira.issues.forEach((i) => { if (i.key !== 'FAC-4') i.status = 'Done'; });
  const p14 = await e.h.planComment({ jql: 'project = FAC AND status = "Open"', text: 'example' }, e.ctx);
  await go(e, p14);
  const t14 = await e.h.jobChanges({ job: short(p14) });
  check('CX14 a refused-only comment job reveals nothing', !!t14.notFound && !('what' in t14), S(t14));

  // CX15 (J8) history cut by the time budget: "now" is not shown as if it were complete
  e = await v7Env(modulePath, { n: 2 });
  const p15 = await e.h.planEditField({ jql: 'project = FAC', field: 'priority', value: 'Low' }, e.ctx);
  await go(e, p15);
  e.jira.cfg.actor = 'other-user'; await prio(e, 'FAC-1', '2'); delete e.jira.cfg.actor;
  {
    const origNow = Date.now; let clock = origNow(); Date.now = () => clock;
    const req15 = e.jira.request.bind(e.jira);
    const ok15 = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    e.jira.request = async (url, o, w) => {
      if (url === '/rest/api/3/changelog/bulkfetch') {
        clock += 16000; const b = JSON.parse(o.body); const second = !!b.nextPageToken;
        return ok15({ issueChangeLogs: e.jira.issues.map((i) => ({ issueId: i.id, changeHistories: (i.history || []).slice(second ? 1 : 0, second ? undefined : 1) })), ...(!second ? { nextPageToken: 'later' } : {}) });
      }
      return req15(url, o, w);
    };
    let t15;
    try { t15 = await e.h.jobChanges({ job: short(p15) }); } finally { Date.now = origNow; }
    const r15 = (t15.rows || []).find((x) => x.key === 'FAC-1');
    check('CX15 a history read cut short marks every row incomplete; "now" is not claimed', !!t15.incomplete && r15 && r15.incomplete === true && r15.now !== 'Low' && /too long to read/.test(t15.note || ''), S(t15));
  }

  // ---- round 3 (research/codex-review-v27-findings.md; ported from research/review-v27-codex/adversarial.mjs) ----
  // CX16 a teammate's status move one second before the job is not part of the job's chain
  {
    const origNow = Date.now; let clock = 1800000000000; Date.now = () => clock;
    try {
      e = await v7Env(modulePath, { n: 2 });
      e.jira.cfg.workflow = { Open: [{ id: '1', name: 'Finish', to: { name: 'Done' }, fields: {} }], Done: [{ id: '2', name: 'Reopen', to: { name: 'Open' }, fields: {} }] };
      e.jira.issues[0].status = 'Done';
      e.jira.cfg.actor = 'other-user';
      await e.jira.request('/rest/api/3/issue/FAC-1/transitions', { method: 'POST', body: JSON.stringify({ transition: { id: '2' } }) }, 'user');
      delete e.jira.cfg.actor; clock += 1000;
      const p16 = await e.h.planMoveStatus({ jql: 'project = FAC', status: 'Done' }, e.ctx);
      await go(e, p16);
      clock += 1000;
      const u16 = await e.h.planUndoJob({ fromPlanId: p16.planId }, e.ctx);
      await go(e, u16);
      const t16 = await e.h.jobChanges({ job: short(p16) }), ut16 = await e.h.jobChanges({ job: short(u16) });
      const s16 = (t16.rows || []).find((x) => x.key === 'FAC-1'), us16 = (ut16.rows || []).find((x) => x.key === 'FAC-1');
      check('CX16 a teammate\'s move a second before the job is not part of its chain: Open -> Done, undone, undo page Done -> Open',
        s16 && s16.before === 'Open' && s16.after === 'Done' && typeof s16.undoneAt === 'number' && us16 && us16.before === 'Done' && us16.after === 'Open', S({ s16, us16 }));
    } finally { Date.now = origNow; }
  }

  // CX17 a status check whose departed-items count mixes pieces from earlier calls does not call it "just now"
  e = await v7Env(modulePath, { n: 4001 });
  const p17 = await e.h.planAddLabel({ jql: 'project = FAC AND status = "Open"', label: 'aged' }, e.ctx);
  e.jira.issues.forEach((i) => { i.status = 'Done'; });
  await go(e, p17);
  {
    const req17 = e.jira.request.bind(e.jira); const origNow = Date.now; let clock = origNow(); Date.now = () => clock;
    e.jira.request = async (url, o, w) => { const r = await req17(url, o, w); if (url === '/rest/api/3/search/jql') clock += 4000; return r; };
    const got17 = [];
    try {
      for (let k = 0; k < 5; k++) {
        const r = await e.h.jobStatus({ planId: p17.planId });
        got17.push(r.receipt || '');
        if (k === 0) { const ids = JSON.parse(globalThis.__kvsStore.get('plan:' + short(p17) + ':ids:0')); e.jira.issues.filter((i) => ids.includes(i.id)).forEach((i) => i.labels.add('aged')); }
      }
    } finally { Date.now = origNow; }
    const mixed = got17.slice(1);
    check('CX17 a departed-items total built over several calls is never presented as "just now"', mixed.every((x) => !/0 of the 4001 planned work items are done/.test(x) && /counted piece by piece over the last/.test(x)), S(got17.map((x) => x.slice(0, 160))));
  }
  return results;
}

// ---------- RP: v9.1 ONE CARD - ask -> plan shown -> one Accept/Decline card -> done ----------
async function runOneCardSuite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }, e.ctx); for (let i = 0; i < 5 && r && r.finished === false && !r.__threw; i++) r = await e.h.continuePlan({ planId: plan.planId }, e.ctx); return r; };
  const labeled = (e) => e.jira.issues.filter((i) => i.labels.has('x')).length;

  // RP1 a planning action can only plan: even told dryRun false with a planId, it changes nothing and returns a card.
  let e = await v7Env(modulePath, { n: 30 });
  const p1 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x', dryRun: 'false', planId: 'abcd1234' }, e.ctx);
  check('RP1 planning action never applies (dryRun false ignored), returns planId + card in the plan\'s own words', p1.planId && /^Add label "x" to 30 work items/.test(p1.card || '') && labeled(e) === 0 && e.jira.log.puts.length === 0, S(p1));

  // RP2 the card shows other words than the plan: nothing changes.
  const r2 = await e.h.runPlan({ planId: p1.planId, whatWillHappen: 'Add label "x" to 3 work items' }, e.ctx);
  check('RP2 card words differ from the plan: blocked, nothing changed', /did not show this plan/.test(r2.blocked || '') && labeled(e) === 0, S(r2));

  // RP3 the card carries the plan's own words (quotes and case may differ): one accept runs the whole job.
  const r3 = await go(e, { planId: p1.planId, card: String(p1.card || '').toUpperCase().replace(/"/g, '\u201c') });
  check('RP3 one accept: 27 labeled (3 refused by Jira), finished', labeled(e) === 27 && r3.finished === true, `n=${labeled(e)} r=${S(r3)}`);

  // RP4 continue-plan never starts a plan nobody accepted; run-plan refuses a plan that has no card on record.
  e = await v7Env(modulePath, { n: 5 });
  const p4 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x' }, e.ctx);
  const c4 = await e.h.continuePlan({ planId: p4.planId }, e.ctx);
  const raw = await e.h.bulkAddLabel({ jql: 'project = FAC', label: 'x', dryRun: 'true' }, e.ctx);
  const r4 = await e.h.runPlan({ planId: raw.planId, whatWillHappen: String(raw.plan || '') }, e.ctx);
  check('RP4 continue-plan refuses an unaccepted plan; run-plan refuses a plan with no card on record; nothing changed', /not been accepted/.test(c4.blocked || '') && /no card text/.test(r4.blocked || '') && labeled(e) === 0, S(c4) + ' / ' + S(r4));

  // RP5 every kind runs through the same card: a summary edit, then its undo.
  e = await v7Env(modulePath, { n: 3 });
  const p5 = await e.h.planEditText({ jql: 'project = FAC', field: 'summary', op: 'set', text: 'New title' }, e.ctx);
  await go(e, p5);
  const mid = e.jira.issues.map((i) => i.summary).join();
  const u5 = await e.h.planUndoJob({ fromPlanId: p5.planId }, e.ctx);
  const ru5 = await go(e, u5);
  check('RP5 text edit and its undo both run through run-plan (3 retitled, then all 3 back)', mid === 'New title,New title,New title' && e.jira.issues.every((i) => i.summary === 's') && ru5.undone === 3, `mid=${mid} u=${S(u5)} ru=${S(ru5)}`);

  // RP6 an accepted, finished job: continue-plan just reports it (no new card needed, nothing re-done).
  // v31k15: its own job, never undone (an UNDONE job is refused forward on purpose; UX1 tests that).
  e = await v7Env(modulePath, { n: 3 });
  const p6 = await e.h.planEditText({ jql: 'project = FAC', field: 'summary', op: 'set', text: 'New title' }, e.ctx);
  await go(e, p6);
  const c6 = await e.h.continuePlan({ planId: p6.planId }, e.ctx);
  check('RP6 continue-plan on an accepted job is allowed (reports alreadyDone)', c6.alreadyDone === true && !c6.blocked, S(c6));

  // RP7 a PERMANENT delete still needs the user's own typed words; run-plan never fills them in.
  e = await v7Env(modulePath, { n: 3 });
  const p7 = await e.h.planDelete({ jql: 'project = FAC', permanent: 'true' }, e.ctx);
  const words = ((p7.confirmRequired || '').match(/type exactly "([^"]+)"/) || [])[1];
  const r7a = await e.h.runPlan({ planId: p7.planId, whatWillHappen: p7.card }, e.ctx);
  const goneA = e.jira.issues.filter((i) => i.gone).length;
  await e.h.runPlan({ planId: p7.planId, whatWillHappen: p7.card, confirm: words }, e.ctx);
  const goneB = e.jira.issues.filter((i) => i.gone).length;
  check('RP7 permanent delete: without the typed words nothing goes; with them all 3 go', !!words && goneA === 0 && /type exactly/.test(r7a.blocked || '') && goneB === 3, `words=${words} a=${S(r7a)} b=${goneB}`);

  // RP9 two accepts of the same plan at the same instant (a double click, or Rovo re-sending): exactly one runs.
  e = await v7Env(modulePath, { n: 12 });
  const p9 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x' }, e.ctx);
  const [a9, b9] = await Promise.all([e.h.runPlan({ planId: p9.planId, whatWillHappen: p9.card }, e.ctx), e.h.runPlan({ planId: p9.planId, whatWillHappen: p9.card }, e.ctx)]);
  const puts9 = e.jira.log.puts.reduce((m, k) => (m[k] = (m[k] || 0) + 1, m), {});
  check('RP9 two simultaneous accepts: one runs, the other says busy, no item written twice', [a9, b9].filter((r) => r && r.busy).length === 1 && e.jira.log.puts.length > 0 && Object.values(puts9).every((n) => n === 1), `a=${S(a9)} b=${S(b9)} puts=${e.jira.log.puts.length}`);

  // RP10 a finished job lets go of its lock (nothing left that would block the next call).
  e = await v7Env(modulePath, { n: 5 });
  const p10 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x' }, e.ctx);
  const r10 = await go(e, p10);
  const locks10 = [...globalThis.__kvsStore.keys()].filter((k) => k.startsWith('lock:'));
  const c10 = await e.h.continuePlan({ planId: p10.planId }, e.ctx);
  check('RP10 finished job: no lock left behind, the next call is not busy', locks10.length === 0 && labeled(e) > 0 && !c10.busy, `locks=${S(locks10)} r=${S(r10)} c=${S(c10)}`);

  // RP11 a live lock held by another call blocks (nothing written); a lock left by a crashed call (expiry passed) does not.
  e = await v7Env(modulePath, { n: 5 });
  const p11 = await e.h.planAddLabel({ jql: 'project = FAC', label: 'x' }, e.ctx);
  const lk = 'lock:' + p11.planId.split('.')[0];
  globalThis.__kvsStore.set(lk, JSON.stringify(Date.now() + 20000));
  const live11 = await e.h.runPlan({ planId: p11.planId, whatWillHappen: p11.card }, e.ctx);
  const wroteLive = e.jira.log.puts.length;
  globalThis.__kvsStore.set(lk, JSON.stringify(Date.now() - 1000));
  const stale11 = await e.h.runPlan({ planId: p11.planId, whatWillHappen: p11.card }, e.ctx);
  check('RP11 live lock: busy, 0 written; a crashed call\'s expired lock: the job runs', live11.busy === true && wroteLive === 0 && !stale11.busy && labeled(e) > 0, `live=${S(live11)} stale=${S(stale11)}`);
  return results;
}

// ---------- RV: the third hostile review (2026-12-11), reproductions F1-F13 kept as permanent tests ----------
async function runReview3Suite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  const until = async (fn, n = 6) => { let r = await fn(); for (let i = 0; i < n && r && !r.finished && !r.__threw; i++) r = await fn(); return r; };
  const undo = async (e, id) => { const up = await e.h.undoJobAction({ fromPlanId: id }); const ur = up.planId ? await until(() => e.h.undoJobAction({ planId: up.planId, dryRun: 'false' })) : {}; return { up, ur }; };
  const made = (e) => e.jira.issues.filter((i) => Number(i.id) >= 30000);

  // RV1 (F1) a move to Done that went through In Progress: undo puts them back to OPEN, not the in-between status.
  let e = await v7Env(modulePath, { n: 6 });
  e.jira.cfg.workflow = { Open: [{ id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} }], 'In Progress': [{ id: '41', name: 'Finish', to: { name: 'Done' }, fields: {} }, { id: '42', name: 'Stop', to: { name: 'Open' }, fields: {} }], Done: [{ id: '71', name: 'Reopen', to: { name: 'Open' }, fields: {} }] };
  e.jira.issues.push({ id: '20150', key: 'FAC-150', labels: new Set(), indexed: new Set(), type: 'Task', status: 'In Progress', priority: 'Critical', duedate: null, comments: [], gone: false, components: [], fixVersions: [] });
  let plan = await e.h.bulkMoveStatus({ jql: 'project = FAC AND status = "Open"', status: 'Done' }, e.ctx);
  await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  let { up, ur } = await undo(e, plan.planId);
  const st1 = e.jira.issues.filter((i) => i.key !== 'FAC-150').map((i) => i.status);
  check('RV1 undo of a two-step status move puts items back to their ORIGINAL status (Open), not the in-between one', st1.every((s) => s === 'Open') && ur.finished === true, `st=${st1} ur=${S(ur)}`);

  // RV2 (F2a) items once in a CLOSED sprint, moved into Sprint 2: undo puts them back in the backlog.
  e = await v7Env(modulePath, { n: 6 });
  e.jira.cfg.fullSprintHist = true;
  for (const i of e.jira.issues) i.sprints = [3]; e.jira.issues[5].sprints = [2];
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'sprint', value: 'Sprint 2' }, e.ctx);
  await until(() => e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx));
  ({ up, ur } = await undo(e, plan.planId));
  const still2 = e.jira.issues.filter((i) => i.sprints.includes(2) && i.key !== 'FAC-6').length;
  check('RV2 sprint undo with a closed sprint in the history: they leave Sprint 2 again (back to the backlog)', still2 === 0 && ur.finished === true && ur.undone === 4, `still=${still2} ur=${S(ur)}`);

  // RV3 (F2b) backlog job on items in an active sprint that also carry a closed one: undo puts them back in Sprint 1.
  e = await v7Env(modulePath, { n: 6 });
  e.jira.cfg.fullSprintHist = true;
  for (const i of e.jira.issues) i.sprints = [3, 1];
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'sprint', value: 'backlog' }, e.ctx);
  await until(() => e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx));
  ({ up, ur } = await undo(e, plan.planId));
  check('RV3 backlog undo with a closed sprint in the history: all 6 back in Sprint 1', e.jira.issues.filter((i) => i.sprints.includes(1)).length === 6 && ur.undone === 5, S(ur));

  // RV4 (F3) Jira made the batch but the gateway said 502: continue checks the stamps - 10 items for 10 lines, never 20.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkCreate({ project: 'FAC', items: Array.from({ length: 10 }, (_, i) => `Order part ${i + 1}`).join('\n') }, e.ctx);
  e.jira.cfg.create502 = true;
  await e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  { const k = 'plan:' + plan.planId.split('.')[0]; const s0 = JSON.parse(globalThis.__kvsStore.get(k)); s0.inflightAt = Date.now() - 20 * 60000; s0.leaseUntil = 0; globalThis.__kvsStore.set(k, JSON.stringify(s0)); { const L = 'lock:' + plan.planId.split('.')[0]; if (globalThis.__kvsStore.has(L)) globalThis.__kvsStore.set(L, JSON.stringify(Date.now() - 1)); } }
  let r = await until(() => e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx));
  check('RV4 a 502 after Jira created the batch: no blind retry - exactly 10 items, finished', made(e).length === 10 && r.finished === true, `n=${made(e).length} r=${S(r)}`);

  // RV5 (F5) continue arrives 30 h after a crash: the stamp search reaches back to the batch - 8 items, never 16.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkCreate({ project: 'FAC', items: Array.from({ length: 8 }, (_, i) => `Inspect room ${i + 1}`).join('\n') }, e.ctx);
  e.jira.cfg.createHang = true;
  e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  await new Promise((res) => setTimeout(res, 300));
  for (const it of made(e)) it.createdAt = Date.now() - 30 * 3600000;
  { const k = 'plan:' + plan.planId.split('.')[0]; const s0 = JSON.parse(globalThis.__kvsStore.get(k)); s0.inflightAt = Date.now() - 30 * 3600000; s0.leaseUntil = 0; globalThis.__kvsStore.set(k, JSON.stringify(s0)); { const L = 'lock:' + plan.planId.split('.')[0]; if (globalThis.__kvsStore.has(L)) globalThis.__kvsStore.set(L, JSON.stringify(Date.now() - 1)); } }
  r = await until(() => e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx));
  check('RV5 continue 30 hours after a crash: the batch is found by its stamps - 8 items, none twice', made(e).length === 8 && r.finished === true, `n=${made(e).length} r=${S(r)}`);

  // RV6 (F6) someone already moved FAC-5 back by hand: undo counts it as back and moves nothing (no bounce).
  e = await v7Env(modulePath, { n: 6 });
  e.jira.cfg.workflow = { Open: [{ id: '11', name: 'Start', to: { name: 'In Progress' }, fields: {} }], 'In Progress': [{ id: '42', name: 'Stop', to: { name: 'Open' }, fields: {} }] };
  e.jira.issues.push({ id: '20150', key: 'FAC-150', labels: new Set(), indexed: new Set(), type: 'Task', status: 'In Progress', priority: 'Critical', duedate: null, comments: [], gone: false, components: [], fixVersions: [] });
  plan = await e.h.bulkMoveStatus({ jql: 'project = FAC AND status = "Open"', status: 'In Progress' }, e.ctx);
  await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  Object.assign(e.jira.cfg, { actor: 'acc-bob', actorName: 'Bob' });
  await e.jira.request('/rest/api/3/issue/FAC-5/transitions', { method: 'POST', body: JSON.stringify({ transition: { id: '42' } }) });
  Object.assign(e.jira.cfg, { actor: undefined, actorName: undefined });
  const fac5 = e.jira.issues.find((i) => i.key === 'FAC-5'); const h5 = fac5.history.length;
  ({ up, ur } = await undo(e, plan.planId));
  check('RV6 an item someone already put back is counted as back - not "changed later", and not moved again', fac5.history.length === h5 && fac5.status === 'Open' && ur.changedLater === 0 && ur.finished === true, `moves=${fac5.history.length - h5} ur=${S(ur)}`);

  // RV7 (F7) Jira made FAC-3's link but the answer was lost: on retry it is OUR link, and undo removes it.
  e = await v7Env(modulePath, { n: 6 });
  e.jira.cfg.linkLost = new Set(['FAC-3']);
  plan = await e.h.bulkLink({ jql: 'project = FAC', linkType: 'blocks', target: 'FAC-1' }, e.ctx);
  await until(() => e.h.bulkLink({ planId: plan.planId, dryRun: 'false' }, e.ctx));
  ({ up, ur } = await undo(e, plan.planId));
  const left7 = e.jira.issues.filter((i) => (i.links || []).some((l) => (l.outwardIssue || {}).key === 'FAC-1')).map((i) => i.key);
  check('RV7 a link whose answer was lost is recognised as the job\'s own: undo removes it (none left)', left7.length === 0, `left=${left7} ur=${S(ur)}`);

  // RV8 (F8) a person named in a create list: assigned, but the NAME never reaches storage.
  e = await v7Env(modulePath, { n: 5, directory: [{ accountId: 'acc-dana', displayName: 'Dana Whitfield' }] });
  plan = await e.h.bulkCreate({ project: 'FAC', items: 'Call vendor | Assignee = Dana Whitfield\nBook room', fields: 'Priority = High' }, e.ctx);
  r = await until(() => e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx));
  const store8 = [...globalThis.__kvsStore.values()].map((v) => JSON.stringify(v)).join('\n');
  const cv = made(e).find((i) => i.summary === 'Call vendor');
  check('RV8 create with a named assignee: assigned to Dana; "Dana Whitfield" is in NO stored record', cv && cv.assignee && cv.assignee.accountId === 'acc-dana' && !/Dana|acc-dana/.test(store8), `r=${S(r)}`);

  // RV9 (F10) "Resolution = Fixed" on a step where resolution is optional: it IS set.
  e = await v7Env(modulePath, { n: 4 });
  e.jira.cfg.workflow = { Open: [{ id: '61', name: 'Done', to: { name: 'Done' }, fields: { resolution: { required: false, name: 'Resolution', allowedValues: [{ id: '1', name: 'Done' }, { id: '4', name: 'Fixed' }] } } }] };
  plan = await e.h.bulkMoveStatus({ jql: 'project = FAC', status: 'Done', fields: 'Resolution = Fixed' }, e.ctx);
  await e.h.bulkMoveStatus({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  const res9 = e.jira.issues.filter((i) => i.status === 'Done').map((i) => i.resolution);
  check('RV9 a value the user gave for an optional field on the step is used (resolution Fixed)', res9.length === 3 && res9.every((x) => x === '4'), `res=${res9}`);

  // RV10 (F11) the create screen cannot be read at apply time: a receipt, never a crash.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkCreate({ project: 'FAC', items: 'One\nTwo' }, e.ctx);
  { const orig = e.jira.request; e.jira.request = (q0, o, m) => (q0.startsWith('/rest/api/3/issue/createmeta/FAC/issuetypes/') ? Promise.resolve({ ok: false, status: 503, json: async () => ({}), text: async () => '' }) : orig(q0, o, m));
    r = await e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx); e.jira.request = orig; }
  check('RV10 Jira fails mid-apply: the user gets a receipt (not finished, "say continue"), not a crash', !r.__threw && r.finished === false && /did not answer as expected/.test(r.receipt || ''), S(r));

  // RV11 (F13) undo of a create job with a batch still unconfirmed: refused with the reason, nothing half-undone.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkCreate({ project: 'FAC', items: Array.from({ length: 70 }, (_, i) => `Desk ${i + 1}`).join('\n') }, e.ctx);
  e.jira.cfg.createHangOnCall = 2;
  e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  await new Promise((res) => setTimeout(res, 300));
  expireLease(plan.planId);
  ({ up, ur } = await undo(e, plan.planId));
  // v31k21: undo settles the unconfirmed batch itself by the job's stamp (never by creating more): it either says it is
  // still checking (and removes nothing), or - once Jira's search lists them - undoes EVERY item Jira made (all 70, none
  // half-undone) and no item is ever created twice.
  check('RV11 undo of a create job with an unconfirmed batch: settles it first (never by creating more); never half-undone', made(e).length === 70 && ((/not confirmed yet|Checking what Jira already made/.test(up.ask || '') && !up.planId && made(e).every((i) => !i.archived)) || (up.planId && /remove the 70 work items/.test(up.plan || '') && made(e).every((i) => i.archived))), S({ up: up.plan || up.ask, made: made(e).length, archived: made(e).filter((i) => i.archived).length }));

  // RV12 (F12) component put-back preview says what will happen ("remove component Web, others stay").
  e = await v7Env(modulePath, { n: 4 });
  plan = await e.h.bulkEditField({ jql: 'project = FAC', field: 'component', value: 'add Web' }, e.ctx);
  await until(() => e.h.bulkEditField({ planId: plan.planId, dryRun: 'false' }, e.ctx));
  Object.assign(e.jira.cfg, { actor: 'acc-bob', actorName: 'Bob' });
  await e.jira.request('/rest/api/3/issue/FAC-2', { method: 'PUT', body: JSON.stringify({ update: { components: [{ add: { name: 'Intranet' } }] } }) });
  Object.assign(e.jira.cfg, { actor: undefined, actorName: undefined });
  ({ up, ur } = await undo(e, plan.planId));
  const offer = await e.h.undoJobAction({ fromPlanId: up.planId, putBackChangedLater: 'true' });
  check('RV12 put-back preview for a component says "remove component Web (others stay)", not "back to empty"', /remove component "Web" \(others stay\)/.test(offer.plan || '') && !/back to "empty"/.test(offer.plan || ''), S(offer));

  // RV13 (F4) a 400 with no per-line errors: named plainly, never a crash, nothing created.
  e = await v7Env(modulePath, { n: 5 });
  plan = await e.h.bulkCreate({ project: 'FAC', items: 'Alpha\nBravo\nCharlie' }, e.ctx);
  e.jira.cfg.create400plain = true;
  r = await e.h.bulkCreate({ planId: plan.planId, dryRun: 'false' }, e.ctx);
  check('RV13 Jira rejects the whole create without a reason: said plainly, no crash, 0 created', !r.__threw && /rejected the whole request without saying why/.test(r.receipt || '') && made(e).length === 0, S(r));
  return results;
}

// If the harness itself breaks (import error, mock gap, mutation no longer applies), we say
// INCONCLUSIVE and exit 2 - a crash must never read as a pass or as a clean fail of the code.
// ---------- harness-fix: every suite run happens in its own short-lived node process ----------
// Each suite does `await import(heavy.js + '?t=' + random)` many times; Node never frees an ES module instance, so one
// process running the whole battery grew without bound (it needed an 11 GB heap). Now each runXSuite(modulePath) call
// below runs in a fresh child process (this same file, HL_SUITE_CHILD set) that exits when the suite returns, so its
// module instances die with it. The suite functions, sandboxes, checks, controls and the report are unchanged;
// only WHERE each suite call runs changed. Any child failure (throw, crash, no result) = harness error = INCONCLUSIVE.
if (process.env.HL_SUITE_CHILD) {
  const [fnName, modPath, resFile] = JSON.parse(process.env.HL_SUITE_CHILD);
  let out;
  try {
    if (!/^run[A-Za-z0-9]*Suite$/.test(fnName)) throw new Error(`not a suite name: ${fnName}`);
    const fn = eval(fnName); // direct eval: resolves the module's own function declaration of that name
    if (typeof fn !== 'function') throw new Error(`no suite function ${fnName}`);
    const res = await fn(modPath);
    // detail is only ever printed by string concatenation, so String(detail) prints the same text after the JSON trip.
    out = { ok: true, res: res.map((t) => ({ ...t, detail: t.detail === undefined || typeof t.detail === 'string' ? t.detail : String(t.detail) })) };
  } catch (e) {
    out = { ok: false, err: String(e && e.stack || e) };
  }
  out.maxRssKb = process.resourceUsage().maxRSS;
  fs.writeFileSync(resFile, JSON.stringify(out));
  process.exit(0);
}
let hlRuns = 0, hlPeakKb = 0;
async function inChild(fnName, modulePath) {
  const resFile = path.join(here, 'sandbox', `.suite-result-${process.pid}-${++hlRuns}.json`);
  fs.rmSync(resFile, { force: true });
  const exit = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)],
      { stdio: 'inherit', env: { ...process.env, HL_SUITE_CHILD: JSON.stringify([fnName, modulePath, resFile]) } });
    p.on('error', reject);
    p.on('exit', (c, sig) => resolve(sig || c));
  });
  let out;
  try { out = JSON.parse(fs.readFileSync(resFile, 'utf8')); } catch { throw new Error(`${fnName}(${modulePath}): child process left no result (exit ${exit})`); }
  fs.rmSync(resFile, { force: true });
  hlPeakKb = Math.max(hlPeakKb, out.maxRssKb || 0);
  if (!out.ok) throw new Error(`${fnName}(${modulePath}) failed in its child process: ${out.err}`);
  if (!Array.isArray(out.res)) throw new Error(`${fnName}(${modulePath}): child returned no result list`);
  return out.res;
}
process.on('exit', () => { if (hlRuns) process.stderr.write(`[harness-fix] ${hlRuns} suite runs, each in its own process; peak child RSS ${Math.round(hlPeakKb / 1024)} MB; parent RSS ${Math.round(process.resourceUsage().maxRSS / 1024)} MB
`); });
const mutant = (name, from, to) => makeSandbox(name, (c) => { const after = c.replace(from, to); if (after === c) throw new Error(`mutation ${name} did not apply - control is invalid`); return after; });
let cxReal, cxControls, trReal, trControls, fzReal, fzControls, akReal, akControls, pvReal, pvControls, fmReal, fmControls, twReal, twControls, exReal, exControls, atReal, atControls, jbReal, jbControls, mvReal, mvControls, cpReal, cpControls, clReal, clControls, r4Real, r4Controls, v10Real, v10Controls, rpReal, rpControls, txReal, txControls, rvReal, rvControls, spReal, spControls, gReal, gControls, pReal, pControls, cReal, cControls, xReal, xControls, wReal, wControls, real, broken, bulkReal, bulkControls, attackReal, attackControls, v7Real, v7Controls, zReal, zControls, aReal, aControls, uReal, uControls;
try {
  real = await inChild('runSuite', makeSandbox('real'));
  broken = await inChild('runSuite', mutant('broken-plan-check', 'if (!plan || plan.mode !== mode) {', 'if (false) {'));
  bulkReal = await inChild('runBulkSuite', makeSandbox('real-bulk'));
  // Each control breaks ONE bulk safety property; the named test must go red.
  bulkControls = [
    ['progress-exact-always', '  if (!quick.token) return { count: quick.n, exact: true }; // every match was counted: exact', '  if (true) return { count: (await exactCount(jql)).count, exact: true };', 'B8'],
    ['no-confirmed-reconcile', '    const r = await count(confirmedKeys);', '    const r = a;', 'L3'],
    ['left-from-clamp', '  const stillNeeding = m.left; // truly left', '  const stillNeeding = m.all - m.notYetIndexed; // truly left', 'B10'],
    ['lag-from-difference', 'notYetIndexed: stillListed, leftExact: r.exact, lagExact: true };', 'notYetIndexed: Math.max(0, a.count - r.count), leftExact: r.exact, lagExact: true };', 'B11'],
    ['remaining-full-count', '    const remaining = await countUpTo(needsJql(plan, plan.skipKeys || []), inFlight.size + BULK_MIN + 1);', '    const remaining = (await exactCount(needsJql(plan, plan.skipKeys || []))).count;', 'B8'],
    ['emails-on', 'sendBulkNotification: false', 'sendBulkNotification: true', 'B1'],
    ['lock-line-dropped', '  if (plan.lockedCount || plan.lockedUnknown) line += ', '  if (false) line += ', 'K3'],
    ['no-inflight-dedupe-bulk', '.filter((id) => !inFlight.has(id) && !(plan.bulkErr', '.filter((id) => true && !(plan.bulkErr', 'D3'],
    ['no-fallback', 'if (Date.now() - startedAt < CHUNK_MS - 1500) { const c = await runChunk(plan, startedAt, inFlight, running > 0); edited = c.edited; confirmedKeys = c.keys; }', '', 'B4'],
    ['receipt-ignores-confirmed', 'verifiedReceipt(plan, startedAt + 17000, confirmedKeys)', 'verifiedReceipt(plan, startedAt + 17000)', 'L3'],
    ['no-inflight-filter-chunks', 'const page = raw.filter((i) => !inFlight.has(String(i.id)));', 'const page = raw;', 'D1'],
    ['task-cap-raised', 'const BULK_MAX_TASKS = 4;', 'const BULK_MAX_TASKS = 9;', 'B6'],
    ['no-lag-memory', 'needsJql(plan, [...(plan.skipKeys || []), ...doneHere])', 'needsJql(plan, [...(plan.skipKeys || [])])', 'L1'],
    ['no-lock-scan', 'draft.lockedClauses = scan.locked.map((l) => l.clause);', 'draft.lockedClauses = [];', 'K1'],
    ['generic-error-as-refusal', "          if (generic && plan.kind !== 'delete') {", '          if (false) {', 'B12'],
    ['bulk-errored-resent', "!inFlight.has(id) && !(plan.bulkErr && id in plan.bulkErr))", '!inFlight.has(id))', 'B12b'],
    ['no-list-task-unrecorded', "for (const id of (listed ? q.processedAccessibleIssues : (t.ids || [])))", "for (const id of (listed ? q.processedAccessibleIssues : []))", 'B15'],
    ['failed-check-not-running', 'if (silent < 14 * 24 * 3600 * 1000) { running++; continue; }', 'if (silent < 14 * 24 * 3600 * 1000) { continue; }', 'B13'],
    ['open-task-already-undone', '!leftBehind && !tasksOpen && !changedSince && prev.status', '!leftBehind && !changedSince && prev.status', 'B14'],

    ['stores-account-id', "status: 'planned', createdAt:", "status: 'planned', requestedBy: accountId, createdAt:", 'P1']
  ];
  for (const c of bulkControls) {
    const res = await inChild('runBulkSuite', mutant('bulk-' + c[0], c[1], c[2]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  attackReal = await inChild('runAttackSuite', makeSandbox('real-attack'));
  v7Real = await inChild('runV7Suite', makeSandbox('real-v7'));
  zReal = await inChild('runZSuite', makeSandbox('real-z'));
  aReal = await inChild('runArchiveSuite', makeSandbox('real-archive'));
  uReal = await inChild('runUndoSuite', makeSandbox('real-undo'));
  uControls = [
    ['overwrites-later-edits', "  if (idx === 0) return { before };", "  return { before };", 'U2'],
    ['matches-any-change', "    case 'priority': return String(it.to) === String(v.id);", "    case 'priority': return true;", 'U2c'],
    ['undo-not-confirmed', 'return { x, r, wrote: true, ok: await confirmReverted(src, x.key, p.before) };', 'return { x, r, wrote: true, ok: true };', 'U1b']
  ];
  for (const c of uControls) {
    const res = await inChild('runUndoSuite', mutant('u-' + c[0], c[1], c[2]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  wReal = await inChild('runBreak2Suite', makeSandbox('real-w'));
  // Each control puts ONE reviewer finding back; its named test must go red.
  const mutantMany = (name, pairs) => makeSandbox(name, (code) => { for (const [from, to] of pairs) { const after = code.replace(from, to); if (after === code) throw new Error(`mutation ${name} did not apply - control is invalid`); code = after; } return code; });
  wControls = [
    ['newest-entry-is-the-jobs', [['const idx = entries.findLastIndex(ours);', 'const idx = entries.findIndex(ours);']], 'W1'],
    ['undo-skips-task-poll', [['if ((src.tasks || []).length) {\n      const stillRunning', 'if (false) {\n      const stillRunning']], 'W2'],
    ['record-saved-after-recheck', [["    if (edited > 0 || !plan.lastAppliedAt) plan.lastAppliedAt = Date.now(); // v31k19 (fifth Codex audit #4): after the first call, only a call that changed items moves the job's end\n    await flushChanged(planKey(planId), plan);\n    await savePlan(planId, plan);\n    // Only wait", '    // Only wait'], ['    catch (e) { r = {', '    catch (e) { plan.lastAppliedAt = Date.now(); throw e; r = {'], ['    plan.leaseUntil = 0;\n    plan.lastReceipt = r; // stored with the plan (the job page and later status reads need it)\n    await savePlan(planId, plan);', '    plan.leaseUntil = 0;\n    plan.lastReceipt = r; // stored with the plan (the job page and later status reads need it)\n    plan.lastAppliedAt = Date.now(); await flushChanged(planKey(planId), plan);\n    await savePlan(planId, plan);']], 'W3'],
    ['one-failure-sinks-batch', [["} catch (e) { return { x, r: 'retry:network' }; } // one item failing", "} catch (e) { throw e; } // one item failing"]], 'W4'],
    ['own-reversal-read-as-changed-later', [['  if (isRevertTo(src, newest.it, before)) return { already: true, before };', '']], 'W5'],
    ['undo-not-tracked-in-flight', [['      plan.inflight = refsBatch.map(String);\n', '']], 'W5'],
    ['windows-breaks-kept', [[".replace(/\\r\\n?/g, '\\n').trim(); // one line-break style", ".trim(); // one line-break style"], ["const want = String(src.text).replace(/\\r\\n?/g, '\\n').trim();", 'const want = String(src.text).trim();'], [".replace(/\\r\\n?/g, '\\n') === want", ' === want']], 'W6b'], // v31k29b: stamped undo compares bodies built by adf(), which already splits CRLF - only the older text-matched undo needs this rule
    ['undo-twice-allowed', [['    if (src.undoPlanId) {', '    if (false) {']], 'W7'],
    ['stuck-retried-forever', [['if (plan.rechecks[k] >= 3) plan.stuck.push(k); else again.push(k);', 'again.push(k);']], 'W8'],
    ['finished-reads-as-success', [['  const couldNot = (r.refusedByJira || 0) + (r.stuck || 0) + (r.unreadable || 0) + ((plan.noStatusId || []).length) + ((plan.source || {}).outside ? 0 : (r.notChangedByJob || 0));', '  const couldNot = 0;']], 'W9'],
    ['kept-on-purpose-unsaid', [['  const keptOnPurpose = r.changedLater || 0;', '  const keptOnPurpose = 0;']], 'W9b'],
    ['kept-called-failure', [['  const couldNot = (r.refusedByJira || 0) + (r.stuck || 0)', '  const couldNot = (r.changedLater || 0) + (r.refusedByJira || 0) + (r.stuck || 0)']], 'W9b'],
    ['not-ours-called-undone', [[' + (prev.notOurs || 0) + (prev.ambiguous', ' + (prev.ambiguous']], 'W9c'],
    ['stopped-undo-stuck-in-progress', [["      if (prev && workLeft && (prev.leaseUntil || 0) > Date.now() && prev.status !== 'planned') return", "      if (prev && workLeft && prev.status !== 'planned') return"]], 'W9d'],
    ['archive-batch-not-requeued', [['  if ((plan.inflight || []).length) { plan.retry = [...new Set([...(plan.retry || []), ...plan.inflight])]; plan.inflight = []; }', '']], 'W10']
  ];
  for (const c of wControls) {
    const res = await inChild('runBreak2Suite', mutantMany('w-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  xReal = await inChild('runNextStepSuite', makeSandbox('real-x'));
  xControls = [
    ['no-route-search', [['const route2 = await findRoute(key, list, want);', 'const route2 = null;']], 'X1'],
    ['halfway-called-no-path', [["  return 'refused:halfway';\n}", "  return r2;\n}"]], 'X2'],
    ['user-values-ignored', [['  const fields = parseFieldValues(payload.fields);', '  const fields = {};']], 'X3'],
    ['custom-field-unnamed', [['      const name = f.name || id;', '      const name = id;']], 'X3b'],
    ['permission-words-vague', [["- someone with edit rights on that project (or a Jira admin) can',", "',"]], 'X7'],
    ['automation-not-named', [["if ((o.by || {}).accountType === 'app') plan.laterApps", 'if (false) plan.laterApps']], 'X4'],
    ['app-name-stored', [["[o.x.key]: true };", "[o.x.key]: String(o.by.displayName || '') };"]], 'X4'],
    ['force-ignored', [['  if (force) return { before }; // the user saw who changed it', '  // the user saw who changed it']], 'X5'],
    ['no-nearest', [["  if (!route2) { await noteNearest(plan, key, list, String((plan.value || {}).name || want)); return 'refused:no-path'; }", "  if (!route2) return 'refused:no-path';"]], 'X8'],
    ['retry-dead-end', [["      if (prev && workLeft && (prev.leaseUntil || 0) > Date.now() && prev.status !== 'planned') return", "      if (prev && prev.status !== 'planned') return"]], 'X9'],
    ['preview-stored', [["srcChunks: undoPlan.srcChunks } : {}), sourceKind: undoPlan.sourceKind, source: s,", "srcChunks: undoPlan.srcChunks } : {}), sourceKind: undoPlan.sourceKind, source: s, preview: lines,"]], 'X5b']
  ];
  for (const c of xControls) {
    const res = await inChild('runNextStepSuite', mutantMany('x-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  cReal = await inChild('runCreateSuite', makeSandbox('real-c'));
  cControls = [
    ['batch-too-big', [['const CREATE_BATCH = 50;', 'const CREATE_BATCH = 60;']], 'C1'],
    ['no-duplicate-check', [["const dupe = String(payload.createDuplicates || '').toLowerCase() === 'true' ?", "const dupe = true ?"]], 'C2'],
    ['required-not-checked', [['    if (missing.length) return { ask:', '    if (false) return { ask:']], 'C3'],
    ['no-stamp-recovery', [['  const want = new Set(lines.map(Number)); const hits = new Map();', '  const want = new Set(lines.map(Number)); const hits = new Map(); return hits;']], 'C4'],
    ['no-settle-wait', [['const STAMP_SETTLE_MS = 15 * 60 * 1000;', 'const STAMP_SETTLE_MS = 0;']], 'C4b'],
    ['receipt-by-search', [['  let exist = 0;\n  for (let i = 0; i < ids.length; i += 100) {', '  let exist = ids.length ? await countExisting(ids) : 0;\n  for (let i = ids.length; i < ids.length; i += 100) {']], 'C10'],
    ['refusal-hidden', [["  if ((plan.refused || []).length) line += ` Jira refused", "  if (false) line += ` Jira refused"]], 'C5'],
    ['busy-not-retried', [["      if (res.status === 429) { plan.retry = [...new Set([...(plan.retry || []), ...sentIdx])]; plan.inflight = []; await savePlan(rand, plan); break; }", "      if (res.status === 429) { for (const i of sentIdx) addRefusal(plan, 'refused', i, 'refused:not-allowed'); plan.inflight = []; await savePlan(rand, plan); continue; }"]], 'C6'],
    ['undo-create-missing', [["    if (src.kind === 'create' || src.kind === 'request') {\n      // Undo of a create job", "    if (false) {\n      // Undo of a create job"]], 'C7'],
    ['person-stored', [["    await saveItems(rand, stored);", "    await saveItems(rand, lines.map((l) => l + ' #' + JSON.stringify([...people.values()])));"]], 'C8'],
    ['values-not-checked', [['    if (problems.length) return { ask:', '    if (false) return { ask:']], 'C9']
  ];
  for (const c of cControls) {
    const res = await inChild('runCreateSuite', mutantMany('c-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  pReal = await inChild('runParentSuite', makeSandbox('real-p'));
  pControls = [
    ['self-parent-called-not-allowed', [["  return /not valid|does not exist|parent|hierarch|cannot be|sprint/i.test(t) ? `refused:${reason}` : 'refused:not-allowed';", "  return 'refused:not-allowed';"]], 'PR1'],
    ['parent-cleared-the-dead-way', [["    case 'parent': return putOrNamed(key, { fields: { parent: b.key ? { key: b.key } : null } }, 'bad-parent');", "    case 'parent': return putOrNamed(key, b.key ? { fields: { parent: { key: b.key } } } : { update: { parent: [{ set: { none: true } }] } }, 'bad-parent');"]], 'PR2'],
    ['parent-history-filtered', [["...(!fieldId || fieldId === 'IssueParentAssociation' ? {} : { fieldIds: [fieldId] })", "fieldIds: [fieldId]"]], 'PR2'],
    ['component-undo-same-op', [["    case 'component': case 'fixversion': return { name: (src.value || {}).name, op: (src.value || {}).op === 'remove' ? 'add' : 'remove' };", "    case 'component': case 'fixversion': return { name: (src.value || {}).name, op: (src.value || {}).op || 'add' };"]], 'PR3'],
    ['components-screen-lock', [["const LOCK_FIELD = { labels: 'labels', priority: 'priority', assignee: 'assignee', duedate: 'duedate' };", "const LOCK_FIELD = { labels: 'labels', priority: 'priority', assignee: 'assignee', duedate: 'duedate', component: 'components', fixversion: 'fixVersions' };"]], 'PR7'],
    ['name-not-checked', [["      if (nc.state === 'bad') return { ask: `No project here has a", "      if (false) return { ask: `No project here has a"]], 'PR4'],
    ['fixversion-undo-missing', [["    case 'fixversion': return putOrNamed(key, { update: { fixVersions: [{ [b.op]: { name: b.name } }] } }, 'no-such-value');\n    default: return 'refused:not-allowed';", "    default: return 'refused:not-allowed';"]], 'PR6']
  ];
  for (const c of pControls) {
    const res = await inChild('runParentSuite', mutantMany('p-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  gReal = await inChild('runRelateSuite', makeSandbox('real-g'));
  gControls = [
    ['lost-worklog-posted-again', [["try { there = kind === 'worklog' ? await worklogAlreadyThere(plan, id, me) : await commentAlreadyThere(plan, id, me); }", "try { there = kind === 'worklog' ? false : await commentAlreadyThere(plan, id, me); }"]], 'G2'],
    ['worklog-undo-any-entry', [["  const w = ((await r.json()).worklogs || []).find(ours);", "  const w = ((await r.json()).worklogs || [])[0];"]], 'G3'], // v31k46: re-anchored (matching moved into ours)
    ['link-no-precheck', [["      if (links.some((l) => linkMatches(plan, l))) return 'ok-already';", ""]], 'G4'],
    ['link-direction-by-name', [["      const body = plan.dir === 'outward' ? { type: { name: plan.linkType }, inwardIssue: { id: String(id) }, outwardIssue: { key: plan.target } }", "      const body = plan.dir !== 'outward' ? { type: { name: plan.linkType }, inwardIssue: { id: String(id) }, outwardIssue: { key: plan.target } }"]], 'G5'],
    ['watch-no-precheck', [["      if (watching === (plan.op !== 'remove')) return 'ok-already';", ""]], 'G6'],
    ['time-tracking-vague', [["'refused:no-time-tracking' : 'refused:not-allowed';", "'refused:not-allowed' : 'refused:not-allowed';"]], 'G7'],
    ['link-words-guessed', [["  return { ask: `This site has no link \"${payload.linkType}\".", "  return { linkType: 'Blocks', dir: 'outward', phrase: 'blocks', target }; return { ask: `This site has no link \"${payload.linkType}\"."]], 'G8']
  ];
  for (const c of gControls) {
    const res = await inChild('runRelateSuite', mutantMany('g-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  spReal = await inChild('runSprintSuite', makeSandbox('real-sp'));
  spControls = [
    ['sprint-field-hardcoded', [['    const sf = await sprintFieldId();', "    const sf = 'customfield_10020';"]], 'SP1'],
    ['undo-sprint-field-fixed', [["const undoFieldOf = (src) => ((src.kind === 'sprint') ? (src.value || {}).field : src.kind === 'text'", "const undoFieldOf = (src) => ((src.kind === 'sprint') ? 'customfield_10020' : src.kind === 'text'"]], 'SP2'],
    ['closed-sprint-allowed', [["    if (sp.state === 'closed') return { ask:", "    if (false) return { ask:"]], 'SP3'],
    ['number-needs-items', [["    if (v.status === 200 && v.body && v.body.id) return", "    if (false) return"]], 'SP4'],
    ['backlog-undo-forgets-sprint', [["    case 'sprint': { const t = sprintIds(it.to); const gone = sprintIds(it.from).filter((x) => !t.includes(x)); return { id: gone.length ? gone[gone.length - 1] : null }; }", "    case 'sprint': { return { id: null }; }"]], 'SP5']
  ];
  for (const c of spControls) {
    const res = await inChild('runSprintSuite', mutantMany('sp-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  rvReal = await inChild('runReview3Suite', makeSandbox('real-rv'));
  rvControls = [
    ['route-undo-to-middle', [['    for (let hop = 0; hop < 2 && first + 1 < entries.length; hop++) {', '    for (let hop = 0; hop < 0 && first + 1 < entries.length; hop++) {']], 'RV1'],
    ['sprint-before-from-closed', [["    case 'sprint': { const t = sprintIds(it.to); const gone = sprintIds(it.from).filter((x) => !t.includes(x)); return { id: gone.length ? gone[gone.length - 1] : null }; }", "    case 'sprint': { const f = sprintIds(it.from); return { id: f.length ? f[f.length - 1] : null }; }"]], 'RV2'],
    ['backlog-match-needs-empty', [["return v.id ? t.includes(String(v.id)) && !f.includes(String(v.id)) : f.some((x) => !t.includes(x)) && t.every((x) => f.includes(x)); }", "return v.id ? t.includes(String(v.id)) && !f.includes(String(v.id)) : !t.length && !!f.length; }"]], 'RV3'],
    ['blind-retry-after-502', [["      if (!res.ok && res.status !== 400) { plan.errors = [...(plan.errors || []), { create: res.status }].slice(-50); await savePlan(rand, plan); break; }", "      if (!res.ok && res.status !== 400) { plan.retry = [...new Set([...(plan.retry || []), ...sentIdx])]; plan.inflight = []; await savePlan(rand, plan); break; }"]], 'RV4'],
    ['one-day-lookback', [['  const mins = Math.max(10, Math.ceil((Date.now() - (sinceMs || 0)) / 60000) + 10);', '  const mins = 1440;']], 'RV5'],
    ['only-my-reversal-counts', [['  if (isRevertTo(src, newest.it, before)) return { already: true, before };', "  if ((newest.h.author || {}).accountId === me && isRevertTo(src, newest.it, before)) return { already: true, before };"]], 'RV6'],
    ['lost-link-not-ours', [["  if (r === 'ok-already' && (plan.postTried || []).includes(String(id))) { plan.postTried = plan.postTried.filter((x) => x !== String(id)); r = 'ok'; }", '']], 'RV7'],
    ['names-stored', [['    await saveItems(rand, stored);', '    await saveItems(rand, lines);']], 'RV8'],
    ['optional-values-dropped', [['    if (!f.required && !gk) continue;', '    if (!f.required) continue;']], 'RV9'],
    ['crash-to-user', [['  } catch (e) {\n    // Never throw at the user', '  } catch (e) { throw e;\n    // Never throw at the user']], 'RV10'],
    ['undo-half-a-create', [["    if (src.kind === 'create' && ((src.inflight || []).length || src.settling)) {", '    if (false) {']], 'RV11'],
    ['preview-back-to-empty', [["      : ['component', 'fixversion'].includes(src.kind) ? `", "      : false ? `"]], 'RV12'],
    ['plain-400-crashes', [['      if (!Array.isArray(body.errors) && !(body.issues || []).length) {', '      if (false) {']], 'RV13']
  ];
  for (const c of rvControls) {
    const res = await inChild('runReview3Suite', mutantMany('rv-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  txReal = await inChild('runTextSuite', makeSandbox('real-tx'));
  txControls = [
    ['text-no-precheck', [["      if (next.same) return 'ok-already';", '']], 'TX1'],
    ['summary-undo-missing', [["    case 'text': return true; // any change", "    case 'text': return false; // any change"]], 'TX2'],
    ['description-flattened', [["  if (plan.op === 'append') { if (plain.endsWith(t.trim())) return { same: true }; doc.content = [...(doc.content || []), ...paras]; return { value: doc }; }", "  if (plan.op === 'append') { if (plain.endsWith(t.trim())) return { same: true }; return { value: adf(plain + '\\n' + t) }; }"]], 'TX3'],
    ['description-undo-plain-v3', [["      : okOrRefused(await api.asUser().requestJira(route`/rest/api/2/issue/${key}`", "      : okOrRefused(await api.asUser().requestJira(route`/rest/api/3/issue/${key}`"]], 'TX4'],
    ["lost-replace-reapplied", [["        if (h.some((x) => (x.author || {}).accountId === who && toMs(x.created) >= (plan.firstAppliedAt || 0) - 5000 && mine(x))) return 'ok-already';", ""]], "TX5"],
    ['blank-paragraphs', [["  const paras = adf(t.replace(/^\\s*\\n+/, '').replace(/\\n\\s*$/, '')).content;", '  const paras = adf(t).content;']], 'TX3b'],
    ['too-long-allowed', [["    if (v.length > 255) return { problem: 'too-long' };", '']], 'TX6'],
    ['undo-overwrites-later', [["  return { skip: 'changed-later', by: newest.h.author || {} };", '  return { before };']], 'TX7'],
    ["get-no-comments", [["    lastComments: (await latestComments(key, f.comment, comments)).slice(-10)", "    lastComments: [].slice(-10)"]], "TX8"],
    ['no-chart', [['    ...(groupBy ? { chart:', '    ...(false ? { chart:']], 'TX9']
  ];
  for (const c of txControls) {
    const res = await inChild('runTextSuite', mutantMany('tx-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  rpReal = await inChild('runOneCardSuite', makeSandbox('real-rp'));
  rpControls = [
    ['plan-can-apply', [["    try { r = await planKeyStore.run(fresh, () => fn({ ...(payload || {}), dryRun: 'true', planId: undefined }, context)); }", '    try { r = await planKeyStore.run(fresh, () => fn(payload || {}, context)); }']], 'RP1'],
    ["card-not-checked", [["    if (cardSeal(payload.whatWillHappen, planId) !== want) return", "    if (false) return"]], "RP2"],
    ['card-exact-only', [["const cardNorm = (s) => String(s || '').toLowerCase().replace(", "const cardNorm = (s) => String(s || '').replace("]], 'RP3'],
    ['continue-unaccepted', [["  if (!(plan.chunks > 0)) return { blocked: 'Nothing was changed: that plan has not been accepted yet.", "  if (false) return { blocked: 'Nothing was changed: that plan has not been accepted yet."]], 'RP4'],
    ['undo-not-routed', [['create: bulkCreate, undo: undoJobAction,', 'create: bulkCreate,']], 'RP5'],
    ['continue-blocks-accepted', [["  return withTrail(await RUNNERS[plan.mode]({ planId, dryRun: 'false', confirm: payload.confirm }, context), planId);", "  return { blocked: 'no' };"]], 'RP6'],
    ['words-filled-in', [["  return withTrail(await run({ planId, dryRun: 'false', confirm: payload.confirm }, context), planId);", "  return withTrail(await run({ planId, dryRun: 'false', confirm: payload.confirm || plan.confirmPhrase }, context), planId);"]], 'RP7'],
    ['lock-ignored', [["async function takeLock(planId, plan, opts = {}) {\n", "async function takeLock(planId, plan, opts = {}) {\n  return true;\n"]], 'RP9'],
    ['lock-kept', [["  await kvs.delete(h.key).catch(() => {});", ""]], 'RP10'],
    ['stale-lock-blocks', [["    if (Number.isFinite(exp) && exp < Date.now()) { slot++;", "    if (false) { slot++;"]], 'RP11']
  ];
  for (const c of rpControls) {
    const res = await inChild('runOneCardSuite', mutantMany('rp-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  v10Real = await inChild('runV10Suite', makeSandbox('real-v10'));
  v10Controls = [
    ['named-board-ignored', [['  if (named) {', '  if (false) {']], 'SJ7'],
    ['board-guessed', [['  if (pick.length === 1) return { board: pick[0], project };', '  if (pick.length >= 1) return { board: pick[0], project };']], 'SJ1'],
    ['dup-sprint-allowed', [['    if (byName(open, name).length) return { ask: `Board', '    if (false) return { ask: `Board']], 'SJ2'],
    ['sprint-undo-missing', [["  if (src.op === 'sprint-create') {", '  if (false) {']], 'SJ3'],
    ["sprint-made-twice", [["    if (plan.unsure) { const ex = byName(await boardSprints(a.boardId, 'future'), a.name);", "    if (false) { const ex = byName(await boardSprints(a.boardId, 'future'), a.name);"]], "SJ4"],
    ['unfinished-not-moved', [['    if (a.moveTo && open.length) {', '    if (false) {']], 'SJ5'],
    ['start-dates-unchecked', [['    if (end <= start) return { ask: `The sprint would end (${end}) on or before it starts (${start}). Give an end date.` };', '']], 'SJ6'],
    ['dup-version-allowed', [['    if (byName(versions, name).length) return { ask:', '    if (false) return { ask:']], 'RL1'],
    ['unfixed-not-moved', [['...(a.moveTo ? { moveUnfixedIssuesTo: a.moveTo.self } : {})', '...({})']], 'RL2'],
    ['version-undo-missing', [["  if (src.op === 'version-create') {", '  if (false) {']], 'RL3'],
    ['notes-read-all', [['  } while (token && items.length < NOTES_MAX);\n  items.splice(NOTES_MAX);', '  } while (token);']], 'RL4'],
    ['release-always-approx', [["exactTotals = a.exact && b.exact;", "exactTotals = false;"]], 'RL5'], // v31k46
    ['receipt-trusts-answers', [['    if (r.ok) raisedNow += ((await r.json()).issues || []).length;', '    if (r.ok) raisedNow += ids.slice(i, i + 100).length;']], 'RQ1'],
    ['extra-fields-ignored', [['  if (extra.length) return { ask:', '  if (false) return { ask:']], 'RQ2'],
    ['lost-request-resent', [['      else if (!r || r.status >= 500) plan.unknown = [...(plan.unknown || []), idx];', '      else if (!r || r.status >= 500) plan.retry = [...(plan.retry || []), idx];']], 'RQ3'],
    ['request-undo-missing', [["    if (src.kind === 'create' || src.kind === 'request') {", "    if (src.kind === 'create') {"]], 'RQ4']
  ];
  for (const c of v10Controls) {
    const res = await inChild('runV10Suite', mutantMany('v10-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  r4Real = await inChild('runReview4Suite', makeSandbox('real-r4'));
  r4Controls = [
    ["seal-ignores-token", [["    if (cardSeal(payload.whatWillHappen, planId) !== want) return", "    if (cardSeal(payload.whatWillHappen, planId.split('.')[0]) !== want && cardSeal(payload.whatWillHappen, planId) !== want) return"], ["    await kvs.set(cardKey(r.planId), cardSeal(card, r.planId),", "    await kvs.set(cardKey(r.planId), cardSeal(card, r.planId.split('.')[0]),"]], "RP8"],
    ["rate-limit-unsure", [["  if (!out.ok && out.maybe) plan.unsure = true;", "  if (!out.ok && out.retry) plan.unsure = true;"]], "RL7"],
    ["free-text-kept", [["plan.lines = plan.lines.map((l, i) => (keep.has(i) ? l : '')); plan.description = '';", ""], ["if (plan.status === 'done' && plan.kind === 'text') { plan.text = ''; plan.find = ''; plan.textDropped = true; }", ""]], "RQ6"],
    ["first-page-comments", [["    lastComments: (await latestComments(key, f.comment, comments)).slice(-10)", "    lastComments: comments.slice(-10)"], ["    commentCount: (f.comment || {}).total ?? comments.length,", "    commentCount: comments.length,"]], "TX13"],
    ["inflight-else-rebound", [["      if (LIST_IDEMPOTENT.has(kind)) plan.retry = [...new Set([...(plan.retry || []), ...plan.inflight])];\n      else plan.unknown = [...(plan.unknown || []), ...plan.inflight];", "      if (LIST_IDEMPOTENT.has(kind)) plan.retry = [...new Set([...(plan.retry || []), ...plan.inflight])];\n      plan.unknown = [...(plan.unknown || []), ...plan.inflight];"]], "KF1"],
    ["inflight-link-not-recorded", [["if (['text', 'link', 'watch'].includes(kind)) plan.postTried", "if (['text'].includes(kind)) plan.postTried"]], "KF2"],
    ["status-from-memory", [["now: await objNow(plan) };", "now: plan.receipt };"]], "RL5"],
    ["refused-adopts", [["  if (plan.status === 'refused') return {", "  if (false) return {"], ["    if (plan.unsure) {\n      const vr", "    if (plan.chunks > 1) {\n      const vr"]], "RL6"],
    ["backlog-receipt-missing", [["      if (left) where = ", "      if (false) where = "]], "SJ7"],
    ["big-move-allowed", [["  if (moveTo && open > 1000) return { ask:", "  if (false) return { ask:"]], "SJ7"],
    ["card-hides-lines", [["\"${extra.text.replace(/\\n/g, ' \\u23ce ')}\"", "\"${extra.text}\""]], "TX10"],
    ["lost-request-not-recovered", [["  if ((plan.unknown || []).length && await recoverLostRequests(plan, rand)) await savePlan(rand, plan);\n", ""]], "RQ5"],
    ["undone-job-runs-forward", [["  if (!plan || plan.mode === 'undo' || plan.kind === 'undo') return null;\n  // v31k18", "  if (true || !plan || plan.mode === 'undo' || plan.kind === 'undo') return null;\n  // v31k18"]], "UX1"],
    ["shown-undo-closes-job", [["if (u && u.status === 'planned' && !(u.chunks > 0)) return null;", ""]], "UX2"]
  ];
  for (const c of r4Controls) {
    const res = await inChild('runReview4Suite', mutantMany('r4-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  cxReal = await inChild('runCodexSuite', makeSandbox('real-cx'));
  cxControls = [
    ['zero-gets-card', [["    if (!count) return { nothingToDo:", "    if (false) return { nothingToDo:"]], 'CX1'],
    ['read-raw-error', [["catch (e) { const f = friendlySearchError(e); if (f) return f; throw e; } // v29 reads", "catch (e) { throw e; } // v29 reads"]], 'CX18'],
    ['status-unstops', [["plan.status = r.finished ? 'done' : plan.notSupported ? 'stopped' : 'partial'; await savePlan(planKey(planId), plan); } // v29c", "plan.status = r.finished ? 'done' : 'partial'; await savePlan(planKey(planId), plan); } // v29c"]], 'CX20'],
    ['export-live-query', [["  if (Array.isArray(a.ids)) {", "  if (false) {"]], 'CX21'],
    ['create-zero-card', [["    if (parsed.length && dupSkip.length === parsed.length) return", "    if (false) return"]], 'CX22'],
    ['word-403-as-meaning', [["    if (s.status !== 400) return friendlySearchError(e);", "    if (false) return friendlySearchError(e);"]], 'CX23'],
    ['partway-hidden', [["    : sent.length - visible > 0\n", "    : false\n"]], 'CX24'],
    ['partway-no-undo', [["      status: p.status === 'done' ? 'Finished' : p.status === 'stopped' && (p.done || 0) > 0", "      status: p.status === 'done' ? 'Finished' : false"]], 'CX24'],
    ['partly-as-undone', [["    const leftBy = (u) => ((u.later || []).length + (u.refused || []).length + (u.stuck || []).length + (u.unreadable || []).length + (u.notOurs || 0) + (u.unconfirmedGone || []).length + (u.ambiguous || []).length + (u.tooMany || []).length) > 0; // v31k12: not-ours = not undone", "    const leftBy = () => false;"]], 'CX25'], // v31k42: re-anchored
    ['query-unchecked', [["    if (c.state === 'bad') {", "    if (false) {"]], 'CX26'],
    ['status-unchecked', [["    if (sc.state === 'bad') return { ask: `Jira does not know a status", "    if (false) return { ask: `Jira does not know a status"]], 'CX27'],
    ['sprint-unchecked', [["    if (sc.state === 'bad') return { ask: `Jira has no sprint called", "    if (false) return { ask: `Jira has no sprint called"]], 'CX28'],
    ['sprint-number-trusted', [["    if (v.status === 404 || v.status === 403 || v.status === 401) return", "    if (false) return"]], 'CX28'],
    ['outage-as-ok', [["  if (!res.ok) return { state: 'unavailable' };", "  if (!res.ok) return { state: 'ok' };"]], 'CX29'],
    ['parse-strips-order', [["    const v = String((payload || {})[k] || '').trim();", "    const v = String((payload || {})[k] || '').trim().replace(/\\s+order\\s+by\\s+[\\s\\S]*$/i, '');"]], 'CX30'],
    ['query-keys-jql-only', [["const QUERY_KEYS = ['jql', 'copyFrom', 'meaning'];", "const QUERY_KEYS = ['jql'];"]], 'CX31'],
    ['export-shared-name', [["`heavy-lifter-export-${stamp}-${randomBytes(3).toString('hex')}.csv`;", "`heavy-lifter-export-${stamp}.csv`;"]], 'CX32'],
    ['export-departed-included', [["await searchPage(`(${a.jql}) AND issue in (", "await searchPage(`issue in ("]], 'CX32'],
    ['order-by-naive', [["/^\\s+order\\s+by\\s/i.test(s.slice(i))) return s.slice(0, i).trim();", "/\\s+order\\s+by\\s/i.test(s)) return s.replace(/\\s+order\\s+by\\s+[\\s\\S]*$/i, '');"]], 'CX33'],
    ['sprint-outage-absent', [["  catch (e) { const f = friendlySearchError(e); if (f) return f; throw e; } // v29j sprint", "  catch (e) { return { ask: 'No sprint called that exists here.' }; } // v29j sprint"]], 'CX34'],
    ['unread-as-not-ours', [["        if (unread.length) plan.unreadable =", "        if (unread.length) plan.notOurs += unread.length; if (false) plan.unreadable ="]], 'CX35'],
    ['plan-on-unchecked', [["    if (pre && pre.unchecked) return { retryLater:", "    if (false) return { retryLater:"]], 'CX29'],
    ['sprint-failure-as-sprint', [["    if (sp.ask || sp.retryLater || sp.blocked) return sp; // v29k", "    if (sp.ask) return sp; // v29k"], ["draft.ask || draft.retryLater || draft.blocked) return draft;", "draft.ask) return draft;"]], 'CX34'],
    ['scan-ignores-deadline', [["  const until = Math.min(started + LOCK_SCAN_MS, (planKeyStore.getStore() || {}).deadline || Infinity); // v29l", "  const until = started + LOCK_SCAN_MS; // v29l"]], 'CX36'],
    ['unread-not-left-behind', [["(prev.stuck || []).length + (prev.unreadable || []).length + (prev.notOurs || 0) + (prev.ambiguous", "(prev.stuck || []).length + (prev.notOurs || 0) + (prev.ambiguous"]], 'CX37'],
    ['count-past-deadline', [["l.count = Date.now() > until ? null : await approxCount(", "l.count = false ? null : await approxCount("]], 'CX38'],
    ['scan-skip-silent', [["      ...(scan.unchecked ? { lockCheck:", "      ...(false ? { lockCheck:"]], 'CX36'],
    ['later-blames-others', [["'after the job'} (by you or someone else), so I left", "'by someone else after the job'}, so I left"]], 'CX39'],
    ['zero-forgets-unknown', [["    const lockedUnknown = scan.locked.some((l) => l.count == null); // v29p", "    const lockedUnknown = false; // v29p"]], 'CX40'],
    ['card-drops-lockcheck', [[" + (r.lockCheck ? ` (${String(r.lockCheck)", " + (false ? ` (${String(r.lockCheck)"]], 'CX40'],
    ['card-drops-locked', [["  const lm = /^(.*?) match, but Jira's workflow/.exec(", "  const lm = /^NEVER$/.exec("]], 'CX41'],
    ['jobs-drop-locked', [["${lk ? `, ${lk}` : ''}. (Details are sealed", "${false ? `, ${lk}` : ''}. (Details are sealed"]], 'CX41'],
    ['status-drops-lockcheck', [["...(plan.lockCheck && plan.status === 'planned' ?", "...(false ?"]], 'CX41'],
    ['running-line-empty', [["    : p.status === 'jira-working' ? 'Jira is still working on it' : ''; // v29r", "    : ''; // v29r"]], 'CX42'],
    ['cut-drops-locked', [["rs.length <= 400 || !L ||", "true ||"]], 'CX42'],
    ['card-drops-example', [["(pv ? 420 : Math.max(420, base.length + 125))", "420"]], 'CX42'],
    ['throttle-silent', [["if (plan.throttled) line += ' Jira is limiting", "if (false) line += ' Jira is limiting"]], 'CX43'],
    ['throttle-next-silent', [[": plan.throttled ? 'Jira asked me to slow down.", ": false ? 'Jira asked me to slow down."]], 'CX43'],
    ['outside-ignores-person', [["(!src.author || (x.h.author || {}).accountId === src.author)", "true"]], 'CX46'],
    ['outside-overwrites-later', [["  if (!since.length) return { before };", "  if (true) return { before };"]], 'CX59'], // v31k47: labels bypass this path; CX59 (non-label) is the test that sees it
    ['outside-stores-person', [["...(person ? { value: { fingerprint: fingerprint(salt, person.accountId) } } : {}),", "...(person ? { value: { fingerprint: fingerprint(salt, person.accountId), who: person.accountId } } : {}),"]], 'CX46'],
    ['label-set-ignored', [["JSON.stringify(b.set ? { update: { labels: [...(b.remove", "JSON.stringify(false ? { update: { labels: [...(b.remove"]], 'CX46'],
    ['first-sam-wins', [["    if (pick.length > 1) {\n      const ex = new Map(", "    if (false) {\n      const ex = new Map("]], 'CX47'],
    ['labels-whole-set', [["JSON.stringify(b.set ? { update: { labels: [...(b.remove || []).map((l) => ({ remove: l })), ...(b.add || []).map((l) => ({ add: l }))] } } :", "JSON.stringify(b.set ? { fields: { labels: b.set } } :"]], 'CX48'],
    ['status-by-name', [["...(b.id ? { statusId: b.id } : {})", "...({})"]], 'CX49'],
    ['outside-two-step', [["  if (wantId) { await noteNearest(plan, key, list, String((plan.value || {}).name || want)); return 'refused:no-path'; }\n", "\n"]], 'CX50'],
    ['already-after-since', [["  if (!add.length && !remove.length) return { already: true, before: { ...before, set: now } };", "  if (false) return { already: true, before: { ...before, set: now } };"]], 'CX51'], // v31k47: labels go through planRevertOutsideLabels
    ['outside-row-generic', [["    if (isUndo && src.outside) return outsideUndoRow(", "    if (false) return outsideUndoRow("]], 'CX52'],
    ['one-search-page', [["  } while (token && ids.length <= max);", "  } while (false);"]], 'CX53'],
    ['paging-no-guard', [["    if (token && (token === prev || !(body.issues || []).length || ++pages > 200)) return { stuck: true, ids };\n", "\n"]], 'CX53'],
    ['no-name-tags', [["for (const [acc, n] of list) label.set(acc, `${n} [${personTag(acc, len)}]`);", "for (const [acc, n] of list) label.set(acc, n);"]], 'CX54'],
    ['row-without-wrote', [["  if (!sure && !(p.wroteMaybe || []).includes(String(x.id))) return", "  if (false) return"]], 'CX51'],
    ['since-ignored', [["  const since = entries.slice(0, oldest).filter((x) => !hit(x));", "  const since = [];"]], 'CX59'],
    ['unnamed-is-nobody', [["  if (!anyChange) return", "  if (!changers.size) return"]], 'CX55'],
    ['feb30-accepted', [["day < 1 || day > dim ||", "day < 1 ||"]], 'CX56'],

    ['wc-no-undo-hint', [["      undo.push(hint);\n", "\n"]], 'CX57'],
    ['wc-hint-window-tight', [["const s = g.first, u = g.last;", "const s = g.first + 1, u = g.last;"]], 'CX57'],
    ['wc-app-unmarked', [["${g.app ? ' (an app or automation account, not a person)' : ''} changed the", " changed the"]], 'CX57'],
    ['wc-label-plain', [["const labelOf = (g) => (plabel.has(g.acc) ? plabel.get(g.acc) : g.name);", "const labelOf = (g) => g.name;"]], 'CX58'],
    ['wc-hint-padded', [["      const s = g.first, u = g.last;", "      const s = g.first - 1000, u = g.last + 1000;"]], 'CX61'],
    ['wc-hint-plus-one', [["      const s = g.first, u = g.last;", "      const s = g.first, u = g.last + 1;"]], 'CX61'],
    ['no-item-lock', [["        if (src && src.outside) {\n          const got = await Promise.all(", "        if (false) {\n          const got = await Promise.all("]], 'CX63'],
    ['refused-hides-written', [["const writtenIds = new Set(kind === 'undo' && (p.source || {}).outside ?", "const writtenIds = new Set(false ?"]], 'CX71'],
    ['edge-counted', [["  const since = entries.filter((e) => toMs(e.h.created) >= ran); // newest first", "  const since = entries.filter((e) => toMs(e.h.created) >= ran - 2000); // newest first"]], 'CX72'],
    ['lock-one-slot', [["last = Math.floor((now + ITEM_HOLD_MS) / ITEM_SLOT_MS);", "last = first;"]], 'CX63'],
    ['tie-by-time-only', [["out[k].sort((a, b) => toMs(b.created) - toMs(a.created) || pos.get(b) - pos.get(a));", "out[k].sort((a, b) => toMs(b.created) - toMs(a.created));"]], 'CX67'],
    ['refusal-keeps-maybe', [["            if (refusedNow.size) plan.wroteMaybe =", "            if (false) plan.wroteMaybe ="]], 'CX68'],
    ['leftalone-first', [["    if (isUndo && src.outside) return outsideUndoRow(x, entries, src, p, b, cut); // v30d/v31e: write evidence before \"left alone\"\n    if (leftAlone.has(String(x.key)) || leftAlone.has(String(x.id))) return { key: x.key, note: 'Someone changed it after the job, so the undo left it alone.' };", "    if (leftAlone.has(String(x.key)) || leftAlone.has(String(x.id))) return { key: x.key, note: 'Someone changed it after the job, so the undo left it alone.' };\n    if (isUndo && src.outside) return outsideUndoRow(x, entries, src, p, b, cut); // v30d/v31e: write evidence before \"left alone\""]], 'CX70'],
    ['status-no-id-guess', [["      if (src.outside && !b.id) return 'refused:no-status-id';\n", "\n"]], 'CX68'],
    ['no-premark', [["          if (going.length) { plan.wroteMaybe = [...new Set([...(plan.wroteMaybe || []), ...going])].slice(-5000); await savePlan(rand, plan); }\n", "\n"]], 'CX69'],
    ['tag-before-real-name', [["const tagged = !realName.length && tm ?", "const tagged = tm ?"], ["const exact = realName.length ? realName.map(([acc]) => [acc, label.get(acc)]) : tagged;", "const exact = tagged.length ? tagged : realName.map(([acc]) => [acc, label.get(acc)]);"]], 'CX64'],
    ['row-hides-others', [["    changedLater: since.length > 1 || (edge.length > 0 ? null : false),", "    changedLater: false,"]], 'CX65'],
    ['wrote-after-confirm', [["            wroteNow.add(String(x.id)); // v31b", "            // v31b"]], 'CX66'],
    ['wrote-by-key', [["            wroteNow.add(String(x.id)); // v31b", "            wroteNow.add(String(x.key)); // v31b"]], 'CX74'],
    ['no-pend-mark', [["  if (await foreignPending(id, owner)) return null;\n", "\n"], ["  if (await foreignPending(id, owner)) { await Promise.all(taken.map((k) => kvs.delete(k).catch(() => {}))); return null; }\n", "\n"]], 'CX73'],
    ['refusal-clears-pend', [["const settled = freshMaybe.has(id) && (wroteNow.has(id) || refusedNow.has(id));", "const settled = wroteNow.has(id) || refusedNow.has(id);"]], 'CX75'],
    ['zero-plan-offered', [["  if (!toPut && !already && !unwitnessed) {\n    const lk = laterIds.length", "  if (false) {\n    const lk = laterIds.length"]], 'CX78'],
    ['already-unnamed', [["${ak.length ? `: ${ak.join(', ')}${already > ak.length ? ', ...' : ''}` : ''}; the run", "; the run"]], 'CX51'], // v31k47: CX81 is now a same-label 'changed again' case; CX51 names the already-back item
    ['already-terminal', [["  if (!toPut && !already && !unwitnessed) {", "  if (!toPut && !unwitnessed) {"]], 'CX79'],
    ['witness-ignored', [["  if (!toPut && !already && !unwitnessed) {", "  if (!toPut && !already) {"]], 'CX80'],
    ['maybe-cleared-on-wrote', [["plan.wroteMaybe = (plan.wroteMaybe || []).filter((k) => !(wroteNow.has(k) && freshMaybe.has(k)));", "plan.wroteMaybe = (plan.wroteMaybe || []).filter((k) => !plan.wrote.includes(k));"]], 'CX77'],
    ['success-clears-pend', [["const settled = freshMaybe.has(id) && (wroteNow.has(id) || refusedNow.has(id));", "const settled = wroteNow.has(id) || (refusedNow.has(id) && freshMaybe.has(id));"]], 'CX73'],
    ['refused-by-key', [["  if (kind === 'undo' && (p.source || {}).outside) { refusedSet.clear();", "  if (false) { refusedSet.clear();"]], 'CX71'],
    ['pend-expiry-ignored', [["  return who !== owner && Number(exp) > Date.now();", "  return who !== owner;"]], 'CX76'],
    ['huge-span', [["Number.isFinite(ms) && ms <= 3650 * 86400000 ? now - ms : null", "now - ms"]], 'CX56'],
    ['plan-raw-error', [["catch (e) { const f = friendlySearchError(e); if (f) return f; throw e; } // v29 plans", "catch (e) { throw e; } // v29 plans"]], 'CX19'],
    ['departed-counted-done', [["      head = `Verified in Jira just now: ${Math.max(0,", "      const head2 = `Verified in Jira just now: ${Math.max(0,"]], 'CX2'],
    ['big-left-skipped', [["  if (finished && plan.frozenN) {", "  if (finished && plan.frozenN && plan.frozenN <= 5000) {"]], 'CX3'],
    ['refused-listed', [[".filter((x) => writtenIds.has(String(x.id)) || (!refusedSet.has(String(x.id)) && !refusedSet.has(String(x.key))));", ".filter(() => true);"]], 'CX4'],
    ['delta-as-state', [["    if (delta) {", "    if (false) {"]], 'CX6'],
    ['card-all-or-nothing', [["  const lines = (Array.isArray(r.preview) ? r.preview : []).slice(0, 3).map((l) => (l.length > 110 ? `${l.slice(0, 107)}...` : l));\n  let pv = '';\n  for (const l of lines) { const next = pv ? `${pv.slice(0, -1)}; ${l}.` : ` For example: ${l}.`; if ((base + next).length > (pv ? 420 : Math.max(420, base.length + 125))) break; pv = next; } // v29r: one example always fits\n  return base + pv;\n", "  const pv = Array.isArray(r.preview) && r.preview.length ? ` For example: ${r.preview.slice(0, 3).join('; ')}.` : '';\n  return pv && (base + pv).length <= 420 ? base + pv : base;\n"]], 'CX7'],
    ['left-cached', [["    for (let k = 0; k < pieces && Date.now() < stopAt; k++) {", "    for (let k = 0; k < pieces && Date.now() < stopAt && typeof plan.leftBy[plan.leftPos] !== 'number'; k++) {"]], 'CX9'],
    ['refused-departed-done', [["        const lack = (await collectIds(`${inSet} AND ${needsClause(plan)}`, SHARD)).ids;", "        const lack = (await collectIds(`${inSet} AND ${needsClause(plan)}${(plan.skipKeys || []).length ? ` AND issue not in (${plan.skipKeys.join(',')})` : ''}`, SHARD)).ids;"]], 'CX10'], // v31k42: re-anchored (v31k41 counts by ids)
    ['undo-ignores-later', [["    const skipU = undoSkip.has(String(x.key)) || undoSkip.has(String(x.id));", "    const skipU = false;"]], 'CX11'],
    ['no-chain', [["    if ((match.kind || 'labels') !== 'status') return e;", "    return e;"]], 'CX12'],
    ['reverse-needs-from', [["String(it.toString ?? '') === String(j.fromString ?? '')); // v27", "String(it.toString ?? '') === String(j.fromString ?? '') && String(it.fromString ?? '') === String(j.toString ?? '')); // v27"]], 'CX13'],
    ['refused-only-shown', [["  if (!refsAll.some((r) => !refusedSet.has(String(r)))) return", "  if (false) return"]], 'CX14'],
    ['cut-shown-as-now', [["    if (cut) return {", "    if (false) return {"]], 'CX15'],
    ['chain-any-author', [["x !== cur && who(x) === who(e) && toMs(x.h.created)", "x !== cur && toMs(x.h.created)"]], 'CX16'],
    ['mixed-age-as-now', [["      const allNow = stamps.length === pieces && stamps.every((x) => x >= callStart);", "      const allNow = true;"]], 'CX17'],
  ];
  for (const c of cxControls) {
    const res = await inChild('runCodexSuite', mutantMany('cx-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  trReal = await inChild('runTrailSuite', makeSandbox('real-tr'));
  trControls = [
    ['before-wrong', [["    return { key: x.key, before: trailCut(job.it.fromString), after: trailCut(jobEnd.it.toString), at: t,\n      undoneAt", "    return { key: x.key, before: trailCut(job.it.toString), after: trailCut(jobEnd.it.toString), at: t,\n      undoneAt"]], 'TR1'],
    ['no-link', [["  return link ? { ...r, changesPage: link,", "  return link && false ? { ...r, changesPage: link,"]], 'TR2'],
    ['hidden-not-counted', [["  const hidden = refs.length - items.length;", "  const hidden = 0;"]], 'TR3'],
    ['undo-not-shown', [["      undoneAt: undo ? toMs(undo.h.created) : null, now: trailCut(newest.it.toString)", "      undoneAt: null, now: trailCut(newest.it.toString)"]], 'TR4'],
    ['undo-no-window', [["  plan.firstAppliedAt ||= Date.now(); plan.lastAppliedAt = Date.now(); // v24", "  // v24"]], 'TR4'],
    ['undo-takes-original', [["(isUndo ? (!orig || (toMs(e.h.created) > toMs(origEnd.h.created) && reverses(orig.it, e.it))) :", "(isUndo ? true :"]], 'TR4b'],
    ['none-visible-shown', [["  if (refsAll.length && !items.length && !(await seesAnyOf(refsAll))) return", "  if (false) return"]], 'TR8'],
    ['comment-items-lost', [["  const refsAll = kind === 'comment' ||", "  const refsAll = false ||"]], 'TR6'],
    ['any-id-accepted', [["  if (!p || !(p.chunks > 0)) return { notFound:", "  if (false) return { notFound:"]], 'TR7'],
    ['delete-page-generic', [["  if (kind === 'delete') return { ...head, what: JOB_NAMES.delete,", "  if (false) return { ...head, what: JOB_NAMES.delete,"]], 'TR9'] // v31k46
  ];
  for (const c of trControls) {
    const res = await inChild('runTrailSuite', mutantMany('tr-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  fzReal = await inChild('runFreezeSuite', makeSandbox('real-fz'));
  fzControls = [
    ['not-frozen', [["function keepFrozen(plan, issues) {\n  const fz = plan.__frozen;\n  if (!fz) return issues;", "function keepFrozen(plan, issues) {\n  return issues;"]], 'FZ1'],
    ['left-not-named', [["      line += ` ${left} approved item(s) changed after the plan", "      void ` ${left} approved item(s) changed after the plan"]], 'FZ2'],
    ['no-rand-on-load', [["  if (plan && typeof plan === 'object') Object.defineProperty(plan, '__rand',", "  if (false) Object.defineProperty(plan, '__rand',"]], 'FZ4'],
    ['no-card-preview', [["  return base + pv;\n", "  return base;\n"]], 'FZ5'],
    ['no-preview', [["    const preview = firstPage.slice(0, 5).map((i) => previewLine(draft, i));", "    const preview = [];"]], 'FZ3']
  ];
  for (const c of fzControls) {
    const res = await inChild('runFreezeSuite', mutantMany('fz-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  akReal = await inChild('runAttackFixSuite', makeSandbox('real-ak'));
  akControls = [
    ['undo-fields-readable', [["'source.find', 'source.value.fields'];", "'source.find'];"]], 'AK1'],
    ['status-no-lock', [["  if (!(await takeLock(planId, plan, { forward: false }))) return { planId, status: plan.status, busy: true,", "  if (false) return { planId, status: plan.status, busy: true,"]], 'AK2'],
    ['lock-steals', [['{ slot++; continue; }', '{ await kvs.delete(key).catch(() => {}); continue; }']], 'AK3'],
    ['lock-no-scan', [['    if (live) { await kvs.delete(key).catch(() => {}); return false; }', '    if (false) { await kvs.delete(key).catch(() => {}); return false; }']], 'AK9'],
    ['lock-read-fail-open', [['kvs.get(lockSlot(rand, i)).catch(() => LOCK_READ_FAILED)', 'kvs.get(lockSlot(rand, i)).catch(() => undefined)']], 'AK10'],
    ['lock-six-slots', [['const LOCK_SLOTS = 24;', 'const LOCK_SLOTS = 6;']], 'AK11'],
    ['undone-mark-ignored', [['  if (!closed) {\n    if (!plan.undoPlanId) return null;', '  if (true) {\n    if (!plan.undoPlanId) return null;']], 'AK12'],
    ['forward-lock-ignores-mark', [['    if (closed) { await dropLock(planId); return false; }', '    if (false) { await dropLock(planId); return false; }']], 'AK13'],
    ['undo-start-no-close', [['    await kvs.set(undoneKey(plan.srcRand), Date.now(), TTL30); plan.closedSource = true;', '    plan.closedSource = true;']], 'AK13'],
    ['jira-time-parsed-as-date', [["jiraTime(q.updated) || Date.now()", "Date.parse(q.updated || '') || Date.now()"]], 'AK19'],
    ['status-moves-window-to-now', [["  // v31k18b (fourth Codex audit #1): no longer moved to \"now\" here - pollTasks sets the job's end from Jira's own finish time.", "  if ((plan.newlyChanged || []).length) plan.lastAppliedAt = Date.now();"]], 'AK19'],
    ['stale-undo-runs', [["    if ((plan.srcChunks !== undefined && (sp.chunks || 0) > plan.srcChunks) || (plan.srcChanged !== undefined && (sp.changedCount || 0) > plan.srcChanged) || (plan.srcPos !== undefined && (sp.pos || 0) > plan.srcPos)) return 'stale';\n", '']], 'AK20'],
    ['stale-undo-runs-bulk', [["    if ((plan.srcChunks !== undefined && (sp.chunks || 0) > plan.srcChunks) || (plan.srcChanged !== undefined && (sp.changedCount || 0) > plan.srcChanged) || (plan.srcPos !== undefined && (sp.pos || 0) > plan.srcPos)) return 'stale';\n", '']], 'AK26'],
    ['stale-ignores-pos', [[' || (plan.srcPos !== undefined && (sp.pos || 0) > plan.srcPos)) return \'stale\';', ") return 'stale';"]], 'AK31'],
    ['restore-no-close', [["  if (plan.srcRand && !plan.closedSource) { // v31k19: starting a restore", "  if (false && plan.srcRand && !plan.closedSource) { // v31k19: starting a restore"]], 'AK25'],
    ['create-undo-no-close', [['source: planKey(fromId), srcRand: planKey(fromId), srcChunks: src.chunks || 0, srcPos: src.pos || 0, srcChanged: src.changedCount || 0,', 'source: planKey(fromId),']], 'AK29'],
    ['list-end-always-now', [['    if (postedNow || changedNow) plan.lastAppliedAt = Date.now();', '    if (true) plan.lastAppliedAt = Date.now();']], 'AK30'],
    ['gaveup-end-is-now', [["      t.provisionalEnd = Math.min(Date.now(), (Date.parse(t.submittedAt || '') || Date.now()) + 60 * 60 * 1000);", '      t.provisionalEnd = Date.now();']], 'AK15'],
    ['unknown-frees-slots', [['      if (silent < 14 * 24 * 3600 * 1000) { running++; continue; }', '      if (silent < 14 * 24 * 3600 * 1000) { continue; }'], ['    if (!plan.bulkUnavailable && canBulk(plan) && occupied < BULK_MAX_TASKS && remaining - inFlight.size > BULK_MIN) {\n      bulk = await submitBulk(plan, BULK_MAX_TASKS - occupied, inFlight);', '    if (!plan.bulkUnavailable && canBulk(plan) && running < BULK_MAX_TASKS && remaining - inFlight.size > BULK_MIN) {\n      bulk = await submitBulk(plan, BULK_MAX_TASKS - running, inFlight);']], 'AK28'],
    ['comment-done-ignored', [['    if (postedNow || changedNow) plan.lastAppliedAt = Date.now();', '    if (changedNow) plan.lastAppliedAt = Date.now();']], 'AK32'],
    ['confirm-end-ignored-both', [['      if (seenAt) plan.lastAppliedAt = Math.max(plan.lastAppliedAt || 0, seenAt);', '      if (false) plan.lastAppliedAt = 0;'], ['    else if (seenAt) plan.lastAppliedAt = Math.max(plan.lastAppliedAt || 0, seenAt);', '    else if (false) plan.lastAppliedAt = 0;']], 'AK40'],
    ['clock-from-first-failure', [["      const silent = Date.now() - (Date.parse(t.submittedAt || '') || t.unknownSince);", '      const silent = Date.now() - t.unknownSince;']], 'AK33'],
    ['empty-task-moves-end', [['      if (!listed || q.processedAccessibleIssues.length > 0) plan.lastAppliedAt = Math.max(', '      plan.lastAppliedAt = Math.max(']], 'AK34'],
    ['create-undo-asks-continue', [["    if (src.kind === 'create' && ((src.inflight || []).length || src.settling)) {", '    if (false) {'], ["      if (src.kind === 'request' && ((src.inflight || []).length || src.settling || (src.retry || []).length)) return { ask:", '      if (((src.inflight || []).length || src.settling)) return { ask:']], 'AK35'],
    ['move-failed-read-is-final', [["      if (q.status !== 200 && Date.now() - (task.at || 0) < 14 * 24 * 3600 * 1000) return {", '      if (false) return {']], 'AK36'],
    ['retry-blocks-create-undo', [["      if (src.kind === 'request' && ((src.inflight || []).length || src.settling || (src.retry || []).length)) return { ask:", '      if (((src.inflight || []).length || src.settling || (src.retry || []).length)) return { ask:']], 'AK37'],
    ['comment-confirm-moves-end', [['const postedNow = (plan.done || 0) - confirmedOld > doneBefore;', 'const postedNow = (plan.done || 0) > doneBefore;']], 'AK38'],
    // v31k25: 'confirm-end-ignored' became 'confirm-end-ignored-both' (the end time now also moves in the confirmation save).
    ['confirm-end-is-now', [['    else if (seenAt) plan.lastAppliedAt = Math.max(plan.lastAppliedAt || 0, seenAt);', '    else if (seenAt) plan.lastAppliedAt = Date.now();']], 'AK38'],
    ['confirm-picks-oldest', [['  const pick = (inJob.length ? inJob : hits)[0]; // newest first', '  const pick = (inJob.length ? inJob : hits)[(inJob.length ? inJob : hits).length - 1];']], 'AK47'],
    ['worklog-confirm-counts', [["(kind === 'worklog' ? confirmedOld : 0)", '0']], 'AK42'],
    ['undo-ignores-stamp', [['  if (src.commentStamp) {', '  if (false) {']], 'AK43'],
    ['stamp-not-kept-for-undo', [[' commentStamp: src.commentStamp,', ''], ["  if (plan.sourceKind === 'comment' && src && !src.commentStamp && plan.srcRand && !(plan.source || {}).stampChecked) {", '  if (false) {']], 'AK43'],
    ['stamp-not-sent', [['...(plan.commentStamp ? { properties:', '...(false ? { properties:']], 'AK43'],
    ['lookup-throw-counts', [['try { there = kind === \'worklog\' ? await worklogAlreadyThere(plan, id, me) : await commentAlreadyThere(plan, id, me); } catch { there = null; }', 'there = kind === \'worklog\' ? await worklogAlreadyThere(plan, id, me) : await commentAlreadyThere(plan, id, me);']], 'AK44'],
    ['confirm-ignores-stamp', [['  if (plan.commentStamp) {\n    // v31k24 (tenth', '  if (false) {\n    // v31k24 (tenth']], 'AK45'],
    // v31k34: since v31k31 every copy is read again and compared right before its delete, so the list-time filter alone is
    // a request-saver, not the guard - this control removes BOTH edit checks (the filter and the re-read compare).
    ['edited-comment-deleted', [['    const unedited = copies.filter((c) => canonAdf(c.body) === canonAdf(adf(src.text)));', '    const unedited = copies;'], ['      if (canonAdf(nowC.body) !== canonAdf(adf(src.text))) { editedSince++; continue; }', '      if (false) { editedSince++; continue; }']], 'AK46'],
    ['later-as-not-ours', [["          else if (r.skip === 'changed-later') { plan.later =", "          else if (false) { plan.later ="]], 'AK46'], // v31k36: re-anchored (the branch now also names a lost delete)
    ['list-putback-forces', [['  if (LIST_UNDO[undoPlan.sourceKind]) return { nothingToUndo:', '  if (false) return { nothingToUndo:']], 'AK46'],
    ['ambiguous-deletes', [["  if (inWindow.length > 1) return { skip: 'ambiguous' };", "  if (false) return { skip: 'ambiguous' };"]], 'AK41'],
    ['one-page-only', [['    if (all.length === total0) return { all };', '    return { all };']], 'AK48'],
    ['no-stamp-recovery', [["  if (plan.sourceKind === 'comment' && src && !src.commentStamp && plan.srcRand && !(plan.source || {}).stampChecked) {", '  if (false) {']], 'AK49'],
    ['scan-trusts-shift', [['(total0 !== null && total !== total0)', 'false'], ["    if (all.length > total0 || !list.length) return { status: 'unsteady' };", '    if (!list.length) return { all };']], 'AK50'], // v31k29b: also turns a short read into "the whole list" (v31k31: my v31k29b note that the total check was redundant was wrong - Codex audit 17 #2; scan-total-only covers it alone)
    ['recovery-failure-guesses', [['    else identityUnknown = true;', '    else identityUnknown = false;']], 'AK51'],
    ['legacy-first-page-only', [['  const inWindow = sc.all.filter(', '  const inWindow = sc.all.slice(0, 50).filter(']], 'AK52'],
    ['canon-text-only', [['    const unedited = copies.filter((c) => canonAdf(c.body) === canonAdf(adf(src.text)));', '    const unedited = copies.filter((c) => adfText(c.body).trim() === String(src.text).trim());'], ['      if (canonAdf(nowC.body) !== canonAdf(adf(src.text))) { editedSince++; continue; }', '      if (adfText(nowC.body).trim() !== String(src.text).trim()) { editedSince++; continue; }']], 'AK53'], // v31k34: both checks
    ['too-many-as-refusal', [["    if (sc.status === 'too-many') return { skip: 'too-many' }; // v31k26", "    if (sc.status === 'too-many') return { result: 'refused:too-many-comments' }; // v31k26"]], 'AK54'],
    ['offer-for-lists', [[' && !LIST_UNDO[plan.sourceKind] ?', ' ?']], 'AK46'],
    ['one-read-absent', [['    const g = await findStampedComment(id, plan.commentStamp, me);\n    if (g.hit) return { at: toMs(g.hit.created) || 0 };\n    return g.none ? false : null;', '    return false;']], 'AK55'],
    ['undo-first-copy-only', [['    for (const c of unedited) {', '    for (const c of unedited.slice(0, 1)) {']], 'AK56'],
    ['extra-copies-silent', [["  if (plan.sourceKind === 'comment' && rc > (plan.done || 0)) line +=", '  if (false) line +=']], 'AK56'],
    ['copy-left-counted-done', [["      if (!ds.ok) return { result: okOrRefused(ds, 'no-delete-right'), removed, attempted: true, lost: lostAnswer(ds) }; // v31k28", '      if (!ds.ok) break; // v31k28']], 'AK59'], // v31k42: re-anchored
    ['removed-not-counted', [['          if (r.removed) plan.removedComments =', '          if (false) plan.removedComments =']], 'AK59'],
    ['cleanup-forgotten', [["          if ((r.skip === 'not-changed-by-job' && ((plan.cleanupStarted || []).includes(String(items[j].key)) || lostHere)) || r.skip === 'unsure' ||", "          if (r.skip === 'unsure' ||"]], 'AK61'],
    ['hidden-counted-undone', [["          if ((r.skip === 'not-changed-by-job' && ((plan.cleanupStarted || []).includes(String(items[j].key)) || lostHere)) || r.skip === 'unsure' ||", "          if (r.skip === 'not-changed-by-job' && ((plan.cleanupStarted || []).includes(String(items[j].key)) || lostHere)) plan.done++; else if (r.skip === 'unsure' ||"]], 'AK70'], // v31k33
    ['delete-404-as-removed', [["      if (ds.status === 404) return { skip: 'unsure', removed, attempted: true, lost: true };", '      if (ds.status === 404) { removed++; continue; }']], 'AK68'],
    ['legacy-delete-404-ok', [["  if (d.status === 404) return { skip: 'unsure', attempted: true, lost: true }; // v31k33", "  if (d.status === 404) return { result: 'ok', attempted: true }; // v31k33"]], 'AK69'],
    // v31k34 (twentieth Codex audit): each fix, broken on purpose, must fail its test.
    ['lost-delete-hidden', [[" || (r.result === 'ok' && lostHere)) {", ") {"]], 'AK73'],
    ['worklog-edit-ignored', [['  if (edited(w)) return { skip: \'changed-later\' };', '  if (false) return { skip: \'changed-later\' };'], ['  if (edited(await g.json())) return { skip: \'changed-later\' };', '  if (false) return { skip: \'changed-later\' };']], 'AK89'], // v31k42
    ['comment-touch-ignored', [['    for (let i = unedited.length - 1; i >= 0; i--) if (touchedSince(unedited[i])) unedited.splice(i, 1);', ''], ['      if (touchedSince(nowC)) { editedSince++; continue; } // v31k46: edited between the list read and now (any edit)', '']], 'AK90'], // v31k46
    ['worklog-stamp-ignored', [['(src.worklogStamp ? hasStamp(x, src.worklogStamp) : Date.parse(x.started) === Date.parse(src.started))', 'Date.parse(x.started) === Date.parse(src.started)']], 'AK91'], // v31k46
    ['fresh-undo-forgets', [['      if (pv && !pv.broken) carry =', '      if (false) carry =']], 'AK79'], // v31k36
    ['lost-edited-unnamed', [['            if (lostHere && !(plan.unconfirmedGone', '            if (false && !(plan.unconfirmedGone']], 'AK80'], // v31k36
    ['killed-call-not-lost', [["    if (['comment', 'worklog', 'link'].includes(plan.sourceKind)) plan.lostDelete", '    if (false) plan.lostDelete']], 'AK77'], // v31k35
    ['worklog-404-ok', [['  return deleteByRule(route`/rest/api/3/issue/${id}/worklog/${w.id}`);', "  { const d = await api.asUser().requestJira(route`/rest/api/3/issue/${id}/worklog/${w.id}`, { method: 'DELETE' }); return { result: d.ok || d.status === 404 ? 'ok' : okOrRefused(d) }; }"]], 'AK74'],
    ['link-404-ok', [['  return deleteByRule(route`/rest/api/3/issueLink/${l.id}`);', "  { const d = await api.asUser().requestJira(route`/rest/api/3/issueLink/${l.id}`, { method: 'DELETE' }); return { result: d.ok || d.status === 404 ? 'ok' : okOrRefused(d) }; }"]], 'AK75'],
    ['putback-ignores-unconfirmed', [['  if (!keys.length && uns.length) return', '  if (false && uns.length) return']], 'AK76'],
    ['partial-unnamed', [['  if (uns.length) line +=', '  if (false) line +=']], 'AK71'],
    ['legacy-no-deadline', [["  if (Date.now() - t2 > 25000) return { result: 'retry:slow' };", '  //']], 'AK72'],
    ['delete-without-reread', [["      if (canonAdf(nowC.body) !== canonAdf(adf(src.text))) { editedSince++; continue; }", '']], 'AK62'],
    ['legacy-delete-without-reread', [["  if (canonAdf(gj.body) !== canonAdf(adf(src.text))) return { skip: 'changed-later' };", '']], 'AK63'], // v31k46: re-anchored (read once into gj)
    ['reread-404-as-gone', [["      if (gs.status === 404) return { skip: 'unsure', removed, attempted: sent };", '      if (gs.status === 404) continue;']], 'AK64'], // v31k32
    ['legacy-reread-404-ok', [["  if (g.status === 404) return { skip: 'unsure' }; // v31k32/v31k33", "  if (g.status === 404) return { result: 'ok' }; // v31k32/v31k33"]], 'AK65'], // v31k42: anchored on the older-job line only
    // v31k34: 'failed-read-starts-cleanup' (AK66) retired. Since v31k33 nothing is counted undone without Jira's own 2xx, so
    // marking a failed read as a started cleanup can no longer credit anything; it only picks which of two non-counting
    // names the item gets. The harm it guarded is caught by hidden-counted-undone (AK70), cleanup-forgotten (AK61) and
    // lost-delete-hidden (AK73). AK66 itself still runs and still requires 0 deletes and no "Undone: 1 of 1".
    ['no-deadline-before-write', [["      if (Date.now() - t1 > 25000) return { result: 'retry:slow', removed, attempted: sent }; // v31k32 (#3)", '      // (#3)']], 'AK67'],
    ['scan-total-only', [['(total0 !== null && total !== total0)', 'false']], 'AK50'], // v31k31 (seventeenth Codex audit #2): total0 is reset every page, so this check alone matters - kept as its own control
    ['edited-copy-unnamed', [["    if (editedSince || unedited.length < copies.length) return { skip: 'changed-later', removed, attempted: removed > 0 };", "    if (false) return { skip: 'changed-later', removed, attempted: removed > 0 };"]], 'AK60'],
    ['leftbehind-ignores-new', [[' + (prev.ambiguous || []).length + (prev.tooMany || []).length + (prev.unconfirmedGone || []).length);', ');']], 'AK57'],
    ['legacy-no-canon', [['  if (canonAdf(mine.body) !== canonAdf(adf(src.text))) return { skip: \'changed-later\' };', '  if (false) return { skip: \'changed-later\' };'], ['  if (canonAdf(gj.body) !== canonAdf(adf(src.text))) return { skip: \'changed-later\' };', '  if (false) return { skip: \'changed-later\' };']], 'AK58'], // v31k34: both checks (v31k46: re-anchored)
    ['legacy-move-task-ancient', [['      task.at ||= Date.now(); // v31k22', '      void 0; // v31k22']], 'AK39'],
    ['gives-up-after-one-day', [['      if (silent < 14 * 24 * 3600 * 1000) { running++; continue; }', '      if (silent < 24 * 3600 * 1000) { running++; continue; }']], 'AK23'],
    ['source-read-fail-is-gone', [['  let sp;\n  try { sp = await kvs.get(`plan:${plan.srcRand}`); } catch (e) { return false; }', '  let sp;\n  sp = await kvs.get(`plan:${plan.srcRand}`).catch(() => undefined);']], 'AK21'],
    ['dead-at-one-day-for-ak22', [['      if (silent < 14 * 24 * 3600 * 1000) { running++; continue; }', '      if (silent < 24 * 3600 * 1000) { running++; continue; }']], 'AK22'],

    ['planner-no-reread', [['      src = fresh;\n      const g = await undoGate(src); if (g) return g;', '      void fresh;']], 'AK14'],
    ['gaveup-records-nothing', [["      if (plan.kind !== 'delete') for (const id of (t.ids || [])) (plan.newlyChanged ||= []).push(String(id));\n      t.idsRecorded = true;", '      t.idsRecorded = true;']], 'AK15'],
    ['task-window-not-extended', [["      if (!listed || q.processedAccessibleIssues.length > 0) plan.lastAppliedAt = Math.max(plan.lastAppliedAt || 0, jiraTime(q.updated) || Date.now());", '']], 'AK16'],
    ['chunk-records-keys', [['(plan.newlyChanged ||= []).push(String(batch[j].id || batch[j].key));', '(plan.newlyChanged ||= []).push(batch[j].key);']], 'AK17'],
    ['changed-since-ignored', [['const changedSince = prev && prev.srcChanged !== undefined && (src.changedCount || 0) > prev.srcChanged;', 'const changedSince = false;']], 'AK18'],
    ['late-seal', [["  return s && plan && plan.status === 'planned'", "  return null && s && plan && plan.status === 'planned'"], ["s && s.k ? { sealed: sealWith(s.k, part) } : part", "part"]], 'AK4'],
    ['no-size-cap', [["    if (Buffer.byteLength(JSON.stringify(stored)) > 150000) return", "    if (false) return"]], 'AK5'],
    ['first-page-only', [["      if (j.isLast !== false || !(j.values || []).length) return { boards: out };", "      return { boards: out };"]], 'AK6'],
    ['status-no-reload', [["const fresh = await loadPlan(planId); return await jobStatusLocked(planId, fresh && !fresh.broken ? fresh : plan);", "return await jobStatusLocked(planId, plan);"]], 'AK7'],
    ['drop-any-lock', [["  if (cur === undefined || cur === null || String(cur).split('|')[1] !== h.owner) return;\n", ""]], 'AK8']
  ];
  for (const c of akControls) {
    const res = await inChild('runAttackFixSuite', mutantMany('ak-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  pvReal = await inChild('runPrivacySuite', makeSandbox('real-pv'));
  pvControls = [
    ['no-seal', [["    const sealedId = await sealNewPlan(r.planId, fresh.k);", "    const sealedId = r.planId;"], ["  return s && plan && plan.status === 'planned'", "  return null && s && plan && plan.status === 'planned'"], ["s && s.k ? { sealed: sealWith(s.k, part) } : part", "part"]], 'PV1'],
    ['missing-key-runs', [["    else plan.sealedNoKey = true;", "    else {}"]], 'PV2'],
    ['wrong-key-accepted', [["    if (k && !secret) return { ...plan, broken:", "    if (false) return { ...plan, broken:"]], 'PV3'],
    ['page-undoes-comment', [["    if (src.sealedNoKey && (src.kind === 'comment' ||", "    if (src.sealedNoKey && (false ||"]], 'PV4'],
    ['receipt-unsealed', [["'dupNames', 'lastReceipt', 'receipt',", "'dupNames', 'receipt',"]], 'PV5']
  ];
  for (const c of pvControls) {
    const res = await inChild('runPrivacySuite', mutantMany('pv-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  fmReal = await inChild('runFormsSuite', makeSandbox('real-fm'));
  fmControls = [
    ['choice-dropped', [["answer: a.answer || a.choice || ''", "answer: a.answer || ''"]], 'FM1'],
    ['form-name-ignored', [["  const pick = want ? forms.filter((f) => String(f.name || '').toLowerCase().includes(want)) : forms;", "  const pick = forms;"]], 'FM2']
  ];
  for (const c of fmControls) {
    const res = await inChild('runFormsSuite', mutantMany('fm-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  twReal = await inChild('runWordsSuite', makeSandbox('real-tw'));
  twControls = [
    ['shared-by-default', [["const wordShare = (share) => (share === 'everyone' ? [{ type: 'authenticated' }] : []);", "const wordShare = (share) => [{ type: 'authenticated' }];"]], 'TW1'],
    ['others-auto-used', [["      out.push({ phrase: p, meaning: f.jql, filterId: String(f.id), mine: !!(me && f.owner && f.owner.accountId === me),", "      out.push({ phrase: p, meaning: f.jql, filterId: String(f.id), mine: true,"]], 'TW2'],
    ['history-lost', [["      const history = `${String(cur.body.description || '').trim()}\\n${today()}: was ${cur.body.jql}`.trim().slice(-3800);", "      const history = '';"]], 'TW3'],
    ['forget-deletes', [["  'word-retire': (a) => runWordRename(a, WORD_RETIRED + a.phrase, 'retired'),", "  'word-retire': (a) => runWordDelete(a),"]], 'TW4'],
    ['bad-jql-saved', [["      if (k === 'meaning') return { ask: `Jira does not understand that meaning", "      if (false) return { ask: `Jira does not understand that meaning"]], 'TW5']
  ];
  for (const c of twControls) {
    const res = await inChild('runWordsSuite', mutantMany('tw-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  exReal = await inChild('runExportSuite', makeSandbox('real-ex'));
  exControls = [
    ['csv-unescaped', [["const csvCell = (v) => { const s = String(v ?? ''); return /[\",\\r\\n]/.test(s) ? `\"${s.replace(/\"/g, '\"\"')}\"` : s; };", "const csvCell = (v) => String(v ?? '');"]], 'EX1'],
    ['undo-keeps-file', [["    const r = await send(route`/rest/api/3/attachment/${a.attachmentId}`, undefined, 'DELETE');", "    const r = { ok: true };"]], 'EX2'],
    ['no-cap', [["  if (count > EXPORT_CAP || capped) return", "  if (false) return"]], 'EX3'],
    ['retry-attaches-twice', [["  if (plan.unsure || (plan.chunks || 0) > 1) {", "  if (false) {"]], 'EX4']
  ];
  for (const c of exControls) {
    const res = await inChild('runExportSuite', mutantMany('ex-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  atReal = await inChild('runAttachSuite', makeSandbox('real-at'));
  atControls = [
    ['csv-rows-wrong', [["rows: lines.filter((l) => l.trim()).length - 1,", "rows: lines.length,"]], 'AT1'],
    ['pdf-not-read', [["    parts.push(content.items.map((x) => x.str || '').join(' ').replace(/\\s+/g, ' ').trim());", "    parts.push('');"]], 'AT2'],
    ['guess-file', [["  if (pick.length !== 1) {", "  if (pick.length < 1) {"]], 'AT3'],
    ['size-unchecked', [["  if (a.size > ATT_MAX_BYTES) return", "  if (false) return"]], 'AT3']
  ];
  for (const c of atControls) {
    const res = await inChild('runAttachSuite', mutantMany('at-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  jbReal = await inChild('runJobsSuite', makeSandbox('real-jb'));
  jbControls = [
    ['unaccepted-listed', [["    if (!p.chunks) continue; // planned but never accepted: not a job", '']], 'JB1'],
    ['unsorted', [["  rows.sort((x, y) => y.when - x.when);", '']], 'JB1'],
    ['receipt-not-stored', [["    plan.lastReceipt = r; // stored with the plan (the job page and later status reads need it)\n", '']], 'JB1'],
    ['who-leaks', [["      isUndo: p.mode === 'undo' || !!p.source || !!(p.args || {}).source\n", "      isUndo: p.mode === 'undo' || !!p.source || !!(p.args || {}).source, ranBy: 'user-1'\n"]], 'JB2'],
    ['chat-undo-unseen', [["    if (p.undoPlanId && (byId.get(p.undoPlanId) || {}).status === 'done') (leftBy(byId.get(p.undoPlanId)) ? partly : undone).add(id);", '']], 'JB3']
  ];
  for (const c of jbControls) {
    const res = await inChild('runJobsSuite', mutantMany('jb-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  mvReal = await inChild('runMoveSuite', makeSandbox('real-mv'));
  mvControls = [
    ['move-resent', [["    if (task && !task.final) {\n      task.at ||= Date.now();", "    if (false) {\n      task.at ||= Date.now();"]], 'MV2'],
    ['move-unverified', [["    for (const id of inPlaceOf(now, mv)) { inPlace++;", "    for (const id of mv.ids) { inPlace++;"]], 'MV1'],
    ['undo-moves-all', [["ids: g.ids.filter((id) => moved.has(id)) })", "ids: g.ids })"]], 'MV3'],
    ['subtask-moved', [["  if (subs.length) return { ask:", "  if (false) return { ask:"]], 'MV4']
  ];
  for (const c of mvControls) {
    const res = await inChild('runMoveSuite', mutantMany('mv-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  cpReal = await inChild('runCopySuite', makeSandbox('real-cp'));
  cpControls = [
    ['copy-ignored', [["    if (String(payload.copyFrom || '').trim() && !String(payload.items || '').trim()) {", '    if (false) {']], 'CP1'],
    ['copy-dup-guard-on', [["createDuplicates: String(payload.createDuplicates || 'true') };", "createDuplicates: String(payload.createDuplicates || '') };"]], 'CP1'],
    ['copy-fields-dropped', [["        return clean(f.summary) + (extra ? ' | ' + extra : '');", '        return clean(f.summary);']], 'CP1'],
    ['att-not-copied', [["    if (plan.copyAtt && plan.pos >= plan.total && !(plan.retry || []).length && !(plan.inflight || []).length) await copyAttachments(plan, startedAt);\n", '']], 'CP4'],
    ['att-wrong-copy', [["(plan.attTargets ||= {})[okIdx[j]] = String(it.id);", "(plan.attTargets ||= {})[okIdx[j]] = String(body.issues[0].id);"]], 'CP4'],
    ['att-twice', [["      if (!names.has(x.name)) {", "      if (true) {"]], 'CP5'],
    ['copy-type-guessed', [["        if (ts.length > 1) return { ask:", '        if (false) return { ask:']], 'CP2']
  ];
  for (const c of cpControls) {
    const res = await inChild('runCopySuite', mutantMany('cp-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  clReal = await inChild('runCleanSuite', makeSandbox('real-cl'));
  clControls = [
    ['stale-never', [["return Number.isFinite(t) && t < cutoff;", 'return false;']], 'CL1'],
    ['dup-loose', [["const CLEAN_DUP = 0.8;", 'const CLEAN_DUP = 0.1;']], 'CL2'],
    ['done-included', [["const scope = '(' + jql + ') AND statusCategory != Done';", "const scope = '(' + jql + ')';"]], 'CL2'],
    ['unowned-wrong', [["const unowned = items.filter((i) => !(i.fields || {}).assignee);", 'const unowned = items;']], 'CL3']
  ];
  for (const c of clControls) {
    const res = await inChild('runCleanSuite', mutantMany('cl-' + c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  aControls = [
    ['plain-delete-erases', "return String(payload.permanent || '').toLowerCase() === 'true' ? listJob(payload, 'delete', context) : archiveJob(payload, 'archive');", "return listJob(payload, 'delete', context);", 'A1'],
    ['restore-not-verified', 'finished = plan.pos >= plan.total && retry === 0 && visible === sent.length && !plan.notSupported', 'finished = plan.pos >= plan.total && retry === 0 && !plan.notSupported', 'A2b'],
    ['unsupported-site-silent', "if (r.status === 403 || r.status === 412 || r.status === 400) { plan.notSupported = r.status; return false; }", "if (r.status === 403 || r.status === 412 || r.status === 400) { return false; }", 'A3']
  ];
  for (const c of aControls) {
    const res = await inChild('runArchiveSuite', mutant('a-' + c[0], c[1], c[2]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  zControls = [
    ['comment-429-skipped', "else if (r.startsWith('retry')) { if (!(plan.retry || []).includes(id)) plan.retry = [...(plan.retry || []), id]; plan.errors = [...(plan.errors || []), { id, result: r }].slice(-50); }", "else if (r.startsWith('retry')) { plan.errors = [...(plan.errors || []), { id, result: r }].slice(-50); }", 'Z1'],
    ['repost-blind', 'try { there = kind === \'worklog\' ? await worklogAlreadyThere(plan, id, me) : await commentAlreadyThere(plan, id, me); }', 'try { there = kind === \'worklog\' ? await worklogAlreadyThere(plan, id, me) : false; }', 'Z2'],
    ['delete-finished-subtracts', 'const sent = (await idsAt(plan, rand, 0, plan.pos)).filter((id) => !refusedIds.includes(String(id)));', 'const sent = (await idsAt(plan, rand, 0, plan.pos));', 'Z3'],
    ['words-not-tied-to-plan', 'const deleteWords = (n, rand) => `DELETE ${n} ${String(rand).slice(0, 4).toUpperCase()}`;', 'const deleteWords = (n, rand) => `DELETE ${n} X`;', 'Z4'],
    ['any-resolution', "allowed.find((a) => String(a.name).toLowerCase() === 'done') : undefined;", "(allowed.find((a) => String(a.name).toLowerCase() === 'done') || allowed[0]) : undefined;", 'Z5'],
    ['no-refusal-limit', 'if (list.length >= MAX_SKIP_KEYS) { plan.tooManyRefusals = true; return; }', 'if (false) { plan.tooManyRefusals = true; return; }', 'Z6'],
    ['jql-not-checked', 'return depth === 0 && !quote ? null :', 'return true ? null :', 'Z7'],
    ['fingerprint-salted-by-key', 'if (person) draft.storedValue = { fingerprint: fingerprint(salt, person.accountId) };', 'if (person) draft.storedValue = { fingerprint: fingerprint(rand, person.accountId) };', 'Z9']
  ];
  for (const c of zControls) {
    const res = await inChild('runZSuite', mutant('z-' + c[0], c[1], c[2]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  // Each control breaks ONE v7 safety property; its named test must go red.
  v7Controls = [
    ['no-typed-confirmation', "if (kind === 'delete' && String(payload.confirm || '').trim().replace(/\\s+/g, ' ').toUpperCase() !== plan.confirmPhrase) {", 'if (false) {', 'V6'],
    ['list-not-frozen', 'const batch = await idsAt(plan, rand, plan.pos, PARALLEL);', "const batch = ((await searchPage('(' + plan.jql + ') ORDER BY created DESC', ['id'], PARALLEL)).issues || []).map((i) => String(i.id));", 'V5'],
    ['person-stored', 'if (person) draft.storedValue = { fingerprint: fingerprint(salt, person.accountId) };', '', 'P2'],
    ['receipt-trusts-not-reread', 'const stillThere = await countExisting(sent);', 'const stillThere = 0;', 'V7b'],
    ['forces-extra-fields', "  if (missing) return 'refused:needs-fields';", '', 'V4'],
    ['guesses-a-person', 'const pick = exact.length ? exact : people;', 'const pick = (exact.length ? exact : people).slice(0, 1);', 'V3']
  ];
  for (const c of v7Controls) {
    const res = await inChild('runV7Suite', mutant('v7-' + c[0], c[1], c[2]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
  // Each control puts ONE attack finding back into the code; its named test must go red.
  attackControls = [
    ['finished-subtracts-refused', 'let finished = editableLeft <= 0 && !approx;', 'let finished = stillNeeding - refused <= 0 && !approx;', 'R1'],
    ['error-means-locked', "if (!em.ok) return { ...c, unchecked: true };", '', 'R2'],
    ['group-by-display-name', 'const g = groupBy ? groupKey(it.fields || {}, groupBy) : \'all\';', 'const g = groupBy ? groupValue(it.fields || {}, groupBy) : \'all\';', 'R3'],
    ['silent-group-cut', 'totalGroups: result.length, groupsShown: Math.min(50, result.length),', '', 'R4']
  ];
  for (const c of attackControls) {
    const res = await inChild('runAttackSuite', mutant('attack-' + c[0], c[1], c[2]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
} catch (err) {
  console.log(`INCONCLUSIVE: the test harness could not run (${err && err.stack || err}). No verdict on heavy.js.`);
  process.exit(2);
}

let bad = 0;
console.log('== real heavy.js');
for (const t of [...real, ...bulkReal, ...attackReal, ...v7Real, ...zReal, ...aReal, ...uReal, ...wReal, ...xReal, ...cReal, ...pReal, ...gReal, ...spReal, ...rvReal, ...txReal, ...rpReal, ...v10Real, ...r4Real, ...clReal, ...cpReal, ...mvReal, ...jbReal, ...atReal, ...exReal, ...twReal, ...fmReal, ...pvReal, ...akReal, ...fzReal, ...trReal, ...cxReal]) { console.log(`${t.pass ? 'PASS' : 'FAIL'}  ${t.name}${t.pass ? '' : '  -> ' + t.detail}`); if (!t.pass) bad++; }
const brokenFails = broken.filter((t) => !t.pass).map((t) => t.name);
console.log('== control: copy with the plan check removed (must FAIL somewhere)');
console.log(brokenFails.length ? `GOOD: control failed ${brokenFails.length} test(s): ${brokenFails.join(' | ')}` : 'BAD: control passed everything - the tests cannot catch a missing plan check');
if (!brokenFails.length) bad++;
console.log('== bulk controls: each broken copy must fail its named test');
for (const [name, , , want, got] of bulkControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , , want, got] of attackControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  attack control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , , want, got] of v7Controls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  v7 control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , , want, got] of zControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  z control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , , want, got] of aControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  archive control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of r4Controls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  review-4 control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of v10Controls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  v10 control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of cxControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  codex-case control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of trControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  trail control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of fzControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  freeze control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of akControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  review-5 control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of pvControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  privacy control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of fmControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  forms control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of twControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  team-word control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of exControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  export control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of atControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  attachment control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of jbControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  job-page control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of mvControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  move control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of cpControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  copy control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of clControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  cleanup control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of rpControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  one-card control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of txControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  text/read/chart control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of rvControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  review-3 control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of spControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  sprint control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of gControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  log/link/watch control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of pControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  parent/field control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of cControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  create control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of xControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  next-step control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , want, got] of wControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  review-2 control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
for (const [name, , , want, got] of uControls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  undo control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
const total = real.length + bulkReal.length + attackReal.length + v7Real.length + zReal.length + aReal.length + uReal.length + wReal.length + xReal.length + cReal.length + pReal.length + gReal.length + spReal.length + rvReal.length + txReal.length + rpReal.length + v10Real.length + r4Real.length + clReal.length + cpReal.length + mvReal.length + jbReal.length + atReal.length + exReal.length + twReal.length + fmReal.length + pvReal.length + akReal.length + fzReal.length + trReal.length + cxReal.length;
const nControls = 1 + bulkControls.length + attackControls.length + v7Controls.length + zControls.length + aControls.length + uControls.length + wControls.length + xControls.length + cControls.length + pControls.length + gControls.length + spControls.length + rvControls.length + txControls.length + rpControls.length + v10Controls.length + r4Controls.length + clControls.length + cpControls.length + mvControls.length + jbControls.length + atControls.length + exControls.length + twControls.length + fmControls.length + pvControls.length + akControls.length + fzControls.length + trControls.length + cxControls.length;
console.log(bad ? `RESULT: ${bad} problem(s)` : `RESULT: all ${total} pass on the real code, and all ${nControls} broken controls are caught`);
process.exit(bad ? 1 : 0);
