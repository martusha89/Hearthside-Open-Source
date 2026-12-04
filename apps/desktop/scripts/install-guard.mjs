// Exact-contract Letta 0.34.36 addition applied to the validated runtime copy.
//
// Field report, 3 Dec: a companion working without approvals edited the runtime
// inside Hearthside's own install folder to add a feature it wanted. Hearthside
// checks those files before it starts the runtime, so from that minute it
// refused to connect at all until the app was reinstalled.
//
// The runtime now refuses a tool call that would change Hearthside's program
// files, in every permission mode, in the same place and the same shape as its
// own cross-agent guard: before any allow rule or mode is consulted.
//
//  - File tools: any tool that is not a reader is refused when its target is
//    inside the install folder. Reading stays allowed.
//  - Shell: a command is refused when it names the install folder or is run
//    from inside it. A shell command cannot be told apart as "only reading", so
//    the answer says to use the file-reading tool instead.
//  - This is a guard against the ordinary case, not confinement. A command that
//    reaches the folder without naming it is not caught here; the integrity
//    check at startup remains the thing that keeps an altered runtime from running.
//  - Outside an installed app (development, tests) there is no install folder
//    and the guard does nothing.
const seam = `  const guardResult = evaluateCrossAgentGuard(permissionToolName, toolArgs, workingDirectory, { currentAgentId: agentId });\n`;
const owner = `function checkPermissionForEngine(engine4, toolName2, toolArgs, permissions, workingDirectory, modeState, agentId, modTools = getAvailableModToolsRegistry()) {\n`;

const guard = `var hhInstallRootCache;
function hhInstallRoot() {
  if (hhInstallRootCache !== undefined) return hhInstallRootCache;
  hhInstallRootCache = null;
  try {
    for (const candidate of [process.argv[1], process.execPath]) {
      if (typeof candidate !== "string") continue;
      const path16 = candidate.replace(/\\\\/g, "/");
      const at = path16.toLowerCase().indexOf("/resources/app.asar.unpacked/");
      if (at > 0) { hhInstallRootCache = path16.slice(0, at); break; }
    }
  } catch {}
  return hhInstallRootCache;
}
function hhEvaluateInstallGuard(toolName2, toolArgs, workingDirectory, root2 = hhInstallRoot()) {
  try {
    if (!root2) return null;
    const insensitive = process.platform === "win32" || process.platform === "darwin";
    const fold = (value) => {
      const text = String(value).replace(/\\\\+/g, "/").replace(/\\/+/g, "/");
      return insensitive ? text.toLowerCase() : text;
    };
    const base = fold(root2).replace(/\\/$/, "");
    if (base.length < 4) return null;
    const inside = (path16) => {
      const folded = fold(path16).replace(/\\/$/, "");
      return folded === base || folded.startsWith(base + "/");
    };
    const denied = {
      matchedRule: "Hearthside install guard",
      reason: "Permission denied: Hearthside's own program files are protected, in every permission mode. Changing them stops Hearthside from starting until it is reinstalled. Nothing was changed. You can still read these files with the file-reading tool. If Hearthside is missing something, tell the person so they can ask for it."
    };
    const canonical = canonicalToolName(toolName2);
    if (canonical === "Bash") {
      const text = fold(JSON.stringify(toolArgs ?? {}));
      const names = [base];
      const drive = /^([a-z]):\\/(.*)$/i.exec(base);
      if (drive) names.push("/" + drive[1].toLowerCase() + "/" + drive[2], "/mnt/" + drive[1].toLowerCase() + "/" + drive[2]);
      if (names.some((name) => text.includes(name))) return denied;
      if (process.platform === "win32" && base.endsWith("/programs/hearthside") && /localappdata[%})]?\\/programs\\/hearthside(?![\\w.-])/.test(text)) return denied;
      if (typeof workingDirectory === "string" && workingDirectory && inside(workingDirectory)) return denied;
      return null;
    }
    if (["Read", "Glob", "Grep", "ListDir", "Task"].includes(canonical)) return null;
    const targets = [];
    if (toolName2 === "ApplyPatch" && typeof toolArgs?.input === "string") targets.push(...extractApplyPatchPaths(toolArgs.input));
    const filePath = toolArgs && typeof toolArgs === "object" ? extractFilePath(toolArgs) : null;
    if (filePath) targets.push(filePath);
    for (const target2 of targets) {
      const absolute = isAbsolute16(target2) ? target2 : resolve19(workingDirectory || process.cwd(), target2);
      if (inside(absolute)) return denied;
      let real = null;
      try { real = canonicalizeRoot(absolute); } catch {}
      if (real && inside(real)) return denied;
    }
    return null;
  } catch {
    return null;
  }
}
`;

const check = `  const hhInstallGuard = hhEvaluateInstallGuard(permissionToolName, toolArgs, workingDirectory);
  if (hhInstallGuard) {
    traceEvent(trace, "hearthside-install-guard", hhInstallGuard.reason);
    return {
      result: {
        decision: "deny",
        matchedRule: hhInstallGuard.matchedRule,
        reason: hhInstallGuard.reason
      },
      trace
    };
  }
`;

export function transformInstallGuard(source) {
  if (source.includes('hhEvaluateInstallGuard')) throw new Error('Install guard contract mismatch: already applied');
  for (const [name, text] of [['permission engine', owner], ['cross-agent guard seam', seam]]) {
    const count = source.split(text).length - 1;
    if (count !== 1) throw new Error(`Install guard contract mismatch: expected 1 ${name}, found ${count}`);
  }
  for (const helper of ['function canonicalToolName(', 'function extractFilePath(', 'function extractApplyPatchPaths(', 'function canonicalizeRoot(', 'isAbsolute as isAbsolute16, resolve as resolve19', 'function traceEvent(']) {
    if (!source.includes(helper)) throw new Error(`Install guard contract mismatch: missing ${helper}`);
  }
  // The seam must sit inside the engine, after the trace it reports to exists.
  const engineAt = source.indexOf(owner), seamAt = source.indexOf(seam);
  if (seamAt < engineAt || seamAt - engineAt > 4000) throw new Error('Install guard contract mismatch: seam is not inside the permission engine');
  return source.replace(seam, () => check + seam).replace(owner, () => guard + owner);
}
