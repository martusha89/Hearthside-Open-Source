// This runs inside the pinned runtime, using its scoped root and authenticated
// backend. Never derive a checkout from a Git error or the desktop's home.
async function hhMemoryOverviewSyncPaused(agentId, memoryRoot, inspection, validateClean = false) {
  const unavailable = () => new Error("The local memory copy is unavailable for a safe read-only overview.");
  if (!/^agent-[a-z0-9-]+$/i.test(agentId)) throw unavailable();
  const fs = await import('node:fs');
  const path = await import('node:path');
  if (!fs.existsSync(memoryRoot)) {
    if (inspection) throw unavailable();
    return false;
  }
  // Refuse redirected roots and linked Git directories rather than accepting
  // data belonging to another checkout. An existing non-repo must not be
  // migrated here: upstream initialization can overwrite its loose files.
  const samePath = (a, b) => process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);
  if (!samePath(fs.realpathSync(memoryRoot), path.resolve(memoryRoot))) throw unavailable();
  const gitDir = path.join(memoryRoot, '.git');
  if (!fs.existsSync(gitDir)) throw unavailable();
  if (!fs.lstatSync(gitDir).isDirectory() || fs.lstatSync(gitDir).isSymbolicLink()) throw unavailable();
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const exec = promisify(execFile);
  const filterOverrides = [];
  const git = async (...args) => (await exec('git', [
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...filterOverrides, ...args,
  ], {
    cwd: memoryRoot, windowsHide: true, timeout: 10000, maxBuffer: 10 * 1024 * 1024,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
    },
  }).catch(() => { throw unavailable(); })).stdout.trim();
  // The runtime's own Git honours system/global line-ending settings (Git for
  // Windows defaults to core.autocrlf=true). Compare with the same settings, or
  // a clean CRLF checkout is reported as modified. Nothing is refreshed/written.
  try { filterOverrides.push(...await hhEffectiveLineEndingArgs(memoryRoot)); } catch { throw unavailable(); }
  // Do not swallow an authentication, ownership, or backend error as a sync
  // problem. This uses the same account-scoped backend as the runtime reader.
  const { getBackend: hhGetBackend } = await Promise.resolve().then(() => (init_backend2(), exports_backend));
  const agent = await hhGetBackend().retrieveAgent(agentId);
  if (agent.id !== agentId || await git('config', '--local', '--get', 'letta.agentId') !== agentId) throw unavailable();
  if (!samePath(await git('rev-parse', '--show-toplevel'), fs.realpathSync(memoryRoot))) throw unavailable();
  // Even `status` may run clean/process filters from .gitattributes. Enumerate
  // config without running repository programs and disable every configured
  // driver before status examines working-tree content. Include files matter.
  const config = await git('config', '--null', '--name-only', '--list', '--includes');
  for (const key of config.split('\0')) {
    const match = /^filter\.([\s\S]*)\.(?:clean|process|required)$/i.exec(key);
    if (!match) continue;
    for (const [field, value] of [['clean', ''], ['process', ''], ['required', 'false']]) {
      filterOverrides.push('-c', `filter.${match[1]}.${field}=${value}`);
    }
  }
  if (inspection && /(^|\n)160000 /.test(await git('ls-files', '--stage'))) throw unavailable();
  const status = await git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=all');
  // Untracked stray files never blocked upstream's pull or editing, and are not
  // a reason to pause the view. They stay listed for an explicit review.
  const tracked = status.split('\n').filter(line => line && !line.startsWith('??')).join('\n');
  const reviewBlocked = await hhReviewedSaveState(memoryRoot, agentId, false) === 'unresolved';
  // A cooperative operation lease whose owner process has died is reaped by the
  // next claimant. It is not an active writer. Never reap it from this read.
  const operationLive = async () => {
    const file = path.join(gitDir, 'letta-memory-operation.lock');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return false;
    try {
      const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Number.isInteger(owner.pid) || owner.pid <= 0) return true;
      if (typeof isSameProcessRunning === 'function') return await isSameProcessRunning({ pid: owner.pid, ...typeof owner.started === 'string' && { started: owner.started } });
      try { process.kill(owner.pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
    } catch { return true; }
  };
  const busy = ['index.lock', 'HEAD.lock'].some(name => fs.lstatSync(path.join(gitDir, name), { throwIfNoEntry: false })) || await operationLive();
  if (inspection) {
    // No lock acquisition, initialization, pull, config writes or model turn.
    // A live/stale writer marker is conservatively blocked; never reap it here.
    const conflict = /^(?:DD|AU|UD|UA|DU|AA|UU) /m.test(status) ||
      ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START'].some(name => fs.existsSync(path.join(gitDir, name)));
    inspection.status = reviewBlocked ? 'review_blocked' : busy ? 'busy' : conflict ? 'conflict' : tracked ? 'dirty' : 'clean';
    if (!validateClean) return inspection.status !== 'clean';
    const crypto = await import('node:crypto');
    inspection.fingerprint = JSON.stringify([inspection.status, status, await git('rev-parse', 'HEAD'), crypto.createHash('sha256').update(fs.readFileSync(path.join(gitDir, 'index'))).digest('hex')]);
  }
  if (!tracked && !inspection && !reviewBlocked && !busy && !validateClean) return false;
  // The upstream scanner follows links and hides unreadable directories. Prove
  // its visible tree is readable and contained before letting it enumerate.
  const validate = (directory) => {
    if (directory !== memoryRoot && fs.existsSync(path.join(directory, '.git'))) throw unavailable();
    for (const name of fs.readdirSync(directory)) {
      if (name.startsWith('.')) continue;
      const target = path.join(directory, name);
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) throw unavailable();
      if (stat.isDirectory()) validate(target);
      else if (!stat.isFile() || stat.nlink !== 1) throw unavailable();
    }
  };
  validate(memoryRoot);
  return inspection ? inspection.status !== 'clean' : true;
}

export function hhValidateMemoryReceipt(receipt, token, agentId) {
  const hex = (value, length) => typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value);
  const sha = value => hex(value, 40) || hex(value, 64);
  if (!receipt || receipt.token !== token || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(token) || receipt.agentId !== agentId ||
      !['publishing', 'uncertain', 'local_saved', 'not_saved'].includes(receipt.state) || receipt.branch !== 'refs/heads/main' || !sha(receipt.before) || !sha(receipt.commitSha) ||
      !hex(receipt.indexBefore, 64) || !hex(receipt.indexAfter, 64) || (receipt.sync !== undefined && (receipt.state !== 'local_saved' || !['pending', 'local_only'].includes(receipt.sync))) ||
      (receipt.repair !== undefined && (receipt.state !== 'local_saved' || receipt.repair !== 'index')) ||
      Object.keys(receipt).some(key => !['token', 'agentId', 'state', 'before', 'commitSha', 'branch', 'indexBefore', 'indexAfter', 'sync', 'repair'].includes(key))) throw new Error('Malformed reviewed-save receipt.');
}

// The line-ending settings a normal-config Git applies to this checkout, as -c
// overrides for the sanitized commands. Reading configuration runs no program.
export async function hhEffectiveLineEndingArgs(cwd) {
  const { execFile } = await import('node:child_process');
  const read = key => new Promise((resolve, reject) => execFile('git', ['config', '--get', key],
    { cwd, windowsHide: true, timeout: 10000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } },
    (error, stdout) => error ? error.code === 1 ? resolve('') : reject(new Error('Git line-ending settings are unavailable.')) : resolve(String(stdout).trim().toLowerCase())));
  const crlf = await read('core.autocrlf'), eol = await read('core.eol');
  const autocrlf = ['true', 'yes', 'on', '1'].includes(crlf) ? 'true' : crlf === 'input' ? 'input' : ['', 'false', 'no', 'off', '0'].includes(crlf) ? 'false' : null;
  if (autocrlf === null || (eol && !['lf', 'crlf', 'native'].includes(eol))) throw new Error('Git line-ending settings are unsupported.');
  return ['-c', `core.autocrlf=${autocrlf}`, ...eol ? ['-c', `core.eol=${eol}`] : []];
}

// "none": nothing retained needs the local-only path. "unresolved": a save's
// outcome or index repair is outstanding. "unsynced": a reviewed commit is in
// local history but not yet in the remote-tracking branch, where a pull could
// rebase or reset it. Read-only: never writes, reaps or repairs.
export async function hhReviewedSaveState(memoryRoot, agentId, includeUnsynced = true) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const receiptDir = path.join(memoryRoot, '.git', 'hearthside-reviewed-save');
  if (!fs.lstatSync(receiptDir, { throwIfNoEntry: false })) return 'none';
  const pending = [];
  try {
    const dir = fs.lstatSync(receiptDir);
    if (!dir.isDirectory() || dir.isSymbolicLink()) return 'unresolved';
    const names = fs.readdirSync(receiptDir);
    // Older writers could leave 129 receipts. The next safe save retires the oldest resolved entries.
    if (names.length > 129) return 'unresolved';
    for (const name of names) {
      const file = path.join(receiptDir, name), stat = fs.lstatSync(file);
      if (!/^[a-f0-9-]+\.json$/.test(name) || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096) return 'unresolved';
      const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
      hhValidateMemoryReceipt(receipt, name.slice(0, -5), agentId);
      if (!['local_saved', 'not_saved'].includes(receipt.state) || receipt.repair) return 'unresolved';
      if (receipt.state === 'local_saved' && receipt.sync === 'pending') pending.push(receipt.commitSha);
    }
  } catch { return 'unresolved'; }
  if (!includeUnsynced || !pending.length) return 'none';
  const { execFile } = await import('node:child_process');
  const list = range => new Promise(resolve => execFile('git', ['-c', 'core.fsmonitor=false', 'rev-list', '--max-count=4096', range, '--'], {
    cwd: memoryRoot, windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' },
  }, (error, stdout) => resolve(error ? null : String(stdout).split('\n').filter(Boolean))));
  // Commits this checkout has that the remote-tracking branch lacks. Without a
  // remote-tracking branch every local commit is still unpublished.
  const ahead = await list('refs/remotes/origin/main..HEAD') ?? await list('HEAD');
  if (ahead === null) return 'unsynced';
  return pending.some(sha => ahead.includes(sha)) ? 'unsynced' : 'none';
}

export function transformMemoryReadWhileSyncPaused(source) {
  if (source.includes('async function hhMemoryOverviewSyncPaused(')) throw new Error('Memory overview contract mismatch: already applied');
  const start = 'async function handleListMemoryCommand(parsed, socket, safeSocketSend, overrides = {}) {';
  const end = '\nfunction handleMemoryProtocolCommand(';
  if (source.split(start).length !== 2 || source.split(end).length !== 2) throw new Error('Memory overview contract mismatch');
  const begin = source.indexOf(start);
  const finish = source.indexOf(end, begin);
  let handler = source.slice(begin, finish);
  const replace = (from, to, count = 1) => {
    if (handler.split(from).length !== count + 1) throw new Error('Memory overview contract mismatch');
    handler = handler.split(from).join(to);
  };
  replace('    await ensureLocalMemfsCheckout2(parsed.agent_id, {\n      pullOnExistingRepo: true\n    });',
    `    const hhInspection = parsed.type === "hearthside_memory_status" ? {} : undefined;
    const hhLocalState = (parsed.type === "hearthside_memory_local_overview" || (parsed.type === "list_memory" && existsSync53(join80(memoryRoot, ".git", "hearthside-reviewed-save")) && await hhReviewedSaveState(memoryRoot, parsed.agent_id) !== "none")) ? {} : undefined;
    const hhSyncPaused = await hhMemoryOverviewSyncPaused(parsed.agent_id, memoryRoot, hhInspection ?? hhLocalState, Boolean(hhLocalState));
    if (hhInspection) {
      safeSocketSend(socket, { type: "hearthside_memory_status_response", request_id: parsed.request_id,
        entries: [], done: true, success: true, memfs_enabled: true,
        local_inspection: true, local_status: hhInspection.status,
        ...hhSyncPaused ? { sync_paused: true } : {} }, "listener_list_memory_send_failed", "listener_list_memory");
      return true;
    }
    if (!hhSyncPaused && !hhInspection && !hhLocalState) {
      await ensureLocalMemfsCheckout2(parsed.agent_id, {
        pullOnExistingRepo: true
      });
    }`);
  replace('        memfs_initialized: true', '        memfs_initialized: true,\n        ...hhLocalState ? { local_overview: true } : {},\n        ...hhSyncPaused ? { sync_paused: true } : {}', 2);
  replace('        const raw2 = readFileContent2(node.fullPath);',
    `        const raw2 = (hhSyncPaused || hhLocalState)
          ? readOnlyMemoryFile(node.fullPath)
          : readFileContent2(node.fullPath);`);
  // A strict read must fail instead of presenting the scanner's placeholder as
  // file content. Keep it synchronous, matching the existing entry mapping.
  replace('    const treeNodes = scanMemoryFilesystem2(memoryRoot);',
    `    const hhVerifyLocal = async () => {
      if (!hhLocalState) return;
      const next = {};
      await hhMemoryOverviewSyncPaused(parsed.agent_id, memoryRoot, next, true);
      if (next.fingerprint !== hhLocalState.fingerprint) throw new Error("Memory changed during the local overview. Check again.");
    };
    const hhFs = (hhSyncPaused || hhLocalState) ? await import("node:fs") : null;
    const readOnlyMemoryFile = (file) => hhFs.readFileSync(file, "utf8");
    const treeNodes = scanMemoryFilesystem2(memoryRoot);`);
  // Every body of the request is read before the single closing verification.
  // Only the final frame carries `done`, so an unverified overview is never accepted.
  replace('      const done = i4 + CHUNK_SIZE >= total;', '      const done = i4 + CHUNK_SIZE >= total;\n      if (done) await hhVerifyLocal();');
  replace('    if (total === 0) {', '    if (total === 0) {\n      await hhVerifyLocal();');
  replace('type: "list_memory_response"', 'type: hhInspectionCommand ? "hearthside_memory_status_response" : hhLocalOverviewCommand ? "hearthside_memory_local_overview_response" : "list_memory_response"', 4);
  replace(`${start}\n  try {`, `${start}\n  const hhInspectionCommand = parsed.type === "hearthside_memory_status";\n  const hhLocalOverviewCommand = parsed.type === "hearthside_memory_local_overview";\n  try {`);
  const contract = 'c.type === "list_memory" && typeof c.request_id';
  if (source.split(contract).length !== 2) throw new Error('Memory inspection protocol contract mismatch');
  // The listener otherwise synchronizes before the handler, even for reads.
  const syncGate = 'typeof agentId !== "string" || command.type === "enable_memfs"';
  if (source.split(syncGate).length !== 2) throw new Error('Memory inspection sync gate contract mismatch');
  return (source.slice(0, begin) + [hhMemoryOverviewSyncPaused, hhValidateMemoryReceipt, hhEffectiveLineEndingArgs, hhReviewedSaveState].map(fn => fn.toString().replace(/\r\n/g, '\n')).join('\n') + '\n' + handler + source.slice(finish))
    .replace(contract, '(c.type === "list_memory" || c.type === "hearthside_memory_status" || c.type === "hearthside_memory_local_overview") && typeof c.request_id')
    .replace(syncGate, `${syncGate} || command.type === "hearthside_memory_status" || command.type === "hearthside_memory_local_overview"`);
}
