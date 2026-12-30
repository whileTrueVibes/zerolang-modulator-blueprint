import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync,
  rmSync, renameSync, existsSync, lstatSync, readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createEvidenceVerifier, verifyEvidence } from '../scripts/lib/evidence-verify.mjs';
import { readRegularFileBounded, EVIDENCE_LIMITS } from '../scripts/lib/evidence-io.mjs';
import { digest } from '../scripts/lib/runner-core.mjs';
import { inventory } from '../scripts/lib/runner-io.mjs';
import {
  SYNTH_RUN_ID,
  SYNTH_DEMO_COMMIT,
  createSyntheticEnvironment,
  writeSyntheticBundle,
  tamperAndRehash,
  runVerifierCli,
  runVerifierInProcess,
  copyRunnerForControlTest,
} from './helpers/evidence-fixture.mjs';

function assertCliShape(obj, expectedVerdict, expectedReason, expectedExit) {
  assert.deepEqual(
    Object.keys(obj).sort(),
    ['evidence_relpath', 'exit_code', 'reason', 'run_id', 'schema_version', 'verdict']
  );
  assert.equal(obj.schema_version, 1);
  assert.equal(obj.verdict, expectedVerdict);
  assert.equal(obj.reason, expectedReason);
  assert.equal(obj.exit_code, expectedExit);
}

// ============================================================================
// T33: Clean synthetic blueprint evidence verifies (CLI + Library API)
// ============================================================================
test('T33 clean synthetic blueprint evidence verifies via CLI (6 fields) and Library API (manifest_digest)', t => {
  const ctx = createSyntheticEnvironment(t);
  const cli = runVerifierCli(ctx.argv, ctx.fakeHome);
  assert.equal(cli.status, 0, `stderr=${cli.stderr} stdout=${cli.stdout}`);
  assert.equal(cli.stderr, '');
  assertCliShape(cli.json, 'VERIFIED', 'LOCAL_ONLY', 0);
  assert.equal(cli.json.run_id, ctx.runId);
  assert.equal(cli.json.evidence_relpath, `${ctx.runId}/manifest.json`);

  const lib = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
  assertCliShape(lib.cli, 'VERIFIED', 'LOCAL_ONLY', 0);
  assert.equal(lib.manifest_digest, ctx.bundle.manifestDigest);
  assert.equal(Object.isFrozen(lib.verified_manifest), true);
  assert.equal(lib.verified_manifest.run_id, ctx.runId);
});

// ============================================================================
// Stage 1 & 2: Arguments and Git repo/commit validation
// ============================================================================
test('Stage 1 invalid CLI arguments return USAGE / INVALID_ARGUMENT (64)', t => {
  const ctx = createSyntheticEnvironment(t);
  const badArgvs = [
    [],
    ctx.argv.slice(0, 8),
    [...ctx.argv, '--extra', '1'],
    ['--run-id', 'NOT-A-UUID', ...ctx.argv.slice(2)],
    ['--run-id', 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE', ...ctx.argv.slice(2)],
    ['--run-id', ctx.runId, '--repo', 'relative/repo', ...ctx.argv.slice(4)],
    ['--run-id', ctx.runId, '--repo', ctx.repoDir, '--profile', 'other', ...ctx.argv.slice(6)],
    ['--run-id', ctx.runId, '--repo', ctx.repoDir, '--profile', 'blueprint', '--sha', 'HEAD', '--control', ctx.controlId],
    ['--run-id', ctx.runId, '--repo', ctx.repoDir, '--profile', 'blueprint', '--sha', ctx.sha, '--control', '../bad'],
    [...ctx.argv, '--repo', ctx.repoDir],
  ];
  for (const argv of badArgvs) {
    const res = verifyEvidence(argv);
    assertCliShape(res.cli, 'USAGE', 'INVALID_ARGUMENT', 64);
  }
});

test('Stage 2 non-git repo and non-commit SHA return USAGE / INVALID_ARGUMENT (64)', t => {
  const ctx = createSyntheticEnvironment(t);
  const notGit = join(ctx.base, 'not-git');
  mkdirSync(notGit, { mode: 0o700 });
  const r1 = runVerifierInProcess(
    ['--run-id', ctx.runId, '--repo', notGit, '--profile', 'blueprint', '--sha', ctx.sha, '--control', ctx.controlId],
    ctx.fakeHome,
    verifyEvidence
  );
  assertCliShape(r1.cli, 'USAGE', 'INVALID_ARGUMENT', 64);

  // Tree OID is not a commit
  const r2 = runVerifierInProcess(
    ['--run-id', ctx.runId, '--repo', ctx.repoDir, '--profile', 'blueprint', '--sha', ctx.treeOid, '--control', ctx.controlId],
    ctx.fakeHome,
    verifyEvidence
  );
  assertCliShape(r2.cli, 'USAGE', 'INVALID_ARGUMENT', 64);
});

// ============================================================================
// Stage 3 & 4: Controls, Self-Pinning (verify-evidence.mjs), R2, Published D4
// ============================================================================
test('Stage 3 missing control returns CONTROL_MISSING (2) and R2 prior commit returns CONTROL_DRIFT (2)', t => {
  const ctx = createSyntheticEnvironment(t, { withPriorCommit: true });
  const missing = runVerifierInProcess(
    ['--run-id', ctx.runId, '--repo', ctx.repoDir, '--profile', 'blueprint', '--sha', ctx.sha, '--control', 'no-such-ctrl'],
    ctx.fakeHome,
    verifyEvidence
  );
  assertCliShape(missing.cli, 'BLOCKED', 'CONTROL_MISSING', 2);

  const prior = runVerifierInProcess(
    ['--run-id', ctx.runId, '--repo', ctx.repoDir, '--profile', 'blueprint', '--sha', ctx.priorSha, '--control', ctx.controlId],
    ctx.fakeHome,
    verifyEvidence
  );
  assertCliShape(prior.cli, 'BLOCKED', 'CONTROL_DRIFT', 2);
});

for (const fault of ['missing-file', 'unlisted-in-ref', 'tampered-hash']) {
  test(`Stage 3 self-pinning loadControl rejects verify-evidence.mjs fault (${fault}) with CONTROL_DRIFT (2)`, async t => {
    const { base, runnerCopy } = copyRunnerForControlTest(t);
    const fakeHome = join(base, 'home');
    const targetRepo = join(base, 'repo');
    const evidence = join(base, 'evidence');
    mkdirSync(fakeHome, { mode: 0o700 });
    mkdirSync(targetRepo, { mode: 0o700 });
    mkdirSync(evidence, { mode: 0o700 });

    const runnerFiles = inventory(join(runnerCopy, 'scripts/lib'))
      .map(e => ({ ...e, path: 'scripts/lib/' + e.path }))
      .concat(
        inventory(join(runnerCopy, 'schemas')).map(e => ({ ...e, path: 'schemas/' + e.path })),
        ...['scripts/verify-runner.mjs', 'scripts/verify-evidence.mjs'].map(p => ({
          path: p,
          mode: (lstatSync(join(runnerCopy, p)).mode & 0o111) ? '100755' : '100644',
          sha256: digest(readFileSync(join(runnerCopy, p))),
        }))
      );

    const policy = { verified_ranges: 1, cases: [{ name: 'empty', stdin_hex: '', stdout: '0\n', exit: 0 }], require_audit: false };
    const tools = { node: { path: '/opt/synth/bin/node', sha256: '1'.repeat(64), version: 'v24.24.0' } };
    const ref = {
      schema_version: 1, trust: 'local-reviewed', baseline: 'candidate',
      repo_id: 'synth', profile: 'published', policy_id: 'p1', policy,
      policy_digest: digest(JSON.stringify(policy)), tools, toolchain_digest: digest(JSON.stringify(tools)),
      files: [{ path: 'package.json', mode: '100644', sha256: '1'.repeat(64) }],
      runner_files: fault === 'unlisted-in-ref' ? runnerFiles.filter(e => e.path !== 'scripts/verify-evidence.mjs') : runnerFiles,
    };

    const cfgRoot = join(fakeHome, '.config/zero-blueprint');
    mkdirSync(join(cfgRoot, 'controls/pin-test'), { recursive: true, mode: 0o700 });
    writeFileSync(join(cfgRoot, 'registry.json'), JSON.stringify({
      evidence_root: evidence,
      repositories: [{ repo_id: 'synth', root: targetRepo, profile: 'published', controls: ['pin-test'] }],
    }), { mode: 0o600 });
    writeFileSync(join(cfgRoot, 'controls/pin-test/reference.json'), JSON.stringify(ref), { mode: 0o600 });

    if (fault === 'missing-file') rmSync(join(runnerCopy, 'scripts/verify-evidence.mjs'));
    if (fault === 'tampered-hash') writeFileSync(join(runnerCopy, 'scripts/verify-evidence.mjs'), '// tampered\n');

    const mod = await import(pathToFileURL(join(runnerCopy, 'scripts/lib/runner-controls.mjs')).href);
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      assert.throws(
        () => mod.loadControl({ repo: targetRepo, profile: 'published', control: 'pin-test' }),
        e => e.reason === 'CONTROL_DRIFT' && e.exit === 2
      );
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    }
  });
}

test('D4 published profile blocks with EVALUATOR_UNAVAILABLE (2) even on green synthetic evidence', t => {
  const ctx = createSyntheticEnvironment(t, { profile: 'published', requireAudit: false });
  const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
  assertCliShape(res.cli, 'BLOCKED', 'EVALUATOR_UNAVAILABLE', 2);
});

// ============================================================================
// T22: Missing, incomplete, malformed, schema-invalid, and oversized evidence
// ============================================================================
test('T22 missing run directory, empty dir, lock-only dir, and pending-only dir return EVIDENCE_INCOMPLETE (2)', t => {
  const ctx = createSyntheticEnvironment(t);
  // 1. Missing run dir
  rmSync(ctx.bundle.runDir, { recursive: true, force: true });
  assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);

  // 2a. Empty run dir
  mkdirSync(ctx.bundle.runDir, { mode: 0o700 });
  assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);

  // 2b. Lock-only partial write
  writeFileSync(join(ctx.bundle.runDir, '.lock'), 'running\n', { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
  rmSync(join(ctx.bundle.runDir, '.lock'));

  // 3. manifest.pending without manifest.json
  writeFileSync(join(ctx.bundle.runDir, 'manifest.pending'), '{}\n', { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
});

for (const kind of [
  'truncated', 'duplicate-key', 'unsafe-int', 'bad-utf8', 'schema-v2',
  'unknown-prop', 'usage-64', 'swapped-rejected-2', 'bad-calendar-date', 'oversized-manifest',
]) {
  test(`T22 invalid manifest (${kind}) returns EVIDENCE_INCOMPLETE (2)`, t => {
    const ctx = createSyntheticEnvironment(t);
    const mp = ctx.bundle.manifestPath;
    if (kind === 'truncated') {
      writeFileSync(mp, '{"schema_version":1', { mode: 0o600 });
    } else if (kind === 'duplicate-key') {
      writeFileSync(mp, '{"schema_version":1,"schema_version":1}\n', { mode: 0o600 });
    } else if (kind === 'unsafe-int') {
      writeFileSync(mp, '{"schema_version":9007199254740992}\n', { mode: 0o600 });
    } else if (kind === 'bad-utf8') {
      writeFileSync(mp, Buffer.from([0x7b, 0xff, 0x7d]), { mode: 0o600 });
    } else if (kind === 'schema-v2') {
      const m = JSON.parse(readFileSync(mp, 'utf8')); m.schema_version = 2;
      writeFileSync(mp, JSON.stringify(m), { mode: 0o600 });
    } else if (kind === 'unknown-prop') {
      const m = JSON.parse(readFileSync(mp, 'utf8')); m.extra_field = true;
      writeFileSync(mp, JSON.stringify(m), { mode: 0o600 });
    } else if (kind === 'usage-64') {
      const m = JSON.parse(readFileSync(mp, 'utf8'));
      m.result = { verdict: 'USAGE', reason: 'INVALID_ARGUMENT', exit_code: 64 };
      writeFileSync(mp, JSON.stringify(m), { mode: 0o600 });
    } else if (kind === 'swapped-rejected-2') {
      const m = JSON.parse(readFileSync(mp, 'utf8'));
      m.result = { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 2 };
      writeFileSync(mp, JSON.stringify(m), { mode: 0o600 });
    } else if (kind === 'bad-calendar-date') {
      const m = JSON.parse(readFileSync(mp, 'utf8'));
      m.started_utc = '2026-02-31T10:00:00.000Z';
      writeFileSync(mp, JSON.stringify(m), { mode: 0o600 });
    } else if (kind === 'oversized-manifest') {
      writeFileSync(mp, Buffer.alloc(4 * 1024 * 1024 + 16, 0x20), { mode: 0o600 });
    }
    chmodSync(mp, 0o600);
    assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
  });
}

for (const missingFile of [
  'inputs.json', 'environment.json', 'checks.json', 'demo/public.json',
  'demo/current-before.json', 'demo/current-after.json', 'steps/receipt/stdout.log',
]) {
  test(`T22 missing artifact on disk (${missingFile}) returns EVIDENCE_INCOMPLETE (2)`, t => {
    const ctx = createSyntheticEnvironment(t);
    rmSync(join(ctx.bundle.runDir, missingFile));
    assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
  });
}

test('T22 oversized step log (> 2 MiB) and oversized inputs.json (> 8 MiB) return EVIDENCE_INCOMPLETE (2)', t => {
  const ctx1 = createSyntheticEnvironment(t);
  writeFileSync(join(ctx1.bundle.runDir, 'steps/version-npm/stdout.log'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);

  const ctx2 = createSyntheticEnvironment(t);
  writeFileSync(join(ctx2.bundle.runDir, 'inputs.json'), Buffer.alloc(8 * 1024 * 1024 + 1, 0x20), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
});

for (const dropped of ['inputs.json', 'environment.json', 'checks.json', 'demo/public.json', 'demo/current-before.json', 'demo/current-after.json']) {
  test(`T22 passing run missing required artifact entry (${dropped}, re-hashed) returns EVIDENCE_INCOMPLETE (2)`, t => {
    const ctx = createSyntheticEnvironment(t);
    tamperAndRehash(ctx.bundle.runDir, ({ removeArtifact }) => { removeArtifact(dropped); });
    assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
  });
}

for (const jsonArtifact of ['inputs.json', 'environment.json', 'checks.json', 'demo/public.json', 'demo/current-before.json']) {
  test(`T22 malformed/schema-invalid re-hashed JSON artifact (${jsonArtifact}) returns EVIDENCE_INCOMPLETE (2)`, t => {
    const ctx1 = createSyntheticEnvironment(t);
    tamperAndRehash(ctx1.bundle.runDir, ({ writeRaw }) => { writeRaw(jsonArtifact, '{"broken":'); });
    assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);

    const ctx2 = createSyntheticEnvironment(t);
    tamperAndRehash(ctx2.bundle.runDir, ({ readJson, writeJson }) => {
      const obj = readJson(jsonArtifact);
      obj.unknown_schema_field = 123;
      writeJson(jsonArtifact, obj);
    });
    assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
  });
}

// ============================================================================
// T23: Hash, size, run_id, extra file, duplicate artifact, loose mode
// ============================================================================
test('T23 manifest run_id mismatch and loose permissions return EVIDENCE_MISMATCH (1)', t => {
  const ctx1 = createSyntheticEnvironment(t);
  const m = JSON.parse(readFileSync(ctx1.bundle.manifestPath, 'utf8'));
  m.run_id = '99999999-8888-4777-8666-555555555555';
  writeFileSync(ctx1.bundle.manifestPath, JSON.stringify(m), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  const ctx2 = createSyntheticEnvironment(t);
  chmodSync(ctx2.bundle.manifestPath, 0o666);
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

for (const file of ['inputs.json', 'environment.json', 'checks.json', 'demo/public.json', 'steps/gate-full/stdout.log']) {
  test(`T23 artifact sha256 mismatch (${file}) returns EVIDENCE_MISMATCH (1)`, t => {
    const ctx = createSyntheticEnvironment(t);
    const abs = join(ctx.bundle.runDir, file);
    writeFileSync(abs, readFileSync(abs, 'utf8') + ' ', { mode: 0o600 });
    assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
  });
}

test('T23 size_bytes mismatch, extra unlisted file, duplicate artifact entry, and loose artifact mode return EVIDENCE_MISMATCH (1)', t => {
  // size_bytes mismatch
  const ctx1 = createSyntheticEnvironment(t);
  const m1 = JSON.parse(readFileSync(ctx1.bundle.manifestPath, 'utf8'));
  m1.artifacts[0].size_bytes += 1;
  writeFileSync(ctx1.bundle.manifestPath, JSON.stringify(m1), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // extra unlisted file
  const ctx2 = createSyntheticEnvironment(t);
  writeFileSync(join(ctx2.bundle.runDir, 'extra.txt'), 'unlisted\n', { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // duplicate artifact entry
  const ctx3 = createSyntheticEnvironment(t);
  const m3 = JSON.parse(readFileSync(ctx3.bundle.manifestPath, 'utf8'));
  m3.artifacts.push({ ...m3.artifacts[0] });
  writeFileSync(ctx3.bundle.manifestPath, JSON.stringify(m3), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx3.argv, ctx3.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // loose mode on artifact
  const ctx4 = createSyntheticEnvironment(t);
  chmodSync(join(ctx4.bundle.runDir, 'checks.json'), 0o666);
  assertCliShape(runVerifierInProcess(ctx4.argv, ctx4.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

// ============================================================================
// T24: Symlinks, path traversal, and non-regular artifacts -> INVALID_PATH (1)
// ============================================================================
test('T24 symlink at runDir or manifest.json returns INVALID_PATH (1)', t => {
  const ctx1 = createSyntheticEnvironment(t);
  const moved = join(ctx1.base, 'moved-run');
  renameSync(ctx1.bundle.runDir, moved);
  symlinkSync(moved, ctx1.bundle.runDir);
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);

  const ctx2 = createSyntheticEnvironment(t);
  const movedManifest = join(ctx2.base, 'moved-manifest.json');
  renameSync(ctx2.bundle.manifestPath, movedManifest);
  symlinkSync(movedManifest, ctx2.bundle.manifestPath);
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);
});

for (const badPath of ['../secret', '/etc/passwd', 'steps\\a', 'steps/./a', '.git/config', 'manifest.json', 'a\x00b']) {
  test(`T24 path traversal in artifacts (${JSON.stringify(badPath)}) returns INVALID_PATH (1)`, t => {
    const ctx = createSyntheticEnvironment(t);
    const m = JSON.parse(readFileSync(ctx.bundle.manifestPath, 'utf8'));
    m.artifacts[0].path = badPath;
    writeFileSync(ctx.bundle.manifestPath, JSON.stringify(m), { mode: 0o600 });
    assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);
  });
}

test('T24 path traversal in step stdout_ref, symlink artifact/dir, and directory as artifact return INVALID_PATH (1)', t => {
  // stdout_ref traversal
  const ctx1 = createSyntheticEnvironment(t);
  const m1 = JSON.parse(readFileSync(ctx1.bundle.manifestPath, 'utf8'));
  m1.steps[0].stdout_ref = '../outside.log';
  writeFileSync(ctx1.bundle.manifestPath, JSON.stringify(m1), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);

  // symlink intermediate dir
  const ctx2 = createSyntheticEnvironment(t);
  const movedStepDir = join(ctx2.base, 'moved-receipt-dir');
  renameSync(join(ctx2.bundle.runDir, 'steps/receipt'), movedStepDir);
  symlinkSync(movedStepDir, join(ctx2.bundle.runDir, 'steps/receipt'));
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);

  // symlink artifact file
  const ctx3 = createSyntheticEnvironment(t);
  const movedLog = join(ctx3.base, 'moved-receipt.log');
  renameSync(join(ctx3.bundle.runDir, 'steps/receipt/stdout.log'), movedLog);
  symlinkSync(movedLog, join(ctx3.bundle.runDir, 'steps/receipt/stdout.log'));
  assertCliShape(runVerifierInProcess(ctx3.argv, ctx3.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);

  // directory replacing artifact file
  const ctx4 = createSyntheticEnvironment(t);
  rmSync(join(ctx4.bundle.runDir, 'checks.json'));
  mkdirSync(join(ctx4.bundle.runDir, 'checks.json'), { mode: 0o700 });
  assertCliShape(runVerifierInProcess(ctx4.argv, ctx4.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);
});

// ============================================================================
// T25: Context replay mismatches -> CONTEXT_MISMATCH (1)
// ============================================================================
for (const field of [
  'repo_id', 'profile', 'policy_id', 'policy_digest', 'controls_digest',
  'toolchain_digest', 'gate_digest', 'pack_digest', 'runner_digest', 'runner_version',
]) {
  test(`T25 replay under different manifest context (${field}) returns CONTEXT_MISMATCH (1)`, t => {
    const ctx = createSyntheticEnvironment(t);
    const m = JSON.parse(readFileSync(ctx.bundle.manifestPath, 'utf8'));
    if (field === 'repo_id') m.source.repo_id = 'other-repo';
    else if (field === 'profile') m.source.profile = 'published';
    else if (field === 'runner_digest') m.producer.runner_digest = 'f'.repeat(64);
    else if (field === 'runner_version') m.producer.runner_version = 'm2.1.2';
    else if (field === 'policy_id') m.controls.policy_id = 'other-policy';
    else m.controls[field] = 'f'.repeat(64);
    writeFileSync(ctx.bundle.manifestPath, JSON.stringify(m), { mode: 0o600 });
    assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'REJECTED', 'CONTEXT_MISMATCH', 1);
  });
}

test('T25 environment.json tools or catalog mismatch (re-hashed) returns CONTEXT_MISMATCH (1)', t => {
  const ctx1 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx1.bundle.runDir, ({ readJson, writeJson }) => {
    const env = readJson('environment.json');
    env.catalog = 'other-catalog-v9';
    writeJson('environment.json', env);
  });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'CONTEXT_MISMATCH', 1);

  const ctx2 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx2.bundle.runDir, ({ readJson, writeJson }) => {
    const env = readJson('environment.json');
    env.tools.node.version = 'v99.0.0';
    writeJson('environment.json', env);
  });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'CONTEXT_MISMATCH', 1);
});

// ============================================================================
// T26 (Verifier conflict markers), T27 (Untrusted producer), Spec §6.2 (SHA_MISMATCH)
// ============================================================================
for (const marker of ['.lock', 'manifest.pending']) {
  test(`T26 verifier detects conflict marker (${marker}) alongside manifest.json -> RUN_CONFLICT (2)`, t => {
    const ctx = createSyntheticEnvironment(t);
    writeFileSync(join(ctx.bundle.runDir, marker), 'conflict\n', { mode: 0o600 });
    assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'BLOCKED', 'RUN_CONFLICT', 2);
  });
}

test('T27 local evidence claiming producer.kind=ci returns UNTRUSTED_PRODUCER (1)', t => {
  const ctx = createSyntheticEnvironment(t);
  const m = JSON.parse(readFileSync(ctx.bundle.manifestPath, 'utf8'));
  m.producer.kind = 'ci';
  writeFileSync(ctx.bundle.manifestPath, JSON.stringify(m), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'REJECTED', 'UNTRUSTED_PRODUCER', 1);
});

test('Spec §6.2 same-tree empty commit B rejects evidence from commit A with SHA_MISMATCH (1)', t => {
  const ctx = createSyntheticEnvironment(t);
  const shaB = ctx.gitCall(['commit-tree', `${ctx.sha}^{tree}`, '-p', ctx.sha], 'same-tree commit B\n');
  assert.notEqual(shaB, ctx.sha);
  const argvB = ['--run-id', ctx.runId, '--repo', ctx.repoDir, '--profile', 'blueprint', '--sha', shaB, '--control', ctx.controlId];
  assertCliShape(runVerifierInProcess(argvB, ctx.fakeHome, verifyEvidence).cli, 'REJECTED', 'SHA_MISMATCH', 1);
});

test('Spec §6.2 head_before and head_after mismatch return SHA_MISMATCH (1)', t => {
  const otherSha = 'f'.repeat(40);
  const ctx1 = createSyntheticEnvironment(t);
  const m1 = JSON.parse(readFileSync(ctx1.bundle.manifestPath, 'utf8'));
  m1.source.head_before = otherSha;
  writeFileSync(ctx1.bundle.manifestPath, JSON.stringify(m1), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'SHA_MISMATCH', 1);

  const ctx2 = createSyntheticEnvironment(t);
  const m2 = JSON.parse(readFileSync(ctx2.bundle.manifestPath, 'utf8'));
  m2.source.head_after = otherSha;
  writeFileSync(ctx2.bundle.manifestPath, JSON.stringify(m2), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'SHA_MISMATCH', 1);
});

// ============================================================================
// D1 / R1 / C2 / C3: Intact non-passing runs across stop points A, B, C, D & C2
// ============================================================================
const nonPassingCases = [
  {
    name: 'stop-A REJECTED/INPUT_CHANGED',
    opts: { mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 }, stepCount: 0, includeInputs: false, includeEnv: false, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result' },
    expected: ['REJECTED', 'RUN_FAILED', 1],
  },
  {
    name: 'stop-B BLOCKED/CATALOG_UNAVAILABLE',
    opts: { mode: 'fail', resultOverride: { verdict: 'BLOCKED', reason: 'CATALOG_UNAVAILABLE', exit_code: 2 }, stepCount: 0, includeInputs: true, includeEnv: false, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result' },
    expected: ['BLOCKED', 'RUN_BLOCKED', 2],
  },
  {
    name: 'stop-C REJECTED/TEST_FAILED after 4 steps',
    opts: { mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 }, stepCount: 4, includeInputs: true, includeEnv: true, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result' },
    expected: ['REJECTED', 'RUN_FAILED', 1],
  },
  {
    name: 'stop-C with demo/public.json at step 17 (C3 boundary)',
    opts: { mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'CASE_MISMATCH', exit_code: 1 }, stepCount: 17, includeInputs: true, includeEnv: true, includeDemoBefore: true, includeDemoPublic: true, includeDemoAfter: false, checksShape: 'result' },
    expected: ['REJECTED', 'RUN_FAILED', 1],
  },
  {
    name: 'stop-D1 REJECTED/INPUT_CHANGED clean_after=false head_after=null checks_details',
    opts: { mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 }, sourceOverride: { clean_after: false, head_after: null, demo_commit_oid: SYNTH_DEMO_COMMIT }, stepCount: 24, checksShape: 'details' },
    expected: ['REJECTED', 'RUN_FAILED', 1],
  },
  {
    name: 'stop-D2 REJECTED/INPUT_CHANGED clean_after=true checks_details',
    opts: { mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 }, sourceOverride: { clean_after: true, demo_commit_oid: SYNTH_DEMO_COMMIT }, stepCount: 24, checksShape: 'details' },
    expected: ['REJECTED', 'RUN_FAILED', 1],
  },
  {
    name: 'stop-D3 BLOCKED/CLEANUP_FAILED clean_after=true checks_details',
    opts: { mode: 'fail', resultOverride: { verdict: 'BLOCKED', reason: 'CLEANUP_FAILED', exit_code: 2 }, sourceOverride: { clean_after: true, demo_commit_oid: SYNTH_DEMO_COMMIT }, stepCount: 24, checksShape: 'details' },
    expected: ['BLOCKED', 'RUN_BLOCKED', 2],
  },
  {
    name: 'C2-case1 BLOCKED/INCOMPLETE_RUN 24 steps checks={result} clean_after=false head_after=null demo_commit_oid!=null',
    opts: { mode: 'fail', resultOverride: { verdict: 'BLOCKED', reason: 'INCOMPLETE_RUN', exit_code: 2 }, sourceOverride: { clean_after: false, head_after: null, demo_commit_oid: SYNTH_DEMO_COMMIT }, stepCount: 24, checksShape: 'result' },
    expected: ['BLOCKED', 'RUN_BLOCKED', 2],
  },
  {
    name: 'C2-case2 BLOCKED/CLEANUP_FAILED clean_after=false head_after=null checks_details',
    opts: { mode: 'fail', resultOverride: { verdict: 'BLOCKED', reason: 'CLEANUP_FAILED', exit_code: 2 }, sourceOverride: { clean_after: false, head_after: null, demo_commit_oid: SYNTH_DEMO_COMMIT }, stepCount: 24, checksShape: 'details' },
    expected: ['BLOCKED', 'RUN_BLOCKED', 2],
  },
];

for (const tc of nonPassingCases) {
  test(`D1 R1 C2 intact non-passing evidence (${tc.name})`, t => {
    const ctx = createSyntheticEnvironment(t);
    writeSyntheticBundle({
      evidenceRoot: ctx.evidenceRoot,
      runId: ctx.runId,
      sha: ctx.sha,
      treeOid: ctx.treeOid,
      commitEntries: ctx.commitEntries,
      inputDigest: ctx.inputDigest,
      reference: ctx.reference,
      controlsDigest: ctx.controlsDigest,
      ...tc.opts,
    });
    const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
    assertCliShape(res.cli, tc.expected[0], tc.expected[1], tc.expected[2]);
    assert.notEqual(res.cli.exit_code, 0);
  });
}

test('C3 demo/public.json with fewer than 17 steps returns EVIDENCE_MISMATCH (1)', t => {
  const ctx = createSyntheticEnvironment(t);
  writeSyntheticBundle({
    evidenceRoot: ctx.evidenceRoot,
    runId: ctx.runId,
    sha: ctx.sha,
    treeOid: ctx.treeOid,
    commitEntries: ctx.commitEntries,
    inputDigest: ctx.inputDigest,
    reference: ctx.reference,
    controlsDigest: ctx.controlsDigest,
    mode: 'fail',
    resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
    stepCount: 16,
    includeInputs: true,
    includeEnv: true,
    includeDemoBefore: true,
    includeDemoPublic: true,
    includeDemoAfter: false,
    checksShape: 'result',
  });
  assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

// ============================================================================
// D2 (Historical verification), R5.5 (> 2 MiB limits), Q10 (TOCTOU), Read-Only & Error Safety
// ============================================================================
test('D2 historical verification succeeds for --sha A even when HEAD moved to commit B and worktree is dirty', t => {
  const ctx = createSyntheticEnvironment(t);
  // Advance HEAD to a new commit and dirty the working tree
  writeFileSync(join(ctx.repoDir, 'README.md'), 'new commit\n');
  ctx.gitCall(['add', 'README.md']);
  ctx.gitCall(['commit', '-qm', 'move HEAD forward']);
  writeFileSync(join(ctx.repoDir, 'untracked-dirty.txt'), 'dirty\n');
  writeFileSync(join(ctx.repoDir, 'package.json'), '{"dirty":true}\n');

  const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
  assertCliShape(res.cli, 'VERIFIED', 'LOCAL_ONLY', 0);
});

test('R5.5 manifest.json > 2 MiB (<= 4 MiB) and inputs.json > 2 MiB (<= 8 MiB) parse without hitting default 2 MiB limit', t => {
  const ctx = createSyntheticEnvironment(t);
  // Pad whitespace in inputs.json (~2.4 MiB) and manifest.json (~2.4 MiB) while keeping valid JSON and hashes
  const pad = ' '.repeat(2.4 * 1024 * 1024);
  const origInputs = readFileSync(join(ctx.bundle.runDir, 'inputs.json'), 'utf8');
  const paddedInputs = origInputs + pad;
  writeFileSync(join(ctx.bundle.runDir, 'inputs.json'), paddedInputs, { mode: 0o600 });
  const m = JSON.parse(readFileSync(ctx.bundle.manifestPath, 'utf8'));
  const inpEntry = m.artifacts.find(a => a.path === 'inputs.json');
  inpEntry.size_bytes = Buffer.byteLength(paddedInputs);
  inpEntry.sha256 = digest(paddedInputs);
  const paddedManifest = JSON.stringify(m) + pad;
  writeFileSync(ctx.bundle.manifestPath, paddedManifest, { mode: 0o600 });

  assert.ok(Buffer.byteLength(paddedInputs) > 2 * 1024 * 1024);
  assert.ok(Buffer.byteLength(paddedManifest) > 2 * 1024 * 1024);
  const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
  assertCliShape(res.cli, 'VERIFIED', 'LOCAL_ONLY', 0);
});

test('Q10 TOCTOU concurrent mutation between open and post-read fstat returns EVIDENCE_MISMATCH (1)', t => {
  const ctx1 = createSyntheticEnvironment(t);
  const verifierSizeChange = createEvidenceVerifier({
    ioHooks: {
      _afterOpen: ({ absPath }) => {
        if (absPath.endsWith('checks.json')) {
          writeFileSync(absPath, readFileSync(absPath, 'utf8') + ' ', { mode: 0o600 });
        }
      },
    },
  });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifierSizeChange).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  const ctx2 = createSyntheticEnvironment(t);
  const verifierInodeSwap = createEvidenceVerifier({
    ioHooks: {
      _afterOpen: ({ absPath }) => {
        if (absPath.endsWith('checks.json')) {
          const content = readFileSync(absPath);
          const swap = absPath + '.tmp';
          writeFileSync(swap, content, { mode: 0o600 });
          renameSync(swap, absPath);
        }
      },
    },
  });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifierInodeSwap).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

test('unexpected internal error emits clean 6-field non-zero JSON without leaking stack or secrets', t => {
  const ctx = createSyntheticEnvironment(t);
  const secret = 'TOP_SECRET_INTERNAL_CRASH_999';
  const crashingVerifier = createEvidenceVerifier({
    loadEvidenceSchema: () => { throw new Error(`internal crash ${secret}`); },
  });
  const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, crashingVerifier);
  assertCliShape(res.cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
  assert.equal(JSON.stringify(res).includes(secret), false);
});

test('non-execution and read-only guarantee: canary scripts never run and repo + runDir bytes are unchanged', t => {
  const ctx = createSyntheticEnvironment(t, { withCanaryScript: true });
  const snapshotAll = root => {
    const out = [];
    const walk = rel => {
      const dir = rel ? join(root, rel) : root;
      for (const name of readdirSync(dir).sort()) {
        const next = rel ? `${rel}/${name}` : name;
        const abs = join(root, next);
        const st = lstatSync(abs);
        if (st.isDirectory()) walk(next);
        else if (st.isFile()) out.push([next, st.mode & 0o777, digest(readFileSync(abs))]);
      }
    };
    walk('');
    return out;
  };
  const repoBefore = snapshotAll(ctx.repoDir);
  const runBefore = snapshotAll(ctx.bundle.runDir);

  const cli = runVerifierCli(ctx.argv, ctx.fakeHome);
  assert.equal(cli.status, 0, cli.stdout);
  assert.equal(existsSync(ctx.canaryMarker), false, 'must never execute any script from candidate repo');
  assert.deepEqual(snapshotAll(ctx.repoDir), repoBefore, 'repo directory (including .git) must not be modified');
  assert.deepEqual(snapshotAll(ctx.bundle.runDir), runBefore, 'run directory must not be modified');
});

// ============================================================================
// Phase 4: Comprehensive Re-Hashed Forgery Suite (§4.2)
// Every test below mutates files/logs/manifest AND recomputes size_bytes + sha256
// so Stage 7 hash checks pass and Stage 6e/8/9 independent checks must catch it.
// ============================================================================
test('Phase 4 forged verdict (re-hashed): regression missing case and regression with # SKIP return EVIDENCE_MISMATCH (1)', t => {
  const ctx1 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx1.bundle.runDir, ({ readRaw, writeRaw }) => {
    const lines = readRaw('steps/regression/stdout.log').split('\n').filter(l => !l.includes('synthetic case 36'));
    writeRaw('steps/regression/stdout.log', lines.join('\n'));
  });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  const ctx2 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx2.bundle.runDir, ({ readRaw, writeRaw }) => {
    const text = readRaw('steps/regression/stdout.log').replace('ok 1 - synthetic case 01', 'ok 1 - synthetic case 01 # SKIP');
    writeRaw('steps/regression/stdout.log', text);
  });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

test('Phase 4 forged verdict (re-hashed): negative controls placeholder and stale return EVIDENCE_MISMATCH (1)', t => {
  const ctx1 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx1.bundle.runDir, ({ manifest }) => {
    manifest.steps.find(s => s.id === 'placeholder').exit_code = 0;
  });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  const ctx2 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx2.bundle.runDir, ({ writeRaw }) => {
    writeRaw('steps/stale/stderr.log', '[zero-gate FAIL] unrelated failure message\n');
  });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

test('Phase 4 forged verdict (re-hashed): public-cases ok=false, audit omitted/unsafe_bytes=1, version-zero target, version-npm, catalog-smoke', t => {
  // public-cases thai ok=false
  const ctx1 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx1.bundle.runDir, ({ readJson, writeJson }) => {
    const obj = readJson('steps/public-cases/stdout.log');
    obj.cases.find(c => c.name === 'thai').ok = false;
    writeJson('steps/public-cases/stdout.log', obj);
  });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // audit omitted when require_audit=true
  const ctx2 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx2.bundle.runDir, ({ readJson, writeJson }) => {
    const obj = readJson('steps/audit/stdout.log');
    delete obj.audit;
    writeJson('steps/audit/stdout.log', obj);
  });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // audit unsafe_bytes=1
  const ctx3 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx3.bundle.runDir, ({ readJson, writeJson }) => {
    const obj = readJson('steps/audit/stdout.log');
    obj.audit.unsafe_bytes = 1;
    writeJson('steps/audit/stdout.log', obj);
  });
  assertCliShape(runVerifierInProcess(ctx3.argv, ctx3.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // version-zero darwin-arm64
  const ctx4 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx4.bundle.runDir, ({ writeRaw }) => {
    writeRaw('steps/version-zero/stdout.log', 'zero 0.20.0 (darwin-arm64)\n');
  });
  assertCliShape(runVerifierInProcess(ctx4.argv, ctx4.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // version-npm wrong version
  const ctx5 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx5.bundle.runDir, ({ writeRaw }) => {
    writeRaw('steps/version-npm/stdout.log', '99.0.0\n');
  });
  assertCliShape(runVerifierInProcess(ctx5.argv, ctx5.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // catalog-smoke total_scanned=0
  const ctx6 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx6.bundle.runDir, ({ writeJson }) => {
    writeJson('steps/catalog-smoke/stdout.log', { ok: true, total_scanned: 0, matched: 0, matches: [] });
  });
  assertCliShape(runVerifierInProcess(ctx6.argv, ctx6.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

test('Phase 4 forged demo files (re-hashed): demo/public.json, demo/current-before.json, demo/current-after.json return EVIDENCE_MISMATCH (1)', t => {
  // T14 via demo/public.json: same 3 case names, altered thai expected stdout
  const ctx1 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx1.bundle.runDir, ({ readJson, writeJson }) => {
    const pub = readJson('demo/public.json');
    pub.cases.find(c => c.name === 'thai').stdout = '9\n';
    writeJson('demo/public.json', pub);
  });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // demo/current-before.json digest mismatch
  const ctx2 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx2.bundle.runDir, ({ readJson, writeJson }) => {
    const cur = readJson('demo/current-before.json');
    cur.digest = 'sha256:' + 'f'.repeat(64);
    writeJson('demo/current-before.json', cur);
  });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // demo/current-after.json digest mismatch
  const ctx3 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx3.bundle.runDir, ({ readJson, writeJson }) => {
    const cur = readJson('demo/current-after.json');
    cur.digest = 'sha256:' + 'f'.repeat(64);
    writeJson('demo/current-after.json', cur);
  });
  assertCliShape(runVerifierInProcess(ctx3.argv, ctx3.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

for (const checksField of [
  'revision', 'receipt_digest', 'receipt_stdout_sha256', 'audit_available',
  'demo_commit_oid', 'demo_project_path', 'demo_bootstrap_hashes',
]) {
  test(`Phase 4 forged checks.json (re-hashed) field ${checksField} returns EVIDENCE_MISMATCH (1)`, t => {
    const ctx = createSyntheticEnvironment(t);
    tamperAndRehash(ctx.bundle.runDir, ({ readJson, writeJson }) => {
      const c = readJson('checks.json');
      if (checksField === 'revision') c.revision = 'sha256:' + 'f'.repeat(64);
      else if (checksField === 'receipt_digest') c.receipt_digest = 'sha256:' + 'f'.repeat(64);
      else if (checksField === 'receipt_stdout_sha256') c.receipt_stdout_sha256 = 'f'.repeat(64);
      else if (checksField === 'audit_available') c.audit_available = false;
      else if (checksField === 'demo_commit_oid') c.demo_commit_oid = 'f'.repeat(40);
      else if (checksField === 'demo_project_path') c.demo_project_path = '/tmp/zero-runner-forged/project';
      else if (checksField === 'demo_bootstrap_hashes') c.demo_bootstrap_hashes['package.json'] = 'f'.repeat(64);
      writeJson('checks.json', c);
    });
    assertCliShape(runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
  });
}

test('Phase 4 forged non-passing checks.json contradictions and passing run stop-point downgrade', t => {
  // checks_failure result contradicts manifest.result
  const ctx1 = createSyntheticEnvironment(t);
  writeSyntheticBundle({
    evidenceRoot: ctx1.evidenceRoot, runId: ctx1.runId, sha: ctx1.sha, treeOid: ctx1.treeOid,
    commitEntries: ctx1.commitEntries, inputDigest: ctx1.inputDigest, reference: ctx1.reference, controlsDigest: ctx1.controlsDigest,
    mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 },
    stepCount: 0, includeInputs: false, includeEnv: false, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result',
  });
  tamperAndRehash(ctx1.bundle.runDir, ({ writeJson }) => {
    writeJson('checks.json', { result: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 } });
  });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // checks_details in non-passing run with < 24 steps
  const ctx2 = createSyntheticEnvironment(t);
  writeSyntheticBundle({
    evidenceRoot: ctx2.evidenceRoot, runId: ctx2.runId, sha: ctx2.sha, treeOid: ctx2.treeOid,
    commitEntries: ctx2.commitEntries, inputDigest: ctx2.inputDigest, reference: ctx2.reference, controlsDigest: ctx2.controlsDigest,
    mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
    stepCount: 4, includeInputs: true, includeEnv: true, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'details',
  });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // non-passing clean_after vs head_after contradiction
  const ctx3 = createSyntheticEnvironment(t);
  writeSyntheticBundle({
    evidenceRoot: ctx3.evidenceRoot, runId: ctx3.runId, sha: ctx3.sha, treeOid: ctx3.treeOid,
    commitEntries: ctx3.commitEntries, inputDigest: ctx3.inputDigest, reference: ctx3.reference, controlsDigest: ctx3.controlsDigest,
    mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 },
    sourceOverride: { clean_after: false, head_after: ctx3.sha },
    stepCount: 0, includeInputs: false, includeEnv: false, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result',
  });
  assertCliShape(runVerifierInProcess(ctx3.argv, ctx3.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // passing run downgraded to stop-point A/B/C shape (re-hashed) -> EVIDENCE_INCOMPLETE (2), NEVER exit 0
  const ctx4 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx4.bundle.runDir, ({ writeJson }) => {
    writeJson('checks.json', { result: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 } });
  });
  const res4 = runVerifierInProcess(ctx4.argv, ctx4.fakeHome, verifyEvidence);
  assertCliShape(res4.cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
});

test('Phase 4 forged Gate, Receipt, Audit, Validate, Leaf, and Inputs logs (re-hashed) return EVIDENCE_MISMATCH (1)', t => {
  // gate-full revision tampered
  const ctx1 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx1.bundle.runDir, ({ readJson, writeRaw }) => {
    const g = readJson('steps/gate-full/stdout.log');
    g.revision = 'sha256:' + 'f'.repeat(64);
    writeRaw('steps/gate-full/stdout.log', JSON.stringify(g) + '\n');
  });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // gate-compact project mismatch
  const ctx2 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx2.bundle.runDir, ({ readJson, writeRaw }) => {
    const g = readJson('steps/gate-compact/stdout.log');
    g.project = '/tmp/zero-runner-other/project';
    writeRaw('steps/gate-compact/stdout.log', JSON.stringify(g) + '\n');
  });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // npm-test receipt_digest mismatch
  const ctx3 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx3.bundle.runDir, ({ readRaw, writeRaw }) => {
    const lines = readRaw('steps/npm-test/stdout.log').trimEnd().split('\n');
    const g = JSON.parse(lines.at(-1));
    g.receipt_digest = 'sha256:' + 'f'.repeat(64);
    lines[lines.length - 1] = JSON.stringify(g);
    writeRaw('steps/npm-test/stdout.log', lines.join('\n') + '\n');
  });
  assertCliShape(runVerifierInProcess(ctx3.argv, ctx3.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // gate-after-commit revision mismatch
  const ctx4 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx4.bundle.runDir, ({ readJson, writeRaw }) => {
    const g = readJson('steps/gate-after-commit/stdout.log');
    g.revision = 'sha256:' + 'f'.repeat(64);
    writeRaw('steps/gate-after-commit/stdout.log', JSON.stringify(g) + '\n');
  });
  assertCliShape(runVerifierInProcess(ctx4.argv, ctx4.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // audit leaf_main sha256 mismatch vs verify-leaf
  const ctx5 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx5.bundle.runDir, ({ readJson, writeJson }) => {
    const a = readJson('steps/audit/stdout.log');
    a.elf.elf.regions.find(r => r.range_id === 'leaf_main').sha256 = 'sha256:' + 'f'.repeat(64);
    writeJson('steps/audit/stdout.log', a);
  });
  assertCliShape(runVerifierInProcess(ctx5.argv, ctx5.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // audit elf.elf.sha256 mismatch vs receipt.revision
  const ctx6 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx6.bundle.runDir, ({ readJson, writeJson }) => {
    const a = readJson('steps/audit/stdout.log');
    a.elf.elf.sha256 = 'sha256:' + 'f'.repeat(64);
    writeJson('steps/audit/stdout.log', a);
  });
  assertCliShape(runVerifierInProcess(ctx6.argv, ctx6.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // validate-codex digest mismatch vs bootstrap
  const ctx7 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx7.bundle.runDir, ({ readRaw, writeRaw }) => {
    writeRaw('steps/validate-codex/stdout.log', readRaw('steps/validate-codex/stdout.log').replace(/sha256:[0-9a-f]{64}/, 'sha256:' + 'f'.repeat(64)));
  });
  assertCliShape(runVerifierInProcess(ctx7.argv, ctx7.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // Separate tests for C4 #12a (tree_oid), #12b (manifest.source.input_digest), #12c (inputs.json)
  const ctx8 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx8.bundle.runDir, ({ manifest }) => {
    manifest.source.tree_oid = 'f'.repeat(40);
  });
  assertCliShape(runVerifierInProcess(ctx8.argv, ctx8.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  const ctx9 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx9.bundle.runDir, ({ manifest }) => {
    manifest.source.input_digest = 'f'.repeat(64);
  });
  assertCliShape(runVerifierInProcess(ctx9.argv, ctx9.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  const ctx10 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx10.bundle.runDir, ({ readJson, writeJson }) => {
    const inp = readJson('inputs.json');
    inp.files[0].sha256 = 'f'.repeat(64);
    writeJson('inputs.json', inp);
  });
  assertCliShape(runVerifierInProcess(ctx10.argv, ctx10.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

test('Phase 4 forged steps structure, stop-point hierarchy, environment platform/arch/preflight, and registered extra file (re-hashed)', t => {
  // Swapped order: gate-full <-> gate-compact
  const ctx1 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx1.bundle.runDir, ({ manifest }) => {
    const iFull = manifest.steps.findIndex(s => s.id === 'gate-full');
    const iComp = manifest.steps.findIndex(s => s.id === 'gate-compact');
    [manifest.steps[iFull], manifest.steps[iComp]] = [manifest.steps[iComp], manifest.steps[iFull]];
  });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // Duplicate step ID
  const ctx2 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx2.bundle.runDir, ({ manifest }) => {
    manifest.steps[23] = { ...manifest.steps[0] };
  });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // Unknown step ID
  const ctx3 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx3.bundle.runDir, ({ manifest, addArtifact }) => {
    addArtifact('steps/extra-step/stdout.log', '');
    addArtifact('steps/extra-step/stderr.log', '');
    manifest.steps[23] = {
      ...manifest.steps[23],
      id: 'extra-step',
      check_id: 'extra-step',
      stdout_ref: 'steps/extra-step/stdout.log',
      stderr_ref: 'steps/extra-step/stderr.log',
    };
  });
  assertCliShape(runVerifierInProcess(ctx3.argv, ctx3.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // Step status changed to SKIPPED
  const ctx4 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx4.bundle.runDir, ({ manifest }) => {
    manifest.steps[0].status = 'SKIPPED';
  });
  assertCliShape(runVerifierInProcess(ctx4.argv, ctx4.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // Non-passing: environment.json without inputs.json
  const ctx5 = createSyntheticEnvironment(t);
  writeSyntheticBundle({
    evidenceRoot: ctx5.evidenceRoot, runId: ctx5.runId, sha: ctx5.sha, treeOid: ctx5.treeOid,
    commitEntries: ctx5.commitEntries, inputDigest: ctx5.inputDigest, reference: ctx5.reference, controlsDigest: ctx5.controlsDigest,
    mode: 'fail', resultOverride: { verdict: 'BLOCKED', reason: 'INCOMPLETE_RUN', exit_code: 2 },
    stepCount: 0, includeInputs: false, includeEnv: true, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result',
  });
  assertCliShape(runVerifierInProcess(ctx5.argv, ctx5.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // Non-passing: demo/current-after.json with < 24 steps
  const ctx6 = createSyntheticEnvironment(t);
  writeSyntheticBundle({
    evidenceRoot: ctx6.evidenceRoot, runId: ctx6.runId, sha: ctx6.sha, treeOid: ctx6.treeOid,
    commitEntries: ctx6.commitEntries, inputDigest: ctx6.inputDigest, reference: ctx6.reference, controlsDigest: ctx6.controlsDigest,
    mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
    stepCount: 18, includeInputs: true, includeEnv: true, includeDemoBefore: true, includeDemoPublic: true, includeDemoAfter: true, checksShape: 'result',
  });
  assertCliShape(runVerifierInProcess(ctx6.argv, ctx6.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // Registered extra file in artifacts (re-hashed)
  const ctx7 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx7.bundle.runDir, ({ addArtifact }) => {
    addArtifact('extra-unlisted-contract.txt', 'sneaky\n');
  });
  assertCliShape(runVerifierInProcess(ctx7.argv, ctx7.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // environment.json wrong platform/preflight (re-hashed)
  const ctx8 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx8.bundle.runDir, ({ readJson, writeJson }) => {
    const env = readJson('environment.json');
    env.platform = 'darwin';
    writeJson('environment.json', env);
  });
  assertCliShape(runVerifierInProcess(ctx8.argv, ctx8.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  const ctx9 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx9.bundle.runDir, ({ readJson, writeJson }) => {
    const env = readJson('environment.json');
    env.preflight = 'FAIL';
    writeJson('environment.json', env);
  });
  assertCliShape(runVerifierInProcess(ctx9.argv, ctx9.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

test('Phase 4 isolated single-check guards: commit_oid-only SHA_MISMATCH, same-size sha256 tamper, unlisted symlink & O_NOFOLLOW, non-passing step-prefix swap', t => {
  // #3a isolated: commit_oid differs while head_before and head_after equal --sha
  const ctx1 = createSyntheticEnvironment(t);
  const m1 = JSON.parse(readFileSync(ctx1.bundle.manifestPath, 'utf8'));
  m1.source.commit_oid = 'f'.repeat(40);
  writeFileSync(ctx1.bundle.manifestPath, JSON.stringify(m1), { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'SHA_MISMATCH', 1);

  // #13 isolated: same-length byte flip keeps size_bytes identical so only digest(bytes) !== entry.sha256 catches it
  const ctx2 = createSyntheticEnvironment(t);
  const checksPath = join(ctx2.bundle.runDir, 'checks.json');
  const origChecks = readFileSync(checksPath);
  const flipped = Buffer.from(origChecks);
  const idx = flipped.indexOf(Buffer.from('true'));
  assert.ok(idx >= 0);
  flipped[idx] = 'T'.charCodeAt(0); // exact same byte length!
  assert.equal(flipped.length, origChecks.length);
  writeFileSync(checksPath, flipped, { mode: 0o600 });
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // #15 isolated: unlisted symlink inside runDir -> INVALID_PATH (1) via walkRunDirectory, plus direct O_NOFOLLOW test on readRegularFileBounded
  const ctx3 = createSyntheticEnvironment(t);
  const outsideTarget = join(ctx3.base, 'outside-target.txt');
  writeFileSync(outsideTarget, 'outside\n', { mode: 0o600 });
  symlinkSync(outsideTarget, join(ctx3.bundle.runDir, 'sneaky-link'));
  assertCliShape(runVerifierInProcess(ctx3.argv, ctx3.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);
  assert.throws(
    () => readRegularFileBounded(join(ctx3.bundle.runDir, 'sneaky-link'), EVIDENCE_LIMITS.checks),
    e => e.reason === 'INVALID_PATH' && e.exit === 1
  );

  // #19 isolated: non-passing run (stop-point C) with wrong step ID caught by verifyStepPrefix
  const ctx4 = createSyntheticEnvironment(t);
  writeSyntheticBundle({
    evidenceRoot: ctx4.evidenceRoot, runId: ctx4.runId, sha: ctx4.sha, treeOid: ctx4.treeOid,
    commitEntries: ctx4.commitEntries, inputDigest: ctx4.inputDigest, reference: ctx4.reference, controlsDigest: ctx4.controlsDigest,
    mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
    stepCount: 4, includeInputs: true, includeEnv: true, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result',
  });
  tamperAndRehash(ctx4.bundle.runDir, ({ manifest }) => {
    [manifest.steps[0], manifest.steps[1]] = [manifest.steps[1], manifest.steps[0]];
  });
  assertCliShape(runVerifierInProcess(ctx4.argv, ctx4.fakeHome, verifyEvidence).cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});

// ============================================================================
// M2.2 Closeout §2.1 & §2.2: Table-driven guard mutation coverage tests
// ============================================================================
test('M2.2 §2.2 general step metadata, refs, and missing log artifacts', t => {
  const cases = [
    {
      name: 'normal step exit_code=1',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'version-npm').exit_code = 1; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'normal step reason non-null',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'version-npm').reason = 'EXPECTED_FAILURE'; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'normal step expected_failure=true',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'version-npm').expected_failure = true; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'placeholder reason null',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'placeholder').reason = null; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'placeholder expected_failure=false',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'placeholder').expected_failure = false; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'stale exit_code=0',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'stale').exit_code = 0; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'stale reason null',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'stale').reason = null; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'stale expected_failure=false',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'stale').expected_failure = false; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'stdout_ref points to another step log',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'version-npm').stdout_ref = 'steps/version-zero/stdout.log'; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'stderr_ref points to another step log',
      mutate: ({ manifest }) => { manifest.steps.find(s => s.id === 'version-npm').stderr_ref = 'steps/version-zero/stderr.log'; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'step log missing from artifacts array',
      mutate: ({ removeArtifact }) => { removeArtifact('steps/version-npm/stdout.log'); },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'step stderr log missing from artifacts array',
      mutate: ({ removeArtifact }) => { removeArtifact('steps/version-npm/stderr.log'); },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'passing run missing step 24',
      mutate: ({ manifest, removeArtifact }) => {
        manifest.steps.pop();
        removeArtifact('steps/demo-sha/stdout.log');
        removeArtifact('steps/demo-sha/stderr.log');
      },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'step count exceeds 24',
      mutate: ({ manifest, addArtifact }) => {
        addArtifact('steps/extra-25/stdout.log', '');
        addArtifact('steps/extra-25/stderr.log', '');
        manifest.steps.push({
          ...manifest.steps[0],
          id: 'extra-25',
          check_id: 'extra-25',
          stdout_ref: 'steps/extra-25/stdout.log',
          stderr_ref: 'steps/extra-25/stderr.log',
        });
      },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'step check_id mismatch',
      mutate: ({ manifest }) => { manifest.steps[0].check_id = 'version-zero'; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'step signal non-null',
      mutate: ({ manifest }) => { manifest.steps[0].signal = 'SIGTERM'; },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'bootstrap missing Ready line',
      mutate: ({ readRaw, writeRaw }) => {
        const lines = readRaw('steps/bootstrap/stdout.log').split('\n').filter(l => !l.startsWith('Ready!'));
        writeRaw('steps/bootstrap/stdout.log', lines.join('\n'));
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'bootstrap missing approved line',
      mutate: ({ readRaw, writeRaw }) => {
        const lines = readRaw('steps/bootstrap/stdout.log').split('\n').filter(l => !l.startsWith('approved:'));
        writeRaw('steps/bootstrap/stdout.log', lines.join('\n'));
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'bootstrap Ready path mismatch',
      mutate: ({ readRaw, writeRaw }) => {
        writeRaw('steps/bootstrap/stdout.log', readRaw('steps/bootstrap/stdout.log').replace('Ready! Project initialized at: ' + '/tmp/zero-runner-synth/project', 'Ready! Project initialized at: /tmp/other/project'));
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'bootstrap approved path mismatch',
      mutate: ({ readRaw, writeRaw }) => {
        writeRaw('steps/bootstrap/stdout.log', readRaw('steps/bootstrap/stdout.log').replace('approved: zerolang-verified-workflow @ /tmp/zero-runner-synth/project', 'approved: zerolang-verified-workflow @ /tmp/other/project'));
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'validate-agy wrong version',
      mutate: ({ readRaw, writeRaw }) => {
        writeRaw('steps/validate-agy/stdout.log', readRaw('steps/validate-agy/stdout.log').replace('0.2.0', '0.1.9'));
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'validate-agy wrong adapter',
      mutate: ({ readRaw, writeRaw }) => {
        writeRaw('steps/validate-agy/stdout.log', readRaw('steps/validate-agy/stdout.log').replace('adapter: agy', 'adapter: codex'));
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'validate-codex wrong version',
      mutate: ({ readRaw, writeRaw }) => {
        writeRaw('steps/validate-codex/stdout.log', readRaw('steps/validate-codex/stdout.log').replace('0.2.0', '0.1.9'));
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'validate-codex wrong adapter',
      mutate: ({ readRaw, writeRaw }) => {
        writeRaw('steps/validate-codex/stdout.log', readRaw('steps/validate-codex/stdout.log').replace('adapter: codex', 'adapter: agy'));
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'verify-leaf ok=false',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/verify-leaf/stdout.log'); j.ok = false; writeJson('steps/verify-leaf/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'verify-leaf wrong code',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/verify-leaf/stdout.log'); j.code = 'invalid'; writeJson('steps/verify-leaf/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'verify-leaf bad leaf.sha256',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/verify-leaf/stdout.log'); j.leaf.sha256 = 'bad'; writeJson('steps/verify-leaf/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'verify-leaf leaf.bytes=0',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/verify-leaf/stdout.log'); j.leaf.bytes = 0; writeJson('steps/verify-leaf/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'verify-leaf non-JSON stdout',
      mutate: ({ writeRaw }) => { writeRaw('steps/verify-leaf/stdout.log', 'not-json\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'fmt ok=false',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/fmt/stdout.log'); j.ok = false; writeJson('steps/fmt/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'fmt wrong code',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/fmt/stdout.log'); j.code = 'format-error'; writeJson('steps/fmt/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'fmt wrong file',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/fmt/stdout.log'); j.file = '/tmp/other/leaf.hex'; writeJson('steps/fmt/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'fmt wrong bytes',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/fmt/stdout.log'); j.bytes += 1; writeJson('steps/fmt/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'lint ok=false',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/lint/stdout.log'); j.ok = false; writeJson('steps/lint/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'lint wrong code',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/lint/stdout.log'); j.code = 'lint-dirty'; writeJson('steps/lint/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'lint wrong file',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/lint/stdout.log'); j.file = '/tmp/other/leaf.hex'; writeJson('steps/lint/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'lint problems non-empty',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/lint/stdout.log'); j.problems = ['bad']; writeJson('steps/lint/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'lint problems non-array',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/lint/stdout.log'); j.problems = 0; writeJson('steps/lint/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'stale-lint ok=false',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/stale-lint/stdout.log'); j.ok = false; writeJson('steps/stale-lint/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'stale-lint wrong code',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/stale-lint/stdout.log'); j.code = 'lint-dirty'; writeJson('steps/stale-lint/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'stale-lint wrong file',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/stale-lint/stdout.log'); j.file = '/tmp/other/stale/leaf.hex'; writeJson('steps/stale-lint/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'stale-lint problems non-empty',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/stale-lint/stdout.log'); j.problems = ['bad']; writeJson('steps/stale-lint/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'publish used_length wrong',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/publish/stdout.log'); j.used_length += 1; writeJson('steps/publish/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'publish case ok=false',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/publish/stdout.log'); j.cases[0].ok = false; writeJson('steps/publish/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'publish case wrong length',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/publish/stdout.log'); j.cases.pop(); writeJson('steps/publish/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'publish verified_ranges count wrong',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/publish/stdout.log'); j.verified_ranges = ['leaf_main', 'extra']; writeJson('steps/publish/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'publish wrong range name',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/publish/stdout.log'); j.range = 'other_range'; writeJson('steps/publish/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'publish revision mismatch vs receipt',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/publish/stdout.log'); j.revision = 'sha256:' + 'a'.repeat(64); writeJson('steps/publish/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'npm-test Unpublished edits in stderr',
      mutate: ({ writeRaw }) => { writeRaw('steps/npm-test/stderr.log', 'Unpublished edits detected\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'npm-test JSON not last line',
      mutate: ({ readRaw, writeRaw }) => { writeRaw('steps/npm-test/stdout.log', readRaw('steps/npm-test/stdout.log') + 'trailing text\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'npm-test two JSON lines in stdout',
      mutate: ({ readRaw, writeRaw }) => {
        const lines = readRaw('steps/npm-test/stdout.log').trimEnd().split('\n');
        writeRaw('steps/npm-test/stdout.log', lines.join('\n') + '\n' + lines.at(-1) + '\n');
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'gate-full Unpublished edits in stderr',
      mutate: ({ writeRaw }) => { writeRaw('steps/gate-full/stderr.log', 'Unpublished edits detected\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'gate-compact Unpublished edits in stderr',
      mutate: ({ writeRaw }) => { writeRaw('steps/gate-compact/stderr.log', 'Unpublished edits detected\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'gate-after-commit Unpublished edits in stderr',
      mutate: ({ writeRaw }) => { writeRaw('steps/gate-after-commit/stderr.log', 'Unpublished edits detected\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo-add has stdout output',
      mutate: ({ writeRaw }) => { writeRaw('steps/demo-add/stdout.log', 'added\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo-add has stderr output',
      mutate: ({ writeRaw }) => { writeRaw('steps/demo-add/stderr.log', 'warning\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo-commit has stdout output',
      mutate: ({ writeRaw }) => { writeRaw('steps/demo-commit/stdout.log', '[main abc] msg\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo-commit has stderr output',
      mutate: ({ writeRaw }) => { writeRaw('steps/demo-commit/stderr.log', 'warning\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo-sha invalid OID',
      mutate: ({ writeRaw }) => { writeRaw('steps/demo-sha/stdout.log', 'not-a-sha\n'); },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'passing run clean_before=false',
      mutate: ({ manifest }) => { manifest.source.clean_before = false; },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'passing run clean_after=false',
      mutate: ({ manifest }) => { manifest.source.clean_after = false; },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'passing run demo_commit_oid=null',
      mutate: ({ manifest }) => { manifest.source.demo_commit_oid = null; },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'step started_utc invalid calendar date',
      mutate: ({ manifest }) => { manifest.steps[0].started_utc = '2026-02-30T10:00:00.000Z'; },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'step finished_utc invalid calendar date',
      mutate: ({ manifest }) => { manifest.steps[0].finished_utc = '2026-02-30T10:00:05.000Z'; },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'manifest finished_utc invalid calendar date',
      mutate: ({ manifest }) => { manifest.finished_utc = '2026-13-01T10:00:05.000Z'; },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'step stdout log invalid UTF-8',
      mutate: ({ writeRaw }) => { writeRaw('steps/version-npm/stdout.log', Buffer.from([0x31, 0xff, 0x0a])); },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      name: 'inputs.json input_digest mismatch',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('inputs.json'); j.input_digest = 'f'.repeat(64); writeJson('inputs.json', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
  ];

  for (const tc of cases) {
    const ctx = createSyntheticEnvironment(t);
    tamperAndRehash(ctx.bundle.runDir, tc.mutate);
    const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
    assert.equal(res.cli.verdict, tc.expected[0], `${tc.name}: got ${JSON.stringify(res.cli)}`);
    assertCliShape(res.cli, tc.expected[0], tc.expected[1], tc.expected[2]);
  }
});

test('M2.2 §2.1 & §2.2 nested audit checks (re-hashed) return EVIDENCE_MISMATCH (1)', t => {
  const cases = [
    ['elf.ok false', a => { a.elf.ok = false; }],
    ['elf.ok missing', a => { delete a.elf.ok; }],
    ['elf.ok string', a => { a.elf.ok = 'true'; }],
    ['ranges missing', a => { delete a.ranges; }],
    ['ranges non-array', a => { a.ranges = { leaf_main: { ok: true } }; }],
    ['ranges wrong length (0)', a => { a.ranges = []; }],
    ['ranges wrong length (2)', a => { a.ranges = [{ range_id: 'leaf_main', ok: true }, { range_id: 'extra', ok: true }]; }],
    ['ranges element ok=false', a => { a.ranges = [{ range_id: 'leaf_main', ok: false }]; }],
    ['ranges element ok missing', a => { a.ranges = [{ range_id: 'leaf_main' }]; }],
    ['ranges element null', a => { a.ranges = [null]; }],
    ['waived_ranges missing', a => { delete a.waived_ranges; }],
    ['waived_ranges 1', a => { a.waived_ranges = 1; }],
    ['waived_ranges string', a => { a.waived_ranges = '0'; }],
    ['audit.ok false', a => { a.audit.ok = false; }],
    ['audit.ok missing', a => { delete a.audit.ok; }],
    ['audit.ok string', a => { a.audit.ok = 'true'; }],
    ['audit.total_exceptions 1', a => { a.audit.total_exceptions = 1; }],
    ['audit.total_exceptions missing', a => { delete a.audit.total_exceptions; }],
    ['audit.total_exceptions string', a => { a.audit.total_exceptions = '0'; }],
    ['audit.project mismatch', a => { a.audit.project = '/tmp/other/project'; }],
    ['top-level project mismatch', a => { a.project = '/tmp/other/project'; }],
    ['verified_ranges mismatch', a => { a.verified_ranges = 2; }],
    ['envelope digest mismatch', a => { a.elf.elf.envelope.sha256 = 'sha256:' + 'f'.repeat(64); }],
    ['leaf_main used_length mismatch', a => { a.elf.elf.regions.find(r => r.range_id === 'leaf_main').used_length += 1; }],
  ];

  for (const [name, mutateAudit] of cases) {
    const ctx = createSyntheticEnvironment(t);
    tamperAndRehash(ctx.bundle.runDir, ({ readJson, writeJson }) => {
      const a = readJson('steps/audit/stdout.log');
      mutateAudit(a);
      writeJson('steps/audit/stdout.log', a);
    });
    const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
    assertCliShape(res.cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
  }
});

test('M2.2 §2.2 failed-run stop-point and contradiction guards', t => {
  const cases = [
    {
      name: 'clean_after=true with head_after mismatch',
      opts: {
        mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 },
        sourceOverride: { clean_after: true, head_after: 'f'.repeat(40) },
        stepCount: 0, includeInputs: false, includeEnv: false, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result',
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo_commit_oid non-null when steps < 24',
      opts: {
        mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
        sourceOverride: { clean_after: false, head_after: null, demo_commit_oid: SYNTH_DEMO_COMMIT },
        stepCount: 23, includeInputs: true, includeEnv: true, includeDemoBefore: true, includeDemoPublic: true, includeDemoAfter: false, checksShape: 'result',
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'checks.json demo_commit_oid differs from manifest',
      opts: {
        mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 },
        sourceOverride: { clean_after: false, head_after: null, demo_commit_oid: 'c'.repeat(40) },
        stepCount: 24, checksShape: 'details',
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'steps > 0 without environment.json',
      opts: {
        mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
        stepCount: 1, includeInputs: true, includeEnv: false, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result',
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo/current-before.json before step 12',
      opts: {
        mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
        stepCount: 11, includeInputs: true, includeEnv: true, includeDemoBefore: true, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result',
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo/current-before.json without environment.json',
      opts: {
        mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
        stepCount: 12, includeInputs: true, includeEnv: false, includeDemoBefore: true, includeDemoPublic: false, includeDemoAfter: false, checksShape: 'result',
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo/public.json without demo/current-before.json',
      opts: {
        mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
        stepCount: 17, includeInputs: true, includeEnv: true, includeDemoBefore: false, includeDemoPublic: true, includeDemoAfter: false, checksShape: 'result',
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'demo/current-after.json without demo/public.json',
      opts: {
        mode: 'fail', resultOverride: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
        stepCount: 24, includeInputs: true, includeEnv: true, includeDemoBefore: true, includeDemoPublic: false, includeDemoAfter: true, checksShape: 'result',
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
  ];

  for (const tc of cases) {
    const ctx = createSyntheticEnvironment(t);
    writeSyntheticBundle({
      evidenceRoot: ctx.evidenceRoot,
      runId: ctx.runId,
      sha: ctx.sha,
      treeOid: ctx.treeOid,
      commitEntries: ctx.commitEntries,
      inputDigest: ctx.inputDigest,
      reference: ctx.reference,
      controlsDigest: ctx.controlsDigest,
      ...tc.opts,
    });
    const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
    assertCliShape(res.cli, tc.expected[0], tc.expected[1], tc.expected[2]);
  }
});

test('M2.2 §2.2 IO guards: symlink evidence_root, FIFO in runDir, and total run size > 64 MiB', t => {
  // 1. evidence_root is a symlink -> INVALID_PATH (1)
  const ctx1 = createSyntheticEnvironment(t);
  const movedEv = join(ctx1.base, 'evidence-real');
  renameSync(ctx1.evidenceRoot, movedEv);
  symlinkSync(movedEv, ctx1.evidenceRoot);
  assertCliShape(runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);

  // 2. FIFO inside run directory -> INVALID_PATH (1)
  const ctx2 = createSyntheticEnvironment(t);
  const fifoPath = join(ctx2.bundle.runDir, 'evil.fifo');
  const mkfifo = spawnSync('mkfifo', ['-m', '600', fifoPath]);
  assert.equal(mkfifo.status, 0, `mkfifo failed: ${mkfifo.stderr}`);
  assertCliShape(runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence).cli, 'REJECTED', 'INVALID_PATH', 1);

  // 3. Total run bytes > 64 MiB -> EVIDENCE_INCOMPLETE (2)
  const ctx3 = createSyntheticEnvironment(t);
  const padChunk = Buffer.alloc(1950 * 1024, 0x0a);
  tamperAndRehash(ctx3.bundle.runDir, ({ manifest, readRaw, writeRaw }) => {
    // 35 step logs * ~1.95 MiB each ≈ 68.25 MiB > 64 MiB, while each file < 2 MiB
    let count = 0;
    for (const s of manifest.steps) {
      if (count >= 35) break;
      const cur = readRaw(s.stderr_ref);
      writeRaw(s.stderr_ref, Buffer.concat([Buffer.from(cur, 'utf8'), padChunk]));
      count++;
      if (count >= 35) break;
      const curOut = readRaw(s.stdout_ref);
      if (Buffer.byteLength(curOut) + padChunk.length <= 2 * 1024 * 1024) {
        writeRaw(s.stdout_ref, Buffer.concat([Buffer.from(curOut, 'utf8'), padChunk]));
        count++;
      }
    }
  });
  assertCliShape(runVerifierInProcess(ctx3.argv, ctx3.fakeHome, verifyEvidence).cli, 'BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
});

// ============================================================================
// M2.2 Closeout Fix §2: M1, M2, and M3 regression tests
// ============================================================================
test('M2.2 fix M1: malformed step JSON types return EVIDENCE_MISMATCH (1) and invalid UTF-8 stays EVIDENCE_INCOMPLETE (2)', t => {
  const cases = [
    {
      name: 'publish cases[0] = null',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/publish/stdout.log');
        j.cases[0] = null;
        writeJson('steps/publish/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'audit elf.elf.regions is object',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/audit/stdout.log');
        j.elf.elf.regions = { leaf_main: {} };
        writeJson('steps/audit/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'audit elf.elf.regions = [null]',
      mutate: ({ readJson, writeJson }) => {
        const j = readJson('steps/audit/stdout.log');
        j.elf.elf.regions = [null];
        writeJson('steps/audit/stdout.log', j);
      },
      expected: ['REJECTED', 'EVIDENCE_MISMATCH', 1],
    },
    {
      name: 'non-UTF-8 step log stays EVIDENCE_INCOMPLETE',
      mutate: ({ writeRaw }) => {
        writeRaw('steps/version-npm/stdout.log', Buffer.from([0x31, 0xfe, 0x0a]));
      },
      expected: ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
  ];

  for (const tc of cases) {
    const ctx = createSyntheticEnvironment(t);
    tamperAndRehash(ctx.bundle.runDir, tc.mutate);
    const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
    assert.equal(res.cli.reason, tc.expected[1], `${tc.name}: got ${JSON.stringify(res.cli)}`);
    assertCliShape(res.cli, tc.expected[0], tc.expected[1], tc.expected[2]);
  }
});

test('M2.2 fix M2: non-passing checks_result demo file requirements for REJECTED and BLOCKED', t => {
  const shapes = [
    {
      label: '13 steps without current-before.json',
      stepCount: 13, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false,
      expectedFor: () => ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      label: '18 steps without public.json (with current-before.json)',
      stepCount: 18, includeDemoBefore: true, includeDemoPublic: false, includeDemoAfter: false,
      expectedFor: () => ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      label: '18 steps without current-before.json or public.json',
      stepCount: 18, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false,
      expectedFor: () => ['BLOCKED', 'EVIDENCE_INCOMPLETE', 2],
    },
    {
      label: '12 steps without demo files',
      stepCount: 12, includeDemoBefore: false, includeDemoPublic: false, includeDemoAfter: false,
      expectedFor: v => v === 'REJECTED' ? ['REJECTED', 'RUN_FAILED', 1] : ['BLOCKED', 'RUN_BLOCKED', 2],
    },
    {
      label: '17 steps with only current-before.json',
      stepCount: 17, includeDemoBefore: true, includeDemoPublic: false, includeDemoAfter: false,
      expectedFor: v => v === 'REJECTED' ? ['REJECTED', 'RUN_FAILED', 1] : ['BLOCKED', 'RUN_BLOCKED', 2],
    },
    {
      label: '24 steps without current-after.json',
      stepCount: 24, includeDemoBefore: true, includeDemoPublic: true, includeDemoAfter: false,
      expectedFor: v => v === 'REJECTED' ? ['REJECTED', 'RUN_FAILED', 1] : ['BLOCKED', 'RUN_BLOCKED', 2],
    },
  ];

  const results = [
    { verdict: 'REJECTED', reason: 'PROCESS_FAILED', exit_code: 1 },
    { verdict: 'BLOCKED', reason: 'PROCESS_TIMEOUT', exit_code: 2 },
  ];

  for (const resultOverride of results) {
    for (const shape of shapes) {
      const name = `${resultOverride.verdict} ${shape.label}`;
      const ctx = createSyntheticEnvironment(t);
      writeSyntheticBundle({
        evidenceRoot: ctx.evidenceRoot,
        runId: ctx.runId,
        sha: ctx.sha,
        treeOid: ctx.treeOid,
        commitEntries: ctx.commitEntries,
        inputDigest: ctx.inputDigest,
        reference: ctx.reference,
        controlsDigest: ctx.controlsDigest,
        mode: 'fail',
        resultOverride,
        stepCount: shape.stepCount,
        includeInputs: true,
        includeEnv: true,
        includeDemoBefore: shape.includeDemoBefore,
        includeDemoPublic: shape.includeDemoPublic,
        includeDemoAfter: shape.includeDemoAfter,
        checksShape: 'result',
      });
      const expected = shape.expectedFor(resultOverride.verdict);
      const res = runVerifierInProcess(ctx.argv, ctx.fakeHome, verifyEvidence);
      assert.equal(res.cli.reason, expected[1], `${name}: got ${JSON.stringify(res.cli)}`);
      assertCliShape(res.cli, expected[0], expected[1], expected[2]);
    }
  }
});

test('M2.2 fix M3: duplicate publish.cases names and checks.json verdict mismatch with same reason', t => {
  // 1. publish.cases has 3 entries with duplicate names
  const ctx1 = createSyntheticEnvironment(t);
  tamperAndRehash(ctx1.bundle.runDir, ({ readJson, writeJson }) => {
    const j = readJson('steps/publish/stdout.log');
    j.cases = [j.cases[0], { ...j.cases[0] }, { ...j.cases[0] }];
    writeJson('steps/publish/stdout.log', j);
  });
  const res1 = runVerifierInProcess(ctx1.argv, ctx1.fakeHome, verifyEvidence);
  assert.equal(res1.cli.reason, 'EVIDENCE_MISMATCH', `publish.cases duplicate names: got ${JSON.stringify(res1.cli)}`);
  assertCliShape(res1.cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);

  // 2. checks.json and manifest have different verdict with the same reason
  const ctx2 = createSyntheticEnvironment(t);
  writeSyntheticBundle({
    evidenceRoot: ctx2.evidenceRoot,
    runId: ctx2.runId,
    sha: ctx2.sha,
    treeOid: ctx2.treeOid,
    commitEntries: ctx2.commitEntries,
    inputDigest: ctx2.inputDigest,
    reference: ctx2.reference,
    controlsDigest: ctx2.controlsDigest,
    mode: 'fail',
    resultOverride: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 },
    stepCount: 0,
    includeInputs: false,
    includeEnv: false,
    includeDemoBefore: false,
    includeDemoPublic: false,
    includeDemoAfter: false,
    checksShape: 'result',
  });
  tamperAndRehash(ctx2.bundle.runDir, ({ writeJson }) => {
    writeJson('checks.json', { result: { verdict: 'BLOCKED', reason: 'INPUT_CHANGED', exit_code: 2 } });
  });
  const res2 = runVerifierInProcess(ctx2.argv, ctx2.fakeHome, verifyEvidence);
  assert.equal(res2.cli.reason, 'EVIDENCE_MISMATCH', `checks.json verdict mismatch with same reason: got ${JSON.stringify(res2.cli)}`);
  assertCliShape(res2.cli, 'REJECTED', 'EVIDENCE_MISMATCH', 1);
});
