import {
  openSync, closeSync, readSync, fstatSync, lstatSync,
  readdirSync, realpathSync, constants,
} from 'node:fs';
import { isAbsolute, join, dirname } from 'node:path';
import { fail } from './runner-core.mjs';
import { parseObject } from './strict-json.mjs';

// Aligned size caps shared between the bounded file reader and parseObject().
export const EVIDENCE_LIMITS = Object.freeze({
  manifest: 4 * 1024 * 1024,
  inputs: 8 * 1024 * 1024,
  environment: 2 * 1024 * 1024,
  checks: 1 * 1024 * 1024,
  demo: 1 * 1024 * 1024,
  stepLog: 2 * 1024 * 1024,
  totalRun: 64 * 1024 * 1024,
});

export function limitForArtifact(relPath) {
  if (relPath === 'manifest.json') return EVIDENCE_LIMITS.manifest;
  if (relPath === 'inputs.json') return EVIDENCE_LIMITS.inputs;
  if (relPath === 'environment.json') return EVIDENCE_LIMITS.environment;
  if (relPath === 'checks.json') return EVIDENCE_LIMITS.checks;
  if (relPath.startsWith('demo/')) return EVIDENCE_LIMITS.demo;
  if (relPath.startsWith('steps/')) return EVIDENCE_LIMITS.stepLog;
  return EVIDENCE_LIMITS.stepLog;
}

export function safeEvidencePath(relPath, { allowManifest = false } = {}) {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    isAbsolute(relPath) ||
    relPath.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(relPath)
  ) {
    fail('INVALID_PATH', 1);
  }
  const parts = relPath.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || p === '.git')) {
    fail('INVALID_PATH', 1);
  }
  if (!allowManifest && relPath === 'manifest.json') {
    fail('INVALID_PATH', 1);
  }
  return relPath;
}

function checkOwnerAndMode(stat) {
  if (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0) {
    fail('EVIDENCE_MISMATCH', 1);
  }
}

export function checkEvidenceRoot(evidenceRoot) {
  if (typeof evidenceRoot !== 'string' || !isAbsolute(evidenceRoot)) {
    fail('INVALID_PATH', 1);
  }
  let stat;
  try {
    stat = lstatSync(evidenceRoot);
  } catch (error) {
    if (error?.code === 'ENOENT') fail('EVIDENCE_INCOMPLETE', 2);
    if (error?.code === 'ELOOP' || error?.code === 'ENOTDIR') fail('INVALID_PATH', 1);
    fail('EVIDENCE_INCOMPLETE', 2);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('INVALID_PATH', 1);
  let real;
  try {
    real = realpathSync(evidenceRoot);
  } catch {
    fail('INVALID_PATH', 1);
  }
  if (real !== evidenceRoot) fail('INVALID_PATH', 1);
  checkOwnerAndMode(stat);
  return stat;
}

export function checkPrivateDir(dirPath, { missingReason = 'EVIDENCE_INCOMPLETE', missingExit = 2 } = {}) {
  let stat;
  try {
    stat = lstatSync(dirPath);
  } catch (error) {
    if (error?.code === 'ENOENT') fail(missingReason, missingExit);
    if (error?.code === 'ELOOP' || error?.code === 'ENOTDIR') fail('INVALID_PATH', 1);
    fail(missingReason, missingExit);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('INVALID_PATH', 1);
  checkOwnerAndMode(stat);
  return stat;
}

export function checkAncestorChain(runDir, relPath) {
  const dirPart = dirname(relPath);
  if (dirPart === '.') return;
  let current = runDir;
  for (const segment of dirPart.split('/')) {
    current = join(current, segment);
    checkPrivateDir(current, { missingReason: 'EVIDENCE_INCOMPLETE', missingExit: 2 });
  }
}

export function inspectRunRoot(runDir) {
  let entries;
  try {
    entries = readdirSync(runDir);
  } catch (error) {
    if (error?.code === 'ENOENT') fail('EVIDENCE_INCOMPLETE', 2);
    if (error?.code === 'ENOTDIR' || error?.code === 'ELOOP') fail('INVALID_PATH', 1);
    fail('EVIDENCE_INCOMPLETE', 2);
  }
  const top = new Set(entries);
  const manifestPath = join(runDir, 'manifest.json');
  if (top.has('manifest.json')) {
    let st;
    try {
      st = lstatSync(manifestPath);
    } catch (error) {
      if (error?.code === 'ENOENT') fail('EVIDENCE_INCOMPLETE', 2);
      fail('INVALID_PATH', 1);
    }
    if (st.isSymbolicLink() || !st.isFile()) fail('INVALID_PATH', 1);
  } else {
    fail('EVIDENCE_INCOMPLETE', 2);
  }
  if (top.has('.lock') || top.has('manifest.pending')) {
    fail('RUN_CONFLICT', 2);
  }
  return { manifestPath, top };
}

export function readRegularFileBounded(absPath, maxBytes, hooks = {}) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd;
  try {
    fd = openSync(absPath, flags);
  } catch (error) {
    if (error?.code === 'ENOENT') fail('EVIDENCE_INCOMPLETE', 2);
    if (['ELOOP', 'EISDIR', 'ENXIO', 'ENOTDIR'].includes(error?.code)) fail('INVALID_PATH', 1);
    fail('EVIDENCE_INCOMPLETE', 2);
  }
  try {
    const st1 = fstatSync(fd);
    if (!st1.isFile()) fail('INVALID_PATH', 1);
    checkOwnerAndMode(st1);
    if (st1.size > maxBytes) fail('EVIDENCE_INCOMPLETE', 2);

    // In-process test seam for simulating concurrent file mutation (TOCTOU).
    if (typeof hooks._afterOpen === 'function') {
      hooks._afterOpen({ absPath, fd, st1 });
    }

    const chunks = [];
    let total = 0;
    const chunkSize = 64 * 1024;
    for (;;) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const n = readSync(fd, buf, 0, chunkSize, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) fail('EVIDENCE_INCOMPLETE', 2);
      chunks.push(n === chunkSize ? buf : buf.subarray(0, n));
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);

    const st2 = fstatSync(fd);
    let stPath;
    try {
      stPath = lstatSync(absPath);
    } catch {
      fail('EVIDENCE_MISMATCH', 1);
    }
    if (
      bytes.length !== st1.size ||
      st2.size !== st1.size ||
      st2.mtimeMs !== st1.mtimeMs ||
      st2.ctimeMs !== st1.ctimeMs ||
      stPath.isSymbolicLink() ||
      !stPath.isFile() ||
      stPath.dev !== st1.dev ||
      stPath.ino !== st1.ino
    ) {
      fail('EVIDENCE_MISMATCH', 1);
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function walkRunDirectory(runDir) {
  const files = new Set();
  const walk = prefix => {
    const dir = prefix ? join(runDir, prefix) : runDir;
    let names;
    try {
      names = readdirSync(dir);
    } catch {
      fail('EVIDENCE_INCOMPLETE', 2);
    }
    for (const name of names) {
      const rel = prefix ? `${prefix}/${name}` : name;
      safeEvidencePath(rel, { allowManifest: true });
      const abs = join(runDir, rel);
      let stat;
      try {
        stat = lstatSync(abs);
      } catch {
        fail('EVIDENCE_MISMATCH', 1);
      }
      if (stat.isSymbolicLink()) fail('INVALID_PATH', 1);
      if (stat.isDirectory()) {
        checkOwnerAndMode(stat);
        walk(rel);
      } else if (stat.isFile()) {
        checkOwnerAndMode(stat);
        files.add(rel);
      } else {
        fail('INVALID_PATH', 1);
      }
    }
  };
  walk('');
  return files;
}

export function parseEvidenceJson(bytes, limit) {
  try {
    return parseObject(bytes, limit);
  } catch {
    fail('EVIDENCE_INCOMPLETE', 2);
  }
}

export function decodeUtf8Strict(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail('EVIDENCE_INCOMPLETE', 2);
  }
}
