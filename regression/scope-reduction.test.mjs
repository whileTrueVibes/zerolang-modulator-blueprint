import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync,
  lstatSync, symlinkSync, realpathSync, rmSync, existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { candidateEnvironment } from '../scripts/lib/runner-controls.mjs';
import { digest } from '../scripts/lib/runner-core.mjs';
import { inventory, gitEnv } from '../scripts/lib/runner-io.mjs';
import { createRunner } from '../scripts/verify-runner.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const runnerEntry = join(repoRoot, 'scripts/verify-runner.mjs');
const verifierEntry = join(repoRoot, 'scripts/verify-evidence.mjs');
const acceptanceEntry = join(repoRoot, 'scripts/acceptance-gate.mjs');

test('M2 scope: production CLI entry point blocks published with EVALUATOR_UNAVAILABLE exit 2 without invoking candidate tools', t => {
  const base = mkdtempSync(join(tmpdir(), 'm212-pub-block-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const repo = join(base, 'repo');
  const fakeHome = join(base, 'home');
  const evidence = join(base, 'evidence');
  const canaryFile = join(base, 'candidate-invoked.canary');
  mkdirSync(repo, { mode: 0o700 });
  mkdirSync(fakeHome, { mode: 0o700 });
  mkdirSync(evidence, { mode: 0o700 });

  const gitCall = argv => {
    const p = spawnSync('/usr/bin/git', ['-C', repo, ...argv], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...gitEnv,
        GIT_AUTHOR_NAME: 'fixture',
        GIT_AUTHOR_EMAIL: 'fixture@local',
        GIT_COMMITTER_NAME: 'fixture',
        GIT_COMMITTER_EMAIL: 'fixture@local',
      },
    });
    assert.equal(p.error, undefined, p.error?.message);
    assert.equal(p.status, 0, p.stderr);
    return p.stdout.trim();
  };

  gitCall(['init', '-q']);
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(repo, '.modulator'), { recursive: true });
  writeFileSync(join(repo, 'scripts/zero-gate.mjs'), '// fixture gate\n', { mode: 0o755 });
  writeFileSync(join(repo, '.modulator/pack.json'), '{}\n', { mode: 0o644 });
  writeFileSync(join(repo, 'package.json'), '{"name":"fixture"}\n', { mode: 0o644 });
  gitCall(['add', '.']);
  gitCall(['commit', '-qm', 'fixture published target']);
  const sha = gitCall(['rev-parse', 'HEAD']);

  // Canary tool that fails the test if ever executed by the runner.
  const canaryTool = join(base, 'canary-tool');
  writeFileSync(canaryTool, `#!/bin/sh\necho invoked > ${JSON.stringify(canaryFile)}\nexit 0\n`, { mode: 0o700 });
  const canarySha = digest(readFileSync(canaryTool));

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

  const repoEntries = ['scripts/zero-gate.mjs', '.modulator/pack.json', 'package.json'].map(rel => {
    const abs = join(repo, rel);
    return {
      path: rel,
      mode: (lstatSync(abs).mode & 0o111) ? '100755' : '100644',
      sha256: digest(readFileSync(abs)),
    };
  });

  const policy = {
    verified_ranges: 1,
    cases: [{ name: 'empty', stdin_hex: '', stdout: '0\n', exit: 0 }],
    require_audit: false,
  };
  const tools = Object.fromEntries(
    ['node', 'npm', 'zero', 'guest-exec', 'modulator', 'bash', 'git'].map(name => [
      name,
      { path: canaryTool, sha256: canarySha, version: '0.0.0' },
    ])
  );

  // Deliberately include ready=true and evaluator block in the external reference:
  // production verify-runner.mjs must still fail closed with EVALUATOR_UNAVAILABLE.
  const reference = {
    schema_version: 1,
    trust: 'local-reviewed',
    baseline: 'candidate',
    repo_id: 'fixture-published',
    profile: 'published',
    policy_id: 'fixture-policy',
    policy,
    policy_digest: digest(JSON.stringify(policy)),
    tools,
    toolchain_digest: digest(JSON.stringify(tools)),
    files: repoEntries,
    runner_files: runnerFiles,
    ready: true,
    evaluator: { ready: true, protocol: 'linux-peer-v1', worker_id: 'spoofed-worker' },
    catalog: { id: 'fixture', root: base, home_relative: '.zerolang/catalog', files: [] },
  };

  const configRoot = join(fakeHome, '.config/zero-blueprint');
  const controlDir = join(configRoot, 'controls/pub-test');
  mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(configRoot, 'registry.json'),
    JSON.stringify({
      evidence_root: evidence,
      repositories: [{ repo_id: 'fixture-published', root: realpathSync(repo), profile: 'published', controls: ['pub-test'] }],
    }),
    { mode: 0o600 }
  );
  writeFileSync(join(controlDir, 'reference.json'), JSON.stringify(reference), { mode: 0o600 });

  const procRes = spawnSync(
    process.execPath,
    [runnerEntry, '--repo', realpathSync(repo), '--profile', 'published', '--sha', sha, '--control', 'pub-test'],
    {
      cwd: repoRoot,
      env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: fakeHome, LANG: 'C', LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: 15000,
    }
  );
  assert.equal(procRes.error, undefined, procRes.error?.message);
  assert.equal(procRes.status, 2, `expected exit 2, got ${procRes.status}: stdout=${procRes.stdout} stderr=${procRes.stderr}`);
  const parsed = JSON.parse(procRes.stdout);
  assert.equal(parsed.verdict, 'BLOCKED');
  assert.equal(parsed.reason, 'EVALUATOR_UNAVAILABLE');
  assert.equal(parsed.exit_code, 2);
  assert.equal(existsSync(canaryFile), false, 'must not execute any candidate tool when published is blocked');
});

test('M2 scope: production createRunner blocks published even with reference ready, evaluator, and callback', async t => {
  const base = mkdtempSync(join(tmpdir(), 'm212-pub-cb-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  const evidence = join(base, 'evidence');
  mkdirSync(repo);
  mkdirSync(evidence);
  let toolCalls = 0;
  let callbackCalls = 0;
  let preflightCalls = 0;
  const ref = {
    evidence_root: evidence,
    repo_id: 'synthetic',
    policy_id: 'synthetic',
    policy_digest: digest('p'),
    toolchain_digest: digest('t'),
    controls_digest: digest('c'),
    files: [],
    catalog: { id: 'synthetic' },
    tools: {},
    ready: true,
    evaluator: { ready: true, registered: true, protocol: 'linux-peer-v1', worker_id: 'w1' },
    evaluateReceipt: async () => { callbackCalls++; return { exit_code: 0, stdout: '{}' }; },
  };
  const before = { commit_oid: 'a'.repeat(40), tree_oid: 'b'.repeat(40), input_digest: digest('i'), entries: [] };
  const run = createRunner({
    launchIdentity: () => {},
    loadControl: () => ref,
    identity: () => before,
    compareControls: () => {},
    toolsPreflight: () => { preflightCalls++; },
    execute: async () => { toolCalls++; return { exit_code: 0, stdout: '{}' }; },
    evaluateReceipt: ref.evaluateReceipt,
  });
  const res = await run(['--repo', repo, '--profile', 'published', '--sha', before.commit_oid, '--control', 'synthetic']);
  assert.equal(res.verdict, 'BLOCKED');
  assert.equal(res.reason, 'EVALUATOR_UNAVAILABLE');
  assert.equal(res.exit_code, 2);
  assert.equal(toolCalls, 0);
  assert.equal(callbackCalls, 0);
  assert.equal(preflightCalls, 0);
});

test('M2 npm config: real npm 11.21.3 works under candidateEnvironment without double-loading or ambient HOME config leaks', t => {
  const base = mkdtempSync(join(tmpdir(), 'm212-npm-cfg-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const ambientHome = join(base, 'ambient-home');
  const work = join(base, 'work');
  mkdirSync(ambientHome, { mode: 0o700 });
  for (const d of ['home', 'tmp', 'bin', 'cache', 'state']) {
    mkdirSync(join(work, d), { recursive: true, mode: 0o700 });
  }

  const leakCanary = 'ambient-npmrc-leak-canary-value';
  writeFileSync(
    join(ambientHome, '.npmrc'),
    `init-author-name=${leakCanary}\ninit-author-email=leak@ambient.invalid\n`,
    { mode: 0o600 }
  );

  const prevHome = process.env.HOME;
  const prevNpmEnv = process.env.npm_config_init_author_name;
  process.env.HOME = ambientHome;
  process.env.npm_config_init_author_name = 'ambient-env-leak-canary';
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevNpmEnv === undefined) delete process.env.npm_config_init_author_name; else process.env.npm_config_init_author_name = prevNpmEnv;
  });

  const nodeBin = realpathSync(process.execPath);
  const npmBin = realpathSync(join(dirname(nodeBin), 'npm'));
  symlinkSync(nodeBin, join(work, 'bin', 'node'));
  symlinkSync(npmBin, join(work, 'bin', 'npm'));

  const env = candidateEnvironment(work);
  assert.notEqual(env.npm_config_userconfig, env.npm_config_globalconfig, 'userconfig and globalconfig must be distinct files');
  assert.notEqual(env.npm_config_userconfig, '/dev/null');
  assert.notEqual(env.npm_config_globalconfig, '/dev/null');
  assert.ok(env.npm_config_userconfig.startsWith(work + '/'));
  assert.ok(env.npm_config_globalconfig.startsWith(work + '/'));

  for (const cfgPath of [env.npm_config_userconfig, env.npm_config_globalconfig]) {
    const st = lstatSync(cfgPath);
    assert.equal(st.isFile(), true);
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(st.size, 0);
    assert.equal(st.mode & 0o777, 0o600, 'npm config file must be private (0600)');
    const dirSt = lstatSync(dirname(cfgPath));
    assert.equal(dirSt.mode & 0o777, 0o700, 'npm config directory must be private (0700)');
  }

  const ver = spawnSync(join(work, 'bin', 'npm'), ['--version'], {
    cwd: work, env, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(ver.error, undefined, ver.error?.message);
  assert.equal(ver.status, 0, `npm --version failed: ${ver.stderr}`);
  assert.equal(ver.stdout.trim(), '11.21.3');

  const cfg = spawnSync(join(work, 'bin', 'npm'), ['config', 'list', '--json'], {
    cwd: work, env, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(cfg.error, undefined, cfg.error?.message);
  assert.equal(cfg.status, 0, `npm config list failed: ${cfg.stderr}`);
  assert.doesNotMatch(cfg.stderr, /double-loading config/i);
  const parsedCfg = JSON.parse(cfg.stdout);
  assert.equal(parsedCfg.userconfig, env.npm_config_userconfig);
  assert.equal(parsedCfg.globalconfig, env.npm_config_globalconfig);
  assert.equal((cfg.stdout + cfg.stderr).includes(leakCanary), false, 'ambient HOME .npmrc leaked into npm config');
  assert.equal((cfg.stdout + cfg.stderr).includes('ambient-env-leak-canary'), false, 'ambient parent npm_config_* leaked');
  assert.equal(parsedCfg['init-author-name'] ?? '', '');

  // Positive control: confirm npm 11.21.3 actually reads init-author-name when pointed at ambient .npmrc.
  const controlCfg = spawnSync(join(work, 'bin', 'npm'), ['config', 'list', '--json'], {
    cwd: work,
    env: { ...env, npm_config_userconfig: join(ambientHome, '.npmrc') },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(controlCfg.status, 0, controlCfg.stderr);
  assert.equal(JSON.parse(controlCfg.stdout)['init-author-name'], leakCanary);
});

test('M2 completeness: removed worker files are absent and unreferenced in scripts/ and regression/', () => {
  const removedFiles = [
    'scripts/evaluator-worker.mjs',
    'scripts/host-isolation-proof.py',
    'scripts/lib/evaluator-peer.py',
    'scripts/lib/worker-client.mjs',
    'scripts/lib/worker-connection.mjs',
    'scripts/lib/worker-operation.mjs',
    'scripts/lib/worker-protocol.mjs',
    'regression/worker-integration.test.mjs',
    'regression/worker-lifecycle.test.mjs',
    'regression/worker-protocol.test.mjs',
    'regression/worker-receipt-mapping.test.mjs',
  ];
  for (const rel of removedFiles) {
    assert.equal(existsSync(join(repoRoot, rel)), false, `removed file still exists: ${rel}`);
  }

  const forbiddenTerms = [
    'evaluator-' + 'worker',
    'host-isolation-' + 'proof',
    'evaluator-' + 'peer',
    'worker-' + 'client',
    'worker-' + 'connection',
    'worker-' + 'operation',
    'worker-' + 'protocol',
    'worker-' + 'integration',
    'worker-' + 'lifecycle',
    'worker-receipt-' + 'mapping',
    'ZERO_GATE_' + 'ATTEST_SOCKET',
    'ZERO_GATE_' + 'ATTEST_TOKEN',
    'worker' + 'Transport',
    'runWorker' + 'Plan',
    'verifyWorker' + 'Capabilities',
  ];

  const selfPath = fileURLToPath(import.meta.url);
  const violations = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && abs !== selfPath) {
        const text = readFileSync(abs, 'utf8');
        for (const term of forbiddenTerms) {
          if (text.includes(term)) violations.push(`${abs}: contains ${term}`);
        }
      }
    }
  };
  walk(join(repoRoot, 'scripts'));
  walk(join(repoRoot, 'regression'));
  assert.deepEqual(violations, [], `found dangling worker references:\n${violations.join('\n')}`);
});
