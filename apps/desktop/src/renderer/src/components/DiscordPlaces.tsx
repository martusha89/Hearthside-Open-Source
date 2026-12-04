import { useCallback, useState } from "react";
import type { DiscordPlaceMode, DiscordPlaces as Places } from "@hearthside/ipc-contract";
import { ChevronRightIcon } from "./icons";

/**
 * Hearthside: what a companion may do, server by server and channel by channel.
 *
 * A Discord bot used to have one permission mode for everywhere it is (asked
 * for 3 Dec). Each server and each channel can now have its own; anything not
 * set follows the level above it — channel, then server, then the bot.
 *
 * Folded until asked for, and only then read: listing a bot's servers asks
 * Discord, which a page that is merely open should not do.
 */
const NAMES: Record<DiscordPlaceMode, string> = { standard: "Ask first", acceptEdits: "Accept edits", unrestricted: "YOLO" };
const MODES = Object.keys(NAMES) as DiscordPlaceMode[];

function ModeSelect({ label, value, inherited, from, disabled, onChange }: {
  label: string;
  value: DiscordPlaceMode | null;
  /** The mode in force when nothing is set here. */
  inherited: DiscordPlaceMode;
  /** Where that comes from: "bot" or "server". */
  from: string;
  disabled: boolean;
  onChange: (mode: DiscordPlaceMode | null) => void;
}) {
  return (
    <select
      aria-label={label}
      className="input w-auto shrink-0 py-0.5 text-xs"
      disabled={disabled}
      value={value ?? ""}
      onChange={(event) => onChange(event.target.value === "" ? null : event.target.value as DiscordPlaceMode)}
    >
      <option value="">Same as {from} · {NAMES[inherited]}</option>
      {MODES.map((mode) => <option key={mode} value={mode}>{NAMES[mode]}</option>)}
    </select>
  );
}

export function DiscordPlaces({ accountId, agentId, disabled }: { accountId: string; agentId: string; disabled: boolean }) {
  const [places, setPlaces] = useState<Places | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [openServer, setOpenServer] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setPlaces(await window.bridge.listDiscordPlaces(accountId, agentId));
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [accountId, agentId]);

  const change = (kind: "server" | "channel", id: string, mode: DiscordPlaceMode | null) => {
    setSaving(true);
    void window.bridge.setDiscordPlaceMode(accountId, kind, id, mode, agentId)
      .then(() => load(), (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setSaving(false));
  };

  return (
    <details className="group grid gap-1.5" onToggle={(event) => { if ((event.currentTarget as HTMLDetailsElement).open && !places) void load(); }}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs text-muted hover:text-ink-800">
        <ChevronRightIcon className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />
        Permissions per server
      </summary>
      {error && <p className="break-words text-xs text-error">{error}</p>}
      {!places && !error && <p className="text-xs text-muted">Checking…</p>}
      {places && places.servers.length === 0 && <p className="text-xs text-muted">This bot isn't in any server yet.</p>}
      {places?.servers.map((server) => {
        const serverMode = server.mode ?? places.botMode;
        const shown = openServer === server.id;
        const set = server.channels.filter((channel) => channel.mode !== null).length;
        return (
          <div key={server.id} className="grid gap-1 rounded-lg bg-surface px-2 py-1.5">
            <div className="flex items-center gap-2 text-sm">
              <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" aria-expanded={shown} onClick={() => setOpenServer(shown ? null : server.id)}>
                <ChevronRightIcon className={`h-3.5 w-3.5 shrink-0 text-muted transition-transform ${shown ? "rotate-90" : ""}`} />
                <span className="truncate text-ink-900">{server.name}</span>
                {set > 0 && <span className="shrink-0 text-xs text-muted">· {set} {set === 1 ? "channel" : "channels"} set</span>}
              </button>
              <ModeSelect label={`Permissions in ${server.name}`} value={server.mode} inherited={places.botMode} from="bot" disabled={disabled || saving} onChange={(mode) => change("server", server.id, mode)} />
            </div>
            {shown && server.channels.map((channel) => (
              <div key={channel.id} className="flex items-center gap-2 pl-5 text-sm">
                <span className="min-w-0 flex-1 truncate text-ink-800">#{channel.name}</span>
                <ModeSelect label={`Permissions in #${channel.name}`} value={channel.mode} inherited={serverMode} from="server" disabled={disabled || saving} onChange={(mode) => change("channel", channel.id, mode)} />
              </div>
            ))}
          </div>
        );
      })}
    </details>
  );
}
