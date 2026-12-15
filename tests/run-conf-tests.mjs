// PORTED-FROM: tests/run-bulk-tests.mjs - same method: run the app's real code against a fake product + fake Forge storage
// in a fresh sandbox, then run it again against deliberately broken copies (one safety property removed each) and require
// every broken copy to FAIL its named test. A test that cannot go red proves nothing.
// Usage (from the codegeist folder):  node tests/run-conf-tests.mjs
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(here, '..', 'app', 'heavy-lifter-confluence', 'src', 'conf.js');

const FAKE_API = `
export function route(strings, ...values) { return strings.reduce((s, part, i) => s + part + (i < values.length ? String(values[i]) : ''), ''); }
const api = { asUser() { return { requestConfluence: (p, o) => globalThis.__conf.request(p, o || {}) }; } };
export default api;
`;
const FAKE_KVS = `
const store = () => globalThis.__kvsStore;
export const kvs = {
  async get(k) {
    const v = store().has(k) ? JSON.parse(store().get(k)) : undefined;
    const g = globalThis.__kvsGate; if (g && !g.used && k === g.key) { g.used = true; await g.wait; }
    return v;
  },
  async set(k, v, o) {
    if (o && o.keyPolicy === 'FAIL_IF_EXISTS' && store().has(k)) { const e = new Error('key already exists'); throw e; }
    store().set(k, JSON.stringify(v));
    if (globalThis.__kvsWrites) globalThis.__kvsWrites.push(String(k) + '=' + JSON.stringify(v));
  },
  async delete(k) { store().delete(k); }
};
`;
function makeSandbox(name, mutate) {
  const dir = path.join(here, 'sandbox-conf', name);
  for (const pkg of ['api', 'kvs']) fs.mkdirSync(path.join(dir, 'node_modules', '@forge', pkg), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  for (const [pkg, body] of [['api', FAKE_API], ['kvs', FAKE_KVS]]) {
    fs.writeFileSync(path.join(dir, 'node_modules', '@forge', pkg, 'package.json'), '{"type":"module","main":"index.js"}');
    fs.writeFileSync(path.join(dir, 'node_modules', '@forge', pkg, 'index.js'), body);
  }
  let code = fs.readFileSync(SRC, 'utf8');
  if (mutate) code = mutate(code);
  fs.writeFileSync(path.join(dir, 'conf.js'), code);
  return path.join(dir, 'conf.js');
}
const mutant = (name, edits) => makeSandbox(name, (c) => { for (const [from, to] of edits) { const n = c.split(from).length - 1; if (n !== 1) throw new Error(`mutation ${name}: anchor found ${n} times (must be 1) - control is invalid`); c = c.replace(from, () => to); } return c; });

// ---------- fake Confluence ----------
function makeConf(cfg = {}) {
  const spaces = cfg.spaces || [{ id: '100', key: 'HR' }];
  const pages = new Map();
  let seq = 5000;
  const add = (p) => { const id = String(p.id || ++seq); pages.set(id, { id, spaceId: p.spaceId || '100', title: p.title, parentId: p.parentId || null, status: 'current', versions: [{ number: 1, message: '', body: p.body || '<p></p>' }], labels: new Set(p.labels || []) }); return id; };
  for (const p of cfg.pages || []) add(p);
  const log = { puts: 0, creates: 0, deletes: 0, labelWrites: 0 };
  const ok = (j, status = 200) => ({ ok: true, status, json: async () => j, text: async () => JSON.stringify(j) });
  const no = (status, msg = 'no') => ({ ok: false, status, json: async () => ({ message: msg }), text: async () => msg });
  // Confluence's text search works on words, so formatting between words does not hide a page from it.
  const textOf = (p) => p.versions[p.versions.length - 1].body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  function matches(cql, p) {
    if (p.status !== 'current') return false;
    for (const m of cql.matchAll(/(space|label|title|text)\s*(=|~)\s*"?([^")]+?)"?\s*(?:\)|AND|$)/g)) {
      const [, f, , v] = m;
      if (f === 'space' && (spaces.find((s) => s.id === p.spaceId) || {}).key !== v.trim()) return false;
      if (f === 'label' && !p.labels.has(v.trim())) return false;
      if (f === 'title' && !p.title.toLowerCase().includes(v.trim().toLowerCase())) return false;
      // word-based like Confluence's own text search: every word of the query appears in the page (entities decoded)
      if (f === 'text') { const t = textOf(p).replace(/&quot;/g, '"').replace(/&amp;/g, '&').toLowerCase(); if (!v.toLowerCase().split(/\W+/).filter(Boolean).every((w) => t.includes(w))) return false; }
    }
    return true;
  }
  const view = (p, v) => { const ver = v ? p.versions.find((x) => x.number === v) : p.versions[p.versions.length - 1]; return { id: p.id, title: p.title, spaceId: p.spaceId, status: p.status, parentId: p.parentId, version: { number: ver.number, message: ver.message }, body: { storage: { value: ver.body } } }; };
  async function request(url, o) {
    const method = (o.method || 'GET').toUpperCase();
    const [pth, qs] = url.split('?'); const q = new URLSearchParams(qs || '');
    if (pth === '/wiki/rest/api/content/search') {
      if (/= =/.test(q.get('cql') || '')) return no(400, 'bad CQL');
      const all = [...pages.values()].filter((p) => matches(q.get('cql') || '', p));
      const start = Number(q.get('cursor') || 0), lim = Math.min(Number(q.get('limit') || 25), 100);
      const part = all.slice(start, start + lim);
      return ok({ results: part.map((p) => ({ id: p.id, title: p.title, type: 'page' })), _links: start + lim < all.length ? { next: `/rest/api/content/search?cursor=${start + lim}&limit=${lim}` } : {} });
    }
    let m;
    if ((m = pth.match(/^\/wiki\/api\/v2\/pages\/(\d+)\/labels$/))) { const p = pages.get(m[1]); if (!p) return no(404); const all = [...p.labels]; const st = Number(q.get('cursor') || 0), lim = Math.min(Number(q.get('limit') || 25), 250); return ok({ results: all.slice(st, st + lim).map((name) => ({ name })), _links: st + lim < all.length ? { next: `/wiki/api/v2/pages/${p.id}/labels?cursor=${st + lim}&limit=${lim}` } : {} }); }
    if ((m = pth.match(/^\/wiki\/rest\/api\/content\/(\d+)\/label$/))) {
      const p = pages.get(m[1]); if (!p) return no(404);
      if ((cfg.forbid || []).includes(p.id)) return no(403, 'not allowed');
      if (cfg.onLabelWrite) cfg.onLabelWrite(p.id);
      if (cfg.busy429 > 0) { cfg.busy429--; if (cfg.afterBusy) cfg.afterBusy(p); return no(429, 'rate limited'); }
      log.labelWrites++;
      if (method === 'POST' && (cfg.noStick || []).includes(p.id)) return ok({ results: [] }); // answers OK, nothing saved
      if (method === 'POST') { for (const l of JSON.parse(o.body)) p.labels.add(l.name.toLowerCase()); if (cfg.labelLost && !cfg.labelLostDone) { cfg.labelLostDone = true; throw new Error('socket hang up'); } return ok({ results: [] }); }
      if (method === 'DELETE') { if (!p.labels.has(q.get('name'))) return no(404); p.labels.delete(q.get('name')); return { ok: true, status: 204, json: async () => ({}) }; }
    }
    if ((m = pth.match(/^\/wiki\/api\/v2\/pages\/(\d+)$/))) {
      const p = pages.get(m[1]); if (!p) return no(404);
      if (method === 'GET') { if (p.status === 'trashed' && cfg.trashed404) return no(404); const wv = Number(q.get('version')) || 0; if (wv && !p.versions.some((x) => x.number === wv)) return no(404, 'no such version'); return ok(view(p, wv)); }
      if (method === 'PUT') {
        if ((cfg.forbid || []).includes(p.id)) return no(403, 'not allowed');
        const b = JSON.parse(o.body); const cur = p.versions[p.versions.length - 1].number;
        if (b.version.number !== cur + 1) return no(409, 'version conflict');
        if ((cfg.putNoStick || []).includes(p.id)) return ok(view(p)); // answers OK, nothing saved
        p.versions.push({ number: cur + 1, message: b.version.message || '', body: b.body.value }); log.puts++;
        if (cfg.putLost && !cfg.putLostDone) { cfg.putLostDone = true; throw new Error('socket hang up'); }
        return ok(view(p));
      }
      if (method === 'DELETE' && cfg.delete503 > 0) { cfg.delete503--; return no(503, 'unavailable'); }
      if (method === 'DELETE') { p.status = 'trashed'; log.deletes++; return { ok: true, status: 204, json: async () => ({}) }; }
    }
    // v8: a key filters (no match = an empty list, like live Confluence); no key lists them. cfg.spacesDown fails the lookup.
    if (pth === '/wiki/api/v2/spaces') { if (cfg.spacesDown) return no(cfg.spacesDown, 'unavailable'); return ok({ results: q.get('keys') ? spaces.filter((s) => s.key === q.get('keys')) : spaces.map((s) => ({ ...s, name: s.name || s.key })) }); }
    if (pth === '/wiki/api/v2/pages' && method === 'GET') return ok({ results: [...pages.values()].filter((p) => p.status === 'current' && p.spaceId === q.get('space-id') && p.title === q.get('title')).map((p) => view(p)) });
    if (pth === '/wiki/api/v2/pages' && method === 'POST') {
      if (cfg.create429 > 0) { cfg.create429--; return no(429, 'rate limited'); }
      const b = JSON.parse(o.body);
      if ([...pages.values()].some((p) => p.status === 'current' && p.spaceId === b.spaceId && p.title === b.title)) return no(400, 'title exists');
      const id = add({ spaceId: b.spaceId, title: b.title, parentId: b.parentId, body: b.body.value }); log.creates++;
      if (cfg.createLost && !cfg.createLostDone) { cfg.createLostDone = true; throw new Error('socket hang up'); }
      return ok(view(pages.get(id)));
    }
    return no(404, 'fake: unknown ' + method + ' ' + pth);
  }
  return { request, pages, log, cfg, spaces, edit: (id, body) => { const p = pages.get(id); p.versions.push({ number: p.versions.length + 1, message: 'someone', body }); } };
}

const S = (x) => JSON.stringify(x).slice(0, 300);
async function env(modulePath, cfg) {
  globalThis.__kvsStore = new Map();
  globalThis.__conf = makeConf(cfg);
  const mod = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  const h = Object.fromEntries(Object.entries(mod).map(([k, fn]) => [k, typeof fn === 'function' ? async (...a) => { try { return await fn(...a); } catch (e) { return { __threw: String(e && e.message || e) }; } } : fn]));
  return { h, c: globalThis.__conf };
}
const go = async (e, plan) => { let r = await e.h.runPlan({ planId: plan.planId, whatWillHappen: plan.card }); for (let i = 0; i < 10 && r && r.finished === false && !r.__threw; i++) r = await e.h.continuePlan({ planId: plan.planId }); return r; };

async function suite(modulePath) {
  const results = [];
  const check = (name, cond, detail) => results.push({ name, pass: !!cond, detail });

  // C1-C3 labels
  let e = await env(modulePath, { pages: [{ id: '1', title: 'Leave policy' }, { id: '2', title: 'Travel policy' }, { id: '3', title: 'Old policy', labels: ['review'] }, { id: '4', title: 'Lunch menu' }] });
  const pl = await e.h.planLabels({ cql: 'space = HR AND title ~ "policy"', label: 'Review' });
  const bad = await e.h.runPlan({ planId: pl.planId, whatWillHappen: 'Add the label to every page in the site' });
  check('C2 the Accept card must show the plan\'s own words: a different card changes nothing', /did not show/.test((bad && bad.blocked) || '') && e.c.log.labelWrites === 0, S(bad));
  const r1 = await go(e, pl);
  const has = (id) => e.c.pages.get(id).labels.has('review');
  check('C1 add a label to 3 found pages: 2 changed, 1 already had it, the 4th untouched; receipt finished and read back',
    /^Add the label "review" to 3 pages/.test(pl.card || '') && r1.finished === true && /added "review" on 2 page\(s\); 1 already had it/.test(r1.receipt || '') && has('1') && has('2') && has('3') && !has('4'), S({ card: pl.card, r1 }));
  const u1 = await e.h.planUndo({ fromPlanId: pl.planId });
  const ru1 = await go(e, u1);
  check('C3 undo removes the label only where the job added it (the page that had it before keeps it)', ru1.finished === true && !has('1') && !has('2') && has('3'), S(ru1));

  // C4-C6 find and replace
  const body1 = '<p>Contact Acme Corp today.</p><ac:structured-macro ac:name="info"><ac:parameter ac:name="title">Acme Corp</ac:parameter><ac:rich-text-body><p>Acme Corp rules</p></ac:rich-text-body></ac:structured-macro><ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[if a > b: print("Acme Corp")]]></ac:plain-text-body></ac:structured-macro>';
  e = await env(modulePath, { pages: [{ id: '11', title: 'Contracts', body: body1 }, { id: '12', title: 'Vendors', body: '<p>We buy from <strong>Acme</strong> Corp.</p>' }, { id: '13', title: 'Pricing', body: '<p>Acme Corp &amp; partners</p>' }] });
  const rp = await e.h.planReplace({ cql: 'space = HR', find: 'Acme Corp', replace: 'Acme Inc' });
  const r4 = await go(e, rp);
  const cur = (id) => { const p = e.c.pages.get(id); return p.versions[p.versions.length - 1]; };
  check('C4 replace changes page TEXT only - not macro parameters, not code blocks; split-by-formatting text is counted as no exact match',
    r4.finished === true && cur('11').body.includes('<p>Contact Acme Inc today.</p>') && cur('11').body.includes('<p>Acme Inc rules</p>') && cur('11').body.includes('ac:name="title">Acme Corp<') && cur('11').body.includes('print("Acme Corp")') && cur('12').number === 1 && cur('13').body === '<p>Acme Inc &amp; partners</p>' && /1 page\(s\) had no exact match/.test(r4.receipt || '') && /Heavy Lifter: replace \(plan /.test(cur('11').message),
    S({ r4, b11: cur('11').body.slice(0, 140) }));
  e.c.edit('13', '<p>Someone rewrote this</p>');
  const u4 = await e.h.planUndo({ fromPlanId: rp.planId });
  const ru4 = await go(e, u4);
  check('C5 undo restores the version before the job; a page edited after the job is left alone and named', ru4.finished === true && cur('11').body === body1 && cur('13').body === '<p>Someone rewrote this</p>' && /1 page\(s\) were edited after the job/.test(ru4.receipt || ''), S(ru4));
  e = await env(modulePath, { putLost: true, pages: [{ id: '21', title: 'A', body: '<p>old name</p>' }, { id: '22', title: 'B', body: '<p>old name</p>' }] });
  const rp6 = await e.h.planReplace({ cql: 'space = HR', find: 'old name', replace: 'new name' });
  const r6 = await go(e, rp6);
  check('C6 Confluence saved an edit but the answer was lost: continuing counts it once - never a second version', r6.finished === true && e.c.pages.get('21').versions.length === 2 && e.c.pages.get('22').versions.length === 2 && /replaced the text on 2 page/.test(r6.receipt || ''), S({ r6, v21: e.c.pages.get('21').versions.length }));

  // C7-C8 create pages
  e = await env(modulePath, { pages: [{ id: '31', title: 'Onboarding' }, { id: '32', title: 'Week 2' }] });
  const cp = await e.h.planCreatePages({ space: 'HR', parent: 'Onboarding', titles: 'Week 1\nWeek 2\nWeek 3\nWeek 1' });
  const r7 = await go(e, cp);
  const made = () => [...e.c.pages.values()].filter((p) => p.parentId === '31' && p.status === 'current');
  check('C7a create under a parent: an existing title and a repeat are skipped and named; 2 made', /Create 2 pages in HR under "Onboarding": Week 1; Week 3/.test(cp.card || '') && /already exists/.test(cp.card || '') && r7.finished === true && made().length === 2, S({ card: cp.card, r7 }));
  const w3 = made().find((p) => p.title === 'Week 3'); e.c.edit(w3.id, '<p>notes</p>');
  const u7 = await e.h.planUndo({ fromPlanId: cp.planId });
  const ru7 = await go(e, u7);
  check('C7 undo moves created pages to trash, but keeps a page someone edited since', ru7.finished === true && made().length === 1 && made()[0].title === 'Week 3' && e.c.pages.get('32').status === 'current', S(ru7));
  e = await env(modulePath, { createLost: true, pages: [{ id: '41', title: 'Parent' }] });
  const cp8 = await e.h.planCreatePages({ space: 'HR', parent: 'Parent', titles: 'X\nY' });
  const r8 = await go(e, cp8);
  const u8 = await e.h.planUndo({ fromPlanId: cp8.planId });
  const ru8 = u8 && u8.planId ? await go(e, u8) : null;
  const x8 = [...e.c.pages.values()].find((p) => p.title === 'X');
  check('C8 a lost answer on create: never created twice; the page found later is named "check by hand" and undo leaves it alone',
    r8.finished === true && e.c.log.creates === 2 && [...e.c.pages.values()].filter((p) => p.title === 'X').length === 1 && /check by hand/.test(r8.receipt || '') && x8 && x8.status === 'current', S({ r8, ru8, creates: e.c.log.creates }));

  // C9 privacy
  e = await env(modulePath, { pages: [{ id: '51', title: 'Dana Smith review', body: '<p>Dana Smith salary</p>' }] });
  const pp = await e.h.planReplace({ cql: 'space = HR AND title ~ "Dana Smith"', find: 'Dana Smith', replace: 'D. Smith' });
  const cpp = await e.h.planCreatePages({ space: 'HR', titles: 'Notes for Dana Smith' });
  await go(e, pp);
  const dump = [...globalThis.__kvsStore.values()].join('\n');
  const bare = await e.h.runPlan({ planId: cpp.planId.split('.')[0], whatWillHappen: cpp.card });
  const tok = (() => { try { return JSON.parse(Buffer.from(cpp.planId.split('.')[1] || '', 'base64url').toString('utf8')); } catch (er) { return {}; } })();
  const forged = cpp.planId.split('.')[0] + '.' + Buffer.from(JSON.stringify({ ...tok, k: Buffer.alloc(32, 9).toString('base64url') })).toString('base64url');
  const fr = await e.h.runPlan({ planId: forged, whatWillHappen: cpp.card });
  check('C9 the job\'s words (CQL, find text, titles) are never stored readable; a planId missing or changing its key runs nothing',
    pp.planId.includes('.') && !/Dana/.test(dump) && /missing its last part/.test((bare && bare.blocked) || '') && /incomplete or was changed/.test((fr && fr.blocked) || '') && ![...e.c.pages.values()].some((p) => p.title === 'Notes for Dana Smith'), S({ leak: (dump.match(/.{0,40}Dana.{0,20}/) || [''])[0], bare, fr }));

  // C10 every page, not the first page of results
  e = await env(modulePath, { pages: Array.from({ length: 250 }, (_, i) => ({ title: `Page ${i}` })) });
  const cnt = await e.h.countPages({ cql: 'space = HR' });
  check('C10 count-pages reads every page (250), not the first 25 or 100', cnt.count === 250 && cnt.capped === false, S(cnt));

  // C4b entities and quoted ">" (review #4)
  e = await env(modulePath, { pages: [{ id: '61', title: 'E1', body: '<p>Tom &amp; Jerry</p><p><a title="x > amp">amp link</a></p>' }, { id: '62', title: 'E2', body: '<p>they say &quot;hi&quot; here</p>' }] });
  const ea = await e.h.planReplace({ cql: 'space = HR AND title ~ "E1"', find: 'amp', replace: 'word' });
  await go(e, ea);
  const eb = await e.h.planReplace({ cql: 'space = HR AND title ~ "E2"', find: 'say "hi"', replace: 'say "hello"' });
  await go(e, eb);
  check('C4b entities and attributes are safe: "amp" never eats "&amp;", a quoted ">" keeps the attribute whole, typed quotes match &quot;',
    cur('61').body === '<p>Tom &amp; Jerry</p><p><a title="x > amp">word link</a></p>' && cur('62').body.includes('say "hello" here'), S({ b61: cur('61').body, b62: cur('62').body }));

  // C4c a page's OWN private-use characters (raw or as &#xE000;) survive a replace - they are not placeholders (round-2 review)
  { const PUA = String.fromCharCode(0xE000);
    e = await env(modulePath, { pages: [{ id: '63', title: 'P1', body: '<p>' + PUA + ' old</p>' }, { id: '64', title: 'P2', body: '<p>&#xE000; old</p>' }] });
    const pa = await e.h.planReplace({ cql: 'space = HR', find: 'old', replace: 'new' });
    await go(e, pa);
    // CONTROL: 'pua-not-held' (the page's own U+E000 is not held as a placeholder) must make C4c fail - the char is dropped.
    check("C4c a page's own private-use characters survive a replace", cur('63').body === '<p>' + PUA + ' new</p>' && cur('64').body === '<p>&#xE000; new</p>', S({ b63: cur('63').body, b64: cur('64').body })); }

  // C11 Confluence says 429 once: the job stops, keeps the page, and finishes on continue - nothing refused (review #13)
  e = await env(modulePath, { busy429: 1, pages: [{ id: '71', title: 'R1' }, { id: '72', title: 'R2' }] });
  const bl = await e.h.planLabels({ cql: 'space = HR', label: 'x' });
  const rb = await go(e, bl);
  check('C11 a 429 is temporary: the job continues and finishes with every page labelled, none refused', rb.finished === true && !/refused/.test(rb.receipt || '') && e.c.pages.get('71').labels.has('x') && e.c.pages.get('72').labels.has('x'), S(rb));

  // C12 a label applied whose answer was lost still belongs to the job: undo removes it (review #9)
  e = await env(modulePath, { labelLost: true, pages: [{ id: '81', title: 'L1' }] });
  const ll = await e.h.planLabels({ cql: 'space = HR', label: 'x' });
  await go(e, ll);
  const lu = await e.h.planUndo({ fromPlanId: ll.planId });
  if (lu && lu.planId) await go(e, lu);
  check('C12 a label whose answer was lost is still the job\'s: undo removes it', !e.c.pages.get('81').labels.has('x'), S(lu));

  // C13 unbalanced CQL is refused before anything is planned (review #11)
  e = await env(modulePath, { pages: [{ id: '91', title: 'Q1' }] });
  const q13 = await e.h.planLabels({ cql: 'space = HR) OR (space = XX', label: 'x' });
  check('C13 CQL with unbalanced brackets is refused, nothing planned', /unbalanced/.test((q13 && q13.ask) || '') && !q13.planId, S(q13));

  // C14 a label past the first page of labels still counts as already there (review #10)
  e = await env(modulePath, { pages: [{ id: '95', title: 'Many', labels: [...Array.from({ length: 280 }, (_, i) => 'l' + i), 'review'] }] });
  const l14 = await e.h.planLabels({ cql: 'space = HR', label: 'review' });
  const r14 = await go(e, l14);
  const u14 = await e.h.planUndo({ fromPlanId: l14.planId });
  check('C14 a label listed past the first 250 is seen: nothing changed, nothing to undo, the label stays', /0 page\(s\); 1 already had it/.test(r14.receipt || '') && !(u14 && u14.planId) && e.c.pages.get('95').labels.has('review'), S({ r14, u14 }));

  // C15 two callers that saw the same expired lock: exactly one gets it (review #6)
  e = await env(modulePath, { pages: [{ id: '96', title: 'K' }] });
  const k15 = await e.h.planLabels({ cql: 'space = HR', label: 'k' });
  const kr = k15.planId.split('.')[0];
  const kplan = JSON.parse(globalThis.__kvsStore.get('plan:' + kr));
  globalThis.__kvsStore.set('lock:' + kr, JSON.stringify(Date.now() - 1000));
  let release; const wait = new Promise((res) => { release = res; });
  globalThis.__kvsGate = { key: 'lock:' + kr, wait, used: false };
  const pB = e.h.__test.takeLock(k15.planId, kplan);
  await new Promise((res) => setTimeout(res, 5));
  const a15 = await e.h.__test.takeLock(k15.planId, kplan);
  release();
  const b15 = await pB;
  globalThis.__kvsGate = null;
  check('C15 two callers that saw the same expired lock: exactly one of them gets the job', (a15 === true) !== (b15 === true), S({ a15, b15 }));

  // C16 a new plan's words are never written readable, not even before planOnly finishes (review #2)
  e = await env(modulePath, { pages: [{ id: '97', title: 'Dana Smith notes', body: '<p>Dana Smith</p>' }] });
  globalThis.__kvsWrites = [];
  await e.h.planReplace({ cql: 'space = HR AND title ~ "Dana Smith"', find: 'Dana Smith', replace: 'D.' });
  await e.h.planCreatePages({ space: 'HR', titles: 'For Dana Smith' });
  const leak16 = globalThis.__kvsWrites.filter((w) => /Dana/.test(w));
  globalThis.__kvsWrites = null;
  check('C16 no storage write of a new plan ever holds its words readable (sealed at the first write)', leak16.length === 0, S(leak16[0] || ''));

  // C17 (round 2 #1) the "check by hand" list keeps no title readable
  e = await env(modulePath, { createLost: true, pages: [{ id: '201', title: 'Parent2' }] });
  const c17 = await e.h.planCreatePages({ space: 'HR', parent: 'Parent2', titles: 'Secret Title Q' });
  await go(e, c17);
  const d17 = [...globalThis.__kvsStore.values()].join('\n');
  check('C17 a page named "check by hand" after a lost answer leaves its title nowhere readable in storage', !/Secret Title Q/.test(d17), S((d17.match(/.{0,40}Secret Title Q.{0,20}/) || [''])[0]));

  // C18 (round 2 #4) find/replace text with private-use characters is refused before planning
  e = await env(modulePath, { pages: [{ id: '202', title: 'U1', body: '<p>old</p>' }] });
  const c18 = await e.h.planReplace({ cql: 'space = HR', find: 'old', replace: 'x' + String.fromCharCode(0xE000) });
  check('C18 a replace text holding private-use characters is refused, nothing planned', /private-use/.test((c18 && c18.ask) || '') && !c18.planId, S(c18));

  // C19 (round 2 #9) the in-flight label is already SAVED when the label is sent (a killed call leaves the mark)
  e = await env(modulePath, { pages: [{ id: '203', title: 'I1' }] });
  const c19 = await e.h.planLabels({ cql: 'space = HR', label: 'zz' });
  let seen19 = null; e.c.cfg.onLabelWrite = () => { seen19 = (JSON.parse(globalThis.__kvsStore.get('plan:' + c19.planId.split('.')[0])) || {}).inflight; };
  await go(e, c19);
  check('C19 the label being sent is marked in storage before it is sent', seen19 === '203', S({ seen19 }));

  // C20 (round 2 #9) a definite 429, then a teammate adds the label: it is theirs - undo leaves it
  e = await env(modulePath, { busy429: 1, pages: [{ id: '204', title: 'T1' }] });
  e.c.cfg.afterBusy = (pg) => pg.labels.add('team');
  const c20 = await e.h.planLabels({ cql: 'space = HR', label: 'team' });
  await go(e, c20);
  const u20 = await e.h.planUndo({ fromPlanId: c20.planId });
  if (u20 && u20.planId) await go(e, u20);
  check('C20 after a definite 429, a label a teammate added is not claimed: undo leaves it', e.c.pages.get('204').labels.has('team'), S(u20));

  // C21 (round 2 #13) create 429 and undo-delete 503 are temporary: the jobs continue and finish, nothing refused
  e = await env(modulePath, { create429: 1, delete503: 1, pages: [{ id: '205', title: 'P21' }] });
  const c21 = await e.h.planCreatePages({ space: 'HR', parent: 'P21', titles: 'N1\nN2' });
  const r21 = await go(e, c21);
  const u21 = await e.h.planUndo({ fromPlanId: c21.planId });
  const ru21 = u21 && u21.planId ? await go(e, u21) : {};
  const kids21 = [...e.c.pages.values()].filter((pg) => pg.parentId === '205');
  check('C21 a 429 on create and a 503 on undo are temporary: both jobs finish, nothing refused, both pages made then trashed',
    r21.finished === true && !/refused/.test(r21.receipt || '') && kids21.length === 2 && ru21.finished === true && !/refused/.test(ru21.receipt || '') && kids21.every((pg) => pg.status === 'trashed'), S({ r21, ru21 }));

  // C22 (round 2 #6) a lock re-taken after Forge expired it is not deleted by its old owner
  e = await env(modulePath, { pages: [{ id: '206', title: 'K22' }] });
  const c22 = await e.h.planLabels({ cql: 'space = HR', label: 'k' });
  const r22 = c22.planId.split('.')[0];
  const p22 = JSON.parse(globalThis.__kvsStore.get('plan:' + r22));
  const modB = await import(pathToFileURL(modulePath).href + '?t=' + Math.random());
  const a22 = await e.h.__test.takeLock(c22.planId, p22);
  globalThis.__kvsStore.delete('lock:' + r22);
  const b22 = await modB.__test.takeLock(c22.planId, p22);
  await e.h.__test.dropLock(c22.planId);
  check('C22 a lock re-taken by another call after expiry is not deleted by its old owner', a22 === true && b22 === true && globalThis.__kvsStore.has('lock:' + r22), S({ a22, b22 }));

  // C23 (v4) a label write Confluence said OK to but did not keep, on an EARLY page (outside any last-10 sample): the job is
  // NOT finished on the first answer; after 3 looks the page is named for a check by hand.
  const pg23 = Array.from({ length: 12 }, (_, i) => ({ id: String(300 + i), title: 'V' + i }));
  e = await env(modulePath, { noStick: ['301'], pages: pg23 });
  const c23 = await e.h.planLabels({ cql: 'space = HR', label: 'vv' });
  const f23 = await e.h.runPlan({ planId: c23.planId, whatWillHappen: c23.card });
  let l23 = f23; for (let i = 0; i < 6 && l23 && l23.finished === false; i++) l23 = await e.h.continuePlan({ planId: c23.planId });
  check('C23 a page that did not keep the change holds the job open, then is named for a check by hand',
    f23.finished === false && !/Verified in Confluence/.test(f23.receipt || '') && /did not read back after 3 looks.*301/.test(l23.receipt || ''), S({ f23, l23 }));

  // C24 (v4) a page edit Confluence said OK to but did not save: never reported as verified
  e = await env(modulePath, { putNoStick: ['311'], pages: [{ id: '310', title: 'W0', body: '<p>old</p>' }, { id: '311', title: 'W1', body: '<p>old</p>' }] });
  const c24 = await e.h.planReplace({ cql: 'space = HR', find: 'old', replace: 'new' });
  const f24 = await e.h.runPlan({ planId: c24.planId, whatWillHappen: c24.card });
  check('C24 an edit Confluence did not save keeps the replace job unfinished and unverified', f24.finished === false && !/Verified in Confluence/.test(f24.receipt || '') && /1 did not read back yet/.test(f24.receipt || ''), S(f24));

  // C25 (v4) every changed page is re-read - 15 of 15, not a sample
  e = await env(modulePath, { pages: Array.from({ length: 15 }, (_, i) => ({ id: String(320 + i), title: 'X' + i })) });
  const c25 = await e.h.planLabels({ cql: 'space = HR', label: 'ww' });
  const r25 = await go(e, c25);
  check('C25 a finished job re-read ALL 15 changed pages', r25.finished === true && /Verified in Confluence just now/.test(r25.receipt || '') && /I have re-read all 15 page\(s\): 15 read back as the job left them/.test(r25.receipt || ''), S(r25));

  // C26 (Codex) a page stuck at "check by hand" means the receipt never says "Verified"
  e = await env(modulePath, { noStick: ['1'], pages: [{ id: '1', title: 'One' }, { id: '2', title: 'Two' }] });
  const c26 = await e.h.planLabels({ cql: 'space = HR', label: 'verify' });
  const r26 = await go(e, c26);
  check('C26 with a page stuck at "check by hand" the receipt does not say Verified', r26.finished === true && !/Verified in Confluence/.test(r26.receipt || '') && /check them by hand/.test(r26.receipt || ''), S(r26));

  // C27 (Codex) a socket error while re-reading must not lose the look-again list
  e = await env(modulePath, { noStick: ['1', '2'], pages: [{ id: '1', title: 'One' }, { id: '2', title: 'Two' }] });
  const c27 = await e.h.planLabels({ cql: 'space = HR', label: 'verify' });
  await e.h.runPlan({ planId: c27.planId, whatWillHappen: c27.card });
  const real27 = e.c.request.bind(e.c); let fail27 = true;
  e.c.request = async (url, o) => { if (fail27 && url.includes('/labels?')) { fail27 = false; throw new Error('socket hang up'); } return real27(url, o); };
  await e.h.continuePlan({ planId: c27.planId });
  let l27 = await e.h.continuePlan({ planId: c27.planId });
  for (let i = 0; i < 6 && l27 && l27.finished === false; i++) l27 = await e.h.continuePlan({ planId: c27.planId });
  check('C27 a socket error during the re-read never turns 2 unlabelled pages into "Verified"', !/Verified in Confluence/.test(l27.receipt || '') && /2 page\(s\) still did not read back after 3 looks/.test(l27.receipt || ''), S(l27));

  // C28 (Codex) a page edited again after the replace is named, not "exactly as the job left them"
  e = await env(modulePath, { pages: [{ id: '1', title: 'One', body: '<p>old</p>' }] });
  const c28 = await e.h.planReplace({ cql: 'space = HR', find: 'old', replace: 'new' });
  const real28 = e.c.request.bind(e.c); let edited28 = false;
  e.c.request = async (url, o) => { const r = await real28(url, o); if (o.method === 'PUT' && !edited28) { edited28 = true; e.c.edit('1', '<p>old again</p>'); } return r; };
  const r28 = await go(e, c28);
  check('C28 a page edited again since the job is named as such', r28.finished === true && /0 read back as the job left them; 1 hold the job's edit in their page history but were edited again since/.test(r28.receipt || ''), S(r28));

  // C29 (Codex) the re-read never starts past Rovo's time budget (a write that ends at 20.9 s gets no re-read in that call)
  {
    const origNow = Date.now; let clock = origNow(); const start = clock; Date.now = () => clock;
    try {
      e = await env(modulePath, { pages: [{ id: '1', title: 'Many labels', labels: Array.from({ length: 2500 }, (_, i) => 'existing-' + i) }] });
      const c29 = await e.h.planLabels({ cql: 'space = HR', label: 'verify' });
      const real29 = e.c.request.bind(e.c); let verifying = false, reads = 0;
      e.c.request = async (url, o) => { const r = await real29(url, o); if (o.method === 'POST' && url.includes('/label')) { clock = start + 20900; verifying = true; } else if (verifying && url.includes('/labels?')) { reads++; clock += 500; } return r; };
      const f29 = await e.h.runPlan({ planId: c29.planId, whatWillHappen: c29.card });
      check('C29 no page re-read starts after the time budget; the job says it is still checking', reads === 0 && f29.finished === false, S({ reads, f29 }));
    } finally { Date.now = origNow; }
  }

  // C30 (Codex round 2, C1) a page that cannot be read now (403 / 404) after a good stamped version is never "verified"
  for (const status of [403, 404]) {
    e = await env(modulePath, { pages: [{ id: '1', title: 'One', body: '<p>old</p>' }] });
    const c30 = await e.h.planReplace({ cql: 'space = HR', find: 'old', replace: 'new' });
    const req30 = e.c.request.bind(e.c); let wrote30 = false;
    e.c.request = async (url, o) => { if (wrote30 && url === '/wiki/api/v2/pages/1?body-format=storage') return { ok: false, status, json: async () => ({ message: 'no' }), text: async () => 'no' }; const r = await req30(url, o); if (o.method === 'PUT') { wrote30 = true; e.c.edit('1', '<p>old again</p>'); } return r; };
    const r30 = await go(e, c30);
    check('C30 (' + status + ') an unreadable page is not "read back exactly as the job left it"', !/Verified in Confluence/.test(r30.receipt || '') && !/1 read back as/.test(r30.receipt || ''), S(r30));
  }

  // C31 (Codex round 2, C3) the label reader stops at the time budget even inside one page's many labels
  {
    const origNow = Date.now; let clock = origNow(); const start = clock; Date.now = () => clock;
    try {
      e = await env(modulePath, { pages: [{ id: '1', title: 'Many', labels: Array.from({ length: 2500 }, (_, n) => 'old-' + n) }] });
      const c31 = await e.h.planLabels({ cql: 'space = HR', label: 'deadline' });
      const req31 = e.c.request.bind(e.c); let verifying = false; const starts = [];
      e.c.request = async (url, o) => { if (verifying && url.includes('/labels?')) { starts.push(clock - start); clock += 500; } const r = await req31(url, o); if (o.method === 'POST' && url.includes('/label')) { clock = start + 18000; verifying = true; } return r; };
      const f31 = await e.h.runPlan({ planId: c31.planId, whatWillHappen: c31.card });
      check('C31 no label request starts after 18.5 s; the page is looked at again next call', starts.every((t) => t <= 18500) && f31.finished === false, S({ starts, f31 }));
    } finally { Date.now = origNow; }
  }

  // C32 (v7 judge polish) a status check replays the saved receipt with WHEN it was read, never "just now".
  // CONTROL: known-good = the real code (receipt says "at <time> UTC"); known-bad = 'status-says-just-now' below must FAIL C32.
  e = await env(modulePath, { pages: [{ id: '1', title: 'One', labels: [] }] });
  const c32 = await e.h.planLabels({ cql: 'space = HR', label: 'asof' });
  const f32 = await go(e, c32);
  const s32 = await e.h.jobStatus({ planId: c32.planId });
  check('C32 a status check says when the receipt was read, not "just now"', /in Confluence just now/.test(f32.receipt || '') && !/just now/.test(s32.receipt || '') && / in Confluence at \d{4}-\d\d-\d\d \d\d:\d\d UTC/.test(s32.receipt || '') && !!s32.receiptAsOf, S({ f32: f32.receipt, s32 }));

  // C33 (v8, live finding 2026-12-12): Confluence answers 200 + no pages for a space key that does not exist. Every key a
  // query names is looked up first - alone or inside an OR; a real space still gets its count; a failed lookup is said.
  // CONTROL: known-good = 'space = HR' counted with no note; known-bad = 'space-unchecked' and 'space-outage-as-found' must FAIL C33.
  e = await env(modulePath, { pages: [{ id: '1', title: 'One', labels: [] }, { id: '2', title: 'Two', labels: [] }] });
  const z33 = await e.h.countPages({ cql: 'space = ZZQX' });
  const o33 = await e.h.countPages({ cql: 'space = HR OR space = ZZQX' });
  const p33 = await e.h.planLabels({ cql: 'space = ZZQX', label: 'x33' });
  const g33 = await e.h.countPages({ cql: 'space = HR' });
  e.c.cfg.spacesDown = 503;
  const d33 = await e.h.countPages({ cql: 'space = HR' });
  delete e.c.cfg.spacesDown;
  check('C33 an unknown space key is named (alone, in an OR, and when planning), a real one is counted, a failed lookup is said',
    /no space with the key "ZZQX"/.test(String(z33)) && /HR \(HR\)/.test(String(z33)) && /ZZQX/.test(String(o33)) && /ZZQX/.test(String((p33 && p33.ask) || '')) && !(p33 && p33.planId)
      && g33.count === 2 && !g33.queryCheck && d33.count === 2 && /could not check the space key/.test(d33.queryCheck || ''), S({ z33, o33, p33, g33, d33 }));

  // C34 (v8b, Codex final review #2/#5): text that merely mentions "space = X" is not a space clause (count and replace),
  // and a label plan stops when the space lookup itself fails. CONTROL: 'space-in-text' and 'plan-on-unchecked-space' must FAIL C34.
  e = await env(modulePath, { pages: [{ id: '1', title: 'One', labels: [] }] });
  const t34 = await e.h.countPages({ cql: 'space = HR AND text ~ "space = ZZQX"' });
  const r34 = await e.h.planReplace({ cql: 'space = HR', find: 'space = ZZQX', replace: 'x' });
  e.c.cfg.spacesDown = 503;
  const d34 = await e.h.planLabels({ cql: 'space = HR', label: 'x34' });
  delete e.c.cfg.spacesDown;
  check('C34 quoted text is never taken for a space clause; a label plan stops when the space lookup fails',
    !/no space with the key/.test(S(t34)) && !/no space with the key/.test(S(r34)) && /have not planned the change/.test((d34 && d34.retryLater) || '') && !(d34 && d34.planId), S({ t34, r34, d34 }));

  // C35 (Codex second pass, new P1) an undo that Confluence partly refused is NOT "already undone": the job is not marked
  // undone, a new undo retries exactly the refused page, and the page that came back is not touched twice.
  const cfg35 = { pages: [{ id: '51', title: 'A', body: '<p>old</p>' }, { id: '52', title: 'B', body: '<p>old</p>' }] };
  e = await env(modulePath, cfg35);
  const rp35 = await e.h.planReplace({ cql: 'space = HR', find: 'old', replace: 'new' });
  await go(e, rp35);
  cfg35.forbid = ['52'];
  const ru35 = await go(e, await e.h.planUndo({ fromPlanId: rp35.planId }));
  const src35 = JSON.parse(globalThis.__kvsStore.get('plan:' + rp35.planId.split('.')[0]));
  cfg35.forbid = [];
  const u35b = await e.h.planUndo({ fromPlanId: rp35.planId });
  const ru35b = u35b && u35b.planId ? await go(e, u35b) : null;
  const body35 = (id) => { const p = e.c.pages.get(id); return p.versions[p.versions.length - 1].body; };
  check('C35 a partly refused undo is not "already undone": the retry puts back only the refused page',
    /refused 1/.test((ru35 && ru35.receipt) || '') && !src35.undoneBy && !(u35b && u35b.cannotUndo) && ru35b && ru35b.finished === true && body35('51') === '<p>old</p>' && body35('52') === '<p>old</p>' && e.c.pages.get('51').versions.length === 3 && !/edited after the job/.test((ru35b && ru35b.receipt) || ''),
    S({ ru35, undoneBy: src35.undoneBy, u35b, ru35b, v51: e.c.pages.get('51').versions.length }));

  // C36 (Codex second pass) EVERY page left alone is named - 11 pages, the 11th (id 111) included.
  const pages36 = Array.from({ length: 11 }, (_, n) => ({ id: String(101 + n), title: 'P' + (101 + n), body: '<p>old</p>' }));
  e = await env(modulePath, { pages: pages36 });
  const rp36 = await e.h.planReplace({ cql: 'space = HR', find: 'old', replace: 'new' });
  await go(e, rp36);
  for (const p of pages36) e.c.edit(p.id, '<p>someone else</p>');
  const ru36 = await go(e, await e.h.planUndo({ fromPlanId: rp36.planId }));
  check('C36 every page left alone is named by id, the 11th included', /11 page\(s\) were edited after the job/.test((ru36 && ru36.receipt) || '') && /\b101\b/.test(ru36.receipt) && /\b111\b/.test(ru36.receipt) && !/more\)/.test(ru36.receipt), S(ru36));
  return results;
}

let real, controls;
try {
  real = await suite(makeSandbox('real'));
  const SPLIT = String.raw`  const parts = String(xml).split(/(<!\[CDATA\[[\s\S]*?\]\]>|<(?:[^>"']|"[^"]*"|'[^']*')*>)/);`;
  controls = [
    ['refused-undo-blocks-retry', [["    if (prev && prev.status === 'done' && !leftOver.length) return", "    if (prev && prev.status === 'done') return"]], 'C35'],
    ['refused-undo-marked-undone', [["    if (plan.kind === 'undo' && r.finished && !(plan.refused || []).length && !(plan.vstuck || []).length) await markUndone", "    if (plan.kind === 'undo' && r.finished) await markUndone"]], 'C35'],
    ['retry-redoes-every-page', [["  const items = retryOnly ? (allItems || []).filter((x) => retryOnly.has(String(x.id))) : allItems;", "  const items = allItems;"]], 'C35'],
    ['page-ids-capped', [["const pageIds = (ids) => `page ids: ${ids.map(String).join(', ')}`;", "const pageIds = (ids) => `page ids: ${ids.slice(0, 10).map(String).join(', ')}${ids.length > 10 ? `, and ${ids.length - 10} more` : ''}`;"]], 'C36'],
    ['no-card-check', [["    if (cardSeal(payload.whatWillHappen, planId) !== want) return", "    if (false) return"]], 'C2'],
    ['label-already-counted-as-ours', [["    if (done) { plan.already++; plan.pos++; continue; }", '']], 'C3'],
    ['replace-in-macro-params', [['    if (inParam) continue;', '']], 'C4'],
    ['replace-in-code', [[SPLIT, String.raw`  const parts = String(xml).split(/(<(?:[^>"']|"[^"]*"|'[^']*')*>)/);`]], 'C4'],
    ['pua-not-held', [['  const pre = s.replace(/[' + String.fromCharCode(92) + 'ue000-' + String.fromCharCode(92) + 'uefff]/g, (ch) => hold(ch));', '  const pre = s;']], 'C4c'],
    ['entity-eaten', [['    const { text, kept } = d;', '    const text = s, kept = [];']], 'C4b'],
    ['attribute-gt-split', [[SPLIT, String.raw`  const parts = String(xml).split(/(<!\[CDATA\[[\s\S]*?\]\]>|<[^>]+>)/);`]], 'C4b'],
    ['undo-overwrites-later-edits', [['      if (cur.version.number !== it.to) { plan.later.push(it.id); plan.pos++; continue; }', '']], 'C5'],
    ['no-lost-answer-stamp', [["    if (((page.version || {}).message || '') === stamp) {", '    if (false) {']], 'C6'],
    ['trash-edited-pages', [['      if ((g.page.version || {}).number > 1) { plan.later.push(it.id); plan.pos++; continue; }', '']], 'C7'],
    ['create-twice-after-lost-answer', [['    if (plan.unsure && plan.unsure.includes(i)) {', '    if (false) {']], 'C8'],
    ['adopt-found-page', [["      if (found) { (plan.unknown ||= []).push({ id: String(found.id), title }); plan.pos++; continue; }", "      if (found) { plan.created.push({ id: String(found.id), i }); plan.pos++; continue; }"]], 'C8'],
    ['no-seal', [['    const sealedId = await sealNewPlan(r.planId, fresh.k);', '    const sealedId = r.planId;'], ["  return s && plan && plan.status === 'planned'", "  return null && s && plan && plan.status === 'planned'"]], 'C9'],
    ['search-stops-at-first-page', [['    if (!cursor || !(j.results || []).length) return { pages: out, more: false, ...(unchecked ? { unchecked } : {}) };', '    return { pages: out, more: false, ...(unchecked ? { unchecked } : {}) };']], 'C10'],
    ['busy-is-refusal', [["function transient(r) { if (r && (r.status === 429 || r.status >= 500)) {", "function transient(r) { if (false) {"]], 'C11'],
    ['lost-label-forgotten', [['    if (done && plan.inflight === id) {', '    if (false) {']], 'C12'],
    ['cql-unchecked', [['  if (bad) return { error: bad };', '']], 'C13'],
    ['first-label-page-only', [['    if (!cursor) break;\n  }\n  return out;', '    break;\n  }\n  return out;']], 'C14'],
    ['lock-steals', [['{ key = `lock:${rand}:${exp}`; continue; }', '{ await kvs.delete(key).catch(() => {}); continue; }']], 'C15'],
    ['unknown-readable', [["'lastReceipt', 'receipt', 'unknown'];", "'lastReceipt', 'receipt'];"]], 'C17'],
    ['pua-input-allowed', [["  if (/[" + String.fromCharCode(92) + "ue000-" + String.fromCharCode(92) + "uefff]/.test(find + rep)) return", "  if (false) return"]], 'C18'],
    ['inflight-in-memory', [["    await persist();", ""]], 'C19'],
    ['claims-after-429', [["    catch (e) { if (e && e.definite) plan.inflight = null; throw e; }", "    catch (e) { throw e; }"]], 'C20'],
    ['create-429-refused', [["    if (r.status === 429) transient(r);", ""]], 'C21'],
    ['delete-503-refused', [["      transient(r);                                            // busy: stop", "      // busy: stop"]], 'C21'],
    ['drop-any-lock', [["  if (cur === undefined || cur === null || String(cur).split('|')[1] !== h.owner) return;" + String.fromCharCode(10), ""]], 'C22'],
    ['sample-only', [["  const list = plan.kind === 'undo' ? all.filter((x) => !skip.has(String(x.id))) : all;", "  const list = plan.kind === 'undo' ? all.filter((x) => !skip.has(String(x.id))) : all.slice(-10);"]], 'C25'],
    ['finished-ignores-check', [["  const finished = workDone && checkedAll;", "  const finished = workDone;"]], 'C23'],
    ['replace-unchecked', [["      if (!(g.status === 200 && ((g.page.version || {}).message || '') === `Heavy Lifter: replace (plan ${rand})`)) return 'bad';", "      if (false) return 'bad';"]], 'C24'],
    ['stuck-still-verified', [["  const pre = checkedAll && !(plan.vstuck || []).length ? 'Verified in Confluence just now: '", "  const pre = checkedAll ? 'Verified in Confluence just now: '"]], 'C26'],
    ['throw-loses-queue', [["  } catch (e) { return 'retry'; }", "  } catch (e) { if (e && e.definite) return 'retry'; throw e; }"]], 'C27'],
    ['edited-since-hidden', [["      return ((now.page.version || {}).number || 0) > item.to ? 'edited' : 'ok';", "      return 'ok';"]], 'C28'],
    ['late-deadline', [["receiptOf(plan, rand, startedAt + 18500)", "receiptOf(plan, rand, startedAt + 21000)"]], 'C29'],
    ['unreadable-ok', [["      if (now.status !== 200) return 'bad';", "      if (now.status !== 200) return 'ok';"]], 'C30'],
    ['labels-past-deadline', [["    if (n && deadline && Date.now() > deadline) throw new Error('time budget used - looking again next call'); // v6\n", ""]], 'C31'],
    ['space-in-text', [["  const masked = s.replace(", "  const masked = s; const unusedMask = s.replace("]], 'C34'],
    ['plan-on-unchecked-space', [["  if (s.unchecked) return { retryLater: SPACE_UNCHECKED_PLAN }; // v8b labels", "  if (false) return { retryLater: SPACE_UNCHECKED_PLAN }; // v8b labels"]], 'C34'],
    ['space-unchecked', [["    if (st === 'missing') return { error:", "    if (false) return { error:"]], 'C33'],
    ['space-outage-as-found', [["  if (!r.ok) return 'unavailable';", "  if (!r.ok) return 'found';"]], 'C33'],
    ['status-says-just-now', [["  if (at && typeof last.receipt === 'string') last.receipt = ", "  if (false) last.receipt = "]], 'C32'],
    ['late-seal', [["  return s && plan && plan.status === 'planned'", "  return null && s && plan && plan.status === 'planned'"]], 'C16']
  ];
  for (const c of controls) {
    const res = await suite(mutant(c[0], c[1]));
    c.push(res.filter((t) => !t.pass).map((t) => t.name.split(' ')[0]));
  }
} catch (err) {
  console.log(`INCONCLUSIVE: the test harness could not run (${err && err.stack || err})`);
  process.exit(2);
}
let bad = 0;
for (const t of real) { console.log(`${t.pass ? 'PASS' : 'FAIL'}  ${t.name}${t.pass ? '' : '  -> ' + t.detail}`); if (!t.pass) bad++; }
for (const [name, , want, got] of controls) {
  const caught = got.includes(want);
  console.log(`${caught ? 'GOOD' : 'BAD '}  control ${name}: expected ${want} to fail; failed: ${got.join(',') || 'none'}`);
  if (!caught) bad++;
}
console.log(bad ? `RESULT: ${bad} problem(s)` : `RESULT: all ${real.length} pass on the real code, and all ${controls.length} broken controls are caught`);
process.exit(bad ? 1 : 0);
