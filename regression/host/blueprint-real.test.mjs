// Real Host blueprint integration test.
// Exercises production environment(), execute(), and plan() against real zero,
// npm, modulator, and catalog inside a disposable temporary workspace.
// Missing tools or catalog MUST fail (never skip).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, copyFileSync, cpSync, readFileSync,
  existsSync, realpathSync, rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { withDeadline, remaining, createWorkspace, cleanupWorkspace } from '../../scripts/lib/runner-lifecycle.mjs';
import { environment } from '../../scripts/lib/runner-controls.mjs';
import { execute, inventory } from '../../scripts/lib/runner-io.mjs';
import { completed, negative, toolVersion } from '../../scripts/lib/runner-core.mjs';
import { plan } from '../../scripts/lib/runner-plan.mjs';

const repoRoot = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));

function resolveExecutable(name, candidates = []) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return realpathSync(candidate);
  }
  const which = spawnSync('/bin/sh', ['-c', `command -v ${name}`], {
    env: {
      PATH: [
        dirname(process.execPath),
        join(homedir(), '.zerolang/bin'),
        process.env.PATH || '',
        '/usr/local/bin:/usr/bin:/bin',
      ].filter(Boolean).join(':'),
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  if (which.status === 0 && which.stdout.trim() && existsSync(which.stdout.trim())) {
    return realpathSync(which.stdout.trim());
  }
  assert.fail(`Required Host tool missing (cannot skip): ${name}`);
}

function parseGateLine(stdout) {
  const lines = stdout.trimEnd().split('\n');
  const jsonLines = lines.filter(line => line.trimStart().startsWith('{'));
  assert.equal(jsonLines.length, 1, `expected single JSON report line, got ${jsonLines.length}: ${stdout}`);
  assert.equal(jsonLines[0], lines.at(-1), 'JSON report must be the last stdout line');
  return JSON.parse(jsonLines[0]);
}

test('M2 Host real blueprint end-to-end via production environment(), execute(), and plan()', { timeout: 660000 }, async t => {
  assert.equal(process.platform, 'linux', 'real blueprint test requires Linux Host');
  assert.equal(process.arch, 'x64', 'real blueprint test requires x86_64 Linux Host');

  const nodeBin = realpathSync(process.execPath);
  const zeroHome = join(homedir(), '.zerolang');
  const zeroBin = resolveExecutable('zero', [process.env.ZERO_BIN, join(zeroHome, 'bin/zero')]);
  const guestExecBin = resolveExecutable('guest-exec', [join(dirname(zeroBin), 'guest-exec'), join(zeroHome, 'bin/guest-exec')]);
  const npmBin = resolveExecutable('npm', [join(dirname(nodeBin), 'npm')]);
  const modulatorBin = resolveExecutable('modulator', [join(dirname(nodeBin), 'modulator')]);
  const bashBin = resolveExecutable('bash', ['/usr/bin/bash', '/bin/bash']);
  const gitBin = resolveExecutable('git', ['/usr/bin/git', '/usr/local/bin/git']);

  const catalogCandidate = join(zeroHome, 'catalog');
  assert.equal(existsSync(catalogCandidate), true, `Required real ZeroLang catalog missing (cannot skip): ${catalogCandidate}`);
  const catalogRoot = realpathSync(catalogCandidate);

  const lock = JSON.parse(readFileSync(join(repoRoot, 'toolchain.lock.json'), 'utf8'));
  const totalStarted = performance.now();

  const inventoryStarted = performance.now();
  const catalogFiles = inventory(catalogRoot);
  const inventoryMs = Math.round(performance.now() - inventoryStarted);
  assert.ok(catalogFiles.length > 0, 'real ZeroLang catalog must not be empty');

  const evidenceBase = mkdtempSync(join(tmpdir(), 'm212-bp-real-ev-'));
  let workspace = null;
  const recordedSteps = [];

  try {
    const result = await withDeadline(async () => {
      workspace = createWorkspace(repoRoot, evidenceBase);
      const work = workspace.path;
      const snapshot = join(work, 'snapshot');
      mkdirSync(snapshot, { recursive: true, mode: 0o700 });

      // Copy reviewed blueprint template & test files into isolated snapshot.
      for (const rel of [
        'AGENTS.md',
        'package.json',
        'templates/project/package.json',
        'toolchain.lock.json',
        '.modulator/pack.json',
        'scripts/init-zerolang-modulator.sh',
        'scripts/zero-gate.mjs',
        'scripts/lib/strict-json.mjs',
        'regression/public-results.test.mjs',
      ]) {
        const dest = join(snapshot, rel);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        copyFileSync(join(repoRoot, rel), dest);
      }
      cpSync(join(repoRoot, 'regression/fixtures'), join(snapshot, 'regression/fixtures'), {
        recursive: true,
      });

      const tools = {
        node: { path: nodeBin, version: 'v' + lock.node },
        npm: { path: npmBin, version: lock.npm },
        zero: { path: zeroBin, version: lock.zero, target: 'linux-x86_64' },
        'guest-exec': { path: guestExecBin },
        modulator: { path: modulatorBin },
        bash: { path: bashBin },
        git: { path: gitBin },
      };

      const ref = {
        files: inventory(snapshot),
        tools,
        catalog: {
          id: 'host-real-catalog',
          root: catalogRoot,
          home_relative: '.zerolang/catalog',
          files: catalogFiles,
        },
        policy: null,
      };

      const envStarted = performance.now();
      const env = environment(ref, work);
      const environmentMs = Math.round(performance.now() - envStarted);

      const pre = await execute(nodeBin, ['--test', '--test-isolation=none', '--test-reporter=tap', 'regression/public-results.test.mjs'], {
        cwd: snapshot,
        env,
        timeout: remaining(),
      });
      completed(pre);
      assert.equal(pre.exit_code, 0, `baseline public-results test failed: ${pre.stderr || pre.stdout}`);
      const regressionNames = [...pre.stdout.matchAll(/^ok \d+ - (.+)$/gm)].map(m => m[1]);
      assert.ok(regressionNames.length >= 36, `expected >= 36 regression names, got ${regressionNames.length}`);
      const cases = JSON.parse(readFileSync(join(snapshot, 'regression/fixtures/double-length/tests.json'), 'utf8')).cases;
      ref.policy = {
        verified_ranges: 1,
        cases,
        require_audit: true,
        regression_names: regressionNames,
      };

      const step = async (id, tool, argv, cwd, mode = 'full') => {
        const r = await execute(ref.tools[tool].path, argv, {
          cwd,
          env: { ...env, ZERO_OUTPUT: mode },
          timeout: remaining(),
        });
        recordedSteps.push({
          id,
          tool,
          mode,
          exit_code: r.exit_code,
          signal: r.signal,
          cleanup_verified: r.cleanup_verified,
          duration_ms: r.duration_ms,
          stdout: r.stdout,
          stderr: r.stderr,
        });
        if (['placeholder', 'stale'].includes(id)) negative(r, id);
        return r;
      };

      // Run version and catalog-smoke checks just like verify-runner.mjs.
      for (const name of ['npm', 'zero']) {
        const vr = await step('version-' + name, name, ['--version'], work);
        completed(vr);
        toolVersion(name, vr, ref.tools[name]);
      }
      const smoke = await step('catalog-smoke', 'zero', ['catalog', 'search', '--target', 'linux-x86_64', '--q', 'length'], work);
      completed(smoke);
      assert.equal(smoke.exit_code, 0, `catalog-smoke failed: ${smoke.stderr}`);

      const planStarted = performance.now();
      const details = await plan({ request: { profile: 'blueprint' }, ref, snapshot, work, step });
      const planMs = Math.round(performance.now() - planStarted);

      return { details, environmentMs, planMs, workPath: work };
    }, { ms: 600000 });

    const { details, environmentMs, planMs, workPath } = result;
    cleanupWorkspace(workspace);
    workspace = null;
    assert.equal(existsSync(workPath), false, 'runner workspace must be removed after cleanup');

    const totalMs = Math.round(performance.now() - totalStarted);
    const byId = Object.fromEntries(recordedSteps.map(s => [s.id, s]));

    // Every step must have verified process cleanup.
    for (const s of recordedSteps) {
      assert.equal(s.cleanup_verified, true, `step ${s.id} failed cleanup_verified`);
    }

    // Verify negative controls ran in order and failed with expected reasons.
    const ids = recordedSteps.map(s => s.id);
    assert.equal(byId.placeholder?.exit_code, 1);
    assert.match(byId.placeholder.stderr, /unedited starter placeholder/);
    assert.ok(ids.indexOf('placeholder') < ids.indexOf('publish'));

    assert.equal(byId.stale?.exit_code, 1);
    assert.match(byId.stale.stderr, /Unpublished edits/);
    assert.ok(ids.indexOf('stale') > ids.indexOf('gate-compact'));

    // Verify identical revision and receipt_digest across receipt, npm-test, gate-full, gate-compact, and gate-after-commit.
    const directReceipt = JSON.parse(byId.receipt.stdout);
    const stepIdentities = {
      receipt: { revision: directReceipt.revision, receipt_digest: directReceipt.receipt_digest },
    };
    for (const gateStep of ['npm-test', 'gate-full', 'gate-compact', 'gate-after-commit']) {
      const parsed = parseGateLine(byId[gateStep].stdout);
      assert.equal(parsed.revision, details.revision, `${gateStep} revision mismatch`);
      assert.equal(parsed.receipt_digest, details.receipt_digest, `${gateStep} receipt_digest mismatch`);
      stepIdentities[gateStep] = { revision: parsed.revision, receipt_digest: parsed.receipt_digest };
    }

    assert.equal(details.audit_available, true, 'real zero audit should be available');
    assert.match(details.demo_commit_oid, /^[0-9a-f]{40}$/);

    t.diagnostic(JSON.stringify({
      finding: 'BLUEPRINT_REAL',
      catalog_file_count: catalogFiles.length,
      inventory_ms: inventoryMs,
      environment_ms: environmentMs,
      plan_ms: planMs,
      total_ms: totalMs,
      deadline_ms: 600000,
      within_600s_budget: totalMs < 600000,
      step_count: recordedSteps.length,
      revision: details.revision,
      receipt_digest: details.receipt_digest,
      step_identities_match: true,
      negative_controls: {
        placeholder_exit: byId.placeholder.exit_code,
        stale_exit: byId.stale.exit_code,
      },
      audit_available: details.audit_available,
      demo_commit_oid: details.demo_commit_oid,
      workspace_removed: !existsSync(workPath),
    }));
  } finally {
    if (workspace) {
      try { cleanupWorkspace(workspace); } catch {}
    }
    rmSync(evidenceBase, { recursive: true, force: true });
    assert.equal(existsSync(evidenceBase), false, 'evidence temp root must be removed');
  }
});
