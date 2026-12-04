// Derived from OSS-UI (https://github.com/letta-ai/letta-oss-ui, Apache-2.0, commit c01d155), modified by Hearthside.
import type { MemoryCommit, MemoryFile, MemoryOverview, MemoryLocalStatus, MemoryStatusCheck, MemoryReviewInventory, MemoryReviewProposal, MemoryReviewOutcome } from "@hearthside/ipc-contract";
import { request, requestChunks, requestChunksOn, controlGeneration, withControlClient, requestAllowingFailureOn } from "./control.js";

// Coalesce inspection for one runtime/account/agent. No stale result is allowed
// to cross a control target change, including a change during socket opening.
/** The local overview is read and verified once per request; generous for a slow disk. */
const LOCAL_OVERVIEW_TIMEOUT_MS = 60_000;
const localChecks = new Map<string, Promise<MemoryStatusCheck>>();
export function checkMemoryStatus(agentId: string): Promise<MemoryStatusCheck> {
  const generation = controlGeneration();
  const key = `${generation}:${agentId}`;
  const existing = localChecks.get(key);
  if (existing) return existing;
  const pending = withControlClient(async lease => {
    if (lease.generation !== generation || controlGeneration() !== generation) throw new Error("Memory connection changed. Check again.");
    const inspect = async (): Promise<MemoryLocalStatus> => {
      const reply = await requestAllowingFailureOn<{
        type: string; success?: boolean; done?: boolean; local_inspection?: boolean; local_status?: string;
      }>(lease, "hearthside_memory_status", { agent_id: agentId }, 15_000);
      if (controlGeneration() !== generation) throw new Error("Memory connection changed. Check again.");
      if (!reply.success || !reply.done || reply.local_inspection !== true ||
          !["clean", "dirty", "conflict", "busy", "review_blocked"].includes(reply.local_status ?? "")) {
        throw new Error("Safe local memory status is unavailable. Try checking again.");
      }
      return reply.local_status as MemoryLocalStatus;
    };
    let status = await inspect();
    if (status === "busy" || status === "review_blocked") {
      // An interrupted reviewed save or an abandoned lock is not permanent: the
      // runtime re-derives the outcome from the repository (Git metadata only,
      // never a working file) and the status is read again. A live writer, or
      // anything it cannot prove, stays blocked exactly as before.
      await requestAllowingFailureOn<{ type: string; success?: boolean }>(lease, "hearthside_memory_review_recover", { agent_id: agentId }, 60_000).catch(() => undefined);
      if (controlGeneration() !== generation) throw new Error("Memory connection changed. Check again.");
      status = await inspect();
    }
    if (status !== "clean") return { status };
    // Keep the original socket/account through the clean hint -> local read
    // transition. Renderer settings events may arrive later than target changes.
    const chunks = await requestChunksOn<ListMemoryReply>(lease, "hearthside_memory_local_overview", { agent_id: agentId, include_references: true }, LOCAL_OVERVIEW_TIMEOUT_MS);
    if (!chunks.length || chunks.some(chunk => chunk.local_overview !== true)) throw new Error("Verified local overview unavailable");
    if (controlGeneration() !== generation) throw new Error("Memory connection changed. Check again.");
    return { status, overview: memoryOverview(chunks) };
  }).catch(() => { throw new Error("Safe local memory status is unavailable. Try checking again."); })
    .finally(() => { if (localChecks.get(key) === pending) localChecks.delete(key); });
  localChecks.set(key, pending);
  return pending;
}

/** The runtime answered, or nothing was sent: the save definitely did not happen. */
class MemoryReviewRefusal extends Error {}
const refusalReason = (error: Error) => error.message.replace("[Memory review] ", "");

const reviewTickets = new Map<string, { agentId: string; generation: number; expires: number; submitted?: boolean; pending?: Promise<MemoryReviewOutcome> }>();
function keepReviewToken(token: string, agentId: string, generation: number): void {
  for (const [key, value] of reviewTickets) if (value.expires < Date.now() && !value.pending) reviewTickets.delete(key);
  if (reviewTickets.size >= 64) throw new Error("Too many outstanding reviews. Let previous reviews expire before starting another.");
  reviewTickets.set(token, { agentId, generation, expires: Date.now() + 5 * 60_000 });
}
async function reviewRequest<T>(agentId: string, action: string, token?: string, paths?: string[]): Promise<T> {
  const generation = controlGeneration();
  const ticket = token ? reviewTickets.get(token) : undefined;
  if (token && action !== "outcome" && (!ticket || ticket.agentId !== agentId || ticket.generation !== generation || ticket.expires < Date.now())) throw new MemoryReviewRefusal("The memory account or review changed. Start a new review; do not repeat an uncertain save.");
  return withControlClient(async lease => {
    if (lease.generation !== generation || controlGeneration() !== generation) throw new MemoryReviewRefusal("The memory connection changed. Nothing further was sent.");
    const reply = await requestAllowingFailureOn<{ type: string; success?: boolean; review_protocol?: number; error?: string; result?: T }>(lease,
      `hearthside_memory_review_${action}`, { agent_id: agentId, ...(token ? { token } : {}), ...(paths ? { paths } : {}) }, 120_000);
    if (controlGeneration() !== generation) throw new Error("The memory account changed. Recheck the save outcome before doing anything else.");
    if (reply.review_protocol !== 1) throw new MemoryReviewRefusal("This runtime does not support safe human-reviewed saves.");
    // An explicit refusal is an answer: the runtime only refuses before it starts
    // a save. Once started, it always replies with the outcome it derived.
    if (reply.success === false) throw new MemoryReviewRefusal(`[Memory review] ${reply.error ?? "The reviewed memory operation could not be verified."}`);
    if (!reply.result) throw new Error("[Memory review] The reviewed memory operation could not be verified.");
    if (action === "apply") {
      const result = reply.result as unknown as MemoryReviewOutcome;
      if (result.state === "local_saved" && result.clean) {
        try {
          const chunks = await requestChunksOn<ListMemoryReply>(lease, "hearthside_memory_local_overview", { agent_id: agentId, include_references: true }, LOCAL_OVERVIEW_TIMEOUT_MS);
          if (!chunks.length || chunks.some(chunk => chunk.local_overview !== true)) throw new Error("Verified local overview unavailable");
          if (controlGeneration() !== generation) throw new Error("Memory connection changed");
          result.overview = memoryOverview(chunks);
        } catch { result.message += " Fresh overview could not be verified; memory remains read-only. Recheck the outcome."; }
      }
    }
    return reply.result;
  });
}
export async function inspectMemoryChanges(agentId: string): Promise<MemoryReviewInventory> {
  const generation = controlGeneration();
  const result = await reviewRequest<MemoryReviewInventory>(agentId, "inventory");
  if (controlGeneration() !== generation) throw new Error("The memory account changed. Start again.");
  keepReviewToken(result.token, agentId, generation); return result;
}
export async function previewMemorySave(agentId: string, token: string, paths: string[]): Promise<MemoryReviewProposal> {
  const generation = controlGeneration();
  const result = await reviewRequest<MemoryReviewProposal>(agentId, "propose", token, paths);
  if (controlGeneration() !== generation) throw new Error("The memory account changed. Start again.");
  keepReviewToken(result.token, agentId, generation); return result;
}
export function applyMemorySave(agentId: string, token: string): Promise<MemoryReviewOutcome> {
  const ticket = reviewTickets.get(token);
  if (!ticket || ticket.agentId !== agentId || ticket.generation !== controlGeneration() || ticket.expires < Date.now()) return Promise.reject(new Error("[Memory review] The memory account or review changed. No new apply was sent. Check the earlier save outcome and Git history before taking further action."));
  if (ticket.pending) return ticket.pending;
  if (ticket.submitted) return memorySaveOutcome(agentId, token);
  ticket.submitted = true;
  // "Uncertain" is only for a save that may have happened: sent, with no answer.
  // A refusal (companion working, expired review, nothing sent) is not saved.
  ticket.pending = reviewRequest<MemoryReviewOutcome>(agentId, "apply", token).catch((error: unknown) => error instanceof MemoryReviewRefusal
    ? { token, state: "not_saved" as const, sync: "not_attempted" as const, message: refusalReason(error) }
    : { token, state: "uncertain" as const, sync: "not_attempted" as const,
      message: "The save outcome could not be received. Do not apply again. Check the retained outcome and Git history." }).finally(() => { ticket.pending = undefined; });
  return ticket.pending;
}
export function memorySaveOutcome(agentId: string, token: string): Promise<MemoryReviewOutcome> {
  return reviewRequest<MemoryReviewOutcome>(agentId, "outcome", token);
}

// Wire shapes from the app server protocol (protocol_v2 in @letta-ai/letta-code),
// declared here because the package's type export for them does not resolve
// under Node module resolution.
type ListMemoryReply = {
  type: string;
  done: boolean;
  memfs_enabled?: boolean;
  sync_paused?: true;
  local_overview?: true;
  entries: Array<{
    relative_path: string;
    is_system: boolean;
    description: string | null;
    content: string;
    size: number;
    kind?: "markdown" | "image";
    references?: string[];
  }>;
};

type MemoryHistoryReply = {
  type: string;
  commits: Array<{ sha: string; message: string; timestamp: string; author_name: string | null }>;
};

type MemoryFileAtRefReply = { type: string; content: string | null };

type MemoryFileReply = { type: string; content: string | null };

/**
 * An agent's memory: a git-backed folder of files (MemFS) that the agent reads
 * and maintains. Every write here is a commit, so history is always available.
 */

export async function listMemory(agentId: string): Promise<MemoryOverview> {
  const chunks = await requestChunks<ListMemoryReply>("list_memory", {
    agent_id: agentId,
    // Hearthside: the runtime resolves [[path]] links for the memory web.
    include_references: true,
  });
  return memoryOverview(chunks);
}

function memoryOverview(chunks: ListMemoryReply[]): MemoryOverview {
  const entries = chunks.flatMap((chunk) => chunk.entries).map((entry) => ({
    ...entry,
    relative_path: entry.relative_path.replace(/\\/g, "/"),
    references: entry.references?.map((path) => path.replace(/\\/g, "/")),
  }));
  // Letta Code 0.34.8 (native probe) and 0.34.16 (published source, line
  // 266186) hardcode list_memory's is_system to system/, even for v2 MemFS.
  // Mirror their actual compilation predicate instead: a root MEMORY.md
  // selects v2 root Markdown; without that marker, v1 compiles system/**/*.md.
  // Collect every chunk first: the format marker may arrive in the last one.
  const v2 = entries.some((entry) => entry.relative_path === "MEMORY.md");
  const files: MemoryFile[] = entries
    .map((entry) => ({
      path: entry.relative_path,
      system: entry.kind !== "image" && entry.relative_path.endsWith(".md") && (
        v2 ? !entry.relative_path.includes("/") : entry.relative_path.startsWith("system/")
      ),
      description: entry.description,
      // The body without its header. Image bytes are not sent to the UI.
      content: entry.kind === "image" ? "" : entry.content,
      size: entry.size,
      kind: entry.kind ?? "markdown",
      references: entry.references ?? [],
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    enabled: chunks[0]?.memfs_enabled !== false,
    files,
    ...(chunks.some(chunk => chunk.local_overview === true) ? { localSnapshot: true as const } : {}),
    ...(chunks.some((chunk) => chunk.sync_paused === true) ? { syncPaused: true as const } : {}),
  };
}

/**
 * The runtime checks every commit against its memory rules (a header on each
 * file, a MEMORY.md index in each folder, size limits, read-only files). Its
 * error is the raw git output; keep only the part that says what to fix.
 */
function describeMemoryError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const start = message.indexOf("Memory validation");
  if (start < 0) return new Error(message);

  const detail = message.slice(start);
  const problems = (
    detail.split("Fix these problems:")[1] ?? detail.replace(/^Memory validation failed:/, "")
  )
    .trim()
    // The problem list ends at the first blank line; advice for the agent follows.
    .split(/\n\s*\n/)[0]
    ?.trim();
  return new Error(`Letta's memory rules blocked this change. ${problems}`);
}

async function readCurrent(agentId: string, path: string): Promise<string | null> {
  try {
    const reply = await request<MemoryFileReply>("read_memory_file", { agent_id: agentId, path });
    if (reply.content !== null && typeof reply.content !== "string") throw new Error("The runtime did not return the memory file's original content.");
    return reply.content;
  } catch (error) {
    // Only an explicit missing-file response establishes absence. A failed read
    // is not permission to delete the file if a later write is rejected.
    const message = error instanceof Error ? error.message : String(error);
    if (/^ENOENT: no such file or directory, open\b/.test(message) || /^File not found(?::|$)/i.test(message)) return null;
    throw error;
  }
}

/**
 * The whole file, including its header. `listMemory` returns only the body, so
 * this is what an editor must load and save.
 */
export async function readMemoryFile(agentId: string, path: string): Promise<string> {
  const reply = await request<MemoryFileReply>("read_memory_file", { agent_id: agentId, path });
  return reply.content ?? "";
}

/** Committing to a large memory repo can be slow, especially on Windows. */
const MEMORY_COMMIT_TIMEOUT_MS = 120_000;

export async function writeMemoryFile(agentId: string, rawPath: string, content: string, expected?: string | null): Promise<void> {
  const path = rawPath.trim();
  const previous = await readCurrent(agentId, path);
  // An editor saves the whole file. If the companion (or a dream) has written
  // to it since the editor opened, saving would put the older text back over
  // theirs with nothing said; the lines could only be found again in History.
  if (expected === null && previous !== null) throw new Error(`${path} already exists. Choose another name.`);
  if (typeof expected === "string" && previous === null) throw new Error("This memory file no longer exists. Your edit has not been saved.");
  if (typeof expected === "string" && previous !== expected) {
    throw new Error("This memory file changed while you were editing it (your companion or a dream updated it), so your edit has not been saved. Copy your changes, reopen the file to see the new version, and add them again.");
  }
  try {
    const started = Date.now();
    await request(
      "write_memory_file",
      { agent_id: agentId, path, content, commit_message: `Edit ${path} in Hearthside` },
      MEMORY_COMMIT_TIMEOUT_MS,
    );
    console.log(`[hearthside] wrote ${path} in ${Date.now() - started} ms`);
  } catch (error) {
    // A timeout/disconnect leaves the write's outcome unknown; compensating may
    // overwrite a successful commit or another writer. Only undo a confirmed
    // validation rejection, which explicitly leaves an uncommitted edit.
    if (!/Memory validation (?:failed|blocked)/.test(String(error))) throw describeMemoryError(error);
    // A rejected commit leaves the change in the working tree, where it would
    // ride along with the agent's next commit. Put the file back as it was.
    await (
      previous === null
        ? request("delete_memory_file", { agent_id: agentId, path })
        : request("write_memory_file", { agent_id: agentId, path, content: previous })
    ).catch(() => undefined);
    throw describeMemoryError(error);
  }
}

export async function deleteMemoryFile(agentId: string, path: string): Promise<void> {
  const previous = await readCurrent(agentId, path);
  try {
    await request("delete_memory_file", {
      agent_id: agentId,
      path,
      commit_message: `Delete ${path} in Hearthside`,
    });
  } catch (error) {
    // A file that was never committed is removed from disk, but then there is
    // nothing for git to record. The delete itself succeeded.
    if (/did not match any files/.test(String(error))) return;
    if (previous !== null && /Memory validation (?:failed|blocked)/.test(String(error))) {
      await request("write_memory_file", { agent_id: agentId, path, content: previous }).catch(
        () => undefined,
      );
    }
    throw describeMemoryError(error);
  }
}

export async function listMemoryHistory(agentId: string, path: string): Promise<MemoryCommit[]> {
  const reply = await request<MemoryHistoryReply>("memory_history", {
    agent_id: agentId,
    file_path: path,
    limit: 50,
  });
  return reply.commits.map((commit) => ({
    sha: commit.sha,
    message: commit.message,
    timestamp: Date.parse(commit.timestamp) || 0,
    author: commit.author_name,
  }));
}

export async function readMemoryFileAt(agentId: string, path: string, sha: string): Promise<string> {
  const reply = await request<MemoryFileAtRefReply>("memory_file_at_ref", {
    agent_id: agentId,
    file_path: path,
    ref: sha,
  });
  return reply.content ?? "";
}

/** Hearthside: recent commits across every memory file, newest first. */
export async function listMemoryActivity(agentId: string, limit: number): Promise<MemoryCommit[]> {
  const reply = await request<MemoryHistoryReply>("memory_history", { agent_id: agentId, limit });
  return reply.commits.map((commit) => ({
    sha: commit.sha,
    message: commit.message,
    timestamp: Date.parse(commit.timestamp) || 0,
    author: commit.author_name,
  }));
}

/** Hearthside: the unified diff of one memory commit. */
export async function readMemoryCommitDiff(agentId: string, sha: string): Promise<string> {
  const { readOwnedMemoryCommitDiff } = await import("./memory-commit-diff");
  return readOwnedMemoryCommitDiff(agentId, sha);
}
