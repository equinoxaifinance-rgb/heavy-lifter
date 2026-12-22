// PORTED-FROM: jobs.jsx (same UI Kit building blocks, same invoke + load/error pattern).
// The "Heavy Lifter changes" page (v24, the paper trail - a Jira global page, open to anyone who can use Jira).
// Every Heavy Lifter answer about a job links here: .../jira/apps/<app>/<env>/job/<job id>. The page shows, for that ONE
// job, every work item it changed: before -> after, when, whether that change was undone (and when), and what the item
// holds now. All of it is read live from Jira's own history AS THE PERSON LOOKING: items they cannot open are only
// counted, never shown. Nothing can be changed from this page.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box, Button, DynamicTable, Inline, Label, Link, Lozenge, SectionMessage, Spinner, Stack, Text, Textfield, useProductContext
} from '@forge/react';
import { invoke, view } from '@forge/bridge';

// A date-time the reader understands, in their own browser's time zone.
const when = (ms) => (ms ? new Date(ms).toLocaleString() : '');

// The job id from a page address or a pasted link: ".../job/<16 hex>" (or the bare id, or a full planId "<id>.<rest>").
const jobFrom = (s) => {
  const t = String(s || '').trim();
  const m = /\/job\/([0-9a-f]{16})\b/.exec(t) || /^([0-9a-f]{16})(?:\.|$)/.exec(t);
  return m ? m[1] : '';
};

function App() {
  const context = useProductContext();
  const [job, setJob] = useState('');
  const [typed, setTyped] = useState('');
  const [data, setData] = useState(null);       // the job's head + rows (all pages read so far)
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);

  // The job id: from the page's own address (the link), read two ways - the router's path, and the full page URL.
  useEffect(() => {
    let stop = null;
    (async () => {
      try {
        const history = await view.createHistory();
        const id = jobFrom(history.location && history.location.pathname);
        if (id) setJob(id);
        stop = history.listen((loc) => { const n = jobFrom(loc && loc.pathname); if (n) setJob(n); });
      } catch (e) { /* no router here: the full URL below, or the box, still work */ }
    })();
    return () => { if (typeof stop === 'function') stop(); };
  }, []);
  useEffect(() => {
    const loc = context && context.extension && context.extension.location;
    const id = jobFrom(loc);
    if (id && !job) setJob(id);
  }, [context]);

  const load = async (id, from = 0) => {
    setBusy(true);
    try {
      const r = await invoke('changes', { job: id, from });
      setLoadError(null);
      setData((old) => (from && old && old.job === r.job ? { ...r, rows: [...old.rows, ...(r.rows || [])], hidden: (old.hidden || 0) + (r.hidden || 0) } : r));
    } catch (e) { setLoadError(String((e && e.message) || e)); }
    setBusy(false);
  };
  useEffect(() => { if (job) { setData(null); load(job, 0); } }, [job]);

  const fieldJob = data && data.field;
  // v31k46: no per-item table for a job that has a note, no rows and no total (permanent delete, sprint or release job).
  const noTable = !!(data && data.note && data.total === 0 && !(data.rows || []).length && !data.next);
  // v31k47b (live 2026-12-19): on an UNDO job's own page the "Undone?" column asked whether the undo itself was undone and
  // read "No" right after a successful undo. It is left out there; the original job's page marks each item "Undone".
  const undoJob = !!(data && data.isUndo);
  const head = fieldJob
    ? { cells: [{ key: 'item', content: 'Work item' }, { key: 'before', content: 'Before' }, { key: 'after', content: 'After' }, { key: 'at', content: 'When' }, ...(undoJob ? [] : [{ key: 'undo', content: 'Undone?' }]), { key: 'now', content: 'Now (read from Jira)' }] }
    : { cells: [{ key: 'item', content: 'Work item' }, { key: 'what', content: 'What happened' }] };
  const rows = ((data && data.rows) || []).map((r) => ({
    key: r.key,
    cells: fieldJob
      ? [
        { key: 'item', content: <Link href={`/browse/${r.key}`} openNewTab>{r.key}</Link> },
        { key: 'before', content: <Text>{r.note ? '' : r.before}</Text> },
        { key: 'after', content: <Text>{r.note ? r.note : r.after}</Text> },
        { key: 'at', content: <Text>{when(r.at)}</Text> },
        ...(undoJob ? [] : [{ key: 'undo', content: r.undoneAt ? <Lozenge appearance="moved">{`Undone ${when(r.undoneAt)}`}</Lozenge> : <Text>{r.note ? '' : r.incomplete ? 'Not read' : 'No'}</Text> }]),
        { key: 'now', content: <Inline space="space.050"><Text>{r.now || ''}</Text>{r.changedLater ? <Lozenge appearance="inprogress">changed again later</Lozenge> : null}</Inline> }
      ]
      : [
        { key: 'item', content: <Link href={`/browse/${r.key}`} openNewTab>{r.key}</Link> },
        { key: 'what', content: <Text>{r.action || r.note || ''}</Text> }
      ]
  }));

  return (
    <Stack space="space.200">
      <Text>Every work item the job changed, before and after, read just now from Jira's own history. You see only the items you can open in Jira. Nothing can be changed from this page.</Text>
      {!job ? (
        <Stack space="space.100">
          <Text>Open this page from the "See every change" link in a Heavy Lifter answer, or paste that link (or the job's id) here.</Text>
          <Label labelFor="hl-job">Job link or job id</Label>
          <Inline space="space.100">
            <Textfield id="hl-job" name="job" placeholder="https://.../job/1a2b3c4d5e6f7a8b" onChange={(e) => setTyped(e.target.value)} />
            <Button appearance="primary" onClick={() => setJob(jobFrom(typed))} isDisabled={!jobFrom(typed)}>Show</Button>
          </Inline>
        </Stack>
      ) : null}
      {loadError ? <SectionMessage appearance="error"><Text>Could not read the job: {loadError}</Text></SectionMessage> : null}
      {job && !data && !loadError ? <Spinner label="Reading the job from Jira" /> : null}
      {data && data.notFound ? <SectionMessage appearance="warning"><Text>{data.notFound}</Text></SectionMessage> : null}
      {data && !data.notFound ? (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center">
            <Text>{data.what}</Text>
            <Lozenge appearance={data.status === 'Finished' ? 'success' : data.status === 'Refused by Jira' ? 'removed' : 'inprogress'}>{data.status}</Lozenge>
          </Inline>
          {/* A job with no per-item table (a permanent delete, a sprint or release job) explains itself in its note; it shows
              no "0 work item(s)" line and no empty table, which would read as if the job touched nothing. */}
          <Text>{`Ran ${when(data.ranFrom)}${data.ranTo && data.ranTo !== data.ranFrom ? ` to ${when(data.ranTo)}` : ''}.${noTable ? '' : ` ${data.total} work item(s) in this job${data.field ? ` - field: ${data.field}` : ''}.`}`}</Text>
          {data.note ? <SectionMessage appearance="information"><Text>{data.note}</Text></SectionMessage> : null}
          {undoJob && fieldJob && !noTable ? <Text>This job put these back: Before is what the undo found, After is what it put back. When the changes came from a Heavy Lifter job, that job's own page marks each of them "Undone".</Text> : null}
          {data.hidden ? <SectionMessage appearance="information"><Text>{`${data.hidden} item(s) in this job are not shown: you cannot open them in Jira, or they no longer exist.`}</Text></SectionMessage> : null}
          {noTable ? null : <DynamicTable caption={`Showing ${(data.rows || []).length} of ${data.total}`} head={head} rows={rows} rowsPerPage={50} emptyView="No work items to show." />}
          {data.next !== null && data.next !== undefined ? <Box><Button isDisabled={busy} onClick={() => load(job, data.next)}>{`Load the next ${data.pageSize || 50}`}</Button></Box> : null}
        </Stack>
      ) : null}
      {job ? (
        <Inline space="space.100">
          {/* Read the job again from Jira (e.g. after an undo finished), or clear the page to open a different job. */}
          <Button isDisabled={busy} onClick={() => { setData(null); setLoadError(null); load(job, 0); }}>Refresh</Button>
          <Button appearance="subtle" isDisabled={busy} onClick={() => { setJob(''); setData(null); setLoadError(null); setTyped(''); }}>Open another job</Button>
        </Inline>
      ) : null}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
