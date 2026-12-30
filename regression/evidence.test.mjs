import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync,
  rmSync, renameSync, existsSync, lstatSync, readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEvidenceVerifier, verifyEvidence } from '../scripts/lib/evidence-verify.mjs';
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
