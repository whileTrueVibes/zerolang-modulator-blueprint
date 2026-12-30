#!/usr/bin/env node
// Portable Blueprint reproducibility check (M2.1.3).
// Rebuilds the project from tracked source files in a private temporary HOME,
// compares all committed sealed artifacts two-way (allowing only seal.mac in
// receipt.json to differ while still validating its format), and runs the
// unmodified scripts/zero-gate.mjs on the rebuilt project.

import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseObject } from './lib/strict-json.mjs';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FIXED_ARTIFACTS = [
  'app',
  'current.json',
  'project.json',
  'intent.md',
  'tests/public.json',
  'tests/fuzz.json',
];
const SOURCE_INPUTS = ['leaf.hex', 'spec-intent.md', 'tests.json'];
const MAC_RE = /^hmac-sha256:[0-9a-f]{64}$/;
const SHA_RE = /^sha256:[0-9a-f]{64}$/;

class CheckError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CheckError';
  }
}

function fail(message) {
  throw new CheckError(message);
}

function isExecutableFile(candidate) {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Resolve `zero` in the same order as scripts/zero-gate.mjs BEFORE overriding HOME.
function findZeroBinary() {
  const envBin = process.env.ZERO_BIN;
  if (envBin && isExecutableFile(envBin)) return resolve(envBin);

  const pathVar = process.env.PATH || '';
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'zero');
    if (isExecutableFile(candidate)) return resolve(candidate);
  }

  const fallback = join(homedir(), '.zerolang', 'bin', 'zero');
  if (isExecutableFile(fallback)) return resolve(fallback);

  fail('Cannot find `zero` CLI via ZERO_BIN, PATH, or ~/.zerolang/bin/zero. Install ZeroLang first.');
}

function walkRevisions(rootDir) {
  const revRoot = join(rootDir, 'revisions');
  let rootStat;
  try {
    rootStat = lstatSync(revRoot);
  } catch {
    fail(`Missing revisions directory in ${rootDir}`);
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    fail(`Invalid revisions directory in ${rootDir}: expected a regular directory`);
  }

  const files = [];
  const dirs = [];

  function walk(absDir, relPrefix) {
    const entries = readdirSync(absDir).sort();
    for (const name of entries) {
      const absPath = join(absDir, name);
      const relPath = `${relPrefix}/${name}`;
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        fail(`Unsupported symlink in revisions: ${relPath}`);
      }
      if (st.isDirectory()) {
        dirs.push(relPath);
        walk(absPath, relPath);
      } else if (st.isFile()) {
        files.push(relPath);
      } else {
        fail(`Unsupported non-regular entry in revisions: ${relPath}`);
      }
    }
  }

  walk(revRoot, 'revisions');
  return { files, dirs };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function diffReceiptValues(committed, rebuilt, fieldPath, diffs) {
  if (fieldPath === 'seal.mac') return;

  if (
    typeof committed !== typeof rebuilt ||
    (committed === null) !== (rebuilt === null) ||
    Array.isArray(committed) !== Array.isArray(rebuilt)
  ) {
    diffs.push(`${fieldPath || '<root>'}: type or value differs`);
    return;
  }

  if (Array.isArray(committed)) {
    if (committed.length !== rebuilt.length) {
      diffs.push(`${fieldPath}: array length ${committed.length} !== ${rebuilt.length}`);
      return;
    }
    for (let i = 0; i < committed.length; i++) {
      diffReceiptValues(committed[i], rebuilt[i], `${fieldPath}[${i}]`, diffs);
    }
    return;
  }

  if (isPlainObject(committed)) {
    const committedKeys = Object.keys(committed).sort();
    const rebuiltKeys = Object.keys(rebuilt).sort();
    for (const key of committedKeys) {
      if (!Object.hasOwn(rebuilt, key)) {
        diffs.push(`${fieldPath ? `${fieldPath}.${key}` : key}: unexpected extra field in committed receipt`);
      }
    }
    for (const key of rebuiltKeys) {
      if (!Object.hasOwn(committed, key)) {
        diffs.push(`${fieldPath ? `${fieldPath}.${key}` : key}: missing field in committed receipt`);
      }
    }
    for (const key of committedKeys) {
      if (Object.hasOwn(rebuilt, key)) {
        diffReceiptValues(committed[key], rebuilt[key], fieldPath ? `${fieldPath}.${key}` : key, diffs);
      }
    }
    return;
  }

  if (!Object.is(committed, rebuilt)) {
    diffs.push(`${fieldPath}: committed ${JSON.stringify(committed)} !== rebuilt ${JSON.stringify(rebuilt)}`);
  }
}

function compareReceiptJson(relPath, committedBytes, rebuiltBytes, mismatches) {
  let committed;
  try {
    committed = parseObject(committedBytes);
  } catch (err) {
    mismatches.push(`Receipt mismatch in ${relPath}: invalid committed JSON (${err.message})`);
    return;
  }

  let rebuilt;
  try {
    rebuilt = parseObject(rebuiltBytes);
  } catch (err) {
    mismatches.push(`Receipt mismatch in ${relPath}: invalid rebuilt JSON (${err.message})`);
    return;
  }

  let macValid = true;
  if (!isPlainObject(committed.seal) || typeof committed.seal.mac !== 'string' || !MAC_RE.test(committed.seal.mac)) {
    mismatches.push(`Invalid seal.mac format in ${relPath}: expected hmac-sha256:<64 lowercase hex chars>`);
    macValid = false;
  }
  if (!isPlainObject(rebuilt.seal) || typeof rebuilt.seal.mac !== 'string' || !MAC_RE.test(rebuilt.seal.mac)) {
    mismatches.push(`Invalid rebuilt seal.mac format in ${relPath}: expected hmac-sha256:<64 lowercase hex chars>`);
    macValid = false;
  }

  const diffs = [];
  diffReceiptValues(committed, rebuilt, '', diffs);
  for (const diff of diffs) {
    mismatches.push(`Receipt mismatch in ${relPath}: ${diff}`);
  }

  if (!macValid || diffs.length > 0) return;

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const committedText = decoder.decode(committedBytes);
  const rebuiltText = decoder.decode(rebuiltBytes);
  const needle = `"mac": ${JSON.stringify(rebuilt.seal.mac)}`;
  const firstIdx = rebuiltText.indexOf(needle);
  if (firstIdx === -1 || rebuiltText.indexOf(needle, firstIdx + 1) !== -1) {
    mismatches.push(`Receipt mismatch in ${relPath}: unable to isolate unique seal.mac token in rebuilt receipt`);
    return;
  }
  const normalizedRebuilt =
    rebuiltText.slice(0, firstIdx) +
    `"mac": ${JSON.stringify(committed.seal.mac)}` +
    rebuiltText.slice(firstIdx + needle.length);
  if (normalizedRebuilt !== committedText) {
    mismatches.push(`Receipt mismatch in ${relPath}: bytes outside seal.mac differ from rebuilt receipt`);
  }
}

function compareArtifacts(repoDir, rebuiltDir) {
  const mismatches = [];
  let comparedFiles = 0;

  for (const rel of FIXED_ARTIFACTS) {
    const committedPath = join(repoDir, rel);
    const rebuiltPath = join(rebuiltDir, rel);

    let committedStat;
    try {
      committedStat = lstatSync(committedPath);
    } catch {
      mismatches.push(`Missing committed artifact: ${rel}`);
      continue;
    }
    if (!committedStat.isFile() || committedStat.isSymbolicLink()) {
      mismatches.push(`Invalid committed artifact ${rel}: expected a regular file`);
      continue;
    }

    let rebuiltStat;
    try {
      rebuiltStat = lstatSync(rebuiltPath);
    } catch {
      mismatches.push(`Missing rebuilt artifact: ${rel}`);
      continue;
    }
    if (!rebuiltStat.isFile() || rebuiltStat.isSymbolicLink()) {
      mismatches.push(`Invalid rebuilt artifact ${rel}: expected a regular file`);
      continue;
    }

    const committedBytes = readFileSync(committedPath);
    const rebuiltBytes = readFileSync(rebuiltPath);
    comparedFiles += 1;
    if (Buffer.compare(committedBytes, rebuiltBytes) !== 0) {
      mismatches.push(`Artifact mismatch in ${rel}: bytes differ from rebuilt output`);
    }
  }

  const committedRev = walkRevisions(repoDir);
  const rebuiltRev = walkRevisions(rebuiltDir);

  const committedDirSet = new Set(committedRev.dirs);
  const rebuiltDirSet = new Set(rebuiltRev.dirs);
  for (const dir of rebuiltRev.dirs) {
    if (!committedDirSet.has(dir)) {
      mismatches.push(`Missing committed directory in revisions: ${dir}`);
    }
  }
  for (const dir of committedRev.dirs) {
    if (!rebuiltDirSet.has(dir)) {
      mismatches.push(`Extra committed directory in revisions: ${dir}`);
    }
  }

  const committedFileSet = new Set(committedRev.files);
  const rebuiltFileSet = new Set(rebuiltRev.files);
  for (const file of rebuiltRev.files) {
    if (!committedFileSet.has(file)) {
      mismatches.push(`Missing committed file in revisions: ${file}`);
    }
  }
  for (const file of committedRev.files) {
    if (!rebuiltFileSet.has(file)) {
      mismatches.push(`Extra committed file in revisions: ${file}`);
    }
  }

  for (const file of rebuiltRev.files) {
    if (!committedFileSet.has(file)) continue;
    const committedBytes = readFileSync(join(repoDir, file));
    const rebuiltBytes = readFileSync(join(rebuiltDir, file));
    comparedFiles += 1;
    if (/^revisions\/[^/]+\/receipt\.json$/.test(file)) {
      compareReceiptJson(file, committedBytes, rebuiltBytes, mismatches);
    } else if (Buffer.compare(committedBytes, rebuiltBytes) !== 0) {
      mismatches.push(`Artifact mismatch in ${file}: bytes differ from rebuilt output`);
    }
  }

  if (mismatches.length > 0) {
    fail(mismatches.join('\n'));
  }

  return comparedFiles;
}

function copyHexSources(repoDir, targetProject) {
  for (const relDir of ['', 'src']) {
    const srcDir = relDir ? join(repoDir, relDir) : repoDir;
    if (!existsSync(srcDir)) continue;
    const destDir = relDir ? join(targetProject, relDir) : targetProject;
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.hex')) {
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        copyFileSync(join(srcDir, entry.name), join(destDir, entry.name));
      }
    }
  }
}

function runCheck(repoDir) {
  if (!existsSync(repoDir) || !statSync(repoDir).isDirectory()) {
    fail(`Repository path is not a directory: ${repoDir}`);
  }

  const zeroBin = findZeroBinary();

  const lockPath = join(repoDir, 'toolchain.lock.json');
  if (!existsSync(lockPath)) {
    fail(`Missing toolchain.lock.json in ${repoDir}`);
  }
  let lock;
  try {
    lock = parseObject(readFileSync(lockPath));
  } catch (err) {
    fail(`Invalid toolchain.lock.json: ${err.message}`);
  }
  const expectedZeroVersion = lock.zero;
  if (typeof expectedZeroVersion !== 'string' || !expectedZeroVersion.trim()) {
    fail('Missing or invalid `zero` version in toolchain.lock.json');
  }

  for (const rel of [...SOURCE_INPUTS, 'scripts/zero-gate.mjs']) {
    if (!existsSync(join(repoDir, rel))) {
      fail(`Missing required repository file: ${rel}`);
    }
  }

  let tmpRoot = null;
  try {
    tmpRoot = mkdtempSync(join(tmpdir(), 'check-blueprint-'));
    chmodSync(tmpRoot, 0o700);
    const tmpHome = join(tmpRoot, 'home');
    const tmpSubTmp = join(tmpRoot, 'tmp');
    const tmpCache = join(tmpRoot, 'cache');
    const tmpInputs = join(tmpRoot, 'inputs');
    const tmpProject = join(tmpRoot, 'project');
    mkdirSync(tmpHome, { recursive: true, mode: 0o700 });
    mkdirSync(tmpSubTmp, { recursive: true, mode: 0o700 });
    mkdirSync(tmpCache, { recursive: true, mode: 0o700 });
    mkdirSync(tmpInputs, { recursive: true, mode: 0o700 });

    const childPath = [
      dirname(zeroBin),
      dirname(process.execPath),
      process.env.PATH || '',
      '/usr/bin:/bin',
    ]
      .filter(Boolean)
      .join(delimiter);

    const childEnv = {
      ...process.env,
      HOME: tmpHome,
      TMPDIR: tmpSubTmp,
      XDG_CACHE_HOME: tmpCache,
      ZERO_BIN: zeroBin,
      PATH: childPath,
    };

    const verRes = spawnSync(zeroBin, ['--version'], {
      cwd: tmpRoot,
      env: childEnv,
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    if (verRes.error || verRes.status !== 0) {
      fail(
        `Failed to run \`zero --version\` (expected ${expectedZeroVersion}): ${
          verRes.error?.message || verRes.stderr?.trim() || verRes.stdout?.trim() || `exit ${verRes.status}`
        }`
      );
    }
    const rawVersion = (verRes.stdout || '').replace(/\r?\n$/, '');
    const versionMatch =
      /^zero ((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))(?:\s+\(([a-z0-9_-]+)\))?$/.exec(
        rawVersion
      );
    if (!versionMatch) {
      fail(
        `zero version mismatch: expected ${expectedZeroVersion} (from toolchain.lock.json), found ${JSON.stringify(
          rawVersion
        )}`
      );
    }
    const foundVersion = versionMatch[1];
    if (foundVersion !== expectedZeroVersion) {
      fail(
        `zero version mismatch: expected ${expectedZeroVersion} (from toolchain.lock.json), found ${foundVersion}`
      );
    }

    for (const rel of SOURCE_INPUTS) {
      copyFileSync(join(repoDir, rel), join(tmpInputs, rel));
    }

    const newRes = spawnSync(zeroBin, ['new', tmpProject], {
      cwd: tmpRoot,
      env: childEnv,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
    });
    if (newRes.error || newRes.status !== 0) {
      fail(
        `\`zero new\` failed: ${
          newRes.error?.message || newRes.stderr?.trim() || newRes.stdout?.trim() || `exit ${newRes.status}`
        }`
      );
    }

    const writeRes = spawnSync(
      zeroBin,
      [
        'write',
        '--project',
        tmpProject,
        '--range',
        'leaf_main',
        '--leaf-file',
        join(tmpInputs, 'leaf.hex'),
        '--intent-file',
        join(tmpInputs, 'spec-intent.md'),
        '--tests-file',
        join(tmpInputs, 'tests.json'),
      ],
      {
        cwd: tmpProject,
        env: childEnv,
        encoding: 'utf8',
        maxBuffer: 2 * 1024 * 1024,
      }
    );
    if (writeRes.error || writeRes.status !== 0) {
      fail(
        `\`zero write\` failed: ${
          writeRes.error?.message || writeRes.stderr?.trim() || writeRes.stdout?.trim() || `exit ${writeRes.status}`
        }`
      );
    }

    const comparedFiles = compareArtifacts(repoDir, tmpProject);

    copyHexSources(repoDir, tmpProject);
    const gatePath = join(repoDir, 'scripts', 'zero-gate.mjs');
    const gateRes = spawnSync(process.execPath, [gatePath, tmpProject], {
      cwd: tmpProject,
      env: childEnv,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
    });
    if (gateRes.error || gateRes.status !== 0) {
      fail(
        `\`scripts/zero-gate.mjs\` failed on rebuilt project: ${
          gateRes.error?.message || gateRes.stderr?.trim() || gateRes.stdout?.trim() || `exit ${gateRes.status}`
        }`
      );
    }

    let gateReport;
    try {
      gateReport = parseObject(gateRes.stdout.trim());
    } catch (err) {
      fail(`Invalid JSON output from scripts/zero-gate.mjs: ${err.message}`);
    }
    if (
      gateReport.ok !== true ||
      gateReport.receipt !== 'verified' ||
      typeof gateReport.revision !== 'string' ||
      !SHA_RE.test(gateReport.revision)
    ) {
      fail(`Unexpected gate report from scripts/zero-gate.mjs: ${gateRes.stdout.trim()}`);
    }

    const current = parseObject(readFileSync(join(repoDir, 'current.json')));
    if (gateReport.revision !== current.digest) {
      fail(`Gate revision ${gateReport.revision} does not match current.json digest ${current.digest}`);
    }

    return {
      ok: true,
      check: 'blueprint-reproducibility/v1',
      repo: repoDir,
      zero_version: foundVersion,
      compared_files: comparedFiles,
      revision: gateReport.revision,
      receipt_digest: gateReport.receipt_digest,
      gate: gateReport.gate,
    };
  } finally {
    if (tmpRoot) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}

function main() {
  const repoDir = resolve(process.argv[2] || DEFAULT_REPO_ROOT);
  try {
    const report = runCheck(repoDir);
    console.log(JSON.stringify(report));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[check-blueprint FAIL] ${message}`);
    process.exitCode = 1;
  }
}

if (import.meta.main !== false) main();
