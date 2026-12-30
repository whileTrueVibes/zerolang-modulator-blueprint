import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, cpSync, lstatSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  evaluatePolicy, parsePolicyInputJson, validateVerifierResult, finalizeProduction, POLICY_INPUT_LIMIT,
} from '../scripts/lib/acceptance-policy.mjs';
import { SUPPORTED_KEYWORDS, collectSchemaKeywords, compileSchema } from '../scripts/lib/schema-validator.mjs';
import { parseObject } from '../scripts/lib/strict-json.mjs';
import { loadControl } from '../scripts/lib/runner-controls.mjs';
import { digest } from '../scripts/lib/runner-core.mjs';
import { gitEnv, inventory } from '../scripts/lib/runner-io.mjs';
import {
  createSyntheticEnvironment, SYNTH_RUN_ID,
} from './helpers/evidence-fixture.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const gateEntry = join(repoRoot, 'scripts/acceptance-gate.mjs');
const schemaPath = join(repoRoot, 'schemas/acceptance.schema.json');

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const TREE_1 = '1'.repeat(40);
const TREE_2 = '2'.repeat(40);
const DIGEST_CONTROLS = 'c'.repeat(64);
const DIGEST_TOOLCHAIN = 'd'.repeat(64);
const DIGEST_BASELINE = 'e'.repeat(64);
const DIGEST_MANIFEST = 'f'.repeat(64);
const DIGEST_MANIFEST_2 = '9'.repeat(64);

function sha256(s) {
  return createHash('sha256').update(s).digest('hex');
}

function makePolicyFixture(profile = 'blueprint', overrides = {}) {
  const rules = {
    required_checks: ['advisory-regression'],
    approved_baseline_digest: DIGEST_BASELINE,
    reviewer_quorum: [{ role: 'owner', count: 1 }],
    live_review_required: false,
    permitted_workflows: ['owner/repo/.github/workflows/trusted.yml'],
    ...(overrides.rules ?? {}),
  };
  const policy_digest = overrides.policy_digest ?? sha256(JSON.stringify(rules));
  const subject = {
    schema_version: 1,
    repository_id: 'repo-123',
    repo_id: 'synth-repo',
    profile,
    target: 'merge',
    commit_oid: SHA_A,
    tree_oid: TREE_1,
    pr_id: 'pr-42',
    base_oid: SHA_B,
    policy_digest,
    controls_digest: DIGEST_CONTROLS,
    toolchain_digest: DIGEST_TOOLCHAIN,
    ...(overrides.subject ?? {}),
  };
  const local_evidence = overrides.local_evidence === undefined
    ? {
        run_id: SYNTH_RUN_ID,
        manifest_digest: DIGEST_MANIFEST,
        repo_id: subject.repo_id,
        profile,
        commit_oid: SHA_A,
        control_id: 'synth-ctrl',
        controls_digest: DIGEST_CONTROLS,
        toolchain_digest: DIGEST_TOOLCHAIN,
        policy_digest,
        producer_kind: 'local',
        verdict: 'VERIFIED',
        reason: 'LOCAL_ONLY',
        exit_code: 0,
      }
    : overrides.local_evidence;
  const ci = overrides.ci === undefined
    ? {
        observations: [
          {
            producer_kind: 'ci',
            workflow_id: 'owner/repo/.github/workflows/trusted.yml',
            check_id: 'advisory-regression',
            target_sha: SHA_A,
            execution_sha: SHA_A,
            generation: 1,
            external_run_id: 'run-1001',
            attempt: 1,
            conclusion: 'success',
            manifest_digest: DIGEST_MANIFEST,
            baseline_digest: DIGEST_BASELINE,
            controls_digest: DIGEST_CONTROLS,
            toolchain_digest: DIGEST_TOOLCHAIN,
            policy_digest,
            repo_id: subject.repo_id,
            profile,
          },
        ],
        history: {
          pagination_complete: true,
          high_water_generation: 1,
          registered_generations: [1],
          registered_run_ids: ['run-1001'],
          fence: 'fence-1',
        },
      }
    : overrides.ci;
  const reviews = overrides.reviews === undefined
    ? [
        {
          review_id: 'rev-1',
          reviewer_id: 'owner-1',
          role: 'owner',
          decision: 'approved',
          sequence: 1,
          commit_oid: SHA_A,
          manifest_digest: DIGEST_MANIFEST,
          generation: 1,
          external_run_id: 'run-1001',
          attempt: 1,
          policy_digest,
          controls_digest: DIGEST_CONTROLS,
          toolchain_digest: DIGEST_TOOLCHAIN,
          closed_warnings: [],
        },
      ]
    : overrides.reviews;
  const live = overrides.live ?? { status: 'complete', warnings: [] };
  const revalidation = overrides.revalidation === undefined
    ? {
        commit_oid: SHA_A,
        generation: 1,
        fence: 'fence-1',
        review_sequence: reviews.reduce((m, r) => Math.max(m, r.sequence), 0),
      }
    : overrides.revalidation;

  return {
    schema_version: 1,
    subject,
    local_evidence,
    policy: {
      policy_id: 'policy-v1',
      policy_digest,
      rules,
    },
    ci,
    reviews,
    live,
    revalidation,
  };
}

function runGateCli(args, envOverrides = {}, cwd = repoRoot) {
  const res = spawnSync(process.execPath, [gateEntry, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      ...envOverrides,
    },
  });
  assert.equal(res.error, undefined, res.error?.message);
  const lines = res.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `Expected single-line JSON stdout, got: ${res.stdout}`);
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(
    Object.keys(parsed).sort(),
    ['evidence_relpath', 'exit_code', 'reason', 'run_id', 'schema_version', 'verdict']
  );
  assert.equal(res.status, parsed.exit_code);
  return parsed;
}

function gitCall(cwd, argv) {
  const res = spawnSync('/usr/bin/git', ['-C', cwd, ...argv], {
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...gitEnv,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@local.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@local.invalid',
    },
  });
  assert.equal(res.error, undefined, res.error?.message);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

// --- Schema & module boundary tests ---

test('acceptance schema uses only SUPPORTED_KEYWORDS and compiles cleanly', () => {
  const schema = parseObject(readFileSync(schemaPath));
  const used = collectSchemaKeywords(schema);
  for (const kw of used) {
    assert.equal(SUPPORTED_KEYWORDS.includes(kw), true, `Unsupported keyword: ${kw}`);
  }
  const compiled = compileSchema(schema);
  assert.equal(compiled.defNames.includes('policy_input'), true);
  assert.equal(compiled.defNames.includes('cli_result'), true);
});

test('acceptance-gate.mjs exports no factory or provider injection surface', async () => {
  const mod = await import(pathToFileURL(gateEntry).href);
  assert.deepEqual(Object.keys(mod), []);
});

// --- T28 - T32, T36 across both profiles ---

for (const profile of ['blueprint', 'published']) {
  test(`T28 ${profile} pure: local valid with no CI returns BLOCKED/CI_REQUIRED 2`, () => {
    const input = makePolicyFixture(profile, { ci: null, reviews: [], revalidation: null });
    assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'CI_REQUIRED', exit_code: 2 });
  });

  test(`T29 ${profile} pure: CI green on SHA B rejects subject SHA A (same tree and different tree)`, () => {
    for (const treeOid of [TREE_1, TREE_2]) {
      const input = makePolicyFixture(profile, { subject: { commit_oid: SHA_A, tree_oid: treeOid } });
      input.ci.observations[0].target_sha = SHA_B;
      input.ci.observations[0].execution_sha = SHA_B;
      assert.deepEqual(evaluatePolicy(input), { verdict: 'REJECTED', reason: 'SHA_MISMATCH', exit_code: 1 });
    }
  });

  test(`T30 ${profile} pure: latest CI green, approved baseline, missing or revoked review returns BLOCKED/REVIEW_REQUIRED 2`, () => {
    const missing = makePolicyFixture(profile, { reviews: [] });
    assert.deepEqual(evaluatePolicy(missing), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });

    const revoked = makePolicyFixture(profile);
    revoked.reviews.push({
      ...revoked.reviews[0],
      review_id: 'rev-2',
      decision: 'revoked',
      sequence: 2,
    });
    revoked.revalidation.review_sequence = 2;
    assert.deepEqual(evaluatePolicy(revoked), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });
  });

  test(`T31 ${profile} pure: synthetic latest CI success, exact SHA, approved baseline, manifest-bound reviews return ACCEPTED 0`, () => {
    const input = makePolicyFixture(profile);
    assert.deepEqual(evaluatePolicy(input), { verdict: 'ACCEPTED', reason: 'POLICY_SATISFIED', exit_code: 0 });
  });

  test(`T32 ${profile} pure: generation 1 success and generation 2 failure return REJECTED/LATEST_RUN_FAILED 1 regardless of array order`, () => {
    for (const reverse of [false, true]) {
      const input = makePolicyFixture(profile);
      const gen1 = { ...input.ci.observations[0], generation: 1, external_run_id: 'run-1', conclusion: 'success' };
      const gen2 = { ...input.ci.observations[0], generation: 2, external_run_id: 'run-2', conclusion: 'failure' };
      input.ci.observations = reverse ? [gen2, gen1] : [gen1, gen2];
      input.ci.history.high_water_generation = 2;
      input.ci.history.registered_generations = [1, 2];
      input.ci.history.registered_run_ids = ['run-1', 'run-2'];
      input.revalidation.generation = 2;
      assert.deepEqual(evaluatePolicy(input), { verdict: 'REJECTED', reason: 'LATEST_RUN_FAILED', exit_code: 1 });
    }
  });

  test(`T36 ${profile} pure: live required with incomplete warning and no closure returns BLOCKED/REVIEW_REQUIRED 2`, () => {
    const input = makePolicyFixture(profile, {
      rules: { live_review_required: true },
      live: { status: 'incomplete', warnings: ['warn-head-moved'] },
    });
    assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });

    const closed = makePolicyFixture(profile, {
      rules: { live_review_required: true },
      live: { status: 'incomplete', warnings: ['warn-head-moved'] },
    });
    closed.reviews[0].closed_warnings = ['warn-head-moved'];
    assert.deepEqual(evaluatePolicy(closed), { verdict: 'ACCEPTED', reason: 'POLICY_SATISFIED', exit_code: 0 });

    const unknownLive = makePolicyFixture(profile, {
      rules: { live_review_required: true },
      live: { status: 'unknown', warnings: [] },
    });
    assert.deepEqual(evaluatePolicy(unknownLive), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });

    const emptyWarn = makePolicyFixture(profile, {
      rules: { live_review_required: true },
      live: { status: 'incomplete', warnings: [] },
    });
    assert.deepEqual(evaluatePolicy(emptyWarn), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });
  });
}

// --- Additional policy & schema edge cases ---

test('policy: bounded parser rejects duplicate keys and >256 KiB input', () => {
  assert.throws(() => parsePolicyInputJson('{"a":1,"a":2}'));
  const big = JSON.stringify({ pad: 'x'.repeat(POLICY_INPUT_LIMIT + 100) });
  assert.throws(() => parsePolicyInputJson(big));
});

test('policy: malformed input or cross-field duplicate sequence returns BLOCKED/POLICY_UNAVAILABLE 2', () => {
  assert.deepEqual(evaluatePolicy(null), { verdict: 'BLOCKED', reason: 'POLICY_UNAVAILABLE', exit_code: 2 });
  const badSeq = makePolicyFixture('blueprint');
  badSeq.reviews.push({ ...badSeq.reviews[0], review_id: 'rev-2', reviewer_id: 'owner-2' }); // duplicate sequence 1
  assert.deepEqual(evaluatePolicy(badSeq), { verdict: 'BLOCKED', reason: 'POLICY_UNAVAILABLE', exit_code: 2 });
});

test('policy: step 3 context mismatch and untrusted producer', () => {
  const badDigest = makePolicyFixture('blueprint', { policy_digest: '0'.repeat(64) });
  assert.deepEqual(evaluatePolicy(badDigest), { verdict: 'REJECTED', reason: 'CONTEXT_MISMATCH', exit_code: 1 });

  const badControls = makePolicyFixture('blueprint');
  badControls.ci.observations[0].controls_digest = '0'.repeat(64);
  assert.deepEqual(evaluatePolicy(badControls), { verdict: 'REJECTED', reason: 'CONTEXT_MISMATCH', exit_code: 1 });

  const badWorkflow = makePolicyFixture('blueprint');
  badWorkflow.ci.observations[0].workflow_id = 'untrusted/workflow.yml';
  assert.deepEqual(evaluatePolicy(badWorkflow), { verdict: 'REJECTED', reason: 'UNTRUSTED_PRODUCER', exit_code: 1 });

  const ciAsLocal = makePolicyFixture('blueprint');
  ciAsLocal.local_evidence.producer_kind = 'ci';
  assert.deepEqual(evaluatePolicy(ciAsLocal), { verdict: 'REJECTED', reason: 'UNTRUSTED_PRODUCER', exit_code: 1 });
});

test('policy: step 4 evidence incomplete and mismatch', () => {
  const none = makePolicyFixture('blueprint', { local_evidence: null, ci: null });
  assert.deepEqual(evaluatePolicy(none), { verdict: 'BLOCKED', reason: 'EVIDENCE_INCOMPLETE', exit_code: 2 });

  const noManifest = makePolicyFixture('blueprint');
  noManifest.ci.observations[0].manifest_digest = null;
  assert.deepEqual(evaluatePolicy(noManifest), { verdict: 'BLOCKED', reason: 'EVIDENCE_INCOMPLETE', exit_code: 2 });

  const conflict = makePolicyFixture('blueprint');
  conflict.ci.observations.push({
    ...conflict.ci.observations[0],
    check_id: 'other-check',
    manifest_digest: DIGEST_MANIFEST_2,
  });
  assert.deepEqual(evaluatePolicy(conflict), { verdict: 'REJECTED', reason: 'EVIDENCE_MISMATCH', exit_code: 1 });
});

test('policy: step 6 history incomplete cases', () => {
  const noPag = makePolicyFixture('blueprint');
  noPag.ci.history.pagination_complete = false;
  assert.deepEqual(evaluatePolicy(noPag), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });

  const gap = makePolicyFixture('blueprint');
  gap.ci.history.high_water_generation = 2;
  gap.ci.history.registered_generations = [1, 2];
  gap.ci.history.registered_run_ids = ['run-1001', 'run-1002'];
  assert.deepEqual(evaluatePolicy(gap), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });

  const unknownConc = makePolicyFixture('blueprint');
  unknownConc.ci.observations[0].conclusion = 'unknown';
  assert.deepEqual(evaluatePolicy(unknownConc), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });

  const missingCheck = makePolicyFixture('blueprint', {
    rules: { required_checks: ['advisory-regression', 'missing-check'] },
  });
  assert.deepEqual(evaluatePolicy(missingCheck), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });
});

test('policy: step 7 pending and blocked run conclusions', () => {
  for (const c of ['queued', 'in_progress']) {
    const input = makePolicyFixture('blueprint');
    input.ci.observations[0].conclusion = c;
    assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'CI_PENDING', exit_code: 2 });
  }
  for (const c of ['cancelled', 'timed_out', 'setup_blocked']) {
    const input = makePolicyFixture('blueprint');
    input.ci.observations[0].conclusion = c;
    assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'CI_RUN_BLOCKED', exit_code: 2 });
  }
});

test('policy: step 9 baseline required', () => {
  const nullPolicy = makePolicyFixture('blueprint', { rules: { approved_baseline_digest: null } });
  assert.deepEqual(evaluatePolicy(nullPolicy), { verdict: 'BLOCKED', reason: 'BASELINE_REQUIRED', exit_code: 2 });

  const mismatchObs = makePolicyFixture('blueprint');
  mismatchObs.ci.observations[0].baseline_digest = '0'.repeat(64);
  assert.deepEqual(evaluatePolicy(mismatchObs), { verdict: 'BLOCKED', reason: 'BASELINE_REQUIRED', exit_code: 2 });
});

test('policy: step 10 review rejected and stale review', () => {
  const rejected = makePolicyFixture('blueprint');
  rejected.reviews[0].decision = 'rejected';
  assert.deepEqual(evaluatePolicy(rejected), { verdict: 'REJECTED', reason: 'REVIEW_REJECTED', exit_code: 1 });

  const staleManifest = makePolicyFixture('blueprint');
  staleManifest.reviews[0].manifest_digest = DIGEST_MANIFEST_2;
  assert.deepEqual(evaluatePolicy(staleManifest), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });
});

test('policy: step 11 revalidation fence/SHA/review_sequence', () => {
  const nullRev = makePolicyFixture('blueprint', { revalidation: null });
  assert.deepEqual(evaluatePolicy(nullRev), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });

  const shaRev = makePolicyFixture('blueprint');
  shaRev.revalidation.commit_oid = SHA_B;
  assert.deepEqual(evaluatePolicy(shaRev), { verdict: 'REJECTED', reason: 'SHA_MISMATCH', exit_code: 1 });

  const fenceRev = makePolicyFixture('blueprint');
  fenceRev.revalidation.fence = 'fence-2';
  assert.deepEqual(evaluatePolicy(fenceRev), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });

  const seqRev = makePolicyFixture('blueprint');
  seqRev.revalidation.review_sequence = 0;
  assert.deepEqual(evaluatePolicy(seqRev), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });
});

// --- Precedence tests for adjacent failing steps ---

test('policy precedence: Step 2 (SHA) beats Step 3 (Context)', () => {
  const input = makePolicyFixture('blueprint', { policy_digest: '0'.repeat(64) });
  input.ci.observations[0].target_sha = SHA_B;
  assert.deepEqual(evaluatePolicy(input), { verdict: 'REJECTED', reason: 'SHA_MISMATCH', exit_code: 1 });
});

test('policy precedence: Step 3 (Context) beats Step 4 (Evidence)', () => {
  const input = makePolicyFixture('blueprint');
  input.ci.observations[0].controls_digest = '0'.repeat(64);
  input.ci.observations[0].manifest_digest = null;
  assert.deepEqual(evaluatePolicy(input), { verdict: 'REJECTED', reason: 'CONTEXT_MISMATCH', exit_code: 1 });
});

test('policy precedence: Step 4 (Evidence) beats Step 6 (History)', () => {
  const input = makePolicyFixture('blueprint');
  input.ci.observations[0].manifest_digest = null;
  input.ci.history.pagination_complete = false;
  assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'EVIDENCE_INCOMPLETE', exit_code: 2 });
});

test('policy precedence: Step 6 (History) beats Step 7/8 (Pending/Failed)', () => {
  const input = makePolicyFixture('blueprint');
  input.ci.history.pagination_complete = false;
  input.ci.observations[0].conclusion = 'failure';
  assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });
});

test('policy precedence: Step 7 (Pending) beats Step 8 (Failed)', () => {
  const input = makePolicyFixture('blueprint', {
    rules: { required_checks: ['c1', 'c2'] },
  });
  input.ci.observations = [
    { ...input.ci.observations[0], check_id: 'c1', conclusion: 'queued' },
    { ...input.ci.observations[0], check_id: 'c2', conclusion: 'failure' },
  ];
  assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'CI_PENDING', exit_code: 2 });
});

test('policy precedence: Step 8 (Failed) beats Step 9 (Baseline)', () => {
  const input = makePolicyFixture('blueprint', { rules: { approved_baseline_digest: null } });
  input.ci.observations[0].conclusion = 'failure';
  assert.deepEqual(evaluatePolicy(input), { verdict: 'REJECTED', reason: 'LATEST_RUN_FAILED', exit_code: 1 });
});

test('policy precedence: Step 9 (Baseline) beats Step 10 (Review)', () => {
  const input = makePolicyFixture('blueprint', {
    rules: { approved_baseline_digest: null },
    reviews: [],
  });
  assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'BASELINE_REQUIRED', exit_code: 2 });
});

test('policy precedence: Step 10 (Review) beats Step 11 (Revalidation)', () => {
  const input = makePolicyFixture('blueprint', { reviews: [] });
  input.revalidation.fence = 'fence-stale';
  assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });
});

test('finalizeProduction blocks ACCEPTED, exit 0, and mismatched verdict/exit_code', () => {
  for (const bad of [
    { schema_version: 1, run_id: SYNTH_RUN_ID, verdict: 'ACCEPTED', reason: 'POLICY_SATISFIED', exit_code: 0, evidence_relpath: null },
    { schema_version: 1, run_id: SYNTH_RUN_ID, verdict: 'BLOCKED', reason: 'CI_REQUIRED', exit_code: 0, evidence_relpath: null },
    { schema_version: 1, run_id: SYNTH_RUN_ID, verdict: 'REJECTED', reason: 'SHA_MISMATCH', exit_code: 2, evidence_relpath: null },
    null,
  ]) {
    const res = finalizeProduction(bad);
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.reason, 'POLICY_UNAVAILABLE');
    assert.equal(res.exit_code, 2);
  }
  assert.equal(validateVerifierResult(null).ok, false);
});

// --- Production CLI subprocess tests ---

test('T28 CLI blueprint: valid synthetic environment returns BLOCKED/CI_REQUIRED 2 and leaves repo/evidence untouched', t => {
  const ctx = createSyntheticEnvironment(t);
  const headBefore = ctx.gitCall(['rev-parse', 'HEAD']);
  const statusBefore = ctx.gitCall(['status', '--porcelain=v1', '--untracked-files=all']);
  const evBefore = inventory(ctx.bundle.runDir);

  const out = runGateCli(
    [...ctx.argv, '--target', 'merge'],
    { HOME: ctx.fakeHome }
  );
  assert.deepEqual(out, {
    schema_version: 1,
    run_id: ctx.runId,
    verdict: 'BLOCKED',
    reason: 'CI_REQUIRED',
    exit_code: 2,
    evidence_relpath: `${ctx.runId}/manifest.json`,
  });

  assert.equal(ctx.gitCall(['rev-parse', 'HEAD']), headBefore);
  assert.equal(ctx.gitCall(['status', '--porcelain=v1', '--untracked-files=all']), statusBefore);
  assert.deepEqual(inventory(ctx.bundle.runDir), evBefore);

  // Advancing HEAD does not change the result for --sha A
  writeFileSync(join(ctx.repoDir, 'README.md'), 'head moved\n');
  ctx.gitCall(['add', 'README.md']);
  ctx.gitCall(['commit', '-qm', 'advance HEAD']);
  const outAfter = runGateCli(
    [...ctx.argv, '--target', 'merge'],
    { HOME: ctx.fakeHome }
  );
  assert.deepEqual(outAfter, out);
});

test('CLI published: valid prerequisites return BLOCKED/EVALUATOR_UNAVAILABLE 2', t => {
  const ctx = createSyntheticEnvironment(t, { profile: 'published' });
  const out = runGateCli(
    [...ctx.argv, '--target', 'merge'],
    { HOME: ctx.fakeHome }
  );
  assert.equal(out.verdict, 'BLOCKED');
  assert.equal(out.reason, 'EVALUATOR_UNAVAILABLE');
  assert.equal(out.exit_code, 2);
});

test('CLI T31 injection via env, reference, registry, manifest, and cwd files never yields exit 0 or ACCEPTED', t => {
  const ctx = createSyntheticEnvironment(t);
  const workCwd = join(ctx.base, 'cwd-inject');
  mkdirSync(workCwd, { mode: 0o700 });
  const t31Payload = JSON.stringify(makePolicyFixture('blueprint'));
  writeFileSync(join(workCwd, 'policy-input.json'), t31Payload);
  writeFileSync(join(workCwd, 'ci-green.json'), t31Payload);

  // Also inject fields into registry.json (re-signing not needed for registry)
  const regPath = join(ctx.fakeHome, '.config/zero-blueprint/registry.json');
  const reg = JSON.parse(readFileSync(regPath, 'utf8'));
  reg.trusted_ci = true;
  writeFileSync(regPath, JSON.stringify(reg), { mode: 0o600 });

  const out = runGateCli(
    [...ctx.argv, '--target', 'merge'],
    {
      HOME: ctx.fakeHome,
      TRUSTED_CI: '1',
      ACCEPTANCE_TRUSTED_CI: '1',
      CI: 'true',
      POLICY_INPUT: t31Payload,
    },
    workCwd
  );
  assert.notEqual(out.exit_code, 0);
  assert.notEqual(out.verdict, 'ACCEPTED');
  assert.deepEqual(out, {
    schema_version: 1,
    run_id: ctx.runId,
    verdict: 'BLOCKED',
    reason: 'CI_REQUIRED',
    exit_code: 2,
    evidence_relpath: `${ctx.runId}/manifest.json`,
  });
});

test('CLI: runner passed but verifier rejects (elf.ok=false) returns REJECTED/EVIDENCE_MISMATCH 1', t => {
  const ctx = createSyntheticEnvironment(t);
  const auditStdoutPath = join(ctx.bundle.runDir, 'steps/audit/stdout.log');
  const auditJson = JSON.parse(readFileSync(auditStdoutPath, 'utf8'));
  auditJson.elf.ok = false;
  const newBuf = Buffer.from(JSON.stringify(auditJson) + '\n', 'utf8');
  writeFileSync(auditStdoutPath, newBuf, { mode: 0o600 });
  const manifestPath = join(ctx.bundle.runDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entry = manifest.artifacts.find(a => a.path === 'steps/audit/stdout.log');
  entry.sha256 = digest(newBuf);
  entry.size_bytes = newBuf.length;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });

  const out = runGateCli(
    [...ctx.argv, '--target', 'merge'],
    { HOME: ctx.fakeHome }
  );
  assert.deepEqual(out, {
    schema_version: 1,
    run_id: ctx.runId,
    verdict: 'REJECTED',
    reason: 'EVIDENCE_MISMATCH',
    exit_code: 1,
    evidence_relpath: `${ctx.runId}/manifest.json`,
  });
});

test('CLI: invalid arguments return USAGE/INVALID_ARGUMENT 64 with run_id null', () => {
  const baseArgs = ['--repo', repoRoot, '--profile', 'blueprint', '--sha', SHA_A, '--control', 'ctrl', '--run-id', SYNTH_RUN_ID, '--target', 'merge'];
  const badCases = [
    baseArgs.slice(0, 10), // missing --target
    [...baseArgs.slice(0, 11), 'release'], // --target != merge
    [...baseArgs, '--unknown', '1'],
    [...baseArgs, '--target', 'merge'], // duplicate
    ['--repo', 'relative/path', ...baseArgs.slice(2)],
    ['--repo', repoRoot, '--profile', 'blueprint', '--sha', 'abcd', '--control', 'ctrl', '--run-id', SYNTH_RUN_ID, '--target', 'merge'],
    ['--repo', repoRoot, '--profile', 'blueprint', '--sha', SHA_A, '--control', '../x', '--run-id', SYNTH_RUN_ID, '--target', 'merge'],
  ];
  for (const argv of badCases) {
    const out = runGateCli(argv);
    assert.deepEqual(out, {
      schema_version: 1,
      run_id: null,
      verdict: 'USAGE',
      reason: 'INVALID_ARGUMENT',
      exit_code: 64,
      evidence_relpath: null,
    });
  }
});

test('CLI: missing run directory returns BLOCKED/EVIDENCE_INCOMPLETE 2', t => {
  const ctx = createSyntheticEnvironment(t);
  rmSync(ctx.bundle.runDir, { recursive: true, force: true });
  const out = runGateCli(
    [...ctx.argv, '--target', 'merge'],
    { HOME: ctx.fakeHome }
  );
  assert.equal(out.verdict, 'BLOCKED');
  assert.equal(out.reason, 'EVIDENCE_INCOMPLETE');
  assert.equal(out.exit_code, 2);
});

test('self-pin: missing or tampered scripts/acceptance-gate.mjs triggers CONTROL_DRIFT 2 in loadControl and CLI', t => {
  const base = mkdtempSync(join(tmpdir(), 'm23-pin-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const runnerCopy = join(base, 'runner-copy');
  const fakeHome = join(base, 'home');
  const targetRepo = join(base, 'repo');
  const evidenceRoot = join(base, 'evidence');
  mkdirSync(runnerCopy, { mode: 0o700 });
  mkdirSync(fakeHome, { mode: 0o700 });
  mkdirSync(targetRepo, { mode: 0o700 });
  mkdirSync(evidenceRoot, { mode: 0o700 });

  gitCall(targetRepo, ['init', '-q']);
  mkdirSync(join(targetRepo, 'scripts'), { recursive: true });
  mkdirSync(join(targetRepo, '.modulator'), { recursive: true });
  writeFileSync(join(targetRepo, 'scripts/zero-gate.mjs'), '// gate\n', { mode: 0o755 });
  writeFileSync(join(targetRepo, '.modulator/pack.json'), '{}\n', { mode: 0o644 });
  writeFileSync(join(targetRepo, 'package.json'), '{"name":"pin-test"}\n', { mode: 0o644 });
  gitCall(targetRepo, ['add', '.']);
  gitCall(targetRepo, ['commit', '-qm', 'init']);
  const sha = gitCall(targetRepo, ['rev-parse', 'HEAD']);

  cpSync(join(repoRoot, 'scripts/lib'), join(runnerCopy, 'scripts/lib'), { recursive: true });
  cpSync(join(repoRoot, 'schemas'), join(runnerCopy, 'schemas'), { recursive: true });
  for (const rel of ['scripts/verify-runner.mjs', 'scripts/verify-evidence.mjs', 'scripts/acceptance-gate.mjs']) {
    cpSync(join(repoRoot, rel), join(runnerCopy, rel));
  }

  const runnerFiles = inventory(join(runnerCopy, 'scripts/lib'))
    .map(e => ({ ...e, path: 'scripts/lib/' + e.path }))
    .concat(
      inventory(join(runnerCopy, 'schemas')).map(e => ({ ...e, path: 'schemas/' + e.path })),
      ['scripts/verify-runner.mjs', 'scripts/verify-evidence.mjs', 'scripts/acceptance-gate.mjs'].map(p => ({
        path: p,
        mode: (lstatSync(join(runnerCopy, p)).mode & 0o111) ? '100755' : '100644',
        sha256: digest(readFileSync(join(runnerCopy, p))),
      }))
    );

  const policy = { verified_ranges: 1, cases: [{ name: 'empty', stdin_hex: '', stdout: '0\n', exit: 0 }], require_audit: false };
  const tools = { node: { path: process.execPath, sha256: digest(readFileSync(process.execPath)), version: process.version } };
  const repoFiles = ['scripts/zero-gate.mjs', '.modulator/pack.json', 'package.json'].map(p => ({
    path: p,
    mode: p.endsWith('.mjs') ? '100755' : '100644',
    sha256: digest(readFileSync(join(targetRepo, p))),
  }));
  const ref = {
    schema_version: 1,
    trust: 'local-reviewed',
    baseline: 'candidate',
    repo_id: 'pin-repo',
    profile: 'published',
    policy_id: 'pin-policy',
    policy,
    policy_digest: digest(JSON.stringify(policy)),
    tools,
    toolchain_digest: digest(JSON.stringify(tools)),
    files: repoFiles,
    runner_files: runnerFiles,
  };

  const configRoot = join(fakeHome, '.config/zero-blueprint');
  const controlDir = join(configRoot, 'controls/pin-ctrl');
  mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(configRoot, 'registry.json'), JSON.stringify({
    evidence_root: evidenceRoot,
    repositories: [{ repo_id: 'pin-repo', root: targetRepo, profile: 'published', controls: ['pin-ctrl'] }],
  }), { mode: 0o600 });

  // 1. Missing acceptance-gate.mjs from runner_files -> CONTROL_DRIFT
  const missingPinRef = structuredClone(ref);
  missingPinRef.runner_files = missingPinRef.runner_files.filter(e => e.path !== 'scripts/acceptance-gate.mjs');
  writeFileSync(join(controlDir, 'reference.json'), JSON.stringify(missingPinRef), { mode: 0o600 });

  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  t.after(() => { if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome; });

  assert.throws(
    () => loadControl({ repo: targetRepo, profile: 'published', control: 'pin-ctrl' }),
    e => e.reason === 'CONTROL_DRIFT' && e.exit === 2
  );

  // 2. Tampered acceptance-gate.mjs in runnerCopy -> CLI returns CONTROL_DRIFT 2
  writeFileSync(join(controlDir, 'reference.json'), JSON.stringify(ref), { mode: 0o600 });
  writeFileSync(join(runnerCopy, 'scripts/acceptance-gate.mjs'), readFileSync(gateEntry, 'utf8') + '\n// tampered\n');
  const res = spawnSync(
    process.execPath,
    [join(runnerCopy, 'scripts/acceptance-gate.mjs'), '--repo', targetRepo, '--profile', 'published', '--sha', sha, '--control', 'pin-ctrl', '--run-id', SYNTH_RUN_ID, '--target', 'merge'],
    { encoding: 'utf8', timeout: 10000, env: { ...process.env, HOME: fakeHome } }
  );
  assert.equal(res.status, 2);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.verdict, 'BLOCKED');
  assert.equal(parsed.reason, 'CONTROL_DRIFT');
  assert.equal(parsed.exit_code, 2);
});

// --- R1: Symlink invocation tests ---

test('R1 CLI: invoked via file symlink or directory symlink outputs single-line JSON and non-zero exit', t => {
  const ctx = createSyntheticEnvironment(t);
  const linkBase = join(ctx.base, 'symlinks');
  mkdirSync(linkBase, { mode: 0o700 });
  const fileLink = join(linkBase, 'gate-link.mjs');
  const dirLink = join(linkBase, 'scripts-link');
  symlinkSync(gateEntry, fileLink);
  symlinkSync(join(repoRoot, 'scripts'), dirLink);

  for (const entryPath of [fileLink, join(dirLink, 'acceptance-gate.mjs')]) {
    const res = spawnSync(
      process.execPath,
      [entryPath, ...ctx.argv, '--target', 'merge'],
      { encoding: 'utf8', timeout: 15000, env: { ...process.env, HOME: ctx.fakeHome } }
    );
    assert.equal(res.error, undefined, res.error?.message);
    assert.notEqual(res.status, 0);
    const lines = res.stdout.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `Expected single-line JSON stdout for ${entryPath}, got: ${res.stdout}`);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.verdict, 'BLOCKED');
    assert.equal(parsed.reason, 'CI_REQUIRED');
    assert.equal(parsed.exit_code, 2);
    assert.equal(res.status, parsed.exit_code);
  }
});

// --- R2: Granular policy & validator mutant-killing tests ---

test('R2 policy step 2: execution_sha only, target_sha only, and local_evidence.commit_oid mismatch', () => {
  const execOnly = makePolicyFixture('blueprint');
  execOnly.ci.observations[0].execution_sha = SHA_B;
  assert.deepEqual(evaluatePolicy(execOnly), { verdict: 'REJECTED', reason: 'SHA_MISMATCH', exit_code: 1 });

  const targetOnly = makePolicyFixture('blueprint');
  targetOnly.ci.observations[0].target_sha = SHA_B;
  assert.deepEqual(evaluatePolicy(targetOnly), { verdict: 'REJECTED', reason: 'SHA_MISMATCH', exit_code: 1 });

  const localOnly = makePolicyFixture('blueprint');
  localOnly.local_evidence.commit_oid = SHA_B;
  assert.deepEqual(evaluatePolicy(localOnly), { verdict: 'REJECTED', reason: 'SHA_MISMATCH', exit_code: 1 });
});

test('R2 policy step 3: each context field mismatch on local and CI, and CI producer_kind !== ci', () => {
  const contextMismatches = [
    ['repo_id', 'other-repo'],
    ['profile', 'published'],
    ['controls_digest', '0'.repeat(64)],
    ['toolchain_digest', '0'.repeat(64)],
    ['policy_digest', '0'.repeat(64)],
  ];
  for (const [field, badVal] of contextMismatches) {
    const localBad = makePolicyFixture('blueprint');
    localBad.local_evidence[field] = badVal;
    assert.deepEqual(
      evaluatePolicy(localBad),
      { verdict: 'REJECTED', reason: 'CONTEXT_MISMATCH', exit_code: 1 },
      `local ${field} mismatch`
    );

    const ciBad = makePolicyFixture('blueprint');
    ciBad.ci.observations[0][field] = badVal;
    assert.deepEqual(
      evaluatePolicy(ciBad),
      { verdict: 'REJECTED', reason: 'CONTEXT_MISMATCH', exit_code: 1 },
      `CI ${field} mismatch`
    );
  }

  const badProducer = makePolicyFixture('blueprint');
  badProducer.ci.observations[0].producer_kind = 'local';
  assert.deepEqual(evaluatePolicy(badProducer), { verdict: 'REJECTED', reason: 'UNTRUSTED_PRODUCER', exit_code: 1 });
});

test('R2 policy step 6: registered generation > high water, missing run ID, missing generation obs, duplicate check+attempt', () => {
  const genExceedsHighWater = makePolicyFixture('blueprint');
  genExceedsHighWater.ci.history.registered_generations = [1, 2];
  assert.deepEqual(evaluatePolicy(genExceedsHighWater), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });

  const deletedRun = makePolicyFixture('blueprint');
  deletedRun.ci.history.registered_run_ids = ['run-1001', 'run-deleted'];
  assert.deepEqual(evaluatePolicy(deletedRun), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });

  const missingGenObs = makePolicyFixture('blueprint');
  missingGenObs.ci.history.high_water_generation = 2;
  missingGenObs.ci.history.registered_generations = [1, 2];
  missingGenObs.ci.observations[0].generation = 2;
  missingGenObs.reviews[0].generation = 2;
  missingGenObs.revalidation.generation = 2;
  assert.deepEqual(evaluatePolicy(missingGenObs), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });

  const dupCheckAttempt = makePolicyFixture('blueprint');
  dupCheckAttempt.ci.observations.push({
    ...dupCheckAttempt.ci.observations[0],
    external_run_id: 'run-1002',
  });
  dupCheckAttempt.ci.history.registered_run_ids = ['run-1001', 'run-1002'];
  assert.deepEqual(evaluatePolicy(dupCheckAttempt), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });
});

test('R2 policy step 6/8: higher attempt wins over lower attempt in both directions and input orders', () => {
  for (const reverse of [false, true]) {
    // attempt 1 failure, attempt 2 success -> ACCEPTED
    const passLater = makePolicyFixture('blueprint');
    const a1Fail = { ...passLater.ci.observations[0], attempt: 1, conclusion: 'failure' };
    const a2Pass = { ...passLater.ci.observations[0], attempt: 2, conclusion: 'success' };
    passLater.ci.observations = reverse ? [a2Pass, a1Fail] : [a1Fail, a2Pass];
    passLater.reviews[0].attempt = 2;
    assert.deepEqual(evaluatePolicy(passLater), { verdict: 'ACCEPTED', reason: 'POLICY_SATISFIED', exit_code: 0 });

    // attempt 1 success, attempt 2 failure -> LATEST_RUN_FAILED
    const failLater = makePolicyFixture('blueprint');
    const a1Pass = { ...failLater.ci.observations[0], attempt: 1, conclusion: 'success' };
    const a2Fail = { ...failLater.ci.observations[0], attempt: 2, conclusion: 'failure' };
    failLater.ci.observations = reverse ? [a2Fail, a1Pass] : [a1Pass, a2Fail];
    failLater.reviews[0].attempt = 2;
    assert.deepEqual(evaluatePolicy(failLater), { verdict: 'REJECTED', reason: 'LATEST_RUN_FAILED', exit_code: 1 });
  }
});

test('R2 policy step 10: review binding fields, quorum count 2 with 1 reviewer, and role mismatch', () => {
  const reviewFieldMismatches = [
    ['commit_oid', SHA_B],
    ['controls_digest', '0'.repeat(64)],
    ['toolchain_digest', '0'.repeat(64)],
    ['policy_digest', '0'.repeat(64)],
    ['generation', 2],
    ['external_run_id', 'run-other'],
    ['attempt', 2],
  ];
  for (const [field, badVal] of reviewFieldMismatches) {
    const input = makePolicyFixture('blueprint');
    input.reviews[0][field] = badVal;
    assert.deepEqual(
      evaluatePolicy(input),
      { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 },
      `review ${field} mismatch`
    );
  }

  const quorumTwo = makePolicyFixture('blueprint', {
    rules: { reviewer_quorum: [{ role: 'owner', count: 2 }] },
  });
  assert.deepEqual(evaluatePolicy(quorumTwo), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });

  const wrongRole = makePolicyFixture('blueprint');
  wrongRole.reviews[0].role = 'peer';
  assert.deepEqual(evaluatePolicy(wrongRole), { verdict: 'BLOCKED', reason: 'REVIEW_REQUIRED', exit_code: 2 });
});

test('R2 policy step 11: revalidation.generation mismatch only returns BLOCKED/CI_HISTORY_INCOMPLETE 2', () => {
  const input = makePolicyFixture('blueprint');
  input.revalidation.generation = 2;
  assert.deepEqual(evaluatePolicy(input), { verdict: 'BLOCKED', reason: 'CI_HISTORY_INCOMPLETE', exit_code: 2 });
});

test('R2 policy & validator: duplicate quorum role and validateVerifierResult failure cases', () => {
  const dupQuorum = makePolicyFixture('blueprint', {
    rules: {
      reviewer_quorum: [
        { role: 'owner', count: 1 },
        { role: 'owner', count: 1 },
      ],
    },
  });
  assert.deepEqual(evaluatePolicy(dupQuorum), { verdict: 'BLOCKED', reason: 'POLICY_UNAVAILABLE', exit_code: 2 });

  const validVerifier = {
    cli: {
      schema_version: 1,
      run_id: SYNTH_RUN_ID,
      verdict: 'VERIFIED',
      reason: 'LOCAL_ONLY',
      exit_code: 0,
      evidence_relpath: `${SYNTH_RUN_ID}/manifest.json`,
    },
    manifest_digest: DIGEST_MANIFEST,
    verified_manifest: { run_id: SYNTH_RUN_ID },
  };
  assert.equal(validateVerifierResult(validVerifier).ok, true);

  const wrongExit = structuredClone(validVerifier);
  wrongExit.cli.exit_code = 1;
  assert.equal(validateVerifierResult(wrongExit).ok, false);

  const missingDigest = structuredClone(validVerifier);
  missingDigest.manifest_digest = null;
  assert.equal(validateVerifierResult(missingDigest).ok, false);

  const missingManifest = structuredClone(validVerifier);
  missingManifest.verified_manifest = null;
  assert.equal(validateVerifierResult(missingManifest).ok, false);

  const extraField = structuredClone(validVerifier);
  extraField.cli.extra = 'unexpected';
  assert.equal(validateVerifierResult(extraField).ok, false);
});

// --- R5: Runner and verifier symlink entrypoint tests ---

test('R5 CLI: verify-runner.mjs and verify-evidence.mjs via file or directory symlink return USAGE/INVALID_ARGUMENT exit 64', t => {
  const linkBase = mkdtempSync(join(tmpdir(), 'm23-r5-symlink-'));
  t.after(() => rmSync(linkBase, { recursive: true, force: true }));

  const runnerLink = join(linkBase, 'runner-link.mjs');
  const evidenceLink = join(linkBase, 'evidence-link.mjs');
  const dirLink = join(linkBase, 'scripts-link');
  symlinkSync(join(repoRoot, 'scripts/verify-runner.mjs'), runnerLink);
  symlinkSync(join(repoRoot, 'scripts/verify-evidence.mjs'), evidenceLink);
  symlinkSync(join(repoRoot, 'scripts'), dirLink);

  const targets = [
    runnerLink,
    join(dirLink, 'verify-runner.mjs'),
    evidenceLink,
    join(dirLink, 'verify-evidence.mjs'),
  ];

  for (const entryPath of targets) {
    const res = spawnSync(
      process.execPath,
      [entryPath, '--bogus-flag'],
      { encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(res.error, undefined, res.error?.message);
    assert.equal(res.status, 64, `Expected exit 64 for ${entryPath}, got ${res.status}: ${res.stdout} ${res.stderr}`);
    const lines = res.stdout.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `Expected single-line JSON stdout for ${entryPath}, got: ${res.stdout}`);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.verdict, 'USAGE');
    assert.equal(parsed.reason, 'INVALID_ARGUMENT');
    assert.equal(parsed.exit_code, 64);
  }
});

test('R5 module import: importing verify-runner.mjs and verify-evidence.mjs does not execute CLI', () => {
  const runnerUrl = pathToFileURL(join(repoRoot, 'scripts/verify-runner.mjs')).href;
  const evidenceUrl = pathToFileURL(join(repoRoot, 'scripts/verify-evidence.mjs')).href;
  const script = [
    `import { run } from ${JSON.stringify(runnerUrl)};`,
    `import { verifyEvidence } from ${JSON.stringify(evidenceUrl)};`,
    `process.stdout.write(JSON.stringify({ runner: typeof run, verifier: typeof verifyEvidence }) + '\\n');`,
  ].join(' ');

  const res = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script, '--', '--bogus-flag'],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(res.error, undefined, res.error?.message);
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `Expected only module marker output, got: ${res.stdout}`);
  assert.deepEqual(JSON.parse(lines[0]), { runner: 'function', verifier: 'function' });
});

test('red control: this test must fail', () => { assert.fail('intentional red control'); });
