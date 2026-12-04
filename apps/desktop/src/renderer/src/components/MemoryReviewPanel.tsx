import { useEffect, useRef, useState } from "react";
import type { MemoryReviewInventory, MemoryReviewProposal, MemoryReviewOutcome } from "@hearthside/ipc-contract";
import { useAppStore, memoryRequestRevision, type MemoryState } from "../store";

export function MemoryReviewPanel({ agentId, epoch }: { agentId: string; epoch: number }) {
  const [open, setOpen] = useState(false);
  const [inventory, setInventory] = useState<MemoryReviewInventory | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [proposal, setProposal] = useState<MemoryReviewProposal | null>(null);
  const [consent, setConsent] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MemoryReviewOutcome | null>(null);
  const [receiptId, setReceiptId] = useState("");
  const sequence = useRef(0);
  const memoryFence = useRef<{ request: number; memory: MemoryState | null } | null>(null);
  useEffect(() => () => { sequence.current++; }, []);
  async function run<T>(work: () => Promise<T>, accept: (value: T) => void) {
    const request = ++sequence.current;
    setBusy(true); setError(null);
    try {
      const value = await work();
      if (request === sequence.current && useAppStore.getState().agentId === agentId && useAppStore.getState().backendEpoch === epoch) accept(value);
    } catch (e) {
      if (request === sequence.current) setError(e instanceof Error && e.message.includes('[Memory review] ') ? e.message.split('[Memory review] ')[1]!.slice(0, 400) : "The reviewed operation is unavailable. Check the connection and save outcome; do not repeat an uncertain save.");
    } finally { if (request === sequence.current) setBusy(false); }
  }
  const inspect = () => {
    setOpen(true); setInventory(null); setProposal(null); setSelected([]); setConsent(false); setResult(null); setSubmitted(false);
    void run(() => window.bridge.inspectMemoryChanges(agentId), setInventory);
  };
  const acceptOutcome = (outcome: MemoryReviewOutcome) => {
    setResult(outcome);
    const state = useAppStore.getState();
    if (state.agentId !== agentId || state.backendEpoch !== epoch || !state.memory) return;
    if (!memoryFence.current || memoryRequestRevision() !== memoryFence.current.request || state.memory !== memoryFence.current.memory) return;
    if (outcome.state === "local_saved" && outcome.overview) {
      useAppStore.setState({ memory: { agentId, epoch, ...outcome.overview, loading: false, error: null } });
    } else {
      useAppStore.setState({ memory: { ...state.memory, syncPaused: true, localStatus: outcome.message } });
    }
  };
  return <section aria-label="Human-reviewed memory save" className="border-b border-border px-5 py-2 text-sm">
    {!open ? <button type="button" className="button-secondary" onClick={inspect}>Review and save changes</button> : <>
      <p>Choose exact current file snapshots to save. No model runs or credits are used.</p>
      <p className="mt-1 text-xs">Up to 8 UTF-8 Markdown files, 32 KiB each and 64 KiB combined preview. Secrets, binary files, CRLF conversion, conflicts and unsupported Git layouts are blocked. Local save and remote sync are separate outcomes.</p>
      {inventory && !proposal && <div className="my-2 max-h-48 overflow-auto">
        {inventory.changes.length === 0 && <p>No outstanding changes.</p>}
        {inventory.changes.map(change => <label className="my-1 flex items-start gap-2" key={change.path}>
          <input type="checkbox" disabled={busy || Boolean(change.blocker) || (!selected.includes(change.path) && selected.length >= 8)} checked={selected.includes(change.path)}
            onChange={e => setSelected(paths => e.target.checked ? [...paths, change.path] : paths.filter(p => p !== change.path))} />
          <span><code>{change.path}</code> ({change.status}) {change.blocker && <span>— {change.blocker}</span>}</span>
        </label>)}
      </div>}
      {inventory && !proposal && <button type="button" className="button-secondary" disabled={busy || !selected.length}
        onClick={() => void run(() => window.bridge.previewMemorySave(agentId, inventory.token, selected), setProposal)}>Preview selected snapshots</button>}
      {proposal && <>
        <div className="my-2 max-h-96 overflow-auto" aria-label="Exact snapshot preview">
          {proposal.files.map(file => <article key={file.path} className="mb-3 border border-border p-2">
            <strong>{file.path}</strong><p className="text-xs">Current snapshot: {file.after === null ? "deletion" : `${file.bytes} bytes · SHA-256 ${file.sha256}`}</p>
            {([["Committed before", file.before], ["Currently staged", file.staged], ["Current snapshot to save", file.after]] as const).map(([label, text]) => <div key={label}>
              <p className="mt-2 font-medium">{label}</p><pre className="overflow-auto whitespace-pre-wrap break-words bg-surface-secondary p-2 text-xs">{text === null ? "(absent)" : text}</pre>
            </div>)}
          </article>)}
        </div>
        {!submitted && <>
          <label className="my-2 flex items-start gap-2"><input type="checkbox" checked={consent} disabled={busy} onChange={e => setConsent(e.target.checked)} />
            I approve these exact current snapshots, including deletions. They supersede the selected files’ staged versions. Unselected staged and working changes stay untouched.</label>
          <button type="button" className="button-primary" disabled={!consent || busy} onClick={() => {
            memoryFence.current = { request: memoryRequestRevision(), memory: useAppStore.getState().memory };
            setSubmitted(true);
            void run(() => window.bridge.applyMemorySave(agentId, proposal.token), acceptOutcome);
          }}>Save approved snapshots</button>
        </>}
        {submitted && <button type="button" className="button-secondary" disabled={busy} onClick={() => void run(() => window.bridge.memorySaveOutcome(agentId, proposal.token), acceptOutcome)}>Check save outcome</button>}
      </>}
      {busy && <p role="status">Checking the reviewed operation…</p>}
      {error && <p role="alert" className="mt-2">{error}</p>}
      {result && <div role="status" className="my-2"><p>{result.message}</p>
        <p>Save receipt: <code>{result.token}</code></p>
        {result.commitSha && <p>Local commit receipt: <code>{result.commitSha}</code></p>}
        {result.candidateSha && !result.commitSha && <p>Candidate only; publication not confirmed: <code>{result.candidateSha}</code></p>}
        <p>{result.sync === "local_only" ? "Local backend: no remote upload applies." : result.sync === "pending" ? "Saved locally; remote upload has not been verified. Normal runtime synchronization remains separate." : "No remote synchronization was attempted."}</p>
        {result.state === "uncertain" && <p>Do not repeat this save. Check its receipt and Git history first.</p>}
      </div>}
      <label className="mt-2 block">Retained save receipt ID <input className="input ml-2" value={receiptId} onChange={e => setReceiptId(e.target.value)} maxLength={36} /></label>
      <button type="button" className="button-secondary mt-1" disabled={busy || !/^[a-f0-9-]{36}$/.test(receiptId)} onClick={() => void run(() => window.bridge.memorySaveOutcome(agentId, receiptId), setResult)}>Look up retained outcome</button>
      <div className="mt-2 flex gap-2"><button type="button" className="button-secondary" disabled={busy} onClick={inspect}>Start a new review</button>
        <button type="button" className="button-secondary" disabled={busy} onClick={() => { sequence.current++; setOpen(false); }}>Close review</button></div>
    </>}
  </section>;
}
