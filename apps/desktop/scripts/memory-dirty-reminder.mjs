// Exact-contract Letta 0.34.36 transform, applied only to the hash-validated copy.
// Status is advisory: no checkout initialization, staging, commits, or sync here.
async function hhBuildMemoryDirtyReminder(context3) {
  try {
    const agentId = context3.agent?.id;
    if (typeof agentId !== "string" || !agentId.trim()) return null;
    const { getMemoryGitStatus: status } = await Promise.resolve().then(() => (init_memory_git(), exports_memory_git));
    if ((await status(agentId))?.dirty !== true) return null;
    return `${SYSTEM_REMINDER_OPEN}
Your scoped MemFS checkout has uncommitted changes. Finish your own intended memory persistence: inspect Git status and diffs in this checkout, stage only paths you intentionally changed, and commit locally with the repository's hooks and validation enabled. Preserve unrelated or ambiguously owned changes, including staged changes; do not sweep them into your commit, discard them, or bypass hooks. If ownership or validation is unresolved, leave those changes intact and report the blocker. Never push manually; the harness handles sync of committed changes. Never claim memory is saved before your intended changes have been committed successfully.
${SYSTEM_REMINDER_CLOSE}`;
  } catch {
    // Missing/unavailable checkouts and status failures must not block a turn
    // or fabricate a dirty/saved state. Do not expose paths or Git errors.
    return null;
  }
}

export function transformMemoryDirtyReminder(source) {
  let text = source;
  const replace = (from, to, expected = 1) => {
    const count = text.split(from).length - 1;
    if (count !== expected) throw new Error(`Memory dirty reminder contract mismatch: expected ${expected} seam(s), found ${count}`);
    text = text.split(from).join(to);
  };
  replace('  SHARED_REMINDER_CATALOG = [\n', `  SHARED_REMINDER_CATALOG = [
    {
      id: "memory-dirty",
      description: "Uncommitted scoped MemFS persistence reminder on every turn",
      modes: ["interactive", "headless-one-shot", "headless-bidirectional", "listen", "subagent"]
    },
`);
  replace('async function buildSharedReminderParts(context3) {',
    hhBuildMemoryDirtyReminder.toString().replace(/\r\n/g, '\n') + '\nasync function buildSharedReminderParts(context3) {');
  replace('  sharedReminderProviders = {\n', '  sharedReminderProviders = {\n    "memory-dirty": hhBuildMemoryDirtyReminder,\n');
  // Both Bash and exec_command carry this developer-level policy. Qualify both
  // conflicting statements, retaining the user-request gate for project repos.
  replace('Only create commits when requested by the user. If unclear, ask first. When the user asks you to create a new git commit, follow these steps carefully:',
    'In code/project repositories, only create commits when requested by the user. If unclear, ask first. Narrow MemFS exception: for your own intended edits in the agent-owned $MEMORY_DIR checkout, follow memory/system instructions to commit locally without a separate human request. Inspect status and diffs, stage only paths you intentionally changed, preserve unrelated or ambiguously owned changes (including staged changes), and keep repository hooks and validation enabled. Never push MemFS manually; the harness handles sync. Never claim memory is saved before a successful commit. For permitted commits, follow these steps carefully:', 2);
  replace('- NEVER commit changes unless the user explicitly asks you to. It is VERY IMPORTANT to only commit when explicitly asked, otherwise the user will feel that you are being too proactive.',
    '- NEVER commit code/project changes unless the user explicitly asks you to. The sole exception is your own intended edits inside the agent-owned $MEMORY_DIR checkout: commit these locally as required by memory/system instructions without a separate human request, with hooks and validation enabled and unrelated or ambiguously owned changes preserved. This exception does not authorize commits in code/project repositories or manual MemFS pushes.', 2);
  return text;
}
