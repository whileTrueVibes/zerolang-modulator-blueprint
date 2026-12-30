import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, lstatSync, readdirSync, realpathSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { remaining, checkpoint } from './runner-lifecycle.mjs';
import { digest, fail, safePath } from './runner-core.mjs';
import { createOwnershipController } from './process-ownership.mjs';
export const gitEnv = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1' };
export function git(repo, argv, binary = false, input) {
  checkpoint();
  const r = spawnSync('/usr/bin/git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', repo, ...argv], { env: gitEnv, encoding: binary ? undefined : 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: remaining(), killSignal: 'SIGKILL', input });
  checkpoint();
  if (r.error) fail(r.error.code === 'ENOENT' ? 'TOOL_UNAVAILABLE' : 'INCOMPLETE_RUN');
  if (r.status !== 0) fail('UNSUPPORTED_INPUT');
  return binary ? r.stdout : r.stdout.trim();
}
export function launchIdentity(request) {
  try { realpathSync(request.repo); } catch { fail('INVALID_ARGUMENT', 64); }
  if (realpathSync(request.repo) !== request.repo || git(request.repo, ['rev-parse', '--show-toplevel']) !== request.repo) fail('INVALID_ARGUMENT', 64);
  const format = git(request.repo, ['rev-parse', '--show-object-format']);
  let type;
  try { type = git(request.repo, ['cat-file', '-t', request.sha]); } catch (e) { if (e.reason === 'UNSUPPORTED_INPUT') fail('INVALID_ARGUMENT', 64); throw e; }
  if (request.sha.length !== (format === 'sha256' ? 64 : 40) || type !== 'commit') fail('INVALID_ARGUMENT', 64);
  if (git(request.repo, ['rev-parse','HEAD']) !== request.sha) fail('SHA_MISMATCH', 1);
}
export function identity(request, initial = true) {
  const reason = initial ? 'SHA_MISMATCH' : 'INPUT_CHANGED';
  try {
    if (realpathSync(request.repo) !== request.repo || git(request.repo, ['rev-parse', '--show-toplevel']) !== request.repo) fail('INVALID_ARGUMENT', 64);
    const format = git(request.repo, ['rev-parse', '--show-object-format']);
    if (request.sha.length !== (format === 'sha256' ? 64 : 40) || git(request.repo, ['cat-file', '-t', request.sha]) !== 'commit') fail('INVALID_ARGUMENT', 64);
    const head = git(request.repo, ['rev-parse', 'HEAD']);
    if (head !== request.sha) fail(reason, 1);
    const status = git(request.repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], true);
    if (status.length) fail(initial ? 'DIRTY_SOURCE' : 'INPUT_CHANGED', initial ? 2 : 1);
    // status honors assume-unchanged; compare actual tracked bytes and modes too.
    const entries = tree(request.repo, request.sha);
    for (const e of entries) {
      checkpoint();
      const path = join(request.repo, e.path); let s;
      try { s = lstatSync(path); } catch { fail(initial ? 'UNSUPPORTED_INPUT' : 'INPUT_CHANGED', initial ? 2 : 1); }
      if (!s.isFile() || ((s.mode & 0o111) ? '100755' : '100644') !== e.mode || digest(readFileSync(path)) !== e.sha256) fail(initial ? 'DIRTY_SOURCE' : 'INPUT_CHANGED', initial ? 2 : 1);
    }
    return { commit_oid: head, tree_oid: git(request.repo, ['rev-parse', request.sha + '^{tree}']), entries, input_digest: manifestDigest(entries) };
  } catch (error) {
    if (!initial) {
      if (error?.reason === 'INCOMPLETE_RUN') throw error;
      fail('INPUT_CHANGED', 1);
    }
    throw error;
  }
}
// One binary-safe cat-file process per tree/snapshot, rather than per blob.
// Bound the batch to 64 MiB; over-limit repositories fail closed.
export function parseBlobBatch(raw, oids) {
  const blobs = new Map(); let offset = 0;
  for (const oid of oids) {
    checkpoint();
    const end = raw.indexOf(10, offset);
    if (end < 0) fail('UNSUPPORTED_INPUT');
    const header = raw.subarray(offset,end).toString('ascii').split(' ');
    if (header.length !== 3 || header[0] !== oid || header[1] !== 'blob' || !/^(0|[1-9][0-9]*)$/.test(header[2])) fail('UNSUPPORTED_INPUT');
    const size = Number(header[2]); offset = end + 1;
    if (!Number.isSafeInteger(size) || size > raw.length - offset - 1 || raw[offset + size] !== 10) fail('UNSUPPORTED_INPUT');
    blobs.set(oid, raw.subarray(offset,offset+size)); offset += size + 1;
  }
  if (offset !== raw.length) fail('UNSUPPORTED_INPUT');
  return blobs;
}
export function readBlobs(repo, entries) {
  const oids = [...new Set(entries.map(e => e.blob_id))];
  if (!oids.every(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id))) fail('UNSUPPORTED_INPUT');
  if (!oids.length) return new Map();
  return parseBlobBatch(git(repo,['cat-file','--batch'],true,oids.join('\n')+'\n'),oids);
}
export function tree(repo, sha) {
  const raw = git(repo, ['ls-tree', '-rz', '--full-tree', sha], true);
  const entries = raw.toString('utf8').split('\0').filter(Boolean).map(line => {
    checkpoint();
    const tab = line.indexOf('\t'), [mode, type, oid] = line.slice(0, tab).split(' '), path = safePath(line.slice(tab + 1));
    if (!['100644', '100755'].includes(mode) || type !== 'blob' || Buffer.from(line).includes(Buffer.from('\ufffd'))) fail('UNSUPPORTED_INPUT');
    return { path, mode, blob_id:oid };
  });
  const blobs = readBlobs(repo, entries);
  for (const e of entries) {
    checkpoint();
    const bytes = blobs.get(e.blob_id);
    if (bytes.subarray(0,100).toString().startsWith('version https://git-lfs.github.com/spec/v1')) fail('UNSUPPORTED_INPUT');
    e.sha256 = digest(bytes);
  }
  return entries.sort((a,b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}
export const manifestDigest = entries => digest(entries.map(e => JSON.stringify([e.path, e.mode, e.sha256]) + '\n').join(''));
export function snapshot(repo, entries, target) {
  checkpoint();
  const blobs = readBlobs(repo, entries);
  mkdirSync(target, { mode: 0o700 });
  for (const e of entries) {
    checkpoint();
    const path = join(target, safePath(e.path)); mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, blobs.get(e.blob_id), { flag: 'wx', mode: e.mode === '100755' ? 0o755 : 0o644 });
  }
  checkSnapshot(target, entries);
}
export function inventory(root, prefix = '') {
  checkpoint();
  const out = [];
  for (const name of readdirSync(join(root, prefix))) {
    checkpoint();
    const path = prefix ? prefix + '/' + name : name; safePath(path);
    const stat = lstatSync(join(root, path));
    if (stat.isSymbolicLink()) fail('UNSUPPORTED_INPUT');
    if (stat.isDirectory()) out.push(...inventory(root, path));
    else if (stat.isFile()) out.push({ path, mode: stat.mode & 0o111 ? '100755' : '100644', sha256: digest(readFileSync(join(root, path))) });
    else fail('UNSUPPORTED_INPUT');
  }
  return out.sort((a,b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}
export function checkSnapshot(root, entries) { if (manifestDigest(inventory(root)) !== manifestDigest(entries)) fail('INPUT_CHANGED', 1); }
export async function execute(executable, argv, { cwd, env, timeout = 120000, limit = 2 * 1024 * 1024, signal, _ownership } = {}) {
  timeout = remaining(timeout);
  const started_utc = new Date().toISOString(), started = performance.now();
  const forceFinishMs = _ownership?.forceFinishMs ?? 1000;
  return await new Promise(resolve => {
    let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), incomplete = false, unavailable = false, error_code = null, done = false, finishing = false, forceTimer;
    let cleanup_verified = true, cleanup_reason = null;
    const child = spawn(executable, argv, { cwd, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const ownership = child.pid ? createOwnershipController(child.pid, _ownership) : null;
    child.once('exit', () => { ownership?.markLeaderExited(); });
    const terminate = () => {
      if (done) return;
      incomplete = true;
      if (ownership) {
        const res = ownership.verifyAndSignal('SIGKILL');
        if (!res.ownership_verified) {
          cleanup_verified = false;
          cleanup_reason = res.reason;
        }
      }
      forceTimer ??= setTimeout(() => {
        child.unref();
        void finish(null, ownership?.ownershipFailed ? null : 'SIGKILL');
      }, forceFinishMs);
    };
    const timer = setTimeout(terminate, Math.max(1, timeout));
    const abort = () => terminate();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) terminate();
    for (const channel of ['stdout', 'stderr']) child[channel]?.on('data', data => {
      let buf = channel === 'stdout' ? stdout : stderr;
      if (buf.length + data.length > limit) terminate();
      buf = Buffer.concat([buf, data.subarray(0, Math.max(0, limit - buf.length))]);
      if (channel === 'stdout') stdout = buf; else stderr = buf;
    });
    async function finish(exit_code, childSignal) {
      if (done || finishing) return;
      finishing = true;
      clearTimeout(timer);
      clearTimeout(forceTimer);
      signal?.removeEventListener('abort', abort);
      if (ownership) {
        const clean = await ownership.finalizeCleanup({ waitMs: 300, signal: 'SIGKILL' });
        if (!clean.cleanup_verified) {
          cleanup_verified = false;
          cleanup_reason = clean.cleanup_reason;
          incomplete = true;
        }
      }
      done = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        exit_code,
        signal: childSignal,
        incomplete,
        unavailable,
        error_code,
        cleanup_verified,
        cleanup_reason,
        stdout_bytes: stdout,
        stdout: stdout.toString('utf8'),
        stderr: stderr.toString('utf8'),
        started_utc,
        finished_utc: new Date().toISOString(),
        duration_ms: Math.round(performance.now() - started),
      });
    }
    child.on('error', err => {
      error_code = err.code;
      unavailable = err.code === 'ENOENT' || err.code === 'EACCES';
      incomplete = !unavailable;
      if (ownership) ownership.verifyAndSignal('SIGKILL');
      void finish(null, null);
    });
    child.on('close', (code, sig) => { void finish(code, sig); });
  });
}
export function privateFile(path, value) { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); writeFileSync(path, value, { flag: 'wx', mode: 0o600 }); chmodSync(path, 0o600); }
