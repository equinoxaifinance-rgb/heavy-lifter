// PORTED-FROM: src/frontend/jobs.jsx (v16 two-step undo). The "Heavy Lifter: recent changes" page (v31, a Jira project
// page, UI Kit - in each project's sidebar, starting with that project). Pick some work items (JQL) and a time window; the page shows who changed which field on how many of
// them, with automation and app accounts marked - straight from Jira's own history. Each group Heavy Lifter can put back
// has a "Put back" button. Putting back is two steps, like the chat: first the plan is made and shown (nothing changes
// yet), then "Put back now" runs it with the plan's own sealed words. Everything runs as the person using the page, with
// their own Jira permissions; names are shown here only and never stored.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Heading, Inline, Label, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition,
  SectionMessage, Select, Spinner, Stack, Text, Textfield, useProductContext
} from '@forge/react';
import { invoke } from '@forge/bridge';

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
// v31k47c (2026-12-19): 15 and 30 minutes added - the server already reads "15m" (parseWhen), and an hour can hold an
// earlier, already-reset batch of changes that would crowd the groups someone is looking for.
const WINDOWS = [
  { label: 'Last 15 minutes', value: '15m' }, { label: 'Last 30 minutes', value: '30m' }, { label: 'Last hour', value: '1h' }, { label: 'Last 3 hours', value: '3h' }, { label: 'Last 24 hours', value: '24h' },
  { label: 'Last 3 days', value: '3d' }, { label: 'Last 7 days', value: '7d' }
];
const DEFAULT_WINDOW = WINDOWS.find((w) => w.value === '24h'); // the page still opens on the last 24 hours
const FIELDS = [
  { label: 'Every field', value: '' }, { label: 'Labels', value: 'labels' }, { label: 'Priority', value: 'priority' },
  { label: 'Assignee', value: 'assignee' }, { label: 'Due date', value: 'due date' }, { label: 'Status', value: 'status' },
  { label: 'Parent', value: 'parent' }
];
// The words an answer carries when it is a question or a stop instead of a result.
const sayOf = (r) => (r && (r.ask || r.nothingFound || r.retryLater || r.blocked || r.nothingToDo || r.cannotUndo)) || null;

function App() {
  const [jql, setJql] = useState('');
  // A project page: start with this project's work items (the user can change the query). The key is quoted: a key that
  // is a JQL word (AND, OR...) must be (v31c, Codex round 4 #11).
  const context = useProductContext();
  const projectKey = context && context.extension && context.extension.project ? context.extension.project.key : '';
  useEffect(() => { if (projectKey && !jql) setJql(`project = "${projectKey}"`); }, [projectKey]);
  const [win, setWin] = useState(DEFAULT_WINDOW);
  const [field, setField] = useState(FIELDS[0]);
  const [scan, setScan] = useState(null);       // the what-changed answer
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);   // { ok, text }
  const [pending, setPending] = useState(null); // { planId, card, plan, preview }
  const [unfinished, setUnfinished] = useState(null); // planId of an accepted job that still has work left

  const look = async () => {
    setBusy(true); setNotice(null); setScan(null);
    let r = null;
    try { r = await invoke('scan', { jql, since: win.value, field: field.value }); } catch (e) { r = { blocked: String((e && e.message) || e) }; }
    setBusy(false);
    if (sayOf(r)) setNotice({ ok: false, text: sayOf(r) }); else setScan(r);
  };

  // Step 1: make the put-back plan (changes nothing) and show it.
  const planBack = async (hint) => {
    setBusy(true); setNotice(null);
    let r = null;
    try { r = await invoke('planBack', hint); } catch (e) { r = { blocked: String((e && e.message) || e) }; }
    setBusy(false);
    if (r && r.planId && r.card) setPending({ planId: r.planId, card: r.card, plan: r.plan, preview: r.preview || [] });
    else setNotice({ ok: false, text: sayOf(r) || 'Nothing to put back.' });
  };

  // Keep a started job going until it finishes (or Jira refuses / stops it). A job still unfinished after this many
  // rounds - Jira holding it back, for example - keeps a Continue button (v31b, Codex round 3 #7): it is never dropped.
  const keepGoing = async (planId, first) => {
    let r = first;
    for (let i = 0; i < 40 && r && r.finished === false && !r.refused && !r.blocked && !r.stopped; i++) {
      await pause(r.busy || r.throttled ? 4000 : 800);
      r = await invoke('continue', { planId });
    }
    return r;
  };
  // lost = the page lost touch with the job (a network or bridge error): it may still be running or unfinished, so the
  // Continue button stays (v31c, Codex round 4 #7). Continuing a finished job only shows its receipt again.
  const report = (planId, r, lost = false) => {
    const open = lost || !!(r && r.finished === false && !r.refused && !r.blocked && !r.stopped);
    setUnfinished(open ? planId : null);
    setNotice({ ok: !!(r && (r.finished || r.alreadyDone)), text: (r && (r.receipt || r.blocked || r.note)) || 'The job did not answer; look again to see where it stands.' });
  };

  // Step 2: run it with the plan's own card words, and keep going until it is finished.
  const runBack = async () => {
    setBusy(true);
    const planId = pending.planId;
    let r = null;
    let started = false;
    try {
      const first = await invoke('run', { planId, card: pending.card });
      started = true;
      r = await keepGoing(planId, first);
    } catch (e) {
      setBusy(false);
      // v31d (Codex round 5 #9): the first run never answered - it may not have reached Jira at all, so "Continue" could
      // not help (a plan nobody accepted yet cannot be continued). The plan and its card stay open: pressing "Put back now"
      // again is safe - if the job did start, running it again simply carries it on.
      if (!started) { setNotice({ ok: false, text: 'Lost touch before the job answered. Press "Put back now" again: if it already started, it simply carries on.' }); return; }
      setPending(null);
      report(planId, { blocked: String((e && e.message) || e) }, true);
      return;
    }
    setBusy(false); setPending(null);
    report(planId, r, false);
  };
  // Carry on a job that was accepted but is not finished yet (it already ran with its card; this only continues it).
  const carryOn = async () => {
    setBusy(true);
    let r = null;
    let lost = false;
    try { r = await keepGoing(unfinished, await invoke('continue', { planId: unfinished })); } catch (e) { r = { blocked: String((e && e.message) || e) }; lost = true; }
    setBusy(false);
    report(unfinished, r, lost);
  };

  return (
    <Stack space="space.200">
      <Heading as="h2">Recent changes</Heading>
      <Text>See who changed what on your work items, straight from Jira's own history - people, bulk changes and automation alike - and put a group back. Read-only until you choose "Put back now". You only see work items you can open.</Text>
      <Stack space="space.050">
        <Label labelFor="hl-jql">Work items (JQL)</Label>
        {/* v31k (live test 2026-12-13): an UNCONTROLLED field - the box keeps its own text and the page only reads it. A
            controlled value made every keystroke round-trip through the UI bridge, and fast typing lost characters
            (typed "key in (ITS-3159, ITS-3161)", the box held 'project = "ITS")'). It is re-created (key) once the
            project is known, so it starts with that project's query. */}
        <Textfield id="hl-jql" key={`jql-${projectKey || 'none'}`} defaultValue={projectKey ? `project = "${projectKey}"` : ''} placeholder="project = ABC" onChange={(e) => setJql(e.target.value)} />
      </Stack>
      <Inline space="space.200">
        <Stack space="space.050">
          <Label labelFor="hl-win">Time</Label>
          <Select inputId="hl-win" options={WINDOWS} value={win} onChange={(o) => setWin(o || DEFAULT_WINDOW)} />
        </Stack>
        <Stack space="space.050">
          <Label labelFor="hl-field">Field</Label>
          <Select inputId="hl-field" options={FIELDS} value={field} onChange={(o) => setField(o || FIELDS[0])} />
        </Stack>
      </Inline>
      <Box><Button appearance="primary" isDisabled={busy || !jql.trim()} onClick={look}>Show changes</Button></Box>
      {busy && !pending ? <Spinner label="Reading Jira's history" /> : null}
      {notice ? <SectionMessage appearance={notice.ok ? 'success' : 'warning'}><Text>{notice.text}</Text></SectionMessage> : null}
      {unfinished ? <Box><Button appearance="primary" isDisabled={busy} onClick={carryOn}>Continue the unfinished job</Button></Box> : null}
      {scan ? (
        <Stack space="space.150">
          <Text>Looked at {scan.looked}</Text>
          {(scan.rows || []).map((row, i) => (
            <Inline key={`row-${i}`} space="space.150" alignBlock="center" spread="space-between">
              <Text>{row.text}</Text>
              {row.undo ? <Button isDisabled={busy} onClick={() => planBack(row.undo)}>Put back</Button> : null}
            </Inline>
          ))}
          {scan.more ? <Text>{scan.more}</Text> : null}
          <Text>{scan.note}</Text>
        </Stack>
      ) : null}
      <ModalTransition>
        {pending ? (
          <Modal onClose={() => (busy ? null : setPending(null))}>
            <ModalHeader><ModalTitle>Put these back?</ModalTitle></ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>{pending.plan}</Text>
                {pending.preview.map((p, i) => <Text key={`pv-${i}`}>{p}</Text>)}
                {/* the card words are usually the plan sentence itself - shown once (live test 2026-12-13) */}
                {pending.card && pending.card.trim() !== String(pending.plan || '').trim() ? <Text>{pending.card}</Text> : null}
                {busy ? <Spinner label="Putting back" /> : null}
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" isDisabled={busy} onClick={() => setPending(null)}>Cancel</Button>
              <Button appearance="primary" isDisabled={busy} onClick={runBack}>Put back now</Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
