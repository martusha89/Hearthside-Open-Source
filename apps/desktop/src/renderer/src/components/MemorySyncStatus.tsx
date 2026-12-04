/** Detection only. There is no mutation/recovery or paid-model action here. */
export function MemorySyncStatus({ checking, loading, detail, check }: {
  checking?: boolean; loading: boolean; detail?: string; check: () => Promise<void>;
}) {
  return <div className="border-b border-border px-5 py-3 text-sm text-ink-700">
    <p role="status">Memory sync is paused. The local copy is read-only. Uncommitted changes may belong to ongoing or unrelated work.</p>
    <p className="mt-1">You can explicitly review and save exact supported snapshots below. Automatic model cleanup is unavailable. Checking status uses no model credits.</p>
    {detail && <p role="status" className="mt-1">{detail}</p>}
    <button type="button" className="button-secondary mt-2" disabled={checking || loading} onClick={() => void check()}>
      {checking ? "Checking local status…" : "Check local status"}
    </button>
    <p className="mt-1 text-xs">Local inspection and its fresh overview never initialize memory, pull, or run a model. Returning to this window also checks status. A verified clean local snapshot unlocks editing; remote synchronization remains separate.</p>
  </div>;
}
