import { useEffect, useMemo, useRef, useState } from "react";
import { modelLabel, relativeTime } from "../lib/format";
import { useAppStore } from "../store";
import type { CalendarOccurrence, ConversationPreview, MemoryCommit, PresenceCalendarSummary, PresenceChannelSummary } from "../types";
import { Avatar } from "./Avatar";
import { CalendarIcon, ClockIcon, MemoryIcon, PlusIcon, SendIcon } from "./icons";
import {
  compactText as compact, createPresenceRequestGuard, createRefreshScheduler, presenceCalendarCopy, presenceChannelCopy,
  presenceEventRefreshes, presencePreviewLine, presenceScheduleCopy, type PresenceSchedules, type RefreshScheduler,
} from "./presence-state";

const RECENT_LIMIT = 4;
const CALENDAR_DAYS = 60;
/** Focus and a visibility change arrive together; one refresh answers both. */
const FOCUS_REFRESH_MS = 400;
/** A turn ends with several events, and a busy chat with many: one preview read after they settle. */
const EVENT_REFRESH_MS = 1_500;

function ago(timestamp: number, now: number): string {
  const relative = relativeTime(timestamp, now);
  return relative === "now" ? "just now" : relative ? `${relative} ago` : "recently";
}

function calendarMoment(item: CalendarOccurrence): string {
  const value = item.allDay && /^\d{4}-\d{2}-\d{2}/.test(item.start)
    ? new Date(`${item.start.slice(0, 10)}T00:00:00`)
    : new Date(item.start);
  if (Number.isNaN(value.getTime())) return "Upcoming";
  return value.toLocaleString(undefined, item.allDay
    ? { weekday: "short", day: "numeric", month: "short" }
    : { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function Territory({
  icon,
  eyebrow,
  title,
  detail,
  onOpen,
}: {
  icon: React.ReactNode;
  eyebrow: string;
  title: string;
  detail: string;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group relative min-h-28 overflow-hidden rounded-[1.4rem] border border-border bg-surface-secondary p-4 text-left shadow-soft transition duration-200 hover:-translate-y-0.5 hover:border-border-hover hover:shadow-card"
    >
      <span className="absolute right-4 top-4 text-accent opacity-45 transition-opacity group-hover:opacity-80">{icon}</span>
      <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">{eyebrow}</span>
      <strong className="mt-3 block text-lg font-semibold text-ink-900">{title}</strong>
      <span className="mt-1 block max-w-xs text-sm leading-6 text-ink-600">{detail}</span>
    </button>
  );
}

export function PresenceView() {
  const [now, setNow] = useState(() => Date.now());
  const [memoryRevision, setMemoryRevision] = useState(0);
  // Two clocks, because they answer different questions. A conversation event
  // changes what was said last, and nothing about schedules, the calendar or
  // the bots; coming back to the window may have missed any of them.
  const [previewRevision, setPreviewRevision] = useState(0);
  const [domainRevision, setDomainRevision] = useState(0);
  const [previews, setPreviews] = useState<ConversationPreview[] | null | undefined>(null);
  const [memoryActivity, setMemoryActivity] = useState<MemoryCommit[] | null | undefined>(null);
  const [schedules, setSchedules] = useState<PresenceSchedules>(null);
  const [calendarSummary, setCalendarSummary] = useState<PresenceCalendarSummary | null | undefined>(null);
  const [channelFacts, setChannelFacts] = useState<PresenceChannelSummary | null | undefined>(null);
  const requestGuard = useRef(createPresenceRequestGuard());
  const previewRefresh = useRef<RefreshScheduler | null>(null);

  const agentId = useAppStore((state) => state.agentId);
  const agent = useAppStore((state) => state.agents.find((item) => item.id === state.agentId) ?? null);
  const look = useAppStore((state) => (state.agentId ? state.looks?.agents[state.agentId] : null));
  const models = useAppStore((state) => state.models);
  const connection = useAppStore((state) => state.connection);
  const conversationsLoaded = useAppStore((state) => state.conversationsLoaded);
  const conversations = useAppStore((state) => state.conversations);
  const chats = useAppStore((state) => state.chats);
  const unread = useAppStore((state) => state.unread);
  const memory = useAppStore((state) => state.memory);
  const loadMemory = useAppStore((state) => state.loadMemory);
  const channelService = useAppStore((state) => state.channelService);
  const openChat = useAppStore((state) => state.openChat);
  const openMemory = useAppStore((state) => state.openMemory);
  const openCalendar = useAppStore((state) => state.openCalendar);
  const openSchedules = useAppStore((state) => state.openSchedules);
  const openChannels = useAppStore((state) => state.openChannels);
  // Nothing is read while disconnected: a failed read would replace what is on
  // screen with "unavailable". Coming back to ready reads everything again.
  const ready = connection?.status === "ready";

  const conversationIds = useRef<ReadonlySet<string>>(new Set());
  conversationIds.current = new Set(conversations.map((conversation) => conversation.id));

  useEffect(() => {
    const everything = createRefreshScheduler(() => {
      setNow(Date.now());
      setPreviewRevision((value) => value + 1);
      setDomainRevision((value) => value + 1);
    }, FOCUS_REFRESH_MS);
    const latestMessages = createRefreshScheduler(() => {
      setNow(Date.now());
      setPreviewRevision((value) => value + 1);
    }, EVENT_REFRESH_MS);
    previewRefresh.current = latestMessages;
    // Only a window someone can see: a hidden one is brought up to date when it is looked at again.
    const visible = () => { if (document.visibilityState === "visible") everything.request(); };
    const timer = window.setInterval(visible, 5 * 60_000);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    const unsubscribe = window.bridge.onEvent((event) => {
      if (event.type === "memory.updated") setMemoryRevision((value) => value + 1);
      if (presenceEventRefreshes(event, agentId, conversationIds.current)) latestMessages.request();
    });
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
      unsubscribe();
      everything.cancel();
      latestMessages.cancel();
      previewRefresh.current = null;
    };
  }, [agentId]);

  useEffect(() => {
    if (agentId && memory === null) void loadMemory();
  }, [agentId, memory, loadMemory]);

  const main = conversations.find((conversation) => conversation.main) ?? null;
  const recent = useMemo(() => {
    const ordered = [...conversations].sort((a, b) => b.updatedAt - a.updatedAt);
    const original = ordered.find((conversation) => conversation.main);
    return original
      ? [original, ...ordered.filter((conversation) => conversation.id !== original.id)].slice(0, RECENT_LIMIT)
      : ordered.slice(0, RECENT_LIMIT);
  }, [conversations]);
  // Which chats are listed, and when each last changed. A different list is read
  // at once; a chat that merely moved on is read with the other events' refresh.
  const recentIds = recent.map((conversation) => conversation.id).join("|");
  const recentTimes = recent.map((conversation) => conversation.updatedAt).join("|");
  const timesSeen = useRef(recentTimes);
  useEffect(() => {
    if (timesSeen.current === recentTimes) return;
    timesSeen.current = recentTimes;
    previewRefresh.current?.request();
  }, [recentTimes]);

  useEffect(() => {
    if (!agentId || !ready) return;
    let cancelled = false;
    const request = requestGuard.current.begin(agentId);
    const ids = recentIds ? recentIds.split("|") : [];
    if (ids.length) {
      // What is already shown stays until the new answer arrives.
      void window.bridge.listConversationPreviews(agentId, ids)
        .then((items) => !cancelled && requestGuard.current.current(agentId, request) && setPreviews(items))
        // A refresh that fails leaves the last good answer on screen.
        .catch(() => !cancelled && requestGuard.current.current(agentId, request) && setPreviews((shown) => shown ?? undefined));
    } else {
      setPreviews([]);
    }
    return () => { cancelled = true; };
  }, [agentId, ready, recentIds, previewRevision]);

  useEffect(() => {
    if (!agentId || !ready) return;
    let cancelled = false;
    void window.bridge.listMemoryActivity(agentId, 3)
      .then((items) => !cancelled && setMemoryActivity([...items].sort((a, b) => b.timestamp - a.timestamp)))
      .catch(() => !cancelled && setMemoryActivity(undefined));
    return () => { cancelled = true; };
  }, [agentId, ready, memoryRevision]);

  useEffect(() => {
    if (!agentId || !ready) return;
    let cancelled = false;
    void Promise.allSettled([
      window.bridge.listSchedules(agentId),
      connection?.backend === "cloud" ? window.bridge.listCloudSchedules(agentId) : Promise.resolve([]),
    ]).then(([runtime, cloud]) => {
      if (cancelled) return;
      // Without the runtime's own list there is no summary to give. With it, a
      // Letta Cloud read that failed is said to have failed, never counted as none.
      if (runtime.status === "rejected") {
        setSchedules(undefined);
        return;
      }
      setSchedules({
        items: [
          ...runtime.value.map((schedule) => ({ ...schedule, origin: "runtime" as const })),
          ...(cloud.status === "fulfilled" ? cloud.value.map((schedule) => ({ ...schedule, origin: "cloud" as const })) : []),
        ],
        cloudFailed: cloud.status === "rejected",
      });
    });
    const from = Date.now();
    if (connection?.backend === "remote") {
      setCalendarSummary({ shared: false, occurrence: null });
    } else {
      void window.bridge.getPresenceCalendar(agentId, from, from + CALENDAR_DAYS * 86_400_000)
        .then((summary) => !cancelled && setCalendarSummary(summary))
        .catch(() => !cancelled && setCalendarSummary(undefined));
    }
    return () => { cancelled = true; };
  }, [agentId, ready, connection?.backend, domainRevision]);

  useEffect(() => {
    if (!agentId || !ready) return;
    let cancelled = false;
    if (connection?.backend === "remote") {
      setChannelFacts({ revision: channelService?.revision ?? 0, configured: 0, running: 0, problems: 0 });
    } else {
      const requestedRevision = channelService?.revision ?? 0;
      void window.bridge.getPresenceChannels(agentId)
        .then((summary) => {
          if (!cancelled && summary.revision >= requestedRevision) setChannelFacts(summary);
        })
        .catch(() => !cancelled && setChannelFacts(undefined));
    }
    return () => { cancelled = true; };
  }, [agentId, ready, connection?.backend, channelService?.revision, domainRevision]);

  const previewOf = useMemo(() => new Map((previews ?? []).map((preview) => [preview.conversationId, preview])), [previews]);

  // No companion: App shows the chat view's own screens instead (see showsPresence).
  if (!agentId || !agent) return null;

  const agentName = agent.name;
  const remotelyActive = new Set(connection?.activeRemoteConversationIds ?? []);
  const running = conversations.filter((conversation) => chats[conversation.id]?.running || remotelyActive.has(conversation.id)).length;
  const waiting = conversations.filter((conversation) => (chats[conversation.id]?.approvals.length ?? 0) > 0 || unread[conversation.id] === "waiting").length;
  const replies = conversations.filter((conversation) => unread[conversation.id] === "replied").length;
  const latestMemory = memoryActivity?.[0] ?? null;
  const memoryDetail = memory?.loading || memoryActivity === null
    ? "Reading the memory landscape…"
    : memory?.error
      ? "The memory landscape is temporarily unavailable."
      : memory?.enabled === false
        ? "This companion does not use file-based memory."
        : latestMemory
          ? `${/^merge\(reflection\):/i.test(latestMemory.message) ? "Dreamed" : "Memory changed"} ${ago(latestMemory.timestamp, now)} · ${compact(latestMemory.message.replace(/^merge\(reflection\):\s*/i, ""))}`
          : memoryActivity === undefined
            ? `${memory?.files.length ?? 0} memory files. Recent activity is unavailable.`
            : `${memory?.files.length ?? 0} memory files. No recorded changes yet.`;

  const channelConversations = conversations.filter((conversation) => Boolean(conversation.channel)).length;
  const reachDetail = presenceChannelCopy({
    remote: connection?.backend === "remote",
    summary: channelFacts,
    serviceState: channelService?.state,
    channelConversations,
  });

  const scheduleDetail = presenceScheduleCopy(schedules, connection?.backend === "remote" ? "server" : "this computer");

  const nextCalendar = calendarSummary?.occurrence ?? null;
  const calendarDetail = presenceCalendarCopy(agentName, connection?.backend === "remote", calendarSummary, nextCalendar ? calendarMoment(nextCalendar) : undefined);

  const connectionText = connection?.status === "ready"
    ? connection.backend === "local" ? "Here on this computer" : connection.backend === "cloud" ? "Here through Letta Cloud" : "Here through your server"
    : connection?.status === "error" ? "Connection needs attention" : "Connecting";

  return (
    <main className="relative min-w-0 flex-1 overflow-y-auto bg-surface">
      <div className="mx-auto w-full max-w-6xl px-8 pb-14 pt-10">
        <section className="relative overflow-hidden rounded-[2rem] border border-border bg-surface-secondary px-7 py-8 shadow-card sm:px-9">
          <div className="pointer-events-none absolute -right-24 -top-28 h-80 w-80 rounded-full bg-accent opacity-[0.08] blur-3xl" aria-hidden="true" />
          <div className="relative flex flex-wrap items-center gap-6">
            <div className="rounded-full border border-border bg-surface p-1.5 shadow-card">
              <Avatar name={agent.name} src={look?.avatar} px={88} />
            </div>
            <div className="min-w-60 flex-1">
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-accent">{connectionText}</p>
              <h1 className="mt-2 text-4xl font-semibold tracking-[-0.03em] text-ink-900">{agent.name}</h1>
              {agent.description && <p className="mt-2 max-w-2xl text-base leading-7 text-ink-600">{agent.description}</p>}
              <p className="mt-3 text-xs text-muted">{modelLabel(agent.model, models)}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="button-primary min-h-10 px-5" disabled={!main} onClick={() => main && openChat(main.id)}>
                <SendIcon className="h-4 w-4" />
                Open main chat
              </button>
              <button type="button" className="button-secondary min-h-10 px-5" onClick={() => openChat(null)}>
                <PlusIcon className="h-4 w-4" />
                New chat
              </button>
            </div>
          </div>
          <div className="relative mt-7 flex flex-wrap items-center gap-2 border-t border-border pt-5 text-xs text-ink-700" role="status">
            <span className="mr-1 font-semibold uppercase tracking-[0.14em] text-muted">Now</span>
            {!conversationsLoaded ? (
              <span className="rounded-full bg-surface-tertiary px-3 py-1.5">Checking conversation activity…</span>
            ) : connection?.status === "error" ? (
              <span className="rounded-full bg-error-light px-3 py-1.5 text-error">Connection needs attention</span>
            ) : running === 0 && waiting === 0 && replies === 0 ? (
              <span className="rounded-full bg-surface-tertiary px-3 py-1.5">Nothing visible needs your attention</span>
            ) : (
              <>
                {running > 0 && <span className="rounded-full bg-accent-light px-3 py-1.5">{running} active {running === 1 ? "thread" : "threads"}</span>}
                {waiting > 0 && <span className="rounded-full bg-warning-light px-3 py-1.5 text-warning-strong">{waiting} waiting for you</span>}
                {replies > 0 && <span className="rounded-full bg-surface-tertiary px-3 py-1.5">{replies} new {replies === 1 ? "reply" : "replies"}</span>}
              </>
            )}
          </div>
        </section>

        <div className="mt-8 grid gap-8 lg:grid-cols-[minmax(0,1.3fr)_minmax(18rem,0.7fr)]">
          <section>
            <div className="mb-3 px-1">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">Conversations</p>
              <h2 className="mt-1 text-xl font-semibold text-ink-900">Recent chats</h2>
            </div>
            <div className="overflow-hidden rounded-[1.4rem] border border-border bg-surface-secondary shadow-soft">
              {recent.length === 0 ? (
                <p className="px-5 py-8 text-sm text-muted">No conversations yet. Start wherever you like.</p>
              ) : recent.map((conversation, index) => {
                const state = chats[conversation.id];
                const preview = previewOf.get(conversation.id);
                const isRunning = state?.running || remotelyActive.has(conversation.id);
                const previewAt = preview?.date ? Date.parse(preview.date) : Number.NaN;
                const recency = Number.isFinite(previewAt) ? previewAt : conversation.updatedAt;
                const attention = state?.approvals.length ? "Waiting for you" : isRunning ? "Active now" : unread[conversation.id] === "waiting" ? "Waiting for you" : unread[conversation.id] === "replied" ? "New reply" : relativeTime(recency, now);
                const fallback = conversation.channel ? `${conversation.channel} conversation` : conversation.main ? "Main chat" : "Conversation";
                return (
                  <button
                    key={conversation.id}
                    type="button"
                    onClick={() => openChat(conversation.id)}
                    className={`flex w-full items-center gap-4 px-5 py-4 text-left transition-colors hover:bg-surface-tertiary ${index ? "border-t border-border" : ""}`}
                  >
                    <span aria-hidden="true" className={`h-2.5 w-2.5 shrink-0 rounded-full ${isRunning ? "bg-accent" : attention === "Waiting for you" ? "bg-warning" : unread[conversation.id] ? "bg-accent" : "bg-border"}`} />
                    <span className="min-w-0 flex-1">
                      <strong className="block truncate text-sm font-medium text-ink-900">{conversation.title || "New conversation"}</strong>
                      <span className="mt-0.5 block truncate text-xs text-muted">
                        {preview ? presencePreviewLine(preview, agentName, conversation.channel) : previews === null ? "Reading the latest message…" : fallback}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs text-muted">{attention}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <section>
            <div className="mb-3 px-1">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">Beyond conversation</p>
              <h2 className="mt-1 text-xl font-semibold text-ink-900">What exists beyond chat</h2>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1">
              <Territory icon={<MemoryIcon className="h-7 w-7" />} eyebrow="Inner world" title="Memory" detail={memoryDetail} onOpen={openMemory} />
              <Territory icon={<SendIcon className="h-7 w-7" />} eyebrow="Reach" title="Channels" detail={reachDetail} onOpen={openChannels} />
              <div className="grid gap-3">
                <Territory icon={<ClockIcon className="h-6 w-6" />} eyebrow="Rhythm" title="Schedules" detail={scheduleDetail} onOpen={openSchedules} />
                <Territory icon={<CalendarIcon className="h-6 w-6" />} eyebrow="Shared time" title="Calendar" detail={calendarDetail} onOpen={openCalendar} />
              </div>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
