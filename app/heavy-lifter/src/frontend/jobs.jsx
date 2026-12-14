// NEW-FLOW: the "Heavy Lifter jobs" page (a Jira admin page, UI Kit). It lists every job Heavy Lifter ran on this site,
// newest first: what it did, how it ended, and the receipt read back from Jira. Each finished job has an Undo button.
// Undo is two steps, like the chat: first the undo PLAN is made and shown (nothing changes yet), then "Undo now" runs it.
// The page never shows who ran a job - Heavy Lifter does not record that.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DynamicTable, Inline, Lozenge, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle,
  ModalTransition, SectionMessage, Spinner, Stack, Text
} from '@forge/react';
import { invoke } from '@forge/bridge';

// A date-time the reader understands, in their own browser's time zone.
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '');

// Pause between "continue" calls while Jira finishes a part of the job.
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

const STATUS_LOOK = { Finished: 'success', 'Not finished': 'inprogress', 'Refused by Jira': 'removed', 'Stopped part-way': 'moved' };
// Jobs whose changes can be undone from this page: finished ones, and ones Jira stopped part-way (what they did changed).
const UNDOABLE = new Set(['Finished', 'Stopped part-way']);

function App() {
  const [data, setData] = useState(null);       // { jobs: [...], total }
  const [loadError, setLoadError] = useState(null);
  const [pending, setPending] = useState(null); // the undo plan waiting for "Undo now": { planId, card, of }
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);   // { ok, text } shown above the table after an undo
  // v31k12 (Codex final audit P1-5, ported from recent.jsx v31b/v31c): an undo still unfinished after the page's rounds
  // (Jira holding it back, or the page lost touch) keeps a Continue button - it is never dropped.
  const [unfinished, setUnfinished] = useState(null); // planId of an accepted undo that still has work left

  const load = async () => {
    try { setData(await invoke('jobs')); setLoadError(null); } catch (e) { setLoadError(String((e && e.message) || e)); }
  };
  useEffect(() => { load(); }, []);

  // Step 1: make the undo plan (changes nothing) and show its words.
  const planUndo = async (job) => {
    setBusy(true); setNotice(null);
    let r = null;
    try { r = await invoke('planUndo', { planId: job.planId }); } catch (e) { r = { blocked: String((e && e.message) || e) }; }
    setBusy(false);
    if (r && r.planId && r.card) setPending({ planId: r.planId, card: r.card, of: job.what });
    else setNotice({ ok: false, text: (r && (r.cannotUndo || r.blocked || r.ask || r.tooBig)) || 'This job cannot be undone.' });
  };

  // Keep a started undo going until it finishes. A refused, blocked or stopped job is final: shown at once (v29d).
  const keepGoing = async (planId, first) => {
    let r = first;
    for (let i = 0; i < 40 && r && r.finished === false && !r.refused && !r.blocked && !r.stopped; i++) {
      await pause(r.busy || r.throttled ? 4000 : 800);
      r = await invoke('continue', { planId });
    }
    return r;
  };
  // lost = the page lost touch with the undo: it may still be running or unfinished, so Continue stays.
  const report = (planId, r, lost = false) => {
    const open = lost || !!(r && r.finished === false && !r.refused && !r.blocked && !r.stopped);
    setUnfinished(open ? planId : null);
    const more = open ? ' Press Continue to carry on - nothing is lost; the undo picks up where it stopped.' : '';
    setNotice({ ok: !!(r && (r.finished || r.alreadyDone)), text: `${(r && (r.receipt || r.blocked || r.note)) || 'The undo did not answer.'}${more}` });
    load();
  };

  // Step 2: run it - with the plan's own card words, exactly as the chat does - and keep going until it is finished.
  const runUndo = async () => {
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
      // The first run never answered: it may not have started, so the plan stays open - "Undo now" again is safe (if it
      // did start, running it again simply carries it on).
      if (!started) { setNotice({ ok: false, text: 'Lost touch before the undo answered. Press "Undo now" again: if it already started, it simply carries on.' }); return; }
      setPending(null);
      report(planId, { blocked: String((e && e.message) || e) }, true);
      return;
    }
    setBusy(false); setPending(null);
    report(planId, r, false);
  };
  // Carry on an accepted undo that is not finished yet (it already ran with its card; this only continues it).
  const carryOn = async () => {
    setBusy(true);
    let r = null;
    let lost = false;
    try { r = await keepGoing(unfinished, await invoke('continue', { planId: unfinished })); } catch (e) { r = { blocked: String((e && e.message) || e) }; lost = true; }
    setBusy(false);
    report(unfinished, r, lost);
  };

  const rows = ((data && data.jobs) || []).map((j) => ({
    key: j.planId,
    cells: [
      { key: 'when', content: <Text>{when(j.when)}</Text> },
      { key: 'what', content: <Text>{j.what}</Text> },
      { key: 'status', content: <Inline space="space.050"><Lozenge appearance={STATUS_LOOK[j.status] || 'default'}>{j.status}</Lozenge>{j.undone ? <Lozenge appearance="moved">Undone</Lozenge> : j.partlyUndone ? <Lozenge appearance="moved">Partly undone</Lozenge> : null}</Inline> },
      { key: 'result', content: <Text>{j.result}</Text> },
      { key: 'undo', content: UNDOABLE.has(j.status) && !j.undone && !j.isUndo ?<Button appearance="subtle" isDisabled={busy} onClick={() => planUndo(j)}>Undo</Button> : <Text> </Text> }
    ]
  }));

  return (
    <Stack space="space.200">
      <Text>Recent jobs Heavy Lifter ran on this site, newest first (up to 200; a job's record is kept for 30 days after it last changed, and on a site with more than 2,000 stored records some may not be listed). Each result is the receipt recorded when the job ran. Undo shows its plan first; nothing changes until you choose "Undo now".</Text>
      {notice ? <SectionMessage appearance={notice.ok ? 'success' : 'warning'}><Text>{notice.text}</Text></SectionMessage> : null}
      {unfinished ? <Box><Button appearance="primary" isDisabled={busy} onClick={carryOn}>Continue the undo</Button></Box> : null}
      {loadError ? <SectionMessage appearance="error"><Text>Could not read the jobs: {loadError}</Text></SectionMessage> : null}
      {!data && !loadError ? <Spinner label="Reading jobs" /> : null}
      {data ? (
        <DynamicTable
          caption={(data.jobs || []).length < data.total ? `The latest ${(data.jobs || []).length} of ${data.total} jobs` : `${data.total} job${data.total === 1 ? '' : 's'}`}
          head={{ cells: [{ key: 'when', content: 'When' }, { key: 'what', content: 'Job' }, { key: 'status', content: 'Status' }, { key: 'result', content: 'Recorded result (as the job reported it)' }, { key: 'undo', content: '' }] }}
          rows={rows}
          rowsPerPage={20}
          emptyView="No jobs yet. Open Rovo chat, choose Heavy Lifter, and ask it to change a few work items - for example: add the label hl-test to ABC-1, ABC-2 and ABC-3 (use your own keys)."
        />
      ) : null}
      <Box><Button onClick={load} isDisabled={busy}>Refresh</Button></Box>
      <ModalTransition>
        {pending ? (
          <Modal onClose={() => (busy ? null : setPending(null))}>
            <ModalHeader><ModalTitle>Undo this job?</ModalTitle></ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>Job: {pending.of}</Text>
                <Text>{pending.card}</Text>
                {busy ? <Spinner label="Undoing" /> : null}
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" isDisabled={busy} onClick={() => setPending(null)}>Cancel</Button>
              <Button appearance="primary" isDisabled={busy} onClick={runUndo}>Undo now</Button>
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
