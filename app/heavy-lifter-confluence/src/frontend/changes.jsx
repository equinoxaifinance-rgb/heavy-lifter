// PORTED-FROM: ../heavy-lifter/src/frontend/changes.jsx (same UI Kit building blocks, same invoke + load/error pattern).
// The Confluence "Heavy Lifter changes" page (v8, 2026-12-19 - a Confluence global page). Every Heavy Lifter for
// Confluence answer about a job that ran links here: .../wiki/apps/<app>/<env>/heavy-lifter-changes/job/<job id>.
// It shows, for that ONE job, each page the job changed: what it did there, whether the job was undone since, and the
// page's labels and version as Confluence shows them now - read AS THE PERSON LOOKING: pages they cannot open are only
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
  const m = /\/job\/([0-9a-f]{16})\b/.exec(t) || /[?&]job=([0-9a-f]{16})\b/.exec(t) || /^([0-9a-f]{16})(?:\.|$)/.exec(t);
  return m ? m[1] : '';
};

function App() {
  const context = useProductContext();
  const [job, setJob] = useState('');
  const [typed, setTyped] = useState('');
  const [data, setData] = useState(null);       // the job's head + rows (all loads so far)
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);

  // The job id: from the page's own address (the link), read two ways - the router's path, and the full page URL.
  useEffect(() => {
    let stop = null;
    (async () => {
      try {
        const history = await view.createHistory();
        const id = jobFrom(history.location && `${history.location.pathname || ''}${history.location.search || ''}`);
        if (id) setJob(id);
        stop = history.listen((loc) => { const n = jobFrom(loc && `${loc.pathname || ''}${loc.search || ''}`); if (n) setJob(n); });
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

  // On an undo job's own page there is no "Undone?" column (it would ask whether the undo itself was undone).
  const undoJob = !!(data && data.isUndo);
  const head = { cells: [
    { key: 'page', content: 'Page' }, { key: 'what', content: 'What happened' },
    ...(undoJob ? [] : [{ key: 'undo', content: 'Undone?' }]),
    { key: 'now', content: 'Now (read from Confluence)' }
  ] };
  const rows = ((data && data.rows) || []).map((r) => ({
    key: r.id,
    cells: [
      { key: 'page', content: r.url ? <Link href={r.url} openNewTab>{r.title}</Link> : <Text>{r.title}</Text> },
      { key: 'what', content: <Text>{r.what}</Text> },
      ...(undoJob ? [] : [{ key: 'undo', content: r.undoneAt ? <Lozenge appearance="moved">{`Undone ${when(r.undoneAt)}`}</Lozenge> : <Text>No</Text> }]),
      { key: 'now', content: <Text>{r.now}</Text> }
    ]
  }));

  return (
    <Stack space="space.200">
      <Text>Every page the job changed, with what Confluence shows on each page right now. You see only the pages you can open. Nothing can be changed from this page.</Text>
      {!job ? (
        <Stack space="space.100">
          <Text>Open this page from the "See every change" link in a Heavy Lifter for Confluence answer, or paste that link (or the job's id) here.</Text>
          <Label labelFor="hl-job">Job link or job id</Label>
          <Inline space="space.100">
            <Textfield id="hl-job" name="job" placeholder="https://.../job/1a2b3c4d5e6f7a8b" onChange={(e) => setTyped(e.target.value)} />
            <Button appearance="primary" onClick={() => setJob(jobFrom(typed))} isDisabled={!jobFrom(typed)}>Show</Button>
          </Inline>
        </Stack>
      ) : null}
      {loadError ? <SectionMessage appearance="error"><Text>Could not read the job: {loadError}</Text></SectionMessage> : null}
      {job && !data && !loadError ? <Spinner label="Reading the job from Confluence" /> : null}
      {data && data.notFound ? <SectionMessage appearance="warning"><Text>{data.notFound}</Text></SectionMessage> : null}
      {data && !data.notFound ? (
        <Stack space="space.150">
          <Inline space="space.100" alignBlock="center">
            <Text>{data.what}</Text>
            <Lozenge appearance={data.status === 'Finished' ? 'success' : 'inprogress'}>{data.status}</Lozenge>
          </Inline>
          <Text>{`${data.ranAt ? `Last ran ${when(data.ranAt)}. ` : ''}${data.total} page(s) in this job.`}</Text>
          {undoJob ? <Text>This job put these pages back. The original job's own page marks each of them "Undone".</Text> : null}
          {data.hidden ? <SectionMessage appearance="information"><Text>{`${data.hidden} page(s) in this job are not shown: you cannot open them, or they are in the trash or no longer exist.`}</Text></SectionMessage> : null}
          <DynamicTable caption={`Showing ${(data.rows || []).length} of ${data.total}`} head={head} rows={rows} rowsPerPage={50} emptyView="No pages to show." />
          {data.next !== null && data.next !== undefined ? <Box><Button isDisabled={busy} onClick={() => load(job, data.next)}>{`Load the next ${data.pageSize || 50}`}</Button></Box> : null}
        </Stack>
      ) : null}
      {job ? (
        <Inline space="space.100">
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
