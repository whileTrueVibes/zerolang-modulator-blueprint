// Synthetic M2.2 evidence bundle generator for tests.
// Uses strictly synthetic paths, digests, and temporary Git repositories.
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync,
  rmSync, lstatSync, realpathSync, copyFileSync, existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digest } from '../../scripts/lib/runner-core.mjs';
import { gitEnv, inventory, tree, manifestDigest } from '../../scripts/lib/runner-io.mjs';
import { BLUEPRINT_STEP_IDS } from '../../scripts/lib/evidence-verify.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
export const verifierEntry = join(repoRoot, 'scripts/verify-evidence.mjs');
const runnerEntry = join(repoRoot, 'scripts/verify-runner.mjs');
const acceptanceEntry = join(repoRoot, 'scripts/acceptance-gate.mjs');

export const SYNTH_CASES = Object.freeze([
  { name: 'empty', stdin_hex: '', stdout: '0\n', exit: 0 },
  { name: 'ascii', stdin_hex: '6162', stdout: '4\n', exit: 0 },
  { name: 'thai', stdin_hex: 'e0b881', stdout: '6\n', exit: 0 },
]);

export const SYNTH_REGRESSION_NAMES = Object.freeze(
  Array.from({ length: 36 }, (_, i) => `synthetic case ${String(i + 1).padStart(2, '0')}`)
);

export const SYNTH_RUN_ID = '11111111-2222-4333-8444-555555555555';
export const SYNTH_DEMO_PROJECT = '/tmp/zero-runner-synth/project';
export const SYNTH_DEMO_COMMIT = 'd'.repeat(40);
export const SYNTH_LEAF_SHA = 'sha256:' + 'e'.repeat(64);
export const SYNTH_LEAF_BYTES = 7;
export const SYNTH_REVISION = 'sha256:' + '7'.repeat(64);
export const SYNTH_RECEIPT_DIGEST = 'sha256:' + '8'.repeat(64);
export const SYNTH_ENVELOPE_DIGEST = 'sha256:' + '9'.repeat(64);
export const SYNTH_PACK_MOD_DIGEST = 'sha256:' + '2'.repeat(64);
export const SYNTH_STARTED_UTC = '2026-01-15T10:00:00.000Z';
export const SYNTH_FINISHED_UTC = '2026-01-15T10:00:05.000Z';

function gitCall(cwd, argv, input) {
  const res = spawnSync('/usr/bin/git', ['-C', cwd, ...argv], {
    input,
    encoding: 'utf8',
    timeout: 5000,
    env: {
      ...gitEnv,
      GIT_AUTHOR_NAME: 'synthetic-author',
      GIT_AUTHOR_EMAIL: 'synthetic@local.invalid',
      GIT_COMMITTER_NAME: 'synthetic-author',
      GIT_COMMITTER_EMAIL: 'synthetic@local.invalid',
    },
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`git ${argv.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function writePrivate(absPath, data) {
  mkdirSync(dirname(absPath), { recursive: true, mode: 0o700 });
  const buf = Buffer.isBuffer(data)
    ? data
    : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n', 'utf8');
  writeFileSync(absPath, buf, { mode: 0o600 });
  chmodSync(absPath, 0o600);
  return buf;
}

export function buildRepoRunnerFiles() {
  const runnerFiles = inventory(join(repoRoot, 'scripts/lib'))
    .map(e => ({ ...e, path: 'scripts/lib/' + e.path }))
    .concat(
      inventory(join(repoRoot, 'schemas')).map(e => ({ ...e, path: 'schemas/' + e.path })),
      {
        path: 'scripts/verify-runner.mjs',
        mode: (lstatSync(runnerEntry).mode & 0o111) ? '100755' : '100644',
        sha256: digest(readFileSync(runnerEntry)),
      },
      {
        path: 'scripts/verify-evidence.mjs',
        mode: (lstatSync(verifierEntry).mode & 0o111) ? '100755' : '100644',
        sha256: digest(readFileSync(verifierEntry)),
      },
      {
        path: 'scripts/acceptance-gate.mjs',
        mode: (lstatSync(acceptanceEntry).mode & 0o111) ? '100755' : '100644',
        sha256: digest(readFileSync(acceptanceEntry)),
      }
    );
  return runnerFiles;
}

export function buildSyntheticStepLogs({
  demoProject = SYNTH_DEMO_PROJECT,
  demoCommit = SYNTH_DEMO_COMMIT,
  revision = SYNTH_REVISION,
  receiptDigest = SYNTH_RECEIPT_DIGEST,
  envelopeDigest = SYNTH_ENVELOPE_DIGEST,
  leafSha = SYNTH_LEAF_SHA,
  leafBytes = SYNTH_LEAF_BYTES,
  packModDigest = SYNTH_PACK_MOD_DIGEST,
  regressionNames = SYNTH_REGRESSION_NAMES,
  casesList = SYNTH_CASES,
  requireAudit = true,
  npmVersion = '11.21.3',
  zeroVersion = '0.20.0',
  zeroTarget = 'linux-x86_64',
} = {}) {
  const gateReport = {
    ok: true,
    gate: 'zero-gate/v0.2.0',
    project: demoProject,
    verified_ranges: 1,
    unsafe_bytes: 0,
    recorded_cases: casesList.length,
    receipt: 'verified',
    receipt_contract_version: 1,
    revision,
    receipt_digest: receiptDigest,
  };
  const gateLine = JSON.stringify(gateReport) + '\n';
  const tapLines = [
    'TAP version 13',
    ...regressionNames.map((n, i) => `ok ${i + 1} - ${n}`),
    `1..${regressionNames.length}`,
    `# tests ${regressionNames.length}`,
    `# pass ${regressionNames.length}`,
    '# fail 0',
    '',
  ].join('\n');

  const receiptObj = {
    ok: true,
    code: 'verified',
    revision,
    receipt_digest: receiptDigest,
    envelope_digest: envelopeDigest,
    ranges: 1,
    cases: casesList.length,
  };

  const auditObj = {
    ok: true,
    code: 'verified',
    verdict: 'verified',
    project: demoProject,
    target: zeroTarget,
    abi: 'zerolang-leaf-v1',
    elf: {
      ok: true,
      code: 'verified',
      elf: {
        bytes: 8192,
        sha256: revision,
        regions: [
          { range_id: 'envelope', kind: 'envelope', used_length: 147, bytes: 147, sha256: envelopeDigest },
          { range_id: 'leaf_main', kind: 'authored', used_length: leafBytes, bytes: leafBytes, sha256: leafSha },
        ],
        envelope: { bytes: 147, sha256: envelopeDigest },
      },
    },
    verified_ranges: 1,
    waived_ranges: 0,
    ranges: [
      { range_id: 'leaf_main', ok: true },
    ],
    ...(requireAudit ? {
      audit: {
        ok: true,
        code: 'audited',
        project: demoProject,
        unsafe_bytes: 0,
        total_exceptions: 0,
      },
    } : {}),
  };

  return {
    'version-npm': { stdout: `${npmVersion}\n`, stderr: '' },
    'version-zero': { stdout: `zero ${zeroVersion} (${zeroTarget})\n`, stderr: '' },
    'catalog-smoke': { stdout: JSON.stringify({ ok: true, total_scanned: 42, matched: 0, matches: [] }) + '\n', stderr: '' },
    'regression': { stdout: tapLines, stderr: '' },
    'bootstrap': {
      stdout: [
        `1/4 Creating verified ZeroLang skeleton at ${demoProject} ...`,
        `approved: zerolang-verified-workflow @ ${demoProject} (${packModDigest})`,
        `Ready! Project initialized at: ${demoProject}`,
        '',
      ].join('\n'),
      stderr: '',
    },
    'validate-agy': {
      stdout: [
        'VALID: zerolang-verified-workflow@0.2.0 [team] (4 rule(s))',
        '  adapter: agy (Antigravity CLI Hook Adapter)',
        `  digest: OK (${packModDigest})`,
        '',
      ].join('\n'),
      stderr: '',
    },
    'validate-codex': {
      stdout: [
        'VALID: zerolang-verified-workflow@0.2.0 [team] (4 rule(s))',
        '  adapter: codex (Codex CLI Hook Adapter)',
        `  digest: OK (${packModDigest})`,
        '',
      ].join('\n'),
      stderr: '',
    },
    'placeholder': {
      stdout: '',
      stderr: '[zero-gate FAIL] `intent.md` still contains the unedited starter placeholder.\n',
    },
    'verify-leaf': {
      stdout: JSON.stringify({
        ok: true,
        code: 'verified',
        leaf: { bytes: leafBytes, sha256: leafSha, profile: 'zerolang-leaf-v1' },
      }, null, 2) + '\n',
      stderr: '',
    },
    'fmt': {
      stdout: JSON.stringify({
        ok: true,
        code: 'format-ok',
        file: `${demoProject}/leaf.hex`,
        bytes: leafBytes,
      }, null, 2) + '\n',
      stderr: '',
    },
    'lint': {
      stdout: JSON.stringify({
        ok: true,
        code: 'lint-clean',
        file: `${demoProject}/leaf.hex`,
        problems: [],
      }, null, 2) + '\n',
      stderr: '',
    },
    'publish': {
      stdout: JSON.stringify({
        ok: true,
        revision,
        range: 'leaf_main',
        used_length: leafBytes,
        cases: casesList.map(c => ({ name: c.name, ok: true, detail: 'ok' })),
        verified_ranges: ['leaf_main'],
      }, null, 2) + '\n',
      stderr: '',
    },
    'receipt': {
      stdout: JSON.stringify(receiptObj, null, 2) + '\n',
      stderr: '',
    },
    'npm-test': {
      stdout: `\n> zerolang-modulator-project@0.2.0 test\n> node scripts/zero-gate.mjs\n\n${gateLine}`,
      stderr: '',
    },
    'gate-full': { stdout: gateLine, stderr: '' },
    'gate-compact': { stdout: gateLine, stderr: '' },
    'public-cases': {
      stdout: JSON.stringify({
        ok: true,
        code: 'verified',
        ranges: 1,
        range: 'leaf_main',
        recorded_cases: casesList.length,
        executed: true,
        cases: casesList.map(c => ({ name: c.name, ok: true, detail: 'ok' })),
      }, null, 2) + '\n',
      stderr: '',
    },
    'audit': {
      stdout: JSON.stringify(auditObj, null, 2) + '\n',
      stderr: '',
    },
    'stale-lint': {
      stdout: JSON.stringify({
        ok: true,
        code: 'lint-clean',
        file: `${dirname(demoProject)}/stale/leaf.hex`,
        problems: [],
      }, null, 2) + '\n',
      stderr: '',
    },
    'stale': {
      stdout: '',
      stderr: '[zero-gate FAIL] Unpublished edits in `leaf.hex`: disk bytes (4B) differ from published range `leaf_main` (7B).\n',
    },
    'demo-add': { stdout: '', stderr: '' },
    'demo-commit': { stdout: '', stderr: '' },
    'gate-after-commit': { stdout: gateLine, stderr: '' },
    'demo-sha': { stdout: `${demoCommit}\n`, stderr: '' },
  };
}

export function createSyntheticEnvironment(t, {
  profile = 'blueprint',
  controlId = 'synth-v4',
  runId = SYNTH_RUN_ID,
  requireAudit = true,
  withPriorCommit = false,
  withCanaryScript = false,
} = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'm22-ev-fixture-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const repoDir = join(base, 'repo');
  const fakeHome = join(base, 'home');
  const evidenceRoot = join(base, 'evidence');
  const canaryMarker = join(base, 'canary-executed.flag');
  mkdirSync(repoDir, { mode: 0o700 });
  mkdirSync(fakeHome, { mode: 0o700 });
  mkdirSync(evidenceRoot, { mode: 0o700 });

  gitCall(repoDir, ['init', '-q']);

  const putRepoFile = (rel, content, mode = 0o644) => {
    const abs = join(repoDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, { mode });
    chmodSync(abs, mode);
  };

  let priorSha = null;
  if (withPriorCommit) {
    putRepoFile('package.json', '{"name":"synth-prior"}\n', 0o644);
    putRepoFile('scripts/zero-gate.mjs', '// prior gate\n', 0o755);
    putRepoFile('.modulator/pack.json', '{"version":"0.1.0"}\n', 0o644);
    gitCall(repoDir, ['add', '.']);
    gitCall(repoDir, ['commit', '-qm', 'prior commit with older controls']);
    priorSha = gitCall(repoDir, ['rev-parse', 'HEAD']);
  }

  const gateContent = withCanaryScript
    ? `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(canaryMarker)}, 'ran');\n`
    : '// synthetic zero-gate\n';
  const strictJsonContent = '// synthetic strict-json\n';
  const packContent = '{"id":"zerolang-verified-workflow","version":"0.2.0"}\n';
  const rootPkgContent = '{"name":"synth-blueprint","scripts":{"test":"echo canary"}}\n';
  const tmplPkgContent = '{"name":"synth-project-template","scripts":{"test":"node scripts/zero-gate.mjs"}}\n';
  const initScriptContent = withCanaryScript
    ? `#!/bin/sh\necho ran > ${JSON.stringify(canaryMarker)}\n`
    : '#!/bin/sh\nexit 0\n';

  putRepoFile('package.json', rootPkgContent, 0o644);
  putRepoFile('templates/project/package.json', tmplPkgContent, 0o644);
  putRepoFile('scripts/zero-gate.mjs', gateContent, 0o755);
  putRepoFile('scripts/lib/strict-json.mjs', strictJsonContent, 0o644);
  putRepoFile('scripts/init-zerolang-modulator.sh', initScriptContent, 0o755);
  putRepoFile('.modulator/pack.json', packContent, 0o644);
  putRepoFile('schemas/evidence.schema.json', '{"synthetic":true}\n', 0o644);
  putRepoFile('regression/public-results.test.mjs', '// synthetic regression\n', 0o644);
  putRepoFile('regression/fixtures/double-length/leaf.hex', '0000: c3 ; ret\n', 0o644);
  putRepoFile('regression/fixtures/double-length/stale.hex', '0000: 90 c3 ; nop ret\n', 0o644);
  putRepoFile('regression/fixtures/double-length/spec-intent.md', '# Synthetic intent\n', 0o644);
  putRepoFile('regression/fixtures/double-length/tests.json', JSON.stringify({ cases: SYNTH_CASES }) + '\n', 0o644);

  gitCall(repoDir, ['add', '.']);
  gitCall(repoDir, ['commit', '-qm', 'synthetic commit A']);
  const sha = gitCall(repoDir, ['rev-parse', 'HEAD']);
  const treeOid = gitCall(repoDir, ['rev-parse', `${sha}^{tree}`]);
  const commitEntries = tree(repoDir, sha);
  const inputDigest = manifestDigest(commitEntries);

  const controlFiles = commitEntries.map(e => ({ path: e.path, mode: e.mode, sha256: e.sha256 }));
  const runnerFiles = buildRepoRunnerFiles();

  const policy = {
    verified_ranges: 1,
    cases: SYNTH_CASES.map(c => ({ ...c })),
    require_audit: requireAudit,
    ...(profile === 'blueprint' ? { regression_names: [...SYNTH_REGRESSION_NAMES] } : {}),
  };
  const tools = {
    node: { path: '/opt/synth/bin/node', sha256: '1'.repeat(64), version: 'v24.24.0' },
    npm: { path: '/opt/synth/bin/npm', sha256: '2'.repeat(64), version: '11.21.3' },
    zero: { path: '/opt/synth/bin/zero', sha256: '3'.repeat(64), version: '0.20.0', target: 'linux-x86_64' },
    'guest-exec': { path: '/opt/synth/bin/guest-exec', sha256: '4'.repeat(64) },
    modulator: { path: '/opt/synth/bin/modulator', sha256: '5'.repeat(64), version: '0.2.0' },
    bash: { path: '/usr/bin/bash', sha256: '6'.repeat(64) },
    git: { path: '/usr/bin/git', sha256: '7'.repeat(64), version: '2.43.0' },
  };
  const reference = {
    schema_version: 1,
    trust: 'local-reviewed',
    baseline: 'candidate',
    repo_id: 'synthetic-blueprint',
    profile,
    policy_id: 'synth-policy-v1',
    policy,
    policy_digest: digest(JSON.stringify(policy)),
    tools,
    toolchain_digest: digest(JSON.stringify(tools)),
    files: controlFiles,
    runner_files: runnerFiles,
    catalog: { id: 'synth-catalog-v1', root: join(base, 'catalog'), home_relative: '.zerolang/catalog', files: [] },
  };

  const configRoot = join(fakeHome, '.config/zero-blueprint');
  const controlDir = join(configRoot, 'controls', controlId);
  mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  const registryBytes = Buffer.from(JSON.stringify({
    evidence_root: evidenceRoot,
    repositories: [{
      repo_id: 'synthetic-blueprint',
      root: repoDir,
      profile,
      controls: [controlId],
    }],
  }, null, 2) + '\n');
  writePrivate(join(configRoot, 'registry.json'), registryBytes);
  const refBytes = Buffer.from(JSON.stringify(reference, null, 2) + '\n');
  writePrivate(join(controlDir, 'reference.json'), refBytes);
  const controlsDigest = digest(refBytes);

  const bundle = writeSyntheticBundle({
    evidenceRoot,
    runId,
    repoId: 'synthetic-blueprint',
    profile,
    sha,
    treeOid,
    commitEntries,
    inputDigest,
    reference,
    controlsDigest,
    requireAudit,
  });

  const argv = [
    '--run-id', runId,
    '--repo', repoDir,
    '--profile', profile,
    '--sha', sha,
    '--control', controlId,
  ];

  return {
    base,
    repoDir,
    fakeHome,
    evidenceRoot,
    canaryMarker,
    sha,
    priorSha,
    treeOid,
    commitEntries,
    inputDigest,
    reference,
    controlsDigest,
    runId,
    controlId,
    argv,
    bundle,
    gitCall: (args, input) => gitCall(repoDir, args, input),
  };
}

export function writeSyntheticBundle({
  evidenceRoot,
  runId = SYNTH_RUN_ID,
  repoId = 'synthetic-blueprint',
  profile = 'blueprint',
  sha,
  treeOid,
  commitEntries,
  inputDigest,
  reference,
  controlsDigest,
  requireAudit = true,
  mode = 'pass',
  resultOverride = null,
  sourceOverride = null,
  stepCount = 24,
  includeInputs = true,
  includeEnv = true,
  includeDemoBefore = true,
  includeDemoPublic = true,
  includeDemoAfter = true,
  checksShape = 'details',
} = {}) {
  const runDir = join(evidenceRoot, runId);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);

  const artifacts = [];
  const putArtifact = (relPath, content) => {
    const buf = writePrivate(join(runDir, relPath), content);
    artifacts.push({ path: relPath, size_bytes: buf.length, sha256: digest(buf) });
    return buf;
  };

  if (includeInputs) {
    putArtifact('inputs.json', { files: commitEntries, input_digest: inputDigest });
  }
  if (includeEnv) {
    putArtifact('environment.json', {
      platform: 'linux',
      arch: 'x64',
      tools: reference.tools,
      catalog: reference.catalog.id,
      preflight: 'PASS',
      hook_trust: 'unknown',
    });
  }

  const logs = buildSyntheticStepLogs({ requireAudit });
  const chosenStepIds = BLUEPRINT_STEP_IDS.slice(0, stepCount);
  const steps = [];
  for (const id of chosenStepIds) {
    const neg = id === 'placeholder' || id === 'stale';
    const outRef = `steps/${id}/stdout.log`;
    const errRef = `steps/${id}/stderr.log`;
    putArtifact(outRef, logs[id].stdout);
    putArtifact(errRef, logs[id].stderr);
    steps.push({
      id,
      check_id: id,
      status: 'PASS',
      reason: neg ? 'EXPECTED_FAILURE' : null,
      exit_code: neg ? 1 : 0,
      signal: null,
      duration_ms: 5,
      started_utc: SYNTH_STARTED_UTC,
      finished_utc: SYNTH_FINISHED_UTC,
      stdout_ref: outRef,
      stderr_ref: errRef,
      expected_failure: neg,
    });
  }

  const currentDoc = { schema: 'zerolang-current-v1', digest: SYNTH_REVISION };
  if (includeDemoBefore) putArtifact('demo/current-before.json', currentDoc);
  if (includeDemoPublic) putArtifact('demo/public.json', { cases: SYNTH_CASES });
  if (includeDemoAfter) putArtifact('demo/current-after.json', currentDoc);

  const result = resultOverride ?? (
    mode === 'pass'
      ? { verdict: 'VERIFIED', reason: 'LOCAL_ONLY', exit_code: 0 }
      : { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 }
  );

  if (checksShape === 'details') {
    const receiptStdoutBuf = Buffer.from(logs.receipt.stdout, 'utf8');
    putArtifact('checks.json', {
      audit_available: requireAudit,
      revision: SYNTH_REVISION,
      receipt_digest: SYNTH_RECEIPT_DIGEST,
      receipt_stdout_sha256: digest(receiptStdoutBuf),
      demo_commit_oid: SYNTH_DEMO_COMMIT,
      demo_project_path: SYNTH_DEMO_PROJECT,
      demo_bootstrap_hashes: {
        'scripts/zero-gate.mjs': reference.files.find(e => e.path === 'scripts/zero-gate.mjs').sha256,
        'scripts/lib/strict-json.mjs': reference.files.find(e => e.path === 'scripts/lib/strict-json.mjs').sha256,
        '.modulator/pack.json': reference.files.find(e => e.path === '.modulator/pack.json').sha256,
        'package.json': reference.files.find(e => e.path === 'templates/project/package.json').sha256,
      },
    });
  } else {
    putArtifact('checks.json', { result });
  }

  const runnerDigest = reference.runner_files.find(e => e.path === 'scripts/verify-runner.mjs').sha256;
  const gateDigest = reference.files.find(e => e.path === 'scripts/zero-gate.mjs').sha256;
  const packDigest = reference.files.find(e => e.path === '.modulator/pack.json').sha256;

  const manifest = {
    schema_version: 1,
    run_id: runId,
    started_utc: SYNTH_STARTED_UTC,
    finished_utc: SYNTH_FINISHED_UTC,
    source: {
      repo_id: repoId,
      profile,
      commit_oid: sha,
      tree_oid: treeOid,
      head_before: sha,
      head_after: sha,
      clean_before: true,
      clean_after: true,
      input_digest: inputDigest,
      demo_commit_oid: mode === 'pass' ? SYNTH_DEMO_COMMIT : null,
      ...sourceOverride,
    },
    producer: {
      kind: 'local',
      runner_version: 'm2.2.0',
      runner_digest: runnerDigest,
    },
    controls: {
      policy_id: reference.policy_id,
      policy_digest: reference.policy_digest,
      controls_digest: controlsDigest,
      toolchain_digest: reference.toolchain_digest,
      baseline_status: 'candidate',
      gate_digest: gateDigest,
      pack_digest: packDigest,
    },
    steps,
    artifacts,
    result,
    previous_run_id: null,
  };

  const manifestBuf = writePrivate(join(runDir, 'manifest.json'), manifest);
  return { runDir, manifestPath: join(runDir, 'manifest.json'), manifest, manifestDigest: digest(manifestBuf) };
}

// Mutate files/manifest and recompute size_bytes + sha256 for all remaining artifacts
// so tampering bypasses Stage 7 hash checks and exercises Stage 8/9 independent checks.
export function tamperAndRehash(runDir, mutateFn) {
  const manifestPath = join(runDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const readJson = rel => JSON.parse(readFileSync(join(runDir, rel), 'utf8'));
  const writeJson = (rel, obj) => writePrivate(join(runDir, rel), obj);
  const writeRaw = (rel, data) => writePrivate(join(runDir, rel), data);
  const readRaw = rel => readFileSync(join(runDir, rel), 'utf8');
  const removeArtifact = rel => {
    rmSync(join(runDir, rel), { force: true });
    manifest.artifacts = manifest.artifacts.filter(a => a.path !== rel);
  };
  const addArtifact = (rel, data) => {
    const buf = writePrivate(join(runDir, rel), data);
    if (!manifest.artifacts.some(a => a.path === rel)) {
      manifest.artifacts.push({ path: rel, size_bytes: buf.length, sha256: digest(buf) });
    }
  };

  mutateFn({ manifest, readJson, writeJson, writeRaw, readRaw, removeArtifact, addArtifact, runDir });

  for (const entry of manifest.artifacts) {
    const abs = join(runDir, entry.path);
    if (existsSync(abs) && lstatSync(abs).isFile()) {
      const buf = readFileSync(abs);
      entry.size_bytes = buf.length;
      entry.sha256 = digest(buf);
    }
  }
  const buf = writePrivate(manifestPath, manifest);
  return { manifest, manifestDigest: digest(buf) };
}

export function runVerifierCli(argv, fakeHome) {
  const res = spawnSync(process.execPath, [verifierEntry, ...argv], {
    cwd: repoRoot,
    env: {
      PATH: dirname(process.execPath) + ':/usr/bin:/bin',
      HOME: fakeHome,
      LANG: 'C',
      LC_ALL: 'C',
    },
    encoding: 'utf8',
    timeout: 15000,
  });
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    json: res.stdout ? JSON.parse(res.stdout) : null,
  };
}

export function runVerifierInProcess(argv, fakeHome, verifierFn) {
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    return verifierFn(argv);
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

export function copyRunnerForControlTest(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'm22-ve-pin-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runnerCopy = join(base, 'runner');
  mkdirSync(runnerCopy, { mode: 0o700 });
  for (const dir of ['scripts/lib', 'schemas']) {
    for (const e of inventory(join(repoRoot, dir))) {
      const dst = join(runnerCopy, dir, e.path);
      mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
      copyFileSync(join(repoRoot, dir, e.path), dst);
      chmodSync(dst, e.mode === '100755' ? 0o755 : 0o644);
    }
  }
  for (const f of ['scripts/verify-runner.mjs', 'scripts/verify-evidence.mjs']) {
    const src = join(repoRoot, f);
    const dst = join(runnerCopy, f);
    copyFileSync(src, dst);
    chmodSync(dst, (lstatSync(src).mode & 0o111) ? 0o755 : 0o644);
  }
  return { base, runnerCopy };
}
