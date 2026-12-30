#!/usr/bin/env node
// Atomic ZeroLang + Modulator verification gate (v0.2.0)
// Enforces 6 invariants in a single deterministic check:
//   1. intent.md is authored (no starter template placeholder)
//   2. Every *.hex file passes `zero lint` (catches ruler/offset/branch comment errors)
//   3. Authored leaf.hex bytes match the currently published range bytes in `app` (no unpublished .hex drift)
//   4. `zero verify --project . --full --json` passes (ELF/Wasm hardening, ranges, syscall proofs, exceptions audit)
//   5. `zero test --project .` passes WITH `recorded_cases >= 1` and `executed === true`
//   6. `zero receipt --project .` passes (intent.md, tests, and app match signed revision receipt)

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { parseObject, receiptLimit, validReceipt } from './lib/strict-json.mjs';

const projectDir = resolve(process.argv[2] || process.cwd());

function findZeroBinary() {
  const envBin = process.env.ZERO_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const which = spawnSync('sh', ['-c', 'command -v zero'], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  const fallback = join(homedir(), '.zerolang', 'bin', 'zero');
  if (existsSync(fallback)) return fallback;
  fail('Cannot find `zero` CLI on PATH or ~/.zerolang/bin/zero. Install ZeroLang first.');
}

function fail(msg, details = null) {
  console.error(`[zero-gate FAIL] ${msg}`);
  if (details) console.error(typeof details === 'string' ? details : JSON.stringify(details, null, 2));
  process.exit(1);
}

export function parseOutput(raw, limit) {
  try {
    return parseObject(raw, limit);
  } catch {
    return null;
  }
}

function runZero(zeroBin, args) {
  const limit = args[0] === 'receipt' ? receiptLimit : 2 * 1024 * 1024;
  const res = spawnSync(zeroBin, args, {cwd:projectDir, maxBuffer:limit});
  const json = parseOutput(res.stdout, limit);
  return {status:res.error ? 1 : res.status ?? 1, json,
    stdout:res.stdout?.toString('utf8') ?? '', stderr:res.stderr?.toString('utf8') ?? ''};
}

export function publicCaseCount(status, result) {
  if (status !== 0 || result?.ok !== true || result.executed !== true) return null;
  if ('code' in result && result.code !== 'verified') return null;

  const legacy = 'recorded_cases' in result;
  const current = 'cases' in result || 'passed' in result;
  const count = legacy ? result.recorded_cases : result.cases;
  if (!Number.isSafeInteger(count) || count < 1) return null;
  // ZeroLang 0.20 reports individual results outside agent mode.
  if (Array.isArray(result.cases)) {
    if (!legacy || 'passed' in result || result.cases.length !== count) return null;
    return result.cases.every(entry => entry?.ok === true) ? count : null;
  }
  // A legacy total cannot rescue an incomplete or contradictory current report.
  if (current && (result.cases !== count || result.passed !== count)) return null;
  return count;
}

if (import.meta.main !== false) main();

function main() {
  const zeroBin = findZeroBinary();

  // 1. Check project structure & intent.md authoring
  const intentPath = join(projectDir, 'intent.md');
  if (!existsSync(intentPath)) {
    fail('Missing `intent.md` in project root.');
  }
  const intentText = readFileSync(intentPath, 'utf8').trim();
  if (!intentText || intentText.includes('Replace this paragraph with what this program prints')) {
    fail('`intent.md` still contains the unedited starter placeholder. Write your specification in `spec-intent.md` and test cases in `tests.json` (do NOT hand-edit `intent.md` or `tests/public.json` directly), then publish with `zero write --project . --range leaf_main --leaf-file leaf.hex --intent-file spec-intent.md --tests-file tests.json`.');
  }

  // 2. Lint every *.hex file in project root (and src/ if present)
  const hexFiles = [];
  for (const dir of [projectDir, join(projectDir, 'src')]) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.hex')) {
        hexFiles.push(join(dir, entry.name));
      }
    }
  }
  if (hexFiles.length === 0) {
    fail('No `.hex` source file found (expected `leaf.hex` or `src/*.hex`). Author machine code in `.hex` rather than mutating binaries directly.');
  }

  for (const hexFile of hexFiles) {
    const lint = runZero(zeroBin, ['lint', '--file', hexFile, '--json']);
    if (lint.status !== 0 || (lint.json && lint.json.ok === false)) {
      fail(`Hex lint failed on ${hexFile}. Fix ruler offsets, branch comments, or encodings (try \`zero fmt --file ${hexFile}\` or \`zero lint-offsets\`).`, lint.json || lint.stderr || lint.stdout);
    }
  }

  // 3. Check `zero receipt --project .` first so artifact tampering / drift is caught clearly
  const receipt = runZero(zeroBin, ['receipt', '--project', projectDir]);
  if (receipt.status !== 0 || !receipt.json?.ok) {
    fail('`zero receipt --project .` failed: current workspace artifacts do not match the published receipt. Publish pending changes via `zero write`.', receipt.json?.code);
  }

  if (!validReceipt(receipt.json)) fail('Invalid authenticated receipt report.');
  const { revision, receipt_digest, ranges, cases } = receipt.json;

  // 4. If single-range leaf.hex exists, verify packed bytes match the published range in `app`
  const primaryLeaf = join(projectDir, 'leaf.hex');
  if (existsSync(primaryLeaf)) {
    const obs = runZero(zeroBin, ['observe', '--project', projectDir]);
    if (obs.status !== 0 || !obs.json?.ok) {
      fail('`zero observe --project .` failed.', obs.json || obs.stderr || obs.stdout);
    }
    const tmpDir = mkdtempSync(join(tmpdir(), 'zero-gate-'));
    try {
      const outBin = join(tmpDir, 'leaf.bin');
      const packed = runZero(zeroBin, ['pack', '--file', primaryLeaf, '--out', outBin]);
      if (packed.status !== 0) {
        fail('`zero pack --file leaf.hex` failed.', packed.json || packed.stderr || packed.stdout);
      }
      const diskHex = Array.from(readFileSync(outBin), (b) => b.toString(16).padStart(2, '0')).join(' ');
      const publishedHex = (obs.json.bytes_hex || '').trim().toLowerCase();
      if (diskHex !== publishedHex) {
        fail(`Unpublished edits in \`leaf.hex\`: disk bytes (${diskHex.length ? diskHex.split(' ').length : 0}B) differ from published range \`${obs.json.range_id}\` (${obs.json.used_length}B). Run \`zero write --project . --range ${obs.json.range_id} --leaf-file leaf.hex\`.`);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 5. Full verification (`zero verify --project . --full --json`)
  const verify = runZero(zeroBin, ['verify', '--project', projectDir, '--full', '--json']);
  if (verify.status !== 0 || !verify.json?.ok) {
    fail('`zero verify --project . --full` failed.', verify.json || verify.stderr || verify.stdout);
  }

  // 6. Public test execution (`zero test --project .`) with non-zero recorded cases
  const test = runZero(zeroBin, ['test', '--project', projectDir]);
  const recordedCases = publicCaseCount(test.status, test.json);
  if (recordedCases === null) {
    fail("Expected successful execution of at least one public test with all cases passing.", test.json || test.stderr || test.stdout);
  }

  if (ranges !== verify.json.verified_ranges || cases !== recordedCases) fail('Receipt counts disagree with verification.');
  console.log(
    JSON.stringify({
      ok: true,
      gate: 'zero-gate/v0.2.0',
      project: projectDir,
      verified_ranges: verify.json.verified_ranges,
      unsafe_bytes: verify.json.audit?.unsafe_bytes ?? 0,
      recorded_cases: recordedCases,
      receipt: 'verified',
      receipt_contract_version: 1,
      revision,
      receipt_digest,
    })
  );
}
