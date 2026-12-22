// PORTED-FROM: ../heavy-lifter/src/heavy.js - the one-card flow (planOnly -> runPlan -> continuePlan), the atomic job
// lock, the card seal, and v22 sealed storage are ported line by line; the Confluence calls are new (shapes from
// Atlassian's Confluence REST v1/v2 OpenAPI files).
//
// HEAVY LIFTER FOR CONFLUENCE - the companion to the Jira app. Atlassian's app-compatibility rules keep a multi-product
// Forge app on a single site, so Confluence gets its own small app with the same promises:
//   * one Accept card per job (Rovo shows it; the card must carry the plan's own words or nothing runs),
//   * the job's page list is frozen when the plan is made (the card's number is exactly what is touched),
//   * every change is read back from Confluence, and the receipt says what really happened,
//   * undo for every job: page edits come back from the page's own version history; labels are put back; pages it
//     created go to the space's trash (recoverable) unless someone edited them since,
//   * the job's own words (CQL, find/replace text, titles) are stored only sealed under a key that lives in the planId.
//
// Jobs:  labels (add / remove on every page a CQL query finds) - replace (find and replace text in page bodies) -
//        create (many child pages under one parent) - undo (of any of them).
// Reads: count-pages, list-pages (CQL, every page, no 25-result stop).

import api, { route } from '@forge/api';
import * as forgeApi from '@forge/api'; // v8: getAppContext (app + environment id) for the changes-page link
import { kvs } from '@forge/kvs';
import { randomBytes, createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

const TTL30 = { ttl: { value: 30, unit: 'DAYS' } };
const CALL_MS = 17000;      // stop starting new pages after this long: Rovo gives an action about 20 seconds
const LEASE_MS = 25000;     // how long one call may hold the job lock
const PAGE_CAP = 500;       // most pages one job touches (the plan says so if the query finds more)
const LIST_CAP = 2000;      // most pages count/list read
const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

// ---------------------------------------------------------------------------------------------------------------------
// Sealed storage (port of heavy.js v22). A plan's words are kept only as AES-256-GCM ciphertext under a random key that
// travels inside the planId ("<rand>.<token>"); storage never holds the key.
// ---------------------------------------------------------------------------------------------------------------------
const SEALED = ['cql', 'find', 'replace', 'label', 'titles', 'body', 'parentTitle', 'lastReceipt', 'receipt', 'unknown'];
const toToken = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const fromToken = (t) => { try { return JSON.parse(Buffer.from(String(t), 'base64url').toString('utf8')); } catch (e) { return null; } };
const planKey = (planId) => String(planId || '').split('.')[0];
function sealWith(k, value) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}
function openWith(k, blob) {
  try {
    const b = Buffer.from(String(blob), 'base64url');
    const d = createDecipheriv('aes-256-gcm', k, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  } catch (e) { return null; }
}
function keyOf(planId) {
  const t = fromToken(String(planId || '').split('.')[1] || '');
  if (!t || typeof t.k !== 'string') return null;
  const k = Buffer.from(t.k, 'base64url');
  return k.length === 32 ? k : null;
}
const keepKey = (plan, k) => { if (plan && typeof plan === 'object' && k) Object.defineProperty(plan, '__k', { value: k, enumerable: false, configurable: true, writable: true }); return plan; };
function sealPlan(plan, k) {
  const out = JSON.parse(JSON.stringify(plan));
  const secret = {};
  for (const p of SEALED) if (out[p] !== undefined) { secret[p] = out[p]; delete out[p]; }
  out.sealed = sealWith(k, secret);
  return out;
}
function stripSealed(plan) { const out = JSON.parse(JSON.stringify(plan)); for (const p of SEALED) delete out[p]; return out; }

/** Save a plan: its words sealed when the key is known; a call without the key never writes them in clear. */
async function savePlan(id, plan) {
  let stored = { ...plan };
  delete stored.sealedNoKey; delete stored.broken;
  const k = plan.__k || keyOf(id) || freshKeyFor(plan);
  if (k) stored = sealPlan(stored, k);
  else if (stored.sealed) stored = stripSealed(stored);
  await kvs.set(`plan:${planKey(id)}`, stored, TTL30);
}
/** Load a plan and open its words with the planId's key. Wrong key = broken; no key = words stay sealed. */
async function loadPlan(planId) {
  const rand = planKey(planId);
  if (!rand) return undefined;
  let plan = await kvs.get(`plan:${rand}`);
  if (!plan) return plan;
  const k = keyOf(planId);
  if (plan.sealed) {
    const secret = k ? openWith(k, plan.sealed) : null;
    if (k && !secret) return { ...plan, broken: 'The planId is incomplete or was changed. Use the exact planId from the plan.' };
    plan = { ...plan };
    if (secret) Object.assign(plan, secret); else plan.sealedNoKey = true;
  }
  return keepKey(plan, k);
}
// A planning call holds its key BEFORE it writes anything (review #2), so a new plan is never stored readable. Only a NEW
// plan of this call (planned, never run, not sealed) takes it; a source plan saved during an undo plan keeps its own key.
const planKeyStore = new AsyncLocalStorage();
function freshKeyFor(plan) {
  const s = planKeyStore.getStore();
  return s && plan && plan.status === 'planned' && !(plan.chunks > 0) && !plan.sealed ? s.k : null;
}
/** planOnly: hand out the planId that carries the key the new plan was sealed with (null = it could not be stored safely). */
async function sealNewPlan(planId, k0) {
  if (keyOf(planId)) return planId;
  const rand = planKey(planId);
  const raw = await kvs.get(`plan:${rand}`);
  if (!raw) return planId;
  if (raw.sealed) return k0 && openWith(k0, raw.sealed) ? `${rand}.${toToken({ k: k0.toString('base64url') })}` : planId;
  const k = k0 || randomBytes(32);
  try { await kvs.set(`plan:${rand}`, sealPlan(raw, k), TTL30); }
  catch (e) { await kvs.delete(`plan:${rand}`).catch(() => {}); return null; }
  return `${rand}.${toToken({ k: k.toString('base64url') })}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Atomic job lock (port of heavy.js): Forge storage writes a key only if it does not exist yet - of two calls that start
// the same job at the same instant, exactly one runs. The lock expires on its own.
// ---------------------------------------------------------------------------------------------------------------------
// (review #6) A lock left by a crashed call is never deleted - two callers that both saw it expired could each delete the
// other's fresh lock and both run. The expired lock is stepped over to a NEW key named after its expiry, where every such
// caller meets and FAIL_IF_EXISTS lets exactly one in. A call only ever deletes the one lock key it took.
const heldLocks = new Map();
async function takeLock(planId, plan) {
  const rand = planKey(planId);
  let key = `lock:${rand}`;
  let won = false;
  const owner = randomBytes(8).toString('hex'); // this call's mark on the lock (round 2, #6)
  for (let hop = 0; hop < 6 && !won; hop++) {
    try { await kvs.set(key, `${Date.now() + LEASE_MS}|${owner}`, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: Math.ceil(LEASE_MS / 1000), unit: 'SECONDS' } }); won = true; break; }
    catch (e) { /* held by someone, or storage failed */ }
    const held = await kvs.get(key).catch(() => undefined);
    if (held === undefined || held === null) continue;
    const exp = typeof held === 'number' ? held : Number(String(held).split('|')[0]);
    if (Number.isFinite(exp) && exp < Date.now()) { key = `lock:${rand}:${exp}`; continue; }
    return false;
  }
  if (!won) return false;
  heldLocks.set(rand, { key, owner });
  const fresh = await kvs.get(`plan:${rand}`).catch(() => undefined);
  if (!fresh || (fresh.chunks || 0) !== (plan.chunks || 0) || (fresh.leaseUntil || 0) > Date.now()) { await dropLock(planId); return false; }
  return true;
}
async function dropLock(planId) {
  const rand = planKey(planId);
  const h = heldLocks.get(rand);
  if (!h) return;
  heldLocks.delete(rand);
  // Forge may have expired our key and another call taken it since: delete it only if it still carries OUR mark.
  const cur = await kvs.get(h.key).catch(() => undefined);
  if (cur === undefined || cur === null || String(cur).split('|')[1] !== h.owner) return;
  await kvs.delete(h.key).catch(() => {});
}

// ---------------------------------------------------------------------------------------------------------------------
// Confluence helpers
// ---------------------------------------------------------------------------------------------------------------------
/** 429 (slow down) and 5xx are temporary: stop this call, keep the item, and say "continue" (review #13). */
function transient(r) { if (r && (r.status === 429 || r.status >= 500)) { const e = new Error(`Confluence is busy (HTTP ${r.status}) - wait a moment`); e.definite = true; throw e; } }
async function confSays(r) {
  try { const j = await r.json(); return (j.message || (j.errors || []).map((e) => e.title || e.message).join('; ') || `HTTP ${r.status}`).toString().slice(0, 200); }
  catch (e) { return `HTTP ${r.status}`; }
}
/** The user's CQL is wrapped as "type = page AND (<cql>)". Unbalanced brackets or quotes could break out of the wrapper and
 *  widen the job (port of heavy.js jqlProblem; review #11). Returns an error message, or null. */
function cqlProblem(cql) {
  let depth = 0, quote = null;
  for (let i = 0; i < cql.length; i++) {
    const ch = cql[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth < 0) break;
  }
  return depth === 0 && !quote ? null : 'That CQL has unbalanced brackets or quotes. Fix it and try again (nothing was changed).';
}
// v8 (measured live 2026-12-12 on the demo site): Confluence's search answers 200 and NO pages for a space key that does
// not exist ("space = ZZQX"), so "0 pages" could mean "that space key is wrong" - and "space = HR OR space = ZZQX" would
// quietly search HR alone. Every space key a query names is therefore looked up first (as the user). A label that does
// not exist is a real zero (labels are free text), so labels are not checked.
function cqlSpaceKeys(cql) {
  const s = String(cql);
  // v8b (Codex final review #5): look only at real "space" clauses. Text inside quotes - text ~ "space = ZZQX", or the
  // find text of a replace - is masked first (same length, so positions still point into the original query).
  const masked = s.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, (m) => m[0] + '\u0001'.repeat(Math.max(0, m.length - 2)) + m[m.length - 1]);
  const keys = new Set();
  const take = (start, len) => s.slice(start, start + len).trim().replace(/^["']|["']$/g, '');
  for (const m of masked.matchAll(/\bspace(?:\.key)?\s*=\s*("[^"]*"|'[^']*'|[A-Za-z0-9_~-]+)/gi)) {
    const v = take(m.index + m[0].length - m[1].length, m[1].length);
    if (v) keys.add(v);
  }
  for (const m of masked.matchAll(/\bspace(?:\.key)?\s+in\s*\(([^)]*)\)/gi)) {
    let at = m.index + m[0].indexOf('(') + 1;
    for (const part of m[1].split(',')) { const v = take(at, part.length); if (v) keys.add(v); at += part.length + 1; }
  }
  return [...keys].slice(0, 10);
}
/** 'found' / 'missing' (no such key, or one this person cannot see) / 'unavailable' (the lookup itself failed). */
async function spaceState(key) {
  let r;
  try { r = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?keys=${key}`, { headers: JSON_HEADERS }); } catch (e) { return 'unavailable'; }
  if (!r.ok) return 'unavailable';
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  if (!j || !Array.isArray(j.results)) return 'unavailable';
  return j.results.length ? 'found' : 'missing';
}
async function visibleSpaces() {
  try {
    const r = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?limit=15`, { headers: JSON_HEADERS });
    if (!r.ok) return '';
    const l = (((await r.json()) || {}).results || []).map((s) => `${s.name || s.key} (${s.key})`);
    return l.length ? ` Spaces you can see include: ${l.join(', ')}.` : '';
  } catch (e) { return ''; }
}
/** Every page a CQL query finds (pages only, current only), up to cap. Follows Confluence's cursor - never stops at 25. */
async function searchPages(cql, cap) {
  const bad = cqlProblem(String(cql));
  if (bad) return { error: bad };
  let unchecked = false;
  for (const key of cqlSpaceKeys(cql)) {
    const st = await spaceState(key);
    if (st === 'missing') return { error: `There is no space with the key "${key}" that you can see.${await visibleSpaces()} Which space do you mean? Nothing was changed.` };
    if (st === 'unavailable') unchecked = true;
  }
  const q = `type = page AND (${cql})`;
  const out = [];
  let cursor = null;
  for (let n = 0; n < 100 && out.length < cap; n++) {
    const r = cursor
      ? await api.asUser().requestConfluence(route`/wiki/rest/api/content/search?cql=${q}&limit=100&cursor=${cursor}`, { headers: JSON_HEADERS })
      : await api.asUser().requestConfluence(route`/wiki/rest/api/content/search?cql=${q}&limit=100`, { headers: JSON_HEADERS });
    if (!r.ok) return { error: `Confluence would not run that search (${await confSays(r)}). Which space or pages do you mean? Nothing was changed.` };
    const j = await r.json();
    for (const p of j.results || []) if (out.length < cap && (!p.type || p.type === 'page')) out.push({ id: String(p.id), title: p.title });
    const next = (j._links || {}).next;
    cursor = next ? new URLSearchParams(String(next).split('?')[1] || '').get('cursor') : null;
    if (!cursor || !(j.results || []).length) return { pages: out, more: false, ...(unchecked ? { unchecked } : {}) };
  }
  return { pages: out, more: true, ...(unchecked ? { unchecked } : {}) };
}
const SPACE_UNCHECKED_PLAN = 'Confluence could not check the space key just now, so I have not planned the change (nothing was changed). Ask again in a moment.';
const SPACE_UNCHECKED = 'Confluence could not check the space key just now, so a misspelt key would not have been caught. If it may be wrong, ask again in a moment.';
async function getPage(id, version) {
  const r = version
    ? await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${id}?body-format=storage&version=${version}`, { headers: JSON_HEADERS })
    : await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${id}?body-format=storage`, { headers: JSON_HEADERS });
  transient(r);
  if (!r.ok) return { status: r.status, why: await confSays(r) };
  return { status: 200, page: await r.json() };
}
async function putPage(page, body, message) {
  const r = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${page.id}`, {
    method: 'PUT', headers: JSON_HEADERS,
    body: JSON.stringify({ id: page.id, status: 'current', title: page.title, body: { representation: 'storage', value: body }, version: { number: page.version.number + 1, message } })
  });
  transient(r);
  return r.ok ? { ok: true } : { ok: false, status: r.status, why: await confSays(r) };
}
async function pageLabels(id, deadline = 0) {
  // Every label of the page, following Confluence's cursor (review #10: a label past the first page must still count).
  const out = [];
  let cursor = null;
  for (let n = 0; n < 20; n++) {
    if (n && deadline && Date.now() > deadline) throw new Error('time budget used - looking again next call'); // v6
    const r = cursor
      ? await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${id}/labels?limit=250&cursor=${cursor}`, { headers: JSON_HEADERS })
      : await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${id}/labels?limit=250`, { headers: JSON_HEADERS });
    transient(r);
    if (!r.ok) return null;
    const j = await r.json();
    out.push(...(j.results || []).map((l) => String(l.name).toLowerCase()));
    const next = (j._links || {}).next;
    cursor = next ? new URLSearchParams(String(next).split('?')[1] || '').get('cursor') : null;
    if (!cursor) break;
  }
  return out;
}
async function addLabel(id, label) {
  const r = await api.asUser().requestConfluence(route`/wiki/rest/api/content/${id}/label`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify([{ prefix: 'global', name: label }]) });
  transient(r);
  return r.ok ? { ok: true } : { ok: false, status: r.status, why: await confSays(r) };
}
async function removeLabel(id, label) {
  const r = await api.asUser().requestConfluence(route`/wiki/rest/api/content/${id}/label?name=${label}`, { method: 'DELETE', headers: JSON_HEADERS });
  transient(r);
  return r.ok || r.status === 404 ? { ok: true } : { ok: false, status: r.status, why: await confSays(r) };
}
async function spaceByKey(key) {
  const r = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?keys=${key}`, { headers: JSON_HEADERS });
  if (!r.ok) return null;
  return ((await r.json()).results || [])[0] || null;
}
async function pageByTitle(spaceId, title) {
  const r = await api.asUser().requestConfluence(route`/wiki/api/v2/pages?space-id=${spaceId}&title=${title}&status=current`, { headers: JSON_HEADERS });
  if (!r.ok) return null;
  return ((await r.json()).results || [])[0] || null;
}

/**
 * Find and replace in a page's storage format (XHTML). Only TEXT is changed - never tags, attributes, macro parameters
 * or code blocks (CDATA). The search text is matched as the page stores it (& < > escaped). Text split across two
 * formatting runs (half bold) does not match, and the receipt counts such pages as "no exact match" instead of guessing.
 */
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Text is matched as the reader sees it (review #4): the known entities are decoded first, so "amp" can never eat "&amp;"
// and a quote typed by the user matches "&quot;". Unknown named entities stay untouched placeholders. Only text nodes that
// really change are written back (re-escaped); every other byte of the page stays exactly as it was.
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
function decodeText(s) {
  const kept = [];
  const hold = (raw) => { kept.push(raw); return String.fromCharCode(0xe000 + kept.length - 1); };
  // Characters ALREADY in the private-use block are held as placeholders too, so a page's own U+E000.. characters can never
  // be mistaken for a placeholder and dropped (found by the round-2 review, 2026-12-12). Same for &#xE000;-style entities.
  const pre = s.replace(/[\ue000-\uefff]/g, (ch) => hold(ch));
  const text = pre.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, e) => {
    if (e[0] === '#') { const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); if (cp > 0 && cp < 0x110000 && !(cp >= 0xe000 && cp <= 0xefff)) return String.fromCodePoint(cp); }
    else if (ENT[e] !== undefined) return ENT[e];
    return hold(m);                                                       // unknown entity: an opaque placeholder
  });
  return kept.length > 4000 ? null : { text, kept };                      // too many to hold safely: leave the node alone
}
function encodeText(s, kept) {
  return xmlEsc(s).replace(/\u00a0/g, '&nbsp;').replace(/[\ue000-\uefff]/g, (ch) => kept[ch.charCodeAt(0) - 0xe000] || '');
}
function replaceInStorage(xml, find, rep) {
  if (!find) return { out: xml, n: 0 };
  // A tag may hold ">" inside a quoted attribute: the tag pattern skips over quoted values.
  const parts = String(xml).split(/(<!\[CDATA\[[\s\S]*?\]\]>|<(?:[^>"']|"[^"]*"|'[^']*')*>)/);
  let inParam = 0, n = 0;
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i];
    if (!s) continue;
    if (s.startsWith('<![CDATA[')) continue;                                    // code / plain-text macro bodies
    if (s.startsWith('<')) {
      if (/^<ac:parameter\b/.test(s) && !/\/>$/.test(s)) inParam++;            // macro settings are not page text
      else if (/^<\/ac:parameter>/.test(s)) inParam = Math.max(0, inParam - 1);
      continue;
    }
    if (inParam) continue;
    const d = decodeText(s);
    if (!d) continue;
    const { text, kept } = d;
    if (/[\ue000-\uefff]/.test(find)) continue;                                // never match into a placeholder
    const hits = text.split(find).length - 1;
    if (hits) { parts[i] = encodeText(text.split(find).join(rep), kept); n += hits; }
  }
  return { out: parts.join(''), n };
}

// ---------------------------------------------------------------------------------------------------------------------
// Planning (dry runs). Each returns { plan, planId } and stores the plan; nothing in Confluence changes.
// ---------------------------------------------------------------------------------------------------------------------
const newRand = () => randomBytes(8).toString('hex'); // 64 random bits (review #14)
const clean = (s) => String(s ?? '').trim();

async function labelsPlan(payload) {
  const cql = clean(payload.cql), op = /^remove$/i.test(clean(payload.op)) ? 'remove' : 'add';
  const label = clean(payload.label).toLowerCase();
  if (!cql) return { ask: 'Which pages? Give me CQL, for example: space = HR AND title ~ "policy".' };
  if (!label || /[\s:]/.test(label)) return { ask: 'Which label? One word with no spaces or colons (Confluence labels cannot have them).' };
  const s = await searchPages(cql, PAGE_CAP);
  if (s.error) return { ask: s.error };
  if (s.unchecked) return { retryLater: SPACE_UNCHECKED_PLAN }; // v8b labels: no plan on an unchecked space key
  if (!s.pages.length) return { nothingToDo: 'That query finds no pages, so nothing would change.' };
  const rand = newRand();
  await savePlan(rand, { kind: 'labels', op, label, cql, ids: s.pages.map((p) => p.id), pos: 0, changed: [], already: 0, refused: [], status: 'planned', chunks: 0, createdAt: new Date().toISOString() });
  return {
    plan: `${op === 'add' ? 'Add' : 'Remove'} the label "${label}" ${op === 'add' ? 'to' : 'from'} ${s.pages.length} page${s.pages.length === 1 ? '' : 's'}${s.more ? ` (the first ${PAGE_CAP}; the query finds more)` : ''}. Pages that already ${op === 'add' ? 'have' : 'lack'} it are left alone. Undo puts it back as it was.`,
    sample: s.pages.slice(0, 5).map((p) => p.title), planId: rand, capped: !!s.more
  };
}

async function replacePlan(payload) {
  const cql = clean(payload.cql), find = String(payload.find ?? ''), rep = String(payload.replace ?? '');
  if (!cql) return { ask: 'Which pages? Give me CQL, for example: space = ITO.' };
  if (!find.trim()) return { ask: 'What text should I find?' };
  if (/[\ue000-\uefff]/.test(find + rep)) return { ask: 'The find or replace text holds special private-use characters I cannot handle safely. Leave them out and try again.' };
  if (find === rep) return { nothingToDo: 'The find and replace texts are the same, so nothing would change.' };
  // Narrow with Confluence's own text search, then match EXACTLY on each page when the job runs.
  const s = await searchPages(`(${cql}) AND text ~ ${JSON.stringify(find.replace(/[\\"]/g, ' '))}`, PAGE_CAP);
  if (s.error) return { ask: s.error };
  if (s.unchecked) return { retryLater: SPACE_UNCHECKED_PLAN }; // v8b replace: no plan on an unchecked space key
  if (!s.pages.length) return { nothingToDo: `No page in that query mentions "${find}", so nothing would change.` };
  const rand = newRand();
  await savePlan(rand, { kind: 'replace', cql, find, replace: rep, ids: s.pages.map((p) => p.id), pos: 0, changed: [], noMatch: 0, refused: [], status: 'planned', chunks: 0, createdAt: new Date().toISOString() });
  return {
    plan: `Replace "${find}" with "${rep}" in the text of up to ${s.pages.length} page${s.pages.length === 1 ? '' : 's'}${s.more ? ` (the first ${PAGE_CAP}; more match)` : ''} (exact, case-sensitive; macro settings, code blocks and links' targets are not touched, while text inside panels such as an info box is page text and is replaced). Each page gets a new version, so undo restores the version before.`,
    sample: s.pages.slice(0, 5).map((p) => p.title), planId: rand, capped: !!s.more
  };
}

async function createPlan(payload) {
  const spaceKey = clean(payload.space).toUpperCase();
  const titles = String(payload.titles || '').split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
  if (!spaceKey) return { ask: 'Which space (its key, like HR)?' };
  if (!titles.length) return { ask: 'Which pages? Give me one title per line.' };
  if (titles.length > PAGE_CAP) return { ask: `That is ${titles.length} pages; one job makes at most ${PAGE_CAP}. Split the list.` };
  const space = await spaceByKey(spaceKey);
  if (!space) return { ask: `I cannot see a space with the key ${spaceKey}.` };
  let parent = null;
  const pref = clean(payload.parent);
  if (pref) {
    parent = /^\d+$/.test(pref) ? ((await getPage(pref)).page || null) : await pageByTitle(space.id, pref);
    if (!parent || String(parent.spaceId) !== String(space.id)) return { ask: `I cannot find a page "${pref}" in ${spaceKey} to put them under.` };
  }
  // Confluence titles are unique in a space: a title that already exists is skipped and named (never a second copy).
  const seen = new Set(); const skip = []; const exists = [];
  for (let i = 0; i < titles.length; i++) {
    const t = titles[i].toLowerCase();
    if (seen.has(t)) { skip.push(i); exists.push(`"${titles[i]}" is listed twice`); continue; }
    seen.add(t);
    if (i < 200 && await pageByTitle(space.id, titles[i])) { skip.push(i); exists.push(`"${titles[i]}" already exists`); }
  }
  const make = titles.length - skip.length;
  if (!make) return { nothingToDo: `All ${titles.length} pages already exist in ${spaceKey}: ${exists.slice(0, 5).join(', ')}.` };
  const body = clean(payload.body);
  if (Buffer.byteLength(JSON.stringify(titles)) + body.length > 150000) return { ask: 'That list is too long to keep safely in one job (over 150 KB). Split it into smaller lists.' };
  const rand = newRand();
  await savePlan(rand, { kind: 'create', spaceId: String(space.id), spaceKey, parentId: parent ? String(parent.id) : null, parentTitle: parent ? parent.title : null, titles, skip, body, pos: 0, created: [], refused: [], status: 'planned', chunks: 0, createdAt: new Date().toISOString() });
  const list = titles.filter((_, i) => !skip.includes(i));
  return {
    plan: `Create ${make} page${make === 1 ? '' : 's'} in ${spaceKey}${parent ? ` under "${parent.title}"` : ' at the top of the space'}: ${list.slice(0, 10).join('; ')}${make > 10 ? `; ...and ${make - 10} more` : ''}.${exists.length ? ` Skipped: ${exists.slice(0, 5).join(', ')}.` : ''} Undo moves them to the space's trash.`,
    planId: rand
  };
}

/** Undo plan for a finished (or partly finished) job. Works from the job page's own record of what it changed. */
async function undoPlan(payload) {
  const fromId = clean(payload.fromPlanId);
  const src = fromId ? await loadPlan(fromId) : undefined;
  if (!src) return { ask: 'Which job should I undo? Give me its planId.' };
  if (src.broken) return { blocked: src.broken };
  if (src.kind === 'undo') return { cannotUndo: 'That job was itself an undo. To reverse it, ask for the original change again.' };
  // v2.9.2 (Codex second pass, new P1): an undo that FINISHED but left pages Confluence refused (or that never read back)
  // is not "already undone": a new undo may retry exactly those pages. Pages edited after the job stay left alone - the
  // retry only covers the refused / unconfirmed ones, and each page is still checked against its version before writing.
  let retryOnly = null;
  if (src.undoPlanId) {
    const prev = await kvs.get(`plan:${src.undoPlanId}`);
    const leftOver = prev ? [...(prev.refused || []), ...(prev.vstuck || [])].map(String) : [];
    if (prev && prev.status === 'done' && !leftOver.length) return { cannotUndo: `That job was already undone (plan ${src.undoPlanId}).` };
    if (prev && prev.status === 'done') retryOnly = new Set(leftOver);
  }
  const allItems = src.kind === 'replace' ? src.changed : src.kind === 'labels' ? src.changed : src.created;
  const items = retryOnly ? (allItems || []).filter((x) => retryOnly.has(String(x.id))) : allItems;
  if (!(items || []).length) return { nothingToUndo: 'That job changed nothing, so there is nothing to undo.' };
  if (src.kind === 'labels' && src.sealedNoKey) return { ask: 'That job\'s label is sealed with a key that only the chat which ran it holds. Undo it from that chat.' };
  const rand = newRand();
  if (!(await takeLock(fromId, src))) return { ask: 'A part of that job is running right now. Ask me to undo it again in a moment.' };
  try { src.undoPlanId = rand; await savePlan(fromId, src); } finally { await dropLock(fromId); }
  await savePlan(rand, { kind: 'undo', sourceKind: src.kind, source: planKey(fromId), op: src.op, label: src.label, items, pos: 0, back: 0, later: [], refused: [], status: 'planned', chunks: 0, createdAt: new Date().toISOString() });
  const n = items.length;
  const what = src.kind === 'replace' ? `restore the version before the job on ${n} page${n === 1 ? '' : 's'} (pages edited since are left alone and named)`
    : src.kind === 'labels' ? `${src.op === 'add' ? 'remove' : 'put back'} the label${src.label ? ` "${src.label}"` : ''} on the ${n} page${n === 1 ? '' : 's'} the job changed`
    : `move the ${n} page${n === 1 ? '' : 's'} it created to the space's trash (pages edited since are left alone)`;
  return { plan: `Undo that job: ${what}.`, planId: rand };
}

// ---------------------------------------------------------------------------------------------------------------------
// Running. One call works until CALL_MS, saves, and says finished true/false; continue-plan carries on.
// ---------------------------------------------------------------------------------------------------------------------
async function stepLabels(plan, startedAt, persist) {
  while (plan.pos < plan.ids.length && Date.now() - startedAt < CALL_MS) {
    const id = plan.ids[plan.pos];
    const have = await pageLabels(id);
    if (have === null) { plan.refused.push(id); plan.pos++; continue; }
    const present = have.includes(plan.label);
    const done = (plan.op === 'add' && present) || (plan.op === 'remove' && !present);
    // A write sent last time whose answer was lost (plan.inflight): finding it done now means WE did it - record it for undo.
    if (done && plan.inflight === id) { plan.changed.push({ id }); plan.inflight = null; plan.pos++; continue; }
    if (done) { plan.already++; plan.pos++; continue; }
    plan.inflight = id;
    await persist();                          // saved BEFORE sending, so even a call that is killed mid-request leaves the mark
    let r;
    try { r = plan.op === 'add' ? await addLabel(id, plan.label) : await removeLabel(id, plan.label); }
    catch (e) { if (e && e.definite) plan.inflight = null; throw e; } // a definite 429/5xx: nothing was applied
    plan.inflight = null;
    if (r.ok) plan.changed.push({ id }); else plan.refused.push(id);
    plan.pos++;
  }
}
async function stepReplace(plan, rand, startedAt) {
  const stamp = `Heavy Lifter: replace (plan ${rand})`;
  while (plan.pos < plan.ids.length && Date.now() - startedAt < CALL_MS) {
    const id = plan.ids[plan.pos];
    const g = await getPage(id);
    if (g.status !== 200) { plan.refused.push(id); plan.pos++; continue; }
    const page = g.page;
    // A call that died after Confluence saved the edit: the page's newest version carries this job's stamp - count it.
    if (((page.version || {}).message || '') === stamp) {
      if (!plan.changed.some((c) => c.id === id)) plan.changed.push({ id, from: page.version.number - 1, to: page.version.number });
      plan.pos++; continue;
    }
    const { out, n } = replaceInStorage(((page.body || {}).storage || {}).value || '', plan.find, plan.replace);
    if (!n) { plan.noMatch++; plan.pos++; continue; }
    const w = await putPage(page, out, stamp);
    if (w.ok) plan.changed.push({ id, from: page.version.number, to: page.version.number + 1, n });
    else if (w.status === 409) { /* someone saved in between: try this page again on the next pass */ break; }
    else plan.refused.push(id);
    plan.pos++;
  }
}
async function stepCreate(plan, startedAt) {
  while (plan.pos < plan.titles.length && Date.now() - startedAt < CALL_MS) {
    const i = plan.pos;
    if (plan.skip.includes(i)) { plan.pos++; continue; }
    const title = plan.titles[i];
    // A lost answer last time: the title may already be there (titles are unique in a space) - never create twice. But a
    // page found by its title is NOT proven to be ours (someone may have made it meanwhile - review #1): it is named as
    // "check by hand" and undo never touches it.
    if (plan.unsure && plan.unsure.includes(i)) {
      const found = await pageByTitle(plan.spaceId, title);
      plan.unsure = plan.unsure.filter((x) => x !== i);
      if (found) { (plan.unknown ||= []).push({ id: String(found.id), title }); plan.pos++; continue; }
    }
    const body = plan.body ? `<p>${xmlEsc(plan.body)}</p>` : '<p></p>';
    let r;
    try {
      r = plan.parentId
        ? await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ spaceId: plan.spaceId, status: 'current', title, parentId: plan.parentId, body: { representation: 'storage', value: body } }) })
        : await api.asUser().requestConfluence(route`/wiki/api/v2/pages?root-level=true`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ spaceId: plan.spaceId, status: 'current', title, body: { representation: 'storage', value: body } }) }); // at the top of the space, as the card says (review #15)
    } catch (e) { (plan.unsure ||= []).push(i); break; }   // the answer was lost: look before trying again
    if (r.status === 429) transient(r);                       // told to slow down: nothing was made - stop and continue later
    if (r.ok) {
      let p = null;
      try { p = await r.json(); } catch (e) { p = null; }
      if (!p || !p.id) { (plan.unsure ||= []).push(i); break; } // made, but the answer was garbled (review #8): look before trying again
      plan.created.push({ id: String(p.id), i });
    }
    else if (r.status >= 500) { (plan.unsure ||= []).push(i); break; }
    else plan.refused.push(i);
    plan.pos++;
  }
}
async function stepUndo(plan, rand, startedAt) {
  while (plan.pos < plan.items.length && Date.now() - startedAt < CALL_MS) {
    const it = plan.items[plan.pos];
    if (plan.sourceKind === 'labels') {
      const have = await pageLabels(it.id);
      if (have === null) { plan.refused.push(it.id); plan.pos++; continue; }
      const present = have.includes(plan.label);
      const wantPresent = plan.op !== 'add'; // undo of add = remove; undo of remove = add back
      if (present === wantPresent) { plan.back++; plan.pos++; continue; }
      const r = wantPresent ? await addLabel(it.id, plan.label) : await removeLabel(it.id, plan.label);
      if (r.ok) plan.back++; else plan.refused.push(it.id);
    } else if (plan.sourceKind === 'replace') {
      const g = await getPage(it.id);
      if (g.status !== 200) { plan.refused.push(it.id); plan.pos++; continue; }
      const cur = g.page;
      const stamp = `Heavy Lifter: undo (plan ${rand})`;
      if ((cur.version || {}).message === stamp) { plan.back++; plan.pos++; continue; }  // done by a call whose answer was lost
      if (cur.version.number !== it.to) { plan.later.push(it.id); plan.pos++; continue; } // edited after the job: leave it
      const old = await getPage(it.id, it.from);
      if (old.status !== 200) { plan.refused.push(it.id); plan.pos++; continue; }
      const w = await putPage(cur, ((old.page.body || {}).storage || {}).value || '', stamp);
      if (w.ok) plan.back++; else if (w.status === 409) break; else plan.refused.push(it.id);
    } else {
      const g = await getPage(it.id);
      if (g.status === 404 || (g.page && g.page.status === 'trashed')) { plan.back++; plan.pos++; continue; }
      if (g.status !== 200) { plan.refused.push(it.id); plan.pos++; continue; }
      if ((g.page.version || {}).number > 1) { plan.later.push(it.id); plan.pos++; continue; } // someone edited it: keep it
      const r = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${it.id}`, { method: 'DELETE' });
      transient(r);                                            // busy: stop; the next pass sees whether it went to trash
      if (r.ok || r.status === 404) plan.back++; else plan.refused.push(it.id);
    }
    plan.pos++;
  }
}

/** Re-read ONE page the job changed: 'ok' (as the job left it), 'bad' (not), or 'retry' (Confluence busy - no verdict). */
async function checkOne(plan, item, rand, deadline = 0) {
  const id = String(item.id);
  const kind = plan.kind === 'undo' ? `undo-${plan.sourceKind}` : plan.kind;
  try {
    if (kind === 'labels' || kind === 'undo-labels') {
      const h = await pageLabels(id, deadline);
      if (h === null) return 'bad';
      const want = kind === 'labels' ? plan.op === 'add' : plan.op !== 'add';
      return h.includes(plan.label) === want ? 'ok' : 'bad';
    }
    if (kind === 'replace') {
      // the version the job wrote must exist and carry this job's own stamp
      const g = await getPage(id, item.to);
      if (!(g.status === 200 && ((g.page.version || {}).message || '') === `Heavy Lifter: replace (plan ${rand})`)) return 'bad';
      const now = await getPage(id); // v5: edited again since? the job's edit is in history, but the page is not as it left it
      if (now.status !== 200) return 'bad'; // v6: a page we cannot read now is not verified
      return ((now.page.version || {}).number || 0) > item.to ? 'edited' : 'ok';
    }
    if (kind === 'create') {
      const g = await getPage(id);
      return g.status === 200 && g.page.status === 'current' && g.page.title === plan.titles[item.i] ? 'ok' : 'bad';
    }
    if (kind === 'undo-replace') {
      const g = await getPage(id);
      return g.status === 200 && ((g.page.version || {}).message || '') === `Heavy Lifter: undo (plan ${rand})` ? 'ok' : 'bad';
    }
    // undo of created pages: gone to the trash
    const g = await getPage(id);
    return g.status === 404 || (g.page && g.page.status === 'trashed') ? 'ok' : 'bad';
  } catch (e) { return 'retry'; } // v5: ANY failure to read = no verdict yet, look again (never drop the look-again list)
}

/** Re-read EVERY page the job changed (v4). Resumable: plan.vpos = how far, plan.vbad = to look at again, plan.vstuck = 3 looks. */
async function verifyAll(plan, rand, deadline) {
  const all = plan.kind === 'create' ? plan.created : plan.kind === 'undo' ? plan.items : plan.changed;
  const skip = new Set([...(plan.later || []), ...(plan.refused || [])].map(String));
  const list = plan.kind === 'undo' ? all.filter((x) => !skip.has(String(x.id))) : all;
  plan.vpos ||= 0; plan.vbad ||= []; plan.vlook ||= {}; plan.vstuck ||= []; plan.vedited ||= [];
  const again = plan.vbad; plan.vbad = [];
  for (const id of again) {
    const it = list.find((x) => String(x.id) === String(id));
    const r = !it ? 'ok' : Date.now() > deadline ? 'retry' : await checkOne(plan, it, rand, deadline);
    if (r === 'edited') { if (!plan.vedited.includes(String(id))) plan.vedited.push(String(id)); continue; }
    if (r === 'ok') continue;
    if (r === 'bad') plan.vlook[id] = (plan.vlook[id] || 1) + 1;
    if ((plan.vlook[id] || 0) >= 3) plan.vstuck.push(String(id)); else plan.vbad.push(String(id));
  }
  while (plan.vpos < list.length && Date.now() <= deadline) {
    const it = list[plan.vpos];
    const r = await checkOne(plan, it, rand, deadline);
    if (r === 'edited') { if (!plan.vedited.includes(String(it.id))) plan.vedited.push(String(it.id)); }
    else if (r !== 'ok') { if (r === 'bad') plan.vlook[String(it.id)] = 1; plan.vbad.push(String(it.id)); }
    plan.vpos++;
  }
  return { total: list.length, checked: Math.min(plan.vpos, list.length) - plan.vbad.length - plan.vstuck.length, toGo: list.length - plan.vpos };
}

// v2.9.1 (Codex final audit P1-6): pages left alone or edited again are NAMED by their page id, as the guide promises.
// v2.9.2 (Codex second pass): EVERY id, never "and N more" - a page that is not named cannot be found.
const pageIds = (ids) => `page ids: ${ids.map(String).join(', ')}`;

/** Read back what the job did and say it plainly. v4: every changed page is re-read, and "finished" depends on it. */
async function receiptOf(plan, rand, deadline = Date.now() + 3000) {
  const left = (plan.kind === 'create' ? plan.titles.length : plan.kind === 'undo' ? plan.items.length : plan.ids.length) - plan.pos;
  const workDone = left === 0 && !(plan.unsure || []).length;
  const ref = plan.refused.length ? ` Confluence refused ${plan.refused.length} (no permission or the page is gone).` : '';
  const v = workDone ? await verifyAll(plan, rand, deadline) : null;
  const checkedAll = !!v && v.toGo === 0 && !plan.vbad.length;
  const proof = !v ? '' : checkedAll
    ? ` I have re-read all ${v.total} page(s): ${v.checked - (plan.vedited || []).length} read back as ${plan.kind === 'undo' ? 'they were before the job' : 'the job left them'}${(plan.vedited || []).length ? `; ${plan.vedited.length} hold the job's edit in their page history but were edited again since (${pageIds(plan.vedited)})` : ''}.`
    : ` Re-reading every page: ${v.checked} of ${v.total} confirmed so far${plan.vbad.length ? `, ${plan.vbad.length} did not read back yet (I look again on continue)` : ''}.`;
  const stuck = (plan.vstuck || []).length ? ` ${plan.vstuck.length} page(s) still did not read back after 3 looks - check them by hand (page ids: ${plan.vstuck.slice(0, 10).join(', ')}).` : '';
  // "Verified in Confluence just now" only once every changed page has read back; before that, "So far".
  const pre = checkedAll && !(plan.vstuck || []).length ? 'Verified in Confluence just now: ' : checkedAll ? 'Checked in Confluence just now: ' : 'So far: '; // v5
  let line;
  if (plan.kind === 'labels') {
    line = `${pre}${plan.op === 'add' ? 'added' : 'removed'} "${plan.label}" on ${plan.changed.length} page(s); ${plan.already} already ${plan.op === 'add' ? 'had' : 'lacked'} it.${proof}${stuck}${ref}`;
  } else if (plan.kind === 'replace') {
    line = `${pre}replaced the text on ${plan.changed.length} page(s) (${plan.changed.reduce((a, x) => a + (x.n || 0), 0)} place(s)); ${plan.noMatch} page(s) had no exact match (the words may be split by formatting) and were left alone.${proof}${stuck}${ref}`;
  } else if (plan.kind === 'create') {
    const unk = (plan.unknown || []).length ? ` ${(plan.unknown || []).length} page(s) may have been made by this job but Confluence's answer was lost and the page cannot be proven ours - check by hand (undo leaves them alone): ${(plan.unknown || []).map((u) => `"${u.title}"`).join(', ').slice(0, 200)}.` : '';
    line = `${pre}${plan.created.length} new page(s) exist.${proof}${unk}${stuck}${ref}`;
  } else {
    line = `Undone: ${plan.back} of ${plan.items.length} back as they were.${plan.later.length ? ` ${plan.later.length} page(s) were edited after the job and were left alone on purpose (${pageIds(plan.later)}).` : ''}${proof}${stuck}${ref}`;
  }
  const finished = workDone && checkedAll;
  return { receipt: finished ? line : `${line}${workDone ? '' : ` ${left} still to go - continuing.`}`, finished, planId: undefined };
}

async function runJob(planId) {
  const startedAt = Date.now();
  const plan = await loadPlan(planId);
  if (!plan) return { blocked: 'Nothing was changed: no job with that planId.' };
  if (plan.broken) return { blocked: `Nothing was changed: ${plan.broken}` };
  if (plan.sealedNoKey) return { blocked: 'Nothing was changed: that planId is missing its last part (the key to the job\'s details). Use the exact planId from the plan.' };
  if (plan.status === 'done') return withChanges({ alreadyDone: true, ...(plan.lastReceipt || {}) }, planId);
  if (!(await takeLock(planId, plan))) return { busy: true, note: 'Part of this job is running right now. Ask for its status in a moment.' };
  const rand = planKey(planId);
  try {
    plan.chunks = (plan.chunks || 0) + 1;
    plan.status = 'working';
    plan.leaseUntil = Date.now() + LEASE_MS;
    await savePlan(planId, plan);
    // A dropped connection mid-step must not lose what this call already did: catch it, save, and say "continue".
    // (The page edit that may have landed is recognised next time by its version stamp - never done twice.)
    let trouble = null;
    try {
      if (plan.kind === 'labels') await stepLabels(plan, startedAt, () => savePlan(planId, plan));
      else if (plan.kind === 'replace') await stepReplace(plan, rand, startedAt);
      else if (plan.kind === 'create') await stepCreate(plan, startedAt);
      else await stepUndo(plan, rand, startedAt);
    } catch (e) { trouble = String((e && e.message) || e).slice(0, 120); }
    plan.lastAppliedAt = Date.now();
    await savePlan(planId, plan);                       // what changed is saved BEFORE the read-back
    const r = await receiptOf(plan, rand, startedAt + 18500); // v4/v5: re-read every changed page (resumes on continue), inside Rovo's ~20 s
    if (trouble) { r.finished = false; r.receipt = `Something went wrong talking to Confluence (${trouble}). Nothing is lost - continue the job and I pick up exactly where it stopped. ${r.receipt}`; }
    plan.status = r.finished ? 'done' : 'partial';
    plan.lastReceipt = { receipt: r.receipt, finished: r.finished };
    plan.leaseUntil = 0;
    // v2.9.2 (Codex second pass): the job is marked undone only when every page really came back - a refused or
    // unconfirmed page leaves it open for a retry.
    if (plan.kind === 'undo' && r.finished && !(plan.refused || []).length && !(plan.vstuck || []).length) await markUndone(plan.source, rand);
    await savePlan(planId, plan);
    return withChanges({ ...r, planId }, planId); // v8: the "See every change" link
  } finally { if (plan.leaseUntil) { plan.leaseUntil = 0; await savePlan(planId, plan).catch(() => {}); } await dropLock(planId); }
}
async function markUndone(sourceRand, undoRand) {
  const src = await kvs.get(`plan:${sourceRand}`);
  if (src) { src.undoneBy = undoRand; await kvs.set(`plan:${sourceRand}`, src, TTL30); }
}

// ---------------------------------------------------------------------------------------------------------------------
// The one-card flow (port of heavy.js): a planning action can ONLY plan; run-plan runs it behind Rovo's Accept card and
// checks the card showed the plan's own words; continue-plan carries on an accepted job.
// ---------------------------------------------------------------------------------------------------------------------
const cardOf = (r) => { const s = String(r.plan || '').split('\n')[0].trim(); return s.length > 240 ? `${s.slice(0, 237)}...` : s; };
const cardNorm = (s) => String(s || '').toLowerCase().replace(/[“”"'`]/g, '').replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim();
const cardSeal = (card, planId) => createHash('sha256').update(`${cardNorm(card)}|${String(planId || '').trim()}`).digest('hex').slice(0, 32);
const cardKey = (planId) => `card:${planKey(planId)}`;

function planOnly(fn) {
  return async (payload) => {
    const fresh = { k: randomBytes(32) };
    let r = await planKeyStore.run(fresh, () => fn({ ...(payload || {}) }));
    if (!r || typeof r !== 'object' || !r.planId) return r;
    const sealedId = await sealNewPlan(r.planId, fresh.k);
    if (!sealedId) return { blocked: 'Nothing was planned: that plan is too big to store safely. Split the job.' };
    r = { ...r, planId: sealedId };
    const card = cardOf(r);
    await kvs.set(cardKey(r.planId), cardSeal(card, r.planId), TTL30);
    console.log(`[hl-confluence] plan=${planKey(r.planId)}`);
    return { ...r, card, next: `Show the user this plan in one short message, then call run-plan with planId ${r.planId} and whatWillHappen exactly "${card}". Rovo then shows ONE Accept/Decline card; nothing changes unless they accept. Do not ask for a typed yes.` };
  };
}
export const planLabels = planOnly(labelsPlan);
export const planReplace = planOnly(replacePlan);
export const planCreatePages = planOnly(createPlan);
export const planUndo = planOnly(undoPlan);

export async function runPlan(payload) {
  const planId = clean(payload.planId);
  const plan = planId ? await loadPlan(planId) : undefined;
  if (!plan) return { blocked: 'Nothing was changed: no plan with that planId. Make the plan first, then run it.' };
  if (plan.broken) return { blocked: `Nothing was changed: ${plan.broken}` };
  if (plan.sealedNoKey) return { blocked: 'Nothing was changed: that planId is missing its last part (the key to the job\'s details). Use the exact planId from the plan.' };
  if (!(plan.chunks > 0)) {
    const want = await kvs.get(cardKey(planId));
    if (!want) return { blocked: 'Nothing was changed: that plan was not made by a planning action. Make the plan again.' };
    if (cardSeal(payload.whatWillHappen, planId) !== want) return { blocked: 'Nothing was changed: the Accept card did not show this plan\'s own words. Call run-plan again with whatWillHappen exactly as the plan\'s card text.' };
  }
  console.log(`[hl-confluence] run-plan plan=${planKey(planId)} kind=${plan.kind}`);
  return runJob(planId);
}
export async function continuePlan(payload) {
  const planId = clean(payload.planId);
  const plan = planId ? await loadPlan(planId) : undefined;
  if (!plan) return { blocked: 'Nothing was changed: no job with that planId.' };
  if (!(plan.chunks > 0)) return { blocked: 'Nothing was changed: that plan has not been accepted yet. Call run-plan so the user sees the Accept/Decline card first.' };
  return runJob(planId);
}
export async function jobStatus(payload) {
  const planId = clean(payload.planId);
  const plan = planId ? await loadPlan(planId) : undefined;
  if (!plan) return { blocked: 'No job with that planId.' };
  if (plan.sealedNoKey || plan.broken) return { status: plan.status, note: 'Use the exact planId from the plan to see the details.' };
  // v7 (judge polish): this replays the receipt saved when the job last ran - it does not re-read the pages. Say WHEN,
  // instead of repeating "just now" from a receipt that may be hours old.
  const at = plan.lastAppliedAt ? `${new Date(plan.lastAppliedAt).toISOString().replace('T', ' ').slice(0, 16)} UTC` : null;
  const last = { ...(plan.lastReceipt || {}) };
  if (at && typeof last.receipt === 'string') last.receipt = last.receipt.replace(/\bjust now\b/g, `at ${at}`);
  return withChanges({ status: plan.status, ...last, ...(at ? { receiptAsOf: at } : {}), planId }, planId);
}

// ---------------------------------------------------------------------------------------------------------------------
// Read-only: count and list pages for a CQL query - every page, not the first 25.
// ---------------------------------------------------------------------------------------------------------------------
export async function countPages(payload) {
  const cql = clean(payload.cql);
  if (!cql) return 'Which pages should I count? Tell me a space, a label or a title.';
  const s = await searchPages(cql, LIST_CAP);
  if (s.error) return s.error;
  return { count: s.pages.length, capped: !!s.more, method: 'counted page by page from Confluence (nothing guessed)', ...(s.more ? { note: `More than ${LIST_CAP} pages match; I stopped counting there.` } : {}), ...(s.unchecked ? { queryCheck: SPACE_UNCHECKED } : {}) };
}
export async function listPages(payload) {
  const cql = clean(payload.cql);
  if (!cql) return 'Which pages should I list? Tell me a space, a label or a title.';
  const s = await searchPages(cql, LIST_CAP);
  if (s.error) return s.error;
  return { count: s.pages.length, capped: !!s.more, pages: s.pages, ...(s.unchecked ? { queryCheck: SPACE_UNCHECKED } : {}) };
}

// =====================================================================================================================
// v8 THE CHANGES PAGE (2026-12-19: receipt links in chat did not render as clickable links). PORTED-FROM the
// Jira app's v24 paper trail (heavy.js trailLink / withTrail / jobChanges, frontend/changes.jsx). Every answer about a
// job that ran carries a link to <site>/wiki/apps/<app>/<env>/heavy-lifter-changes/job/<job id>. That page lists, for ONE
// job, each page it changed: what the job did there, whether the job was undone since, and the page's labels and version
// as Confluence shows them NOW - read live AS THE PERSON LOOKING (pages they cannot open are only counted, never named).
// The link carries only the job's short id, never the planId (the planId holds the key to the job's sealed words), so the
// page never shows the job's query, label text or replacement text - only what Confluence itself shows about each page.
// =====================================================================================================================
const isJobRand = (s) => /^[0-9a-f]{16}$/.test(String(s || ''));
const CHANGES_ROUTE = 'heavy-lifter-changes'; // must match the confluence:globalPage route in manifest.yml
const CHANGES_PAGE = 50; // pages per load (each one is two Confluence reads; 50 stays well inside Forge's time limit)

/** The site's Confluence base ("https://x.atlassian.net/wiki"), from Confluence's own answer - or null. */
async function siteBase() {
  const r = await api.asUser().requestConfluence(route`/wiki/api/v2/spaces?limit=1`, { headers: JSON_HEADERS });
  if (!r.ok) return null;
  const base = String((((await r.json()) || {})._links || {}).base || '').replace(/\/+$/, '');
  return /^https:\/\/[A-Za-z0-9.-]+\/wiki$/.test(base) ? base : null;
}

/** The web address of a job's changes page, or null when it cannot be worked out (the answer then simply has no link). */
async function changesLink(rand) {
  if (!isJobRand(rand)) return null;
  try {
    const ctx = typeof forgeApi.getAppContext === 'function' ? forgeApi.getAppContext() : null;
    const appId = ctx && ctx.appAri && ctx.appAri.appId;
    const envId = ctx && ctx.environmentAri && ctx.environmentAri.environmentId;
    if (!appId || !envId) return null;
    const base = await siteBase();
    return base ? `${base}/apps/${appId}/${envId}/${CHANGES_ROUTE}/job/${rand}` : null;
  } catch (e) { return null; }
}

/** Add the changes-page link to an answer about a job that has run (never to a plan nobody accepted yet). */
async function withChanges(r, planId) {
  if (!r || typeof r !== 'object' || r.blocked) return r;
  const rand = planKey(planId);
  const p = isJobRand(rand) ? await kvs.get(`plan:${rand}`).catch(() => null) : null;
  if (!p || !(p.chunks > 0)) return r;
  const link = await changesLink(rand);
  return link ? { ...r, changesPage: link, changesPageNote: 'Every page this job changed, with what Confluence shows on each page now (also whether the job was undone). Give the user this link.' } : r;
}

const JOB_WHAT = (p) => p.kind === 'labels' ? `Label job (${p.op === 'remove' ? 'remove a label' : 'add a label'})`
  : p.kind === 'replace' ? 'Find and replace' : p.kind === 'create' ? 'Create pages'
  : `Undo of a ${p.sourceKind === 'labels' ? 'label job' : p.sourceKind === 'replace' ? 'find-and-replace job' : 'create-pages job'}`;

/** What the job did to ONE page, in plain words (no sealed text). */
function rowWhat(p, x, later, refused) {
  const id = String(x.id);
  if (p.kind === 'labels') return p.op === 'remove' ? 'label removed by this job' : 'label added by this job';
  if (p.kind === 'replace') return `text replaced${x.n ? ` in ${x.n} place(s)` : ''} (version ${x.from} -> ${x.to})`;
  if (p.kind === 'create') return 'created by this job';
  if (later.has(id)) return 'edited after the job - left alone on purpose';
  if (refused.has(id)) return 'Confluence refused the undo here';
  if (p.sourceKind === 'labels') return p.op === 'remove' ? 'label put back by this undo' : 'label taken off again by this undo';
  if (p.sourceKind === 'replace') return `version from before the job restored (version ${x.from})`;
  return 'moved to the trash by this undo';
}

/** Page backend: one page of a job's changes. payload = { job: <short id>, from: <offset> }. Read-only. */
export async function jobChanges(payload) {
  const rand = String((payload || {}).job || '').trim();
  if (!isJobRand(rand)) return { notFound: 'That is not a Heavy Lifter job id. Open this page from the "See every change" link in a Heavy Lifter answer.' };
  const p = await kvs.get(`plan:${rand}`);
  if (!p || !(p.chunks > 0)) return { notFound: 'There is no job with that id on this site that has run. Jobs are kept for 30 days.' };
  const from = Math.max(0, Math.floor(Number((payload || {}).from) || 0));
  const isUndo = p.kind === 'undo';
  const list = ((p.kind === 'create' ? p.created : isUndo ? p.items : p.changed) || []).slice(0, isUndo ? p.pos || 0 : undefined);
  const later = new Set((p.later || []).map(String)), refused = new Set((p.refused || []).map(String));
  let undoneAt = null;
  if (!isUndo && p.undoneBy) { const u = await kvs.get(`plan:${p.undoneBy}`).catch(() => null); undoneAt = (u && u.lastAppliedAt) || null; }
  const slice = list.slice(from, from + CHANGES_PAGE);
  const base = await siteBase().catch(() => null);
  let hidden = 0;
  const rows = [];
  for (const x of slice) {
    const id = String(x.id);
    let page = null;
    try {
      const r = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${id}`, { headers: JSON_HEADERS });
      if (r.ok) page = await r.json();
    } catch (e) { page = null; }
    if (!page) { hidden++; continue; } // cannot open it, in the trash, or gone: counted, never named
    let labels = null;
    try { labels = await pageLabels(id); } catch (e) { labels = null; }
    const webui = String(((page._links || {}).webui) || '');
    rows.push({
      id, title: String(page.title || id),
      url: base && webui.startsWith('/') ? `${base}${webui}` : null,
      what: rowWhat(p, x, later, refused),
      undoneAt,
      now: labels === null ? 'Not read' : `labels: ${labels.length ? labels.join(', ') : '(none)'} - version ${(page.version || {}).number || '?'}`
    });
  }
  const next = from + CHANGES_PAGE < list.length ? from + CHANGES_PAGE : null;
  return {
    job: rand, what: JOB_WHAT(p), isUndo,
    status: p.status === 'done' ? 'Finished' : p.status === 'partial' ? 'Not finished' : String(p.status || ''),
    ranAt: p.lastAppliedAt || null, total: list.length, rows, hidden, next, pageSize: CHANGES_PAGE
  };
}

// Exported for the offline tests only.
export const __test = { replaceInStorage, sealPlan, openWith, keyOf, takeLock, dropLock };
