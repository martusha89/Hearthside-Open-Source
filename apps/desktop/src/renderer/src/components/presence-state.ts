import { describeCron } from "../lib/schedule-presets";
import type { AppEvent, PresenceCalendarSummary, PresenceChannelSummary, Schedule } from "../types";

export type PresenceRequestGuard = {
  begin(agentId: string): number;
  current(agentId: string, request: number): boolean;
  switchAgent(agentId: string): void;
};

/** Shared by every Presence async read so an agent switch or newer request fences old results. */
export function createPresenceRequestGuard(initialAgentId = ""): PresenceRequestGuard {
  let agentId = initialAgentId;
  let revision = 0;
  return {
    begin(nextAgentId) {
      if (nextAgentId !== agentId) { agentId = nextAgentId; revision += 1; }
      revision += 1;
      return revision;
    },
    current(nextAgentId, request) { return nextAgentId === agentId && request === revision; },
    switchAgent(nextAgentId) { if (nextAgentId !== agentId) { agentId = nextAgentId; revision += 1; } },
  };
}

/**
 * Whether the main area shows Presence. Presence is a companion's home, so
 * without a selected companion there is nothing for it to show: the chat view's
 * own screens (starting, can't connect, add a model, first companion) say what
 * to do next, exactly as they did before Presence became the home view.
 */
export function showsPresence(view: string, hasCompanion: boolean): boolean {
  return view === "presence" && hasCompanion;
}

/**
 * Whether an event changes what Presence shows for THIS companion's recent
 * chats. Other companions finish turns too; reading this one's previews again
 * for each of those was most of the refresh storm.
 */
export function presenceEventRefreshes(event: AppEvent, agentId: string | null, conversationIds: ReadonlySet<string>): boolean {
  if (!agentId) return false;
  if (event.type === "conversation.updated") return event.conversation.agentId === agentId;
  if (event.type === "turn.finished") return event.conversationId === `main:${agentId}` || conversationIds.has(event.conversationId);
  return false;
}

export type RefreshScheduler = { request(): void; cancel(): void };

/**
 * Collapse a burst of refresh requests into one. Window focus and a visibility
 * change arrive together when the window is restored, and a turn ends with
 * several events; each of them asks, and one refresh runs after `delayMs`.
 */
export function createRefreshScheduler(
  run: () => void,
  delayMs: number,
  timers: { set: (callback: () => void, ms: number) => unknown; clear: (handle: unknown) => void } = {
    set: (callback, ms) => setTimeout(callback, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
): RefreshScheduler {
  let pending: unknown = null;
  return {
    request() {
      if (pending !== null) return;
      pending = timers.set(() => { pending = null; run(); }, delayMs);
    },
    cancel() {
      if (pending !== null) timers.clear(pending);
      pending = null;
    },
  };
}

const mod = (value: number, by: number) => ((value % by) + by) % by;
const isNum = (value?: string) => value !== undefined && /^\d+$/.test(value);

/**
 * A Letta Cloud cron pattern (UTC) as the same pattern in this computer's time,
 * for the forms `describeCron` can put into words. Null when it cannot be
 * converted faithfully; the caller then says the time is UTC.
 *
 * `offsetMinutes` is local minus UTC, as it is now: a schedule fixed in UTC
 * really does move by an hour on the local clock when the clocks change.
 */
export function cloudCronToLocal(cron: string, offsetMinutes: number = -new Date().getTimezoneOffset()): string | null {
  const [minute, hour, dom, month, dow, ...rest] = cron.trim().split(/\s+/);
  if (rest.length > 0 || dom !== "*" || month !== "*") return null;
  if (isNum(minute) && isNum(hour) && (dow === "*" || isNum(dow))) {
    if (+minute! > 59 || +hour! > 23 || (dow !== "*" && +dow! > 7)) return null;
    const total = +hour! * 60 + +minute! + offsetMinutes;
    const local = mod(total, 1440);
    const day = dow === "*" ? "*" : String(mod((+dow! % 7) + Math.floor(total / 1440), 7));
    return `${local % 60} ${Math.floor(local / 60)} * * ${day}`;
  }
  if (minute !== "0" || dow !== "*") return null;
  // "Every N hours" names no clock time, so it reads the same anywhere.
  if (/^\*\/\d+$/.test(hour ?? "")) return cron.trim();
  const window = /^(\d+)-(\d+)\/(\d+)$/.exec(hour ?? "");
  // A window is whole hours; an offset with minutes in it has no such form.
  if (!window || offsetMinutes % 60 !== 0 || +window[1]! > 23 || +window[2]! > 23) return null;
  const shift = offsetMinutes / 60;
  return `0 ${mod(+window[1]! + shift, 24)}-${mod(+window[2]! + shift, 24)}/${window[3]} * * *`;
}

/** When a schedule runs, in words. A Letta Cloud pattern is UTC: shown in local time, or marked UTC. */
export function scheduleTiming(schedule: Pick<Schedule, "cron" | "recurring" | "scheduledFor">, cloud: boolean, offsetMinutes?: number): string {
  if (!cloud || !schedule.recurring) return describeCron(schedule.cron, schedule.recurring, schedule.scheduledFor);
  const local = cloudCronToLocal(schedule.cron, offsetMinutes);
  return local ? describeCron(local, true) : `${describeCron(schedule.cron, true)} (UTC)`;
}

export function compactText(text: string, limit = 110): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1).trimEnd()}…` : oneLine;
}

export type PresenceSchedule = Schedule & { origin: "runtime" | "cloud" };
/** null: still loading. undefined: could not be read. `cloudFailed`: the runtime's answered, Letta Cloud's did not. */
export type PresenceSchedules = { items: PresenceSchedule[]; cloudFailed: boolean } | null | undefined;

/** A part that could not be read is never counted as "none". */
export function presenceScheduleCopy(schedules: PresenceSchedules, runtimeLabel: string, offsetMinutes?: number): string {
  if (schedules === null) return "Checking schedules…";
  if (schedules === undefined) return "Schedule summary is temporarily unavailable.";
  const active = schedules.items.filter((schedule) => schedule.status === "active");
  if (active.length === 0) return schedules.cloudFailed ? "Schedule summary is temporarily unavailable." : "No active schedules.";
  const activeCloud = active.filter((schedule) => schedule.origin === "cloud").length;
  const activeRuntime = active.length - activeCloud;
  const known = active.length === 1
    ? `${active[0]!.name} · ${scheduleTiming(active[0]!, active[0]!.origin === "cloud", offsetMinutes)}`
    : `${active.length} active schedules · ${[
      activeCloud ? `${activeCloud} Cloud` : "",
      activeRuntime ? `${activeRuntime} ${runtimeLabel}` : "",
    ].filter(Boolean).join(", ")} · ${compactText(active.map((schedule) => schedule.name).join(", "), 72)}`;
  return schedules.cloudFailed ? `${known} · Letta Cloud schedules could not be loaded` : known;
}

/**
 * The line under a recent chat. In a Telegram or Discord chat a "user" message
 * is whoever wrote on that channel, which is not always the person at this
 * computer, so it is shown without claiming to be "You".
 */
export function presencePreviewLine(preview: { kind: "user" | "assistant"; text: string }, agentName: string, channel?: string | null): string {
  if (preview.kind === "assistant") return `${agentName}: ${preview.text}`;
  return channel ? preview.text : `You: ${preview.text}`;
}

export function presenceCalendarCopy(agentName: string, remote: boolean, summary: PresenceCalendarSummary | null | undefined, occurrenceLabel?: string): string {
  if (remote) return "Hearthside's calendar tools are unavailable on remote chats.";
  if (summary === null) return "Checking shared time…";
  if (summary === undefined) return "Calendar summary is temporarily unavailable.";
  if (!summary.shared) return `Calendar is not shared with ${agentName}.`;
  if (summary.occurrence) return `${summary.occurrence.title} · ${occurrenceLabel ?? "Upcoming"}`;
  return `Shared with ${agentName} · nothing in the next 60 days.`;
}

export function presenceChannelCopy(input: {
  remote: boolean;
  summary: PresenceChannelSummary | null | undefined;
  serviceState?: "off" | "starting" | "running" | "failed" | "blocked";
  channelConversations?: number;
}): string {
  if (input.remote) return "Channels are managed on your server.";
  if (input.serviceState === "failed" || input.serviceState === "blocked") return "One or more channels need attention.";
  // While the channel service is starting, a bot that is switched on and not
  // yet running is simply starting too. That is not a problem to report.
  if (input.summary === null || input.serviceState === "starting") return "Checking connected channels…";
  if (input.summary === undefined) return "Channel details are temporarily unavailable.";
  const chats = input.channelConversations ?? 0;
  if (input.summary.problems) return `${input.summary.problems} ${input.summary.problems === 1 ? "bot needs" : "bots need"} attention.`;
  if (input.summary.running) return `${input.summary.running} running ${input.summary.running === 1 ? "bot" : "bots"}${chats ? ` · ${chats} channel ${chats === 1 ? "chat" : "chats"} visible` : ""}.`;
  if (input.summary.configured) return `${input.summary.configured} connected ${input.summary.configured === 1 ? "bot" : "bots"}; none running here.`;
  if (chats) return `${chats} channel-linked ${chats === 1 ? "chat is" : "chats are"} visible; no companion-owned bot is configured here.`;
  return "No companion-owned channels are configured here.";
}
