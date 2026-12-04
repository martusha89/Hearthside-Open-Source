/**
 * Hearthside: a chat on Letta Cloud can be in use somewhere else at the same
 * time (a Telegram or Discord bot on another computer shares the main chat).
 * These are the pure rules; runtime.ts asks Letta and waits.
 */

/** How long a chat counts as busy elsewhere after its last sign of activity (a run stuck for days must not block it). */
export const BUSY_FRESH_MS = 2 * 60_000;
export const BUSY_CHECK_MS = 4_000;
export const BUSY_ELSEWHERE_ACTIVITY = "Busy in this chat somewhere else (for example a Telegram or Discord bot on another computer). Your message goes as soon as that finishes.";

/** Letta Cloud's view of one chat: is something else working in it right now? */
export function busyFromStatus(status: { state?: unknown; active_run_ids?: unknown; last_activity_at?: unknown } | undefined, now = Date.now()): boolean {
  if (!status) return false;
  const runs = Array.isArray(status.active_run_ids) ? status.active_run_ids.length : 0;
  const working = runs > 0 || (typeof status.state === "string" && status.state !== "IDLE");
  const last = typeof status.last_activity_at === "number" ? status.last_activity_at : 0;
  return working && now - last < BUSY_FRESH_MS;
}

/**
 * Nothing is replying in this chat, but commands the companion left running in
 * the background (a server, a watcher) are still alive in Letta's sandbox. Letta
 * reports that as ACTIVE_UNATTRIBUTED for as long as they live, which can be
 * hours, and holding a message for it held the chat for good (30 Nov: a
 * "thank you" waited behind two background commands while Letta's own app showed
 * the reply finished).
 *
 * Every field has to say so itself: no run, no agent loop, nothing queued or
 * about to arrive, no listener, no subagent or workflow, and at least one
 * background command or monitor. A status that merely leaves these out is not
 * this, and stays held like any other unattributed work.
 */
export function onlyBackgroundWork(status: Record<string, unknown> | undefined | null): boolean {
  if (!status || status.state !== "ACTIVE_UNATTRIBUTED") return false;
  if (status.active_harness !== null || status.loop_state !== null) return false;
  if (!Array.isArray(status.active_run_ids) || status.active_run_ids.length !== 0) return false;
  if (!Array.isArray(status.queue) || status.queue.length !== 0) return false;
  if (status.has_conflicting_listeners !== false || status.has_active_background_subagents !== false) return false;
  if (status.pending_task_notification_count !== 0 || status.active_subagent_count !== 0 || status.active_workflow_count !== 0) return false;
  const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : Number.NaN);
  const commands = count(status.active_bash_count), monitors = count(status.active_monitor_count);
  return !Number.isNaN(commands) && !Number.isNaN(monitors) && commands + monitors > 0;
}

/**
 * Hearthside: errors that mean another app worked in this chat at the same time,
 * said plainly. The other app carries on; the open chat shows what it does.
 */
/** Whether an error means Letta handed the reply elsewhere mid-turn. */
export function isHandoffError(error: string): boolean {
  return /Invalid tool call IDs|conflicting listener/i.test(error);
}

export function explainTurnError(error: string): string {
  if (/Invalid tool call IDs|conflicting listener/i.test(error)) {
    return "Letta stopped taking this reply's results: the chat moved on without it. It may have carried on somewhere else your companion runs (for example Letta's Cloud sandbox). The chat now shows what Letta holds; send your message again if nothing more appears.";
  }
  return error;
}

