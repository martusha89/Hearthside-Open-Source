import type { CloudSchedule, ScheduleRun } from "@hearthside/ipc-contract";
import { cloudAuth } from "./cloud-providers.js";
import { getConnectionConfig, getSettings } from "./settings.js";

/**
 * Letta Cloud schedules are not the runtime cron entries in `~/.letta/crons.json`.
 * Read the Cloud schedule service with Hearthside's main-process credential, so
 * the bearer token never crosses into the renderer and neither store is mistaken
 * for the other.
 */

type Json = Record<string, unknown>;
type CloudAuth = { baseUrl: string; token: string };
type Dependencies = {
  auth: () => Promise<CloudAuth>;
  backend: () => string;
  revision: () => string;
  fetcher: typeof fetch;
  now: () => number;
};

const defaults: Dependencies = {
  auth: cloudAuth,
  backend: () => getConnectionConfig().backend,
  revision: () => getSettings().connectionRevision ?? "",
  fetcher: fetch,
  now: () => Date.now(),
};

/** A one-time schedule this long past its time, with no next run reported, has had its turn. */
const ONE_TIME_DONE_AFTER_MS = 60_000;

const PAGE_LIMIT = 100;
const MAX_PAGES = 100;
const REQUEST_TIMEOUT_MS = 15_000;

function record(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null;
}

function boundedText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

function optionalText(value: unknown, max: number): string | null {
  const found = boundedText(value, max)?.trim();
  return found || null;
}

function requiredId(value: unknown, label: string): string {
  const found = boundedText(value, 200);
  if (!found || /[\s\x00-\x1f\x7f]/.test(found)) throw new Error(`Letta Cloud returned an invalid ${label}.`);
  return found;
}

function instant(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const parsed = new Date(value > 1_000_000_000_000 ? value : value * 1000);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  const text = boundedText(value, 100);
  if (!text) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function prompt(message: unknown): string {
  const envelope = record(message);
  const messages = envelope?.messages;
  if (!Array.isArray(messages) || messages.length > 100) return "";
  const chosen = messages.find((entry) => record(entry)?.role === "user") ?? messages[0];
  const content = record(chosen)?.content;
  if (typeof content === "string") return content.slice(0, 200_000);
  if (!Array.isArray(content) || content.length > 1_000) return "";
  return content.map((part) => {
    const row = record(part);
    return row?.type === "text" && typeof row.text === "string" ? row.text : "";
  }).filter(Boolean).join("\n").slice(0, 200_000);
}

function toCloudSchedule(raw: unknown, agentId: string, now: number): CloudSchedule {
  const row = record(raw);
  if (!row || row.agent_id !== agentId) throw new Error("Letta Cloud returned a schedule for another companion.");
  const id = requiredId(row.id, "schedule id");
  const schedule = record(row.schedule);
  if (!schedule) throw new Error(`Letta Cloud schedule ${id} has no timing information.`);
  const recurring = schedule.type === "recurring";
  if (!recurring && schedule.type !== "one-time" && schedule.type !== undefined) {
    throw new Error(`Letta Cloud schedule ${id} has an unsupported timing type.`);
  }
  const scheduledFor = recurring ? null : instant(schedule.scheduled_at);
  if (!recurring && !scheduledFor) throw new Error(`Letta Cloud schedule ${id} has an invalid one-time date.`);
  const cron = recurring ? boundedText(schedule.cron_expression, 100) : "0 0 1 1 *";
  if (recurring && (!cron || !/^\S+(\s+\S+){4}$/.test(cron))) {
    throw new Error(`Letta Cloud schedule ${id} has an invalid cron pattern.`);
  }
  const targetDeviceId = optionalText(row.target_device_id, 200);
  const nextRunAt = instant(row.next_scheduled_time);
  return {
    id,
    agentId,
    conversationId: optionalText(row.conversation_id, 200),
    name: optionalText(row.name, 200) || "Cloud schedule",
    description: boundedText(row.description, 2_000) ?? "",
    cron: cron!,
    timezone: "UTC",
    recurring,
    prompt: prompt(row.message),
    // Letta Cloud's list carries no status of its own. What it does say is
    // when a schedule runs next: a one-time schedule whose moment has passed and
    // that has no next run is over, and must not be counted as still to come.
    status: !recurring && scheduledFor && !nextRunAt && Date.parse(scheduledFor) < now - ONE_TIME_DONE_AFTER_MS ? "fired" : "active",
    scheduledFor,
    lastRunAt: null,
    lastRunOutcome: null,
    lastRunError: null,
    fireCount: 0,
    executionTarget: targetDeviceId ?? "cloud-sandbox",
    targetDeviceId,
    nextRunAt,
    createdAt: instant(row.created_at),
  };
}

function cloudError(status: number, text: string): Error {
  let detail = "";
  try {
    const parsed = record(JSON.parse(text));
    detail = boundedText(parsed?.detail, 300) ?? boundedText(parsed?.message, 300) ?? "";
  } catch {
    detail = text.slice(0, 300);
  }
  if (status === 401) return new Error("Your Letta sign-in isn't working. Sign in again in Settings.");
  if (status === 403) return new Error("Letta Cloud didn't allow these schedules to be read.");
  if (status === 404 || status === 405) return new Error("This Letta server does not provide Cloud schedules.");
  return new Error(detail || `Letta Cloud schedule request failed (${status}).`);
}

async function request(auth: CloudAuth, path: string, fetcher: typeof fetch): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(`${auth.baseUrl.replace(/\/$/, "")}${path}`, {
      headers: { Authorization: `Bearer ${auth.token}`, Accept: "application/json" },
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) throw cloudError(response.status, text);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Letta Cloud returned invalid schedule data.");
    }
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Letta Cloud didn't answer the schedule request in time.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function assertSameAccount(expected: string, dependencies: Dependencies): void {
  if (dependencies.backend() !== "cloud" || dependencies.revision() !== expected) {
    throw new Error("The Letta connection changed while schedules were loading. Refresh to try again.");
  }
}

export async function listCloudSchedules(agentId: string, overrides: Partial<Dependencies> = {}): Promise<CloudSchedule[]> {
  if (!/^agent-[A-Za-z0-9-]+$/.test(agentId)) throw new Error("Invalid companion id.");
  const dependencies = { ...defaults, ...overrides };
  if (dependencies.backend() !== "cloud") return [];
  const expectedRevision = dependencies.revision();
  const auth = await dependencies.auth();
  assertSameAccount(expectedRevision, dependencies);
  const found: CloudSchedule[] = [];
  const ids = new Set<string>();
  // One row that cannot be read (a timing type this build does not know, a
  // malformed date) is left out; the schedules beside it are still real and
  // still shown. Only when nothing at all could be read is that the answer.
  let unreadable: Error | null = null;
  let after: string | null = null;
  for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber += 1) {
    const query = new URLSearchParams({ limit: String(PAGE_LIMIT) });
    if (after) query.set("after", after);
    const raw = record(await request(auth, `/v1/agents/${encodeURIComponent(agentId)}/schedule?${query}`, dependencies.fetcher));
    assertSameAccount(expectedRevision, dependencies);
    if (!raw || typeof raw.has_next_page !== "boolean" || !Array.isArray(raw.scheduled_messages) || raw.scheduled_messages.length > PAGE_LIMIT) {
      throw new Error("Letta Cloud returned an invalid schedule list.");
    }
    // The cursor is the page's last row as Cloud sent it, read or not.
    let last: string | null = null;
    for (const value of raw.scheduled_messages) {
      const rawId = record(value)?.id;
      last = typeof rawId === "string" && rawId ? rawId : null;
      let schedule: CloudSchedule;
      try {
        schedule = toCloudSchedule(value, agentId, dependencies.now());
      } catch (error) {
        unreadable ??= error instanceof Error ? error : new Error(String(error));
        console.warn(`[schedules] left out a Letta Cloud schedule that could not be read: ${unreadable.message}`);
        continue;
      }
      if (ids.has(schedule.id)) throw new Error("Letta Cloud returned the same schedule twice.");
      ids.add(schedule.id);
      found.push(schedule);
    }
    if (!raw.has_next_page) {
      if (found.length === 0 && unreadable) throw unreadable;
      return found.sort((a, b) => a.name.localeCompare(b.name));
    }
    const cursor = last;
    if (!cursor || cursor === after) throw new Error("Letta Cloud returned an invalid schedule cursor.");
    after = cursor;
  }
  throw new Error("Letta Cloud returned too many schedule pages.");
}

export async function listCloudScheduleRuns(
  agentId: string,
  scheduleId: string,
  overrides: Partial<Dependencies> = {},
): Promise<ScheduleRun[]> {
  if (!/^agent-[A-Za-z0-9-]+$/.test(agentId)) throw new Error("Invalid companion id.");
  requiredId(scheduleId, "schedule id");
  const dependencies = { ...defaults, ...overrides };
  if (dependencies.backend() !== "cloud") return [];
  const expectedRevision = dependencies.revision();
  const auth = await dependencies.auth();
  assertSameAccount(expectedRevision, dependencies);
  const query = new URLSearchParams({ limit: "20", offset: "0" });
  const raw = record(await request(auth, `/v1/agents/${encodeURIComponent(agentId)}/schedule/${encodeURIComponent(scheduleId)}/history?${query}`, dependencies.fetcher));
  assertSameAccount(expectedRevision, dependencies);
  if (!raw || !Array.isArray(raw.history) || raw.history.length > 20) throw new Error("Letta Cloud returned invalid schedule history.");
  return raw.history.map((value) => {
    const row = record(value);
    if (!row || row.scheduled_message_id !== scheduleId) throw new Error("Letta Cloud returned history for another schedule.");
    const response = record(row.response);
    const target = boundedText(response?.connectionName, 200);
    const delivery = boundedText(response?.delivery, 100);
    return {
      at: Date.parse(boundedText(row.sent_at, 100) ?? "") || Date.now(),
      status: boundedText(row.status, 100) ?? "unknown",
      error: boundedText(row.callback_error, 2_000),
      summary: target ? `Delivered to ${target}` : delivery ? `Delivered by ${delivery}` : null,
    };
  });
}
