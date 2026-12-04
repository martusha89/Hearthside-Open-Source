import { hhValidateMemoryReceipt, hhEffectiveLineEndingArgs } from './memory-read-while-sync-paused.mjs';

// Embedded in the pinned runtime. All filesystem/Git mutations require a
// single-use, server-held approval of the exact bounded working snapshots.
export async function createMemoryReviewService(deps) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await import('node:os');
  const crypto = await import('node:crypto');
  const { execFile } = await import('node:child_process');
  const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const records = new Map();
  const busy = new Set();
  const applying = new Set();
  const lineEndings = new Map();
  const MAX_FILE = 32768, MAX_TEXT = 65536, MAX_PATHS = 8, MAX_READ = 1024 * 1024;
  const safeError = message => Object.assign(new Error(message), { hhMemoryReviewSafe: true });
  const fail = message => { throw safeError(message); };
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C', ELECTRON_RUN_AS_NODE: '1' };
  const git = (cwd, args, extra = {}, input) => new Promise((resolve, reject) => {
    // User paths are always literal. The fixed, path-free commit command must
    // not export GIT_LITERAL_PATHSPECS into installed hooks: their trusted
    // staged-tree globs need normal Git semantics to validate every file.
    const { hhHookPathspecs = false, ...environment } = extra;
    // The memory checkout is compared with the line-ending settings the
    // runtime's own Git applies to it. The detached candidate never converts.
    const child = execFile('git', [...hhHookPathspecs ? [] : ['--literal-pathspecs'], '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...lineEndings.get(cwd) ?? [], ...args],
      { cwd, env: { ...env, ...environment }, windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024, encoding: 'buffer' },
      (error, stdout) => error ? reject(safeError('Git could not complete the reviewed operation. No automatic retry was made.')) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
  const textGit = async (...args) => (await git(...args)).toString('utf8').trim();
  const read = file => {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX_READ) fail('Unsafe or oversized repository file. Review it outside this save flow.');
    const bytes = fs.readFileSync(file);
    const after = fs.lstatSync(file);
    if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs) fail('Files changed during inspection. Start a new review.');
    return bytes;
  };
  const optional = file => fs.existsSync(file) ? read(file) : null;
  const readReceipt = (file, expectedToken, agentId) => {
    let receipt;
    try {
      const bytes = read(file);
      if (bytes.length > 4096) throw new Error();
      receipt = JSON.parse(bytes.toString('utf8'));
      hhValidateMemoryReceipt(receipt, expectedToken, agentId);
    } catch { fail('The reviewed-save receipt is malformed. Inspect it locally; do not repeat the save.'); }
    return receipt;
  };
  const pathProblem = name => {
    // Letters and digits of any script (for example Polish diacritics), in the
    // composed form Git and the scanner list. Aliases are refused by the snapshot.
    if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _./-]{0,179}$/u.test(name) || name !== name.normalize('NFC') || name.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.') || /[. ]$/.test(p)) || /(?:^|\/)(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) return 'Unsupported path spelling or hidden path.';
    if (!name.endsWith('.md')) return 'Only ordinary UTF-8 Markdown files can be reviewed here.';
    if (/(?:password|credential|secret|private.?key|api.?key|access.?token|\.env)/i.test(name)) return 'Potential credential path; contents will not be shown.';
    return null;
  };
  const decode = bytes => {
    if (bytes === null) return null;
    if (bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191]))) fail('UTF-8 byte-order marks are unsupported; no bytes were hidden from review.');
    if (bytes.length > MAX_FILE) fail('Selected snapshot exceeds 32 KiB. Nothing was truncated or approved.');
    let value;
    try { value = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { fail('Binary or invalid UTF-8 snapshot cannot be reviewed here.'); }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) fail('Binary/control characters cannot be reviewed here.');
    if (/-----BEGIN [^-]*PRIVATE KEY|\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{16,})|(?:api[_ -]?key|password|secret|token)\s*[:=]\s*["']?(?=[a-zA-Z0-9_/.+-]*\d)(?=[a-zA-Z0-9_/.+-]*[a-zA-Z])[a-zA-Z0-9_/.+-]{12,}/i.test(value)) fail('Potential secret detected. This snapshot will not be displayed or approved.');
    return value;
  };
  const current = scope => { if (!deps.isCurrent(scope)) fail('The memory account or repository changed. Nothing further was applied.'); if (deps.isBusy(scope)) fail('This companion is working. Wait for its turn to finish before reviewing memory.'); };
  const snapshot = async (scope, ownLocks = false, ownReceipt, reserveReceipt = false) => {
    current(scope);
    const root = scope.root, gd = path.join(root, '.git');
    const same = (a, b) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
    if (!same(fs.realpathSync(root), root) || !fs.lstatSync(gd).isDirectory() || fs.lstatSync(gd).isSymbolicLink()) fail('Linked repository layouts are unsupported.');
    try { lineEndings.set(root, await hhEffectiveLineEndingArgs(root)); } catch { fail('Automatic line-ending conversion is unsupported. Review LF snapshots in a repository without conversion.'); }
    let metadataCount = 0;
    const inspectMetadata = directory => {
      for (const name of fs.readdirSync(directory)) {
        const file = path.join(directory, name), stat = fs.lstatSync(file);
        if (++metadataCount > 20000 || stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) fail('Redirected, hardlinked or oversized Git metadata is unsupported.');
        if (stat.isDirectory()) inspectMetadata(file);
      }
    };
    inspectMetadata(gd);
    if (['commondir', 'info/attributes', 'objects/info/alternates'].some(name => fs.existsSync(path.join(gd, name)))) fail('Alternate object/common directories or private attributes require manual review.');
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START', ...(ownLocks ? [] : ['index.lock', 'HEAD.lock', 'letta-memory-operation.lock'])]) {
      if (fs.existsSync(path.join(gd, marker))) fail('A conflict, unfinished Git operation, or active writer blocks saving. Finish or review that operation first.');
    }
    const config = await textGit(root, ['config', '--null', '--list', '--local']);
    const pairs = config.split('\0').filter(Boolean).map(v => { const n = v.indexOf('\n'); return [v.slice(0, n).toLowerCase(), v.slice(n + 1)]; });
    for (const [key, value] of pairs) {
      if (/^(?:include|includeif|filter|diff|merge|alias|extensions)\.|^core\.(?:hookspath|worktree|fsmonitor|attributesfile|sshcommand|alternaterefs|sparsecheckout|splitindex)|^commit\.(?:template|gpgsign)|^gpg\./.test(key) && !(['core.fsmonitor', 'core.sparsecheckout', 'core.splitindex', 'commit.gpgsign'].includes(key) && value === 'false')) fail('Custom hooks, filters, signing, or special Git configuration require manual review.');
      if (key === 'core.eol' && value !== 'lf') fail('Automatic line-ending conversion is unsupported. Review LF snapshots in a repository without conversion.');
      if (key === 'letta.memoryrepository.url' && value) fail('An optional post-commit push URL is configured. This local save cannot safely run that hook.');
    }
    if (await textGit(root, ['rev-parse', '--shared-index-path'])) fail('Split indexes are unsupported.');
    const branch = await textGit(root, ['symbolic-ref', 'HEAD']);
    if (branch !== 'refs/heads/main') fail('Only the primary main memory branch is supported.');
    const head = await textGit(root, ['rev-parse', '--verify', 'HEAD']);
    const index = read(path.join(gd, 'index'));
    const indexLines = (await git(root, ['ls-files', '--stage', '-z'])).toString('utf8').split('\0').filter(Boolean);
    if (indexLines.length > 2048) fail('Repository exceeds the bounded review limit.');
    const entries = new Map();
    const folded = new Map();
    for (const line of indexLines) {
      const m = /^(\d{6}) ([a-f0-9]+) (\d)\t([\s\S]*)$/.exec(line);
      if (!m || m[3] !== '0' || !['100644', '100755'].includes(m[1])) fail('Conflicts, sparse indexes, symlinks or gitlinks are unsupported.');
      if (m[4].split('/').some(part => /[. ]$/.test(part))) fail('Trailing-dot or trailing-space path aliases are unsupported.');
      const canonical = m[4].normalize('NFC').toLowerCase();
      if (folded.has(canonical) && folded.get(canonical) !== m[4]) fail('Case-fold or Unicode path aliases require manual review.');
      folded.set(canonical, m[4]);
      entries.set(m[4], { mode: m[1], oid: m[2] });
    }
    const tree = (await git(root, ['ls-tree', '-r', '-z', head])).toString('utf8').split('\0').filter(Boolean);
    if (tree.length > 2048 || tree.some(row => !/^100(?:644|755) blob /.test(row) || /\t(?:.*\/)?\.(?:gitattributes|gitmodules)$/.test(row)) || [...entries.keys()].some(name => /(?:^|\/)\.(?:gitattributes|gitmodules)$/.test(name))) fail('Tracked symlinks, gitlinks or attributes require manual review.');
    const executableBefore = new Set(tree.filter(row => row.startsWith('100755 ')).map(row => row.slice(row.indexOf('\t') + 1)));
    const flags = new Map((await git(root, ['ls-files', '-v', '-z'])).toString('utf8').split('\0').filter(Boolean).map(v => [v.slice(2), v[0]]));
    const fingerprints = [], executableWorking = new Set(), working = new Map(), oversized = new Set(); let count = 0, total = 0;
    const walk = (dir, prefix = '') => {
      for (const name of fs.readdirSync(dir).sort()) {
        if (prefix === '' && name === '.git') continue;
        const relative = prefix + name, target = path.join(dir, name), stat = fs.lstatSync(target);
        if (!stat.isDirectory()) {
          const canonical = relative.normalize('NFC').toLowerCase();
          if (folded.has(canonical) && folded.get(canonical) !== relative) fail('Working paths alias another tracked spelling. Review the layout manually.');
          folded.set(canonical, relative);
        }
        if (++count > 2048 || stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) fail('Unsafe links or repository size exceed this review flow.');
        if (name === '.git' || name === '.gitattributes' || name === '.gitmodules') fail('Nested repositories or attributes need manual review.');
        if (stat.isDirectory()) walk(target, relative + '/');
        // One large file (an image, say) is named as that file's blocker; it no
        // longer makes every other change unreviewable. Its identity still
        // invalidates an approval if it changes.
        else if (stat.size > MAX_READ) { oversized.add(relative); fingerprints.push([relative, `unread:${stat.size}:${stat.mtimeMs}:${stat.ino}`, stat.mode & 0o777]); if (process.platform !== 'win32' && (stat.mode & 0o111)) executableWorking.add(relative); }
        else { const bytes = read(target); total += bytes.length; if (total > 16 * 1024 * 1024) fail('Repository exceeds the bounded inspection size.'); fingerprints.push([relative, hash(bytes), stat.mode & 0o777]); working.set(relative, bytes); if (process.platform !== 'win32' && (stat.mode & 0o111)) executableWorking.add(relative); }
      }
    };
    walk(root);
    const hooks = path.join(gd, 'hooks'), hookState = [];
    if (!fs.existsSync(hooks) || fs.lstatSync(hooks).isSymbolicLink()) fail('Installed memory validation hooks are unavailable.');
    for (const name of fs.readdirSync(hooks).sort()) {
      const file = path.join(hooks, name), bytes = read(file);
      if (name.endsWith('.sample')) continue;
      const expected = deps.hooks[name];
      if (expected === undefined || !bytes.equals(Buffer.from(expected))) fail('Unknown or changed Git hooks require manual review. Hooks were not bypassed.');
      const mode = fs.lstatSync(file).mode & 0o777;
      if (process.platform !== 'win32' && ['pre-commit', 'post-commit'].includes(name) && !(mode & 0o111)) fail('An installed Git hook is not executable. Validation would be skipped; save refused.');
      hookState.push([name, hash(bytes), mode]);
    }
    for (const name of ['pre-commit', 'letta-memory-constraints.cjs']) if (!hookState.some(([n]) => n === name)) fail('Required installed memory validation hooks are missing.');
    const layout = read(path.join(gd, 'letta-memory-layout-policy'));
    if (!['root-marker', 'legacy-only'].includes(layout.toString().trim())) fail('Unsupported memory validation layout.');
    const raw = (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'])).toString('utf8').split('\0');
    const changes = [];
    for (let i = 0; i < raw.length; i++) {
      const row = raw[i]; if (!row) continue;
      const xy = row.slice(0, 2), name = row.slice(3);
      if (/[RCU]/.test(xy) || xy === 'AA' || xy === 'DD') { if (/[RC]/.test(xy)) i++; changes.push({ path: name, status: xy, blocker: 'Renames/copies or conflicts need manual review.' }); continue; }
      const blocker = pathProblem(name) ?? (oversized.has(name) ? 'Unsafe or oversized repository file. Review it outside this save flow.' : (working.get(name)?.length ?? 0) > MAX_FILE ? 'Selected snapshot exceeds 32 KiB. Nothing was truncated or approved.' : executableWorking.has(name) || executableBefore.has(name) || entries.get(name)?.mode === '100755' ? 'Executable memory paths or mode changes require manual review.' : flags.has(name) && flags.get(name) !== 'H' ? 'Selected index flags are unsupported.' : null);
      changes.push({ path: name, status: xy, ...(blocker ? { blocker } : {}) });
    }
    if (changes.length > 64) fail('More than 64 changed paths require a smaller review.');
    const receiptDir = path.join(gd, 'hearthside-reviewed-save');
    if (fs.existsSync(receiptDir)) {
      if (!fs.lstatSync(receiptDir).isDirectory() || fs.lstatSync(receiptDir).isSymbolicLink()) fail('Unsafe reviewed-save receipt directory.');
      const names = fs.readdirSync(receiptDir); if (names.length > 129) fail('Review receipt limit reached. Inspect previous outcomes first.');
      for (const name of names) {
        if (name === `${ownReceipt}.json`) continue;
        if (!/^[a-f0-9-]+\.json$/.test(name)) fail('Unknown reviewed-save receipt.');
        const receipt = readReceipt(path.join(receiptDir, name), name.slice(0, -5), scope.agentId);
        if (['publishing', 'uncertain'].includes(receipt.state) || receipt.repair) fail('A previous save has an uncertain publication outcome. Inspect its receipt and Git history before another save.');
      }
      // Only the writer holding the operation and index locks reserves space.
      // Validate the entire journal first: uncertain outcomes are never evicted.
      if (reserveReceipt && names.length >= 128) {
        const ordered = names.map(name => ({ name, time: fs.statSync(path.join(receiptDir, name)).mtimeMs }))
          .sort((a, b) => a.time - b.time || a.name.localeCompare(b.name));
        for (const { name } of ordered.slice(0, names.length - 127)) fs.unlinkSync(path.join(receiptDir, name));
      }
    }
    current(scope);
    const excludes = path.join(gd, 'info', 'exclude');
    const contentFingerprint = hash(JSON.stringify([root, branch, hash(index), config, hookState, layout.toString(), fingerprints, fs.existsSync(excludes) ? hash(read(excludes)) : null, lineEndings.get(root)]));
    return { head, branch, index, entries, flags, working, changes, layout, contentFingerprint,
      fingerprint: hash(JSON.stringify([head, contentFingerprint, raw, changes, [...flags]])) };
  };
  const put = record => {
    for (const [key, value] of records) if (value.expires < Date.now() && value.state !== 'applying') records.delete(key);
    if (records.size >= 32) fail('Too many pending reviews. Wait for old previews to expire.');
    const token = crypto.randomUUID(); records.set(token, { ...record, expires: Date.now() + 5 * 60000, state: 'ready' }); return token;
  };
  const scopeFor = async agentId => { const scope = await deps.resolveScope(agentId); current(scope); return scope; };
  const get = (token, scope, kind) => {
    const r = records.get(token);
    if (!r || r.kind !== kind || r.scope.owner !== scope.owner || r.scope.root !== scope.root || r.scope.agentId !== scope.agentId) fail('This review belongs to another account/session or has expired. Start a new review.');
    if (r.state === 'ready' && r.expires < Date.now()) fail('Review expired. Start a new preview.');
    return r;
  };
  // ---- Recovery. Everything below derives the truth from the repository and
  // changes only Git metadata (receipts, provably abandoned locks, index
  // entries). No working file is ever written, moved or removed.
  const writeAtomic = (file, receipt) => {
    const temporary = path.join(path.dirname(path.dirname(file)), `hearthside-reviewed-save-${receipt.token}.tmp`);
    fs.writeFileSync(temporary, JSON.stringify(receipt), { mode: 0o600, flush: true });
    fs.renameSync(temporary, file);
  };
  const ownerRecord = async () => ({ pid: process.pid, ...await deps.ownerRecord?.() });
  const ownerGone = async (owner, root) => {
    if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
    // This service runs every save of this process: one that is not in flight is over.
    if (owner.pid === process.pid) return !applying.has(root);
    if (deps.ownerRunning) return !await deps.ownerRunning(owner);
    try { process.kill(owner.pid, 0); return false; } catch (error) { return error?.code !== 'EPERM'; }
  };
  const journal = scope => {
    const dir = path.join(scope.root, '.git', 'hearthside-reviewed-save'), entries = [];
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return entries;
    for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9-]+\.json$/.test(name)) continue;
      try { const file = path.join(dir, name); entries.push({ file, receipt: readReceipt(file, name.slice(0, -5), scope.agentId) }); } catch { /* Unreadable receipts stay protective. */ }
    }
    return entries;
  };
  const unresolved = receipt => ['publishing', 'uncertain'].includes(receipt.state) || Boolean(receipt.repair);
  const STALE_MS = 10 * 60000;
  const reapLocks = async (scope, entries) => {
    const gd = path.join(scope.root, '.git'), headFile = path.join(gd, 'HEAD.lock'), indexFile = path.join(gd, 'index.lock');
    const regular = file => { const stat = fs.lstatSync(file, { throwIfNoEntry: false }); return stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 ? stat : null; };
    const remove = file => { try { (deps.removeOwnedLock ?? fs.unlinkSync)(file); } catch { /* A retained lock keeps blocking. */ } };
    const head = regular(headFile);
    let ours = false, token;
    if (head && head.size === 0) {
      // 0.1.43 recorded no owner. Its empty lock is abandoned only beside its
      // own unresolved receipt and long after any save could still be running.
      ours = Date.now() - head.mtimeMs > STALE_MS && entries.some(entry => ['publishing', 'uncertain'].includes(entry.receipt.state));
    } else if (head && head.size <= 512) {
      try {
        const owner = JSON.parse(fs.readFileSync(headFile, 'utf8'));
        if (typeof owner.hearthsideReviewedSave === 'string' && await ownerGone(owner, scope.root)) { ours = true; token = owner.hearthsideReviewedSave; }
      } catch { /* Not ours: another writer's lock is never touched. */ }
    }
    const index = regular(indexFile);
    if (index && (ours || !head)) {
      // Ours when it holds exactly the replacement index a receipt recorded, or
      // sits beside our abandoned HEAD.lock (empty, or far older than any Git write).
      const recorded = index.size <= 16 * 1024 * 1024 && entries.some(entry => (token ? entry.receipt.token === token : unresolved(entry.receipt)) && hash(fs.readFileSync(indexFile)) === entry.receipt.indexAfter);
      if (recorded || (ours && (Date.now() - index.mtimeMs > STALE_MS || (token !== undefined && index.size === 0)))) remove(indexFile);
    }
    if (ours) remove(headFile);
  };
  const repairIndex = async (scope, lag, expected) => {
    if (deps.isBusy(scope)) return false;
    const gd = path.join(scope.root, '.git'), lock = path.join(gd, 'index.lock');
    let handle, owned, temporary;
    try {
      handle = fs.openSync(lock, 'wx', 0o600); owned = fs.fstatSync(handle);
      temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-reviewed-repair-'));
      const copy = path.join(temporary, 'index'); fs.writeFileSync(copy, expected);
      for (const change of lag) {
        await git(scope.root, change.next === null ? ['update-index', '--force-remove', '--', change.path]
          : ['update-index', '--add', '--cacheinfo', `${change.next.replace(' ', ',')},${change.path}`], { GIT_INDEX_FILE: copy });
      }
      const bytes = read(copy);
      if (!read(path.join(gd, 'index')).equals(expected)) return false;
      fs.writeFileSync(handle, bytes); fs.fsyncSync(handle); fs.closeSync(handle); handle = undefined;
      fs.renameSync(lock, path.join(gd, 'index')); owned = undefined;
      return true;
    } catch { return false; } finally {
      try { if (handle !== undefined) fs.closeSync(handle); } catch { /* Already closed. */ }
      try { if (owned) { const now = fs.lstatSync(lock); if (now.ino === owned.ino && now.dev === owned.dev) fs.unlinkSync(lock); } } catch { /* A retained lock keeps blocking. */ }
      try { if (temporary) fs.rmSync(temporary, { recursive: true, force: true }); } catch { /* Owned scratch copy only. */ }
    }
  };
  // Is the approved commit (or exactly its content) at HEAD, and does the
  // index still hold the superseded entries for the files it saved?
  const resolve = async (scope, receipt) => {
    const root = scope.root;
    const succeeds = async args => { try { await git(root, args); return true; } catch { return false; } };
    if (!await succeeds(['cat-file', '-e', `${receipt.commitSha}^{commit}`]) || !await succeeds(['cat-file', '-e', `${receipt.before}^{commit}`])) return { saved: false };
    const head = await textGit(root, ['rev-parse', '--verify', 'HEAD']);
    const fields = (await git(root, ['diff-tree', '-r', '-z', '--no-renames', receipt.before, receipt.commitSha])).toString('utf8').split('\0');
    const changed = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const m = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) [A-Z]$/.exec(fields[i]);
      if (!m) throw new Error('Unreadable reviewed commit.');
      changed.push({ path: fields[i + 1], old: /^0+$/.test(m[3]) ? null : `${m[1]} ${m[3]}`, next: /^0+$/.test(m[4]) ? null : `${m[2]} ${m[4]}` });
    }
    const rows = async args => (await git(root, args)).toString('utf8').split('\0').filter(Boolean).map(row => { const tab = row.indexOf('\t'); return [row.slice(tab + 1), row.slice(0, tab).split(' ')]; });
    const atHead = new Map((await rows(['ls-tree', '-r', '-z', head])).map(([name, [mode, , oid]]) => [name, `${mode} ${oid}`]));
    const landed = change => (atHead.get(change.path) ?? null) === change.next;
    if (!await succeeds(['merge-base', '--is-ancestor', receipt.commitSha, head]) && !(changed.length > 0 && changed.every(landed))) return { saved: false };
    try {
      const expected = read(path.join(root, '.git', 'index'));
      const staged = new Map((await rows(['ls-files', '--stage', '-z'])).filter(([, [, , stage]]) => stage === '0').map(([name, [mode, oid]]) => [name, `${mode} ${oid}`]));
      const untouched = hash(expected) === receipt.indexBefore;
      const lag = changed.filter(change => landed(change) && (staged.get(change.path) ?? null) !== change.next && (untouched || (staged.get(change.path) ?? null) === change.old));
      return { saved: true, repair: lag.length > 0 && !await repairIndex(scope, lag, expected) };
    } catch { return { saved: true, repair: false }; } // An index someone else rewrote is theirs; the commit is still saved.
  };
  const settle = async (scope, receipt, file) => {
    try {
      const result = await resolve(scope, receipt);
      receipt.state = result.saved ? 'local_saved' : 'not_saved';
      if (result.saved) { receipt.sync ??= deps.localOnly(scope) ? 'local_only' : 'pending'; if (result.repair) receipt.repair = 'index'; else delete receipt.repair; }
      else { delete receipt.sync; delete receipt.repair; }
    } catch { receipt.state = 'uncertain'; delete receipt.sync; delete receipt.repair; }
    try { writeAtomic(file, receipt); } catch { /* The journal on disk stays protective until the next recovery. */ }
    return { state: receipt.state, repair: Boolean(receipt.repair) };
  };
  // Runs before a review starts, before an outcome is read, and when a memory
  // command finds the checkout blocked. It is a no-op while a save is in
  // flight, while the companion is working, or when another writer holds a lock.
  const recover = async scope => {
    const root = scope.root, gd = path.join(root, '.git');
    const present = name => Boolean(fs.lstatSync(path.join(gd, name), { throwIfNoEntry: false }));
    if (busy.has(root) || deps.isBusy(scope)) return;
    let entries = journal(scope);
    const locked = () => present('HEAD.lock') || present('index.lock');
    if (!entries.some(entry => unresolved(entry.receipt)) && !locked() && !present('letta-memory-operation.lock')) return;
    busy.add(root);
    let release;
    try {
      await reapLocks(scope, entries);
      if (locked()) return;
      // Claiming the cooperative lease reaps one whose owner process has died.
      release = await deps.acquire(scope);
      if (!release) return;
      for (const { file, receipt } of entries) if (unresolved(receipt)) await settle(scope, receipt, file);
    } catch { /* Whatever could not be proved stays protected. */ } finally {
      busy.delete(root);
      try { await release?.(); } catch { /* Cooperative lease failure leaves protection in place. */ }
    }
  };
  const recoverAgent = async agentId => {
    const scope = await deps.resolveScope(agentId);
    if (!deps.isCurrent(scope)) fail('The memory account or repository changed. Nothing further was applied.');
    await recover(scope);
    return { recovered: true };
  };
  const inventory = async agentId => {
    const scope = await scopeFor(agentId); await recover(scope);
    const snap = await snapshot(scope);
    return { token: put({ kind: 'inventory', scope, snapshot: snap.fingerprint }), changes: snap.changes };
  };
  const propose = async (agentId, token, paths) => {
    const scope = await scopeFor(agentId), inv = get(token, scope, 'inventory');
    if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_PATHS || new Set(paths).size !== paths.length) fail('Select between 1 and 8 exact paths.');
    const snap = await snapshot(scope);
    if (inv.snapshot !== snap.fingerprint) fail('Memory changed since the path list. Start a new review.');
    const selected = [], previews = []; let total = 0;
    for (const name of paths) {
      const change = snap.changes.find(c => c.path === name);
      if (!change || change.blocker) fail(change?.blocker ?? 'The selected path is not in this review.');
      try {
      const working = snap.working.get(name) ?? null, indexed = snap.entries.get(name);
      // What a normal `git add` of the unchanged working file would store. Git
      // names the blob; the bytes are accepted only when they hash to exactly
      // that blob, so a CRLF checkout is saved as the LF text Git itself would
      // commit. The working file is never rewritten.
      let after = working;
      if (working !== null) {
        const blob = bytes => crypto.createHash(snap.head.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        const stored = await textGit(scope.root, ['hash-object', `--path=${name}`, '--stdin'], {}, working);
        after = [working, Buffer.from(working.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')].find(bytes => blob(bytes) === stored) ?? null;
        if (after === null) fail('Automatic line-ending conversion is unsupported. Review LF snapshots in a repository without conversion.');
      }
      let before = null;
      try { before = await git(scope.root, ['cat-file', 'blob', `${snap.head}:${name}`]); } catch { /* Untracked/new path; verify against the HEAD tree below. */ }
      if (before === null && (await textGit(scope.root, ['ls-tree', snap.head, '--', name]))) fail('Cannot read the exact original snapshot.');
      const staged = indexed ? await git(scope.root, ['cat-file', 'blob', indexed.oid]) : null;
      total += (before?.length ?? 0) + (staged?.length ?? 0) + (after?.length ?? 0);
      if (total > MAX_TEXT) fail('Combined preview exceeds 64 KiB. Select fewer or smaller files.');
      const view = { path: name, before: decode(before), staged: decode(staged), after: decode(after), bytes: after?.length ?? 0, sha256: after === null ? null : hash(after) };
      if (after?.includes(13)) fail('CRLF/CR snapshots are unsupported. No line endings were silently converted.');
      selected.push({ path: name, bytes: after, mode: indexed?.mode ?? '100644' }); previews.push(view);
      } catch (error) {
        // Say which selected file is unsupported; the others stay reviewable.
        if (error?.hhMemoryReviewSafe && !error.message.startsWith(`${name}: `)) fail(`${name}: ${error.message}`);
        throw error;
      }
    }
    const verify = await snapshot(scope);
    if (verify.fingerprint !== snap.fingerprint) fail('Files changed while preparing the preview. Start again.');
    return { token: put({ kind: 'approval', scope, snapshot: snap.fingerprint, selected }), files: previews };
  };
  const apply = async (agentId, token) => {
    const scope = await scopeFor(agentId), record = get(token, scope, 'approval');
    if (record.promise) return record.promise;
    if (record.state !== 'ready') return record.outcome;
    if (busy.has(scope.root)) fail('Another reviewed save is already running.');
    record.state = 'applying'; busy.add(scope.root); applying.add(scope.root);
    record.promise = (async () => {
      let release, temp, candidate, added = false, indexLock, headLock, published = false, publicationAttempted = false, candidateSha;
      let receiptPath, receipt, ownedIndex, ownedHead;
      const outcome = (state, message, extra = {}) => ({ token, state, message, ...(candidateSha ? { candidateSha } : {}), ...(candidateSha && published ? { commitSha: candidateSha } : {}), sync: 'not_attempted', ...extra });
      const writeReceipt = state => { if (receiptPath) { receipt.state = state; if (state !== 'local_saved') { delete receipt.sync; delete receipt.repair; } writeAtomic(receiptPath, receipt); } };
      const stillOwned = (file, stat) => { const now = fs.lstatSync(file); return stat && now.ino === stat.ino && now.dev === stat.dev && !now.isSymbolicLink() && now.nlink === 1; };
      try {
        const initial = await snapshot(scope);
        if (initial.fingerprint !== record.snapshot) fail('HEAD, index, hooks or files changed after approval. Start a new review.');
        release = await deps.acquire(scope);
        if (!release) fail('Another memory operation is active. Check again after it finishes.');
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-reviewed-save-'));
        candidate = path.join(temp, 'candidate');
        await git(scope.root, ['worktree', 'add', '--detach', '--no-checkout', candidate, initial.head]); added = true;
        await git(candidate, ['read-tree', initial.head]);
        const replacement = path.join(temp, 'replacement.index');
        fs.writeFileSync(replacement, initial.index);
        for (const file of record.selected) {
          if (file.bytes === null) {
            await git(candidate, ['update-index', '--force-remove', '--', file.path]);
            await git(scope.root, ['update-index', '--force-remove', '--', file.path], { GIT_INDEX_FILE: replacement });
          } else {
            const target = path.join(candidate, ...file.path.split('/'));
            fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, file.bytes);
            const oid = await textGit(candidate, ['hash-object', '-w', '--stdin'], {}, file.bytes);
            const info = `${file.mode},${oid},${file.path}`;
            await git(candidate, ['update-index', '--add', '--cacheinfo', info]);
            await git(scope.root, ['update-index', '--add', '--cacheinfo', info], { GIT_INDEX_FILE: replacement });
          }
        }
        const approvedTree = await textGit(candidate, ['write-tree']);
        if ((await snapshot(scope, true)).fingerprint !== initial.fingerprint) fail('Memory changed before candidate validation. Start a new review.');
        // Normal commit: installed pre-/post-commit hooks remain enabled.
        // The candidate is detached, so the known post-commit push hook exits.
        const candidateIndex = path.resolve(candidate, await textGit(candidate, ['rev-parse', '--git-path', 'index']));
        const candidateGitDir = await textGit(candidate, ['rev-parse', '--absolute-git-dir']);
        try {
          await git(candidate, ['-c', 'user.name=Hearthside user review', '-c', 'user.email=memory-review@hearthside.local', 'commit', '-m', `Save human-reviewed memory (${token})`],
            { GIT_INDEX_FILE: candidateIndex, GIT_DIR: candidateGitDir, GIT_WORK_TREE: candidate, hhHookPathspecs: true });
        } catch { fail('Installed memory validation/hooks could not accept or complete this candidate. Original memory was not changed. Review validation and Git requirements.'); }
        candidateSha = await textGit(candidate, ['rev-parse', 'HEAD']);
        if (await textGit(candidate, ['rev-parse', 'HEAD^']) !== initial.head ||
            await textGit(candidate, ['rev-parse', 'HEAD^{tree}']) !== approvedTree ||
            await textGit(candidate, ['write-tree']) !== approvedTree) fail('A hook changed the approved candidate tree or parent. The original branch was not updated.');
        current(scope);
        const gd = path.join(scope.root, '.git');
        // HEAD.lock first, carrying who holds it: if this process dies, a later
        // recovery can prove both locks are abandoned instead of blocking forever.
        const owner = await ownerRecord();
        headLock = fs.openSync(path.join(gd, 'HEAD.lock'), 'wx', 0o600);
        ownedHead = fs.fstatSync(headLock);
        fs.writeFileSync(headLock, JSON.stringify({ hearthsideReviewedSave: token, ...owner })); fs.fsyncSync(headLock);
        indexLock = fs.openSync(path.join(gd, 'index.lock'), 'wx', 0o600);
        ownedIndex = fs.fstatSync(indexLock);
        const latest = await snapshot(scope, true, undefined, true);
        if (latest.fingerprint !== initial.fingerprint) fail('HEAD, index or files changed during validation. Start a new review.');
        // The copied index preserves all unselected modes, blobs and flags.
        const replacementBytes = read(replacement);
        fs.writeFileSync(indexLock, replacementBytes); fs.fsyncSync(indexLock);
        const receiptDir = path.join(gd, 'hearthside-reviewed-save');
        fs.mkdirSync(receiptDir, { recursive: true });
        receiptPath = path.join(receiptDir, `${token}.json`);
        receipt = { token, agentId, state: 'publishing', before: initial.head, commitSha: candidateSha, branch: initial.branch, indexBefore: hash(initial.index), indexAfter: hash(replacementBytes) };
        fs.writeFileSync(receiptPath, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
        const journal = fs.openSync(receiptPath, 'r+');
        try { fs.fsyncSync(journal); } finally { fs.closeSync(journal); }
        await deps.beforePublish?.({ scope, candidate, candidateSha });
        current(scope);
        if ((await snapshot(scope, true, token)).fingerprint !== initial.fingerprint) fail('Repository changed before publication. Start a new review.');
        // Use the detached cwd: this updates the named shared ref without
        // trying to acquire the ORIGINAL HEAD.lock which we hold ourselves.
        publicationAttempted = true;
        // From here the repository decides what happened. Neither the ref
        // command's reply nor any later check can turn a published commit into
        // an unknown one, or an unpublished one into a saved one.
        try { await (deps.publishRef ?? ((cwd, branch, sha, old) => git(cwd, ['update-ref', '-m', 'Hearthside approved memory save', branch, sha, old])))(candidate, initial.branch, candidateSha, initial.head); }
        catch { /* Derived below. */ }
        try {
          if (await textGit(scope.root, ['rev-parse', '--verify', initial.branch]) === candidateSha) {
            await deps.afterPublish?.({ scope, candidateSha });
            const after = await snapshot(scope, true, token);
            if (after.head === candidateSha && after.branch === initial.branch && after.contentFingerprint === initial.contentFingerprint) {
              // Atomic index replacement is the only source-tree reconciliation;
              // never reset, checkout, restore, or overwrite any working file.
              fs.closeSync(indexLock); indexLock = undefined;
              await deps.beforeIndexPublish?.();
              const last = await snapshot(scope, true, token);
              if (last.head === candidateSha && last.branch === initial.branch && last.contentFingerprint === initial.contentFingerprint && hash(read(path.join(gd, 'index.lock'))) === receipt.indexAfter) fs.renameSync(path.join(gd, 'index.lock'), path.join(gd, 'index'));
            }
          }
        } catch { /* A check that ran after publication never decides the outcome. */ }
        // Give up our own index lock (if the replacement was not published) so a
        // lagging index can be brought to the saved commit entry by entry.
        try {
          if (indexLock !== undefined) { fs.closeSync(indexLock); indexLock = undefined; }
          const file = path.join(gd, 'index.lock');
          if (fs.existsSync(file) && stillOwned(file, ownedIndex)) (deps.removeOwnedLock ?? fs.unlinkSync)(file);
        } catch { /* A retained lock defers the index repair; it never changes the outcome. */ }
        const settled = await settle(scope, receipt, receiptPath);
        published = settled.state === 'local_saved';
        if (settled.state === 'not_saved') return outcome('not_saved', 'The candidate could not be validated or locked. The original branch and index were not updated.');
        if (!published) return outcome('uncertain', 'The reviewed save may have committed, but publication is incomplete. Do not apply again; inspect its receipt and Git history.');
        let clean = false;
        try { clean = !settled.repair && (await snapshot(scope, true, token)).changes.every(change => change.status === '??'); } catch { /* Saved; only cleanliness is unknown. */ }
        return outcome('local_saved', clean ? 'Reviewed snapshots committed locally. Working files were preserved.' : 'Reviewed snapshots committed locally. Unselected changes still keep memory read-only.',
          { clean, sync: receipt.sync });
      } catch (error) {
        if (published || publicationAttempted) {
          try { writeReceipt('uncertain'); } catch { /* The existing publishing journal remains fail-closed. */ }
          return outcome('uncertain', 'The reviewed save may have committed, but publication is incomplete. Do not apply again; inspect its receipt and Git history.');
        }
        try { writeReceipt('not_saved'); } catch { /* Existing journal remains protective. */ }
        return outcome('not_saved', error?.hhMemoryReviewSafe ? error.message : 'The candidate could not be validated or locked. The original branch and index were not updated.');
      } finally {
        const gd = path.join(scope.root, '.git');
        try {
        if (indexLock !== undefined) { try { fs.closeSync(indexLock); const file = path.join(gd, 'index.lock'); if (stillOwned(file, ownedIndex)) (deps.removeOwnedLock ?? fs.unlinkSync)(file); } catch { /* Retained lock blocks subsequent saves. */ } }
        if (headLock !== undefined) { try { fs.closeSync(headLock); const file = path.join(gd, 'HEAD.lock'); if (stillOwned(file, ownedHead)) (deps.removeOwnedLock ?? fs.unlinkSync)(file); } catch { /* Retained lock blocks subsequent saves. */ } }
        // If rename failed after closing our handle, remove only our known
        // lock bytes. Never remove a replacement lock belonging to a writer.
        const remaining = path.join(gd, 'index.lock');
        try { if (receipt && fs.existsSync(remaining) && stillOwned(remaining, ownedIndex) && hash(read(remaining)) === receipt.indexAfter) (deps.removeOwnedLock ?? fs.unlinkSync)(remaining); } catch { /* Never replace the transaction outcome with cleanup errors. */ }
        if (added) {
          try { await git(scope.root, ['worktree', 'remove', '--force', candidate]); } catch { /* Keep the owned candidate for inspection; never prune other worktrees. */ }
        }
        try { if (temp && path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(temp).startsWith('hh-reviewed-save-') && fs.existsSync(temp) && !fs.lstatSync(temp).isSymbolicLink() && !fs.existsSync(candidate)) fs.rmSync(temp, { recursive: true, force: true }); } catch { /* Owned evidence may remain for inspection. */ }
        } finally {
        busy.delete(scope.root); applying.delete(scope.root);
        record.state = 'done';
        try { await release?.(); } catch { /* Cooperative lease failure leaves protection in place. */ }
        }
      }
    })();
    record.outcome = await record.promise;
    return record.outcome;
  };
  const outcome = async (agentId, token) => {
    const scope = await scopeFor(agentId);
    const record = records.get(token);
    let known;
    if (record) {
      get(token, scope, 'approval');
      known = record.promise ? await record.promise : record.outcome ?? { token, state: 'not_saved', message: 'This review has not been applied.', sync: 'not_attempted' };
      // An unknown outcome is re-derived from the repository below.
      if (known.state !== 'uncertain') return known;
    }
    await recover(scope);
    if (!/^[a-f0-9-]{36}$/.test(token)) fail('Unknown review receipt.');
    const file = path.join(scope.root, '.git', 'hearthside-reviewed-save', `${token}.json`);
    const parent = path.dirname(file);
    if (fs.existsSync(parent)) {
      const stat = fs.lstatSync(parent);
      const canonical = process.platform === 'win32' ? fs.realpathSync(parent).toLowerCase() : fs.realpathSync(parent);
      const expected = process.platform === 'win32' ? path.resolve(parent).toLowerCase() : path.resolve(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink() || canonical !== expected) fail('The reviewed-save receipt directory is redirected. Safe lookup is unavailable.');
    }
    if (!fs.existsSync(file) && known) return known;
    if (!fs.existsSync(file)) fail('This session has no receipt for that save. Do not repeat an uncertain save without checking history.');
    const receipt = readReceipt(file, token, agentId);
    const retained = { token, state: receipt.state === 'local_saved' ? 'local_saved' : receipt.state === 'not_saved' ? 'not_saved' : 'uncertain', candidateSha: receipt.commitSha,
      ...(receipt.state === 'local_saved' ? { commitSha: receipt.commitSha } : {}), sync: receipt.state === 'local_saved' ? receipt.sync ?? (deps.localOnly(scope) ? 'local_only' : 'pending') : 'not_attempted', message: 'Retained save receipt. Inspect the publication and repository state before any further save.' };
    if (record && retained.state !== 'uncertain') { record.outcome = retained; record.promise = Promise.resolve(retained); }
    return retained;
  };
  return { inventory, propose, apply, outcome, recover: recoverAgent };
}

export function transformMemoryReviewedSave(source) {
  if (source.includes('async function createMemoryReviewService(')) throw new Error('Reviewed memory transform already applied');
  const seam = 'function handleMemfsSyncedMemoryProtocolCommand(parsed, context3) {';
  if (source.split(seam).length !== 2) throw new Error('Reviewed memory command contract mismatch');
  const eager = '      await ensureMemfsSyncedForAgent(runtime, agentId);';
  if (source.split(eager).length !== 2) throw new Error('Reviewed memory sync gate contract mismatch');
  const runner = 'function createMemfsSyncedTaskRunner(parsed, runtime, runDetachedListenerTask2)';
  const caller = 'createMemfsSyncedTaskRunner(parsed, context3.runtime, context3.runDetachedListenerTask)';
  const enableBypass = 'typeof agentId !== "string" || command.type === "enable_memfs"';
  for (const anchor of [runner, caller, enableBypass]) if (source.split(anchor).length !== 2) throw new Error('Reviewed memory dispatch contract mismatch');
  source = source.replace(runner, runner.replace('Task2)', 'Task2, context3)'))
    .replace(caller, caller.replace('Task)', 'Task, context3)')).replace(enableBypass, 'typeof agentId !== "string"');
  source = source.replace(eager, () => `      let localList = false;
      let refusal;
      try {
        await Promise.resolve().then(() => (init_memory_filesystem2(), exports_memory_filesystem));
        const fs = await import("node:fs");
        const path = await import("node:path");
        const root = getScopedMemoryFilesystemRoot(agentId);
        const present = name => fs.lstatSync(path.join(root, ".git", name), { throwIfNoEntry: false });
        const locked = ["letta-memory-operation.lock", "index.lock", "HEAD.lock"].some(present);
        // Retained receipts alone no longer divert memory commands: only an
        // unresolved save, or a reviewed commit a pull could still rewrite.
        let retained = present("hearthside-reviewed-save") ? await hhReviewedSaveState(root, agentId) : "none";
        if (locked || retained !== "none") {
          let status = {};
          await hhMemoryOverviewSyncPaused(agentId, root, status);
          if (["busy", "review_blocked"].includes(status.status) && typeof memoryReviewRuntime === "function") {
            // Re-derive an interrupted reviewed save and reap provably abandoned
            // locks before refusing. Metadata only; working files are not touched.
            try { await memoryReviewRuntime({ type: "hearthside_memory_review_recover", request_id: String(command.request_id), agent_id: agentId }, runtime); } catch {}
            status = {};
            await hhMemoryOverviewSyncPaused(agentId, root, status);
            retained = present("hearthside-reviewed-save") ? await hhReviewedSaveState(root, agentId) : "none";
          }
          localList = command.type === "list_memory" && (retained !== "none" || status.status !== "clean");
          if (command.type !== "list_memory" && !["clean", "dirty", "conflict"].includes(status.status)) refusal = status.status === "busy" ? "Memory is busy. Wait for the current writer to finish." : "Memory is protected. Inspect the reviewed-save receipt and Git history before changing it.";
        }
      } catch { refusal = "Memory protection could not be verified. Inspect the local repository before trying again."; }
      if (refusal) {
        context3.safeSocketSend(context3.socket, { type: command.type + "_response", request_id: command.request_id, success: false, error: refusal, ...(command.type === "list_memory" ? { entries: [], done: true } : {}) }, "memory_protection_send_failed", "memory_protection");
        return;
      }
      if (!localList && command.type !== "enable_memfs") await ensureMemfsSyncedForAgent(runtime, agentId);`);
  // Function replacements: embedded source must never be read as $-patterns.
  return source.replace(seam, () => `${createMemoryReviewService.toString().replace(/\r\n/g, '\n')}\n${memoryReviewRuntime.toString().replace(/\r\n/g, '\n')}\nvar hhMemoryReviewService;\nvar hhMemoryReviewListener;\n${seam}
  if (["hearthside_memory_review_inventory", "hearthside_memory_review_propose", "hearthside_memory_review_apply", "hearthside_memory_review_outcome", "hearthside_memory_review_recover"].includes(parsed.type)) {
    context3.runDetachedListenerTask(parsed.type, async () => {
      let reply;
      try { reply = { success: true, result: await memoryReviewRuntime(parsed, context3.runtime) }; }
      catch (error) { reply = { success: false, error: error?.hhMemoryReviewSafe ? error.message : "Safe scoped memory review is unavailable. Check authorization, validation and the local repository before trying again." }; }
      context3.safeSocketSend(context3.socket, { type: parsed.type + "_response", request_id: parsed.request_id, review_protocol: 1, ...reply }, "memory_review_send_failed", "memory_review");
    });
    return true;
  }`);
}

async function memoryReviewRuntime(command, listener) {
  if (typeof command.request_id !== 'string' || typeof command.agent_id !== 'string' || !/^agent-[a-z0-9-]+$/i.test(command.agent_id)) throw new Error('Invalid scoped memory review request.');
  await Promise.resolve().then(() => (init_memory_filesystem2(), exports_memory_filesystem));
  await Promise.resolve().then(() => (init_backend2(), exports_backend));
  init_memory_git_hooks(); init_memory_operation();
  const owner = getBackend();
  // The service outlives a reconnect; always ask the listener serving this command.
  hhMemoryReviewListener = listener;
  if (!hhMemoryReviewService) hhMemoryReviewService = createMemoryReviewService({
    hooks: { 'pre-commit': PRE_COMMIT_HOOK_SCRIPT, 'post-commit': POST_COMMIT_HOOK_SCRIPT, 'letta-memory-constraints.cjs': MEMORY_CONSTRAINTS_VALIDATOR_SCRIPT },
    resolveScope: async agentId => {
      const owner = getBackend();
      const fs = await import('node:fs');
      const path = await import('node:path');
      let root;
      try {
        const rawRoot = getScopedMemoryFilesystemRoot(agentId);
        await hhMemoryOverviewSyncPaused(agentId, rawRoot, {});
        root = fs.realpathSync(rawRoot);
        if (process.platform === 'win32') root = path.resolve(root).toLowerCase();
      } catch { throw new Error('The authorized local memory repository is unavailable for safe review. Check the connection and try again.'); }
      if (owner !== getBackend()) throw new Error('Memory account changed. Start a new review.');
      return { owner, agentId, root };
    },
    isCurrent: scope => scope.owner === getBackend() && (process.platform === 'win32' ? scope.root.toLowerCase() === getScopedMemoryFilesystemRoot(scope.agentId).toLowerCase() : scope.root === getScopedMemoryFilesystemRoot(scope.agentId)),
    isBusy: scope => [...hhMemoryReviewListener.conversationRuntimes.values()].some(runtime => runtime.agentId === scope.agentId && (runtime.isProcessing || runtime.activeRunId)),
    acquire: scope => claimMemoryOperation(scope.root),
    localOnly: scope => scope.owner.capabilities.localMemfs && !scope.owner.capabilities.remoteMemfs,
    // The same process identity the runtime's own leases record and check.
    ownerRecord: async () => { const started = await getOwnProcessStartTime(); return typeof started === 'string' ? { started } : {}; },
    ownerRunning: owner => isSameProcessRunning({ pid: owner.pid, ...typeof owner.started === 'string' && { started: owner.started } }),
  });
  if (getBackend() !== owner) throw new Error('Memory account changed. Start a new review.');
  const service = await hhMemoryReviewService;
  if (getBackend() !== owner) throw new Error('Memory account changed. Start a new review.');
  switch (command.type) {
    case 'hearthside_memory_review_inventory': return service.inventory(command.agent_id);
    case 'hearthside_memory_review_propose': return service.propose(command.agent_id, command.token, command.paths);
    case 'hearthside_memory_review_apply': return service.apply(command.agent_id, command.token);
    case 'hearthside_memory_review_outcome': return service.outcome(command.agent_id, command.token);
    case 'hearthside_memory_review_recover': return service.recover(command.agent_id);
  }
}
