// Real Host portable blueprint-check test suite (M2.1.3).
// Exercises scripts/check-blueprint.mjs, npm test / npm run verify, and
// scripts/init-zerolang-modulator.sh against real `zero` (and `modulator` for init).
// Missing required Host tools MUST fail (never skip).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digest } from '../../scripts/lib/runner-core.mjs';

const repoRoot = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const checkScript = join(repoRoot, 'scripts/check-blueprint.mjs');
const initScript = join(repoRoot, 'scripts/init-zerolang-modulator.sh');
const lock = JSON.parse(readFileSync(join(repoRoot, 'toolchain.lock.json'), 'utf8'));
const currentDigest = JSON.parse(readFileSync(join(repoRoot, 'current.json'), 'utf8')).digest;
const latestRevHex = currentDigest.replace(/^sha256:/, '');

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
      ]
        .filter(Boolean)
        .join(':'),
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  if (which.status === 0 && which.stdout.trim() && existsSync(which.stdout.trim())) {
    return realpathSync(which.stdout.trim());
  }
  assert.fail(`Required Host tool missing (cannot skip): ${name}`);
}

function requireZero() {
  return resolveExecutable('zero', [
    process.env.ZERO_BIN,
    join(homedir(), '.zerolang/bin/zero'),
  ]);
}

function makeTempBase(t, prefix = 'm213-bp-check-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(base, 0o700);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function makeIsolatedEnv(base, zeroBin, { homeName = 'home', tmpName = 'script-tmp', includeNpm = false } = {}) {
  const emptyHome = join(base, homeName);
  const scriptTmp = join(base, tmpName);
  mkdirSync(emptyHome, { recursive: true, mode: 0o700 });
  mkdirSync(scriptTmp, { recursive: true, mode: 0o700 });
  const env = {
    PATH: [
      zeroBin ? dirname(zeroBin) : '',
      dirname(process.execPath),
      '/usr/bin:/bin',
    ]
      .filter(Boolean)
      .join(':'),
    HOME: emptyHome,
    TMPDIR: scriptTmp,
    LANG: 'C',
    LC_ALL: 'C',
  };
  if (zeroBin) env.ZERO_BIN = zeroBin;
  if (includeNpm) {
    const npmCache = join(base, `${homeName}-npm-cache`);
    const npmCfgDir = join(base, `${homeName}-npm-cfg`);
    mkdirSync(npmCache, { recursive: true, mode: 0o700 });
    mkdirSync(npmCfgDir, { recursive: true, mode: 0o700 });
    const userCfg = join(npmCfgDir, 'userconfig');
    const globalCfg = join(npmCfgDir, 'globalconfig');
    writeFileSync(userCfg, '', { mode: 0o600 });
    writeFileSync(globalCfg, '', { mode: 0o600 });
    env.npm_config_cache = npmCache;
    env.npm_config_userconfig = userCfg;
    env.npm_config_globalconfig = globalCfg;
    env.npm_config_offline = 'true';
  }
  return { env, emptyHome, scriptTmp };
}

function copyRepoForMutation(base, name = 'repo-copy') {
  const dest = join(base, name);
  cpSync(repoRoot, dest, {
    recursive: true,
    filter: src => src !== join(repoRoot, '.git') && !src.startsWith(join(repoRoot, '.git/')),
  });
  return dest;
}

function parseLastJsonLine(stdout) {
  const lines = stdout.trimEnd().split('\n');
  const jsonLines = lines.filter(line => line.trimStart().startsWith('{'));
  assert.equal(jsonLines.length, 1, `expected single JSON line on stdout, got: ${stdout}`);
  assert.equal(jsonLines[0], lines.at(-1), `JSON line must be last line of stdout: ${stdout}`);
  return JSON.parse(jsonLines[0]);
}

function runCheck(targetRepo, env) {
  return spawnSync(process.execPath, [checkScript, targetRepo], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 60000,
  });
}

test('R1 & R2: npm test, npm run verify, and direct check pass with two distinct empty HOMEs and leave no state', t => {
  const zeroBin = requireZero();
  const npmBin = resolveExecutable('npm', [join(dirname(realpathSync(process.execPath)), 'npm')]);
  const base = makeTempBase(t, 'm213-r1-r2-');

  const statusBefore = spawnSync('/usr/bin/git', ['-C', repoRoot, 'status', '--porcelain=v1'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(statusBefore.status, 0, statusBefore.stderr);

  // Direct invocation with a completely empty HOME (no npm wrapper).
  const direct = makeIsolatedEnv(base, zeroBin, { homeName: 'home-direct', tmpName: 'tmp-direct' });
  const directRes = runCheck(repoRoot, direct.env);
  assert.equal(directRes.error, undefined, directRes.error?.message);
  assert.equal(directRes.status, 0, `direct check failed: stderr=${directRes.stderr} stdout=${directRes.stdout}`);
  const directReport = parseLastJsonLine(directRes.stdout);
  assert.equal(directReport.ok, true);
  assert.equal(directReport.check, 'blueprint-reproducibility/v1');
  assert.equal(directReport.revision, currentDigest);
  assert.equal(directReport.compared_files, 14);
  assert.deepEqual(readdirSync(direct.emptyHome), [], 'direct check must not write to outer HOME');
  assert.deepEqual(readdirSync(direct.scriptTmp), [], 'direct check must remove its temp directory');

  // Run npm test and npm run verify twice using two separate empty HOMEs.
  for (const label of ['home-1', 'home-2']) {
    const iso = makeIsolatedEnv(base, zeroBin, {
      homeName: label,
      tmpName: `tmp-${label}`,
      includeNpm: true,
    });
    for (const npmArgs of [['test'], ['run', 'verify']]) {
      const res = spawnSync(npmBin, npmArgs, {
        cwd: repoRoot,
        env: iso.env,
        encoding: 'utf8',
        timeout: 60000,
      });
      assert.equal(res.error, undefined, res.error?.message);
      assert.equal(
        res.status,
        0,
        `npm ${npmArgs.join(' ')} (${label}) failed: stderr=${res.stderr} stdout=${res.stdout}`
      );
      const report = parseLastJsonLine(res.stdout);
      assert.equal(report.ok, true);
      assert.equal(report.check, 'blueprint-reproducibility/v1');
      assert.equal(report.revision, currentDigest);
      assert.deepEqual(readdirSync(iso.emptyHome), [], `outer HOME (${label}) must remain empty`);
      // npm 11 / Node 24 may create `node-compile-cache` in TMPDIR; assert no script temp dirs remain.
      const leftover = readdirSync(iso.scriptTmp).filter(name => name !== 'node-compile-cache');
      assert.deepEqual(leftover, [], `script temp dirs (${label}) must remain empty after pass`);
    }
  }

  const statusAfter = spawnSync('/usr/bin/git', ['-C', repoRoot, 'status', '--porcelain=v1'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(statusAfter.status, 0, statusAfter.stderr);
  assert.equal(statusAfter.stdout, statusBefore.stdout, 'repository working tree must not change');
});

test('R3: single-factor mutations fail with specific cause and clean up temp dir', t => {
  const zeroBin = requireZero();
  const base = makeTempBase(t, 'm213-r3-');

  const cases = [
    {
      name: 'mutated app binary',
      mutate(copy) {
        const p = join(copy, 'app');
        const buf = Buffer.from(readFileSync(p));
        buf[buf.length - 1] ^= 0xff;
        writeFileSync(p, buf);
      },
      expectedStderr: /Artifact mismatch in app:/,
    },
    {
      name: 'mutated current.json',
      mutate(copy) {
        const p = join(copy, 'current.json');
        const data = JSON.parse(readFileSync(p, 'utf8'));
        data.digest = 'sha256:' + '0'.repeat(64);
        writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
      },
      expectedStderr: /Artifact mismatch in current\.json:/,
    },
    {
      name: 'mutated seal.digest in receipt.json',
      mutate(copy) {
        const p = join(copy, 'revisions', latestRevHex, 'receipt.json');
        const data = JSON.parse(readFileSync(p, 'utf8'));
        data.seal.digest = 'sha256:' + '0'.repeat(64);
        writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
      },
      expectedStderr: new RegExp(`Receipt mismatch in revisions/${latestRevHex}/receipt\\.json: seal\\.digest:`),
    },
    {
      name: 'mutated receipt.intent_digest in receipt.json',
      mutate(copy) {
        const p = join(copy, 'revisions', latestRevHex, 'receipt.json');
        const data = JSON.parse(readFileSync(p, 'utf8'));
        data.receipt.intent_digest = 'sha256:' + 'f'.repeat(64);
        writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
      },
      expectedStderr: new RegExp(`Receipt mismatch in revisions/${latestRevHex}/receipt\\.json: receipt\\.intent_digest:`),
    },
    {
      name: 'invalid seal.mac prefix',
      mutate(copy) {
        const p = join(copy, 'revisions', latestRevHex, 'receipt.json');
        const data = JSON.parse(readFileSync(p, 'utf8'));
        data.seal.mac = 'sha256:' + 'a'.repeat(64);
        writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
      },
      expectedStderr: new RegExp(`Invalid seal\\.mac format in revisions/${latestRevHex}/receipt\\.json:`),
    },
    {
      name: 'invalid seal.mac uppercase / short hex',
      mutate(copy) {
        const p = join(copy, 'revisions', latestRevHex, 'receipt.json');
        const data = JSON.parse(readFileSync(p, 'utf8'));
        data.seal.mac = 'hmac-sha256:' + 'A'.repeat(63);
        writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
      },
      expectedStderr: new RegExp(`Invalid seal\\.mac format in revisions/${latestRevHex}/receipt\\.json:`),
    },
    {
      name: 'mutated spec-intent.md',
      mutate(copy) {
        const p = join(copy, 'spec-intent.md');
        writeFileSync(p, readFileSync(p, 'utf8') + '\nExtra ruling line.\n');
      },
      expectedStderr: /Artifact mismatch in intent\.md:/,
    },
    {
      name: 'mutated tests.json',
      mutate(copy) {
        const p = join(copy, 'tests.json');
        const data = JSON.parse(readFileSync(p, 'utf8'));
        data.cases.push({ name: 'one_byte', stdin_hex: '61', stdout: '1\n', exit: 0 });
        writeFileSync(p, JSON.stringify(data) + '\n');
      },
      expectedStderr: /Artifact mismatch in tests\/public\.json:/,
    },
    {
      name: 'mutated leaf.hex machine code bytes',
      mutate(copy) {
        writeFileSync(
          join(copy, 'leaf.hex'),
          [
            '0000: 31 c0                 ; xor eax, eax',
            '0002: 31 c0                 ; xor eax, eax',
            '0004: 48 01 f0              ; add rax, rsi',
            '0007: c3                    ; ret',
            '',
          ].join('\n')
        );
      },
      expectedStderr: /Artifact mismatch in app:/,
    },
    {
      name: 'mutated leaf.hex ruler offset (same bytes, lint error)',
      mutate(copy) {
        writeFileSync(
          join(copy, 'leaf.hex'),
          [
            '0000: 31 c0                 ; xor eax, eax',
            '0001: 48 01 f0              ; add rax, rsi',
            '0005: c3                    ; ret',
            '',
          ].join('\n')
        );
      },
      expectedStderr: /Hex lint failed|`zero write` failed|ruler/i,
    },
  ];

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const copy = copyRepoForMutation(base, `copy-${i}`);
    tc.mutate(copy);
    const iso = makeIsolatedEnv(base, zeroBin, { homeName: `home-${i}`, tmpName: `tmp-${i}` });
    const res = runCheck(copy, iso.env);
    assert.equal(res.error, undefined, res.error?.message);
    assert.equal(res.status, 1, `R3 (${tc.name}): expected exit 1, got ${res.status}, stdout=${res.stdout}`);
    assert.match(res.stderr, tc.expectedStderr, `R3 (${tc.name}): unexpected stderr: ${res.stderr}`);
    assert.deepEqual(readdirSync(iso.emptyHome), [], `R3 (${tc.name}): outer HOME must remain empty`);
    assert.deepEqual(readdirSync(iso.scriptTmp), [], `R3 (${tc.name}): temp dir must be cleaned on failure`);
  }
});

test('R4: missing or extra files in revisions/ fail with specific cause and clean up temp dir', t => {
  const zeroBin = requireZero();
  const base = makeTempBase(t, 'm213-r4-');

  const cases = [
    {
      name: 'missing committed file in revisions/',
      mutate(copy) {
        unlinkSync(join(copy, 'revisions', latestRevHex, 'intent.md'));
      },
      expectedStderr: new RegExp(`Missing committed file in revisions: revisions/${latestRevHex}/intent\\.md`),
    },
    {
      name: 'extra committed file in existing revision dir',
      mutate(copy) {
        writeFileSync(join(copy, 'revisions', latestRevHex, 'extra.txt'), 'unexpected\n');
      },
      expectedStderr: new RegExp(`Extra committed file in revisions: revisions/${latestRevHex}/extra\\.txt`),
    },
    {
      name: 'extra committed revision directory',
      mutate(copy) {
        const extraDir = join(copy, 'revisions', '0'.repeat(64));
        mkdirSync(extraDir, { recursive: true });
        writeFileSync(join(extraDir, 'extra.txt'), 'unexpected\n');
      },
      expectedStderr: new RegExp(`Extra committed directory in revisions: revisions/${'0'.repeat(64)}`),
    },
  ];

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    const copy = copyRepoForMutation(base, `copy-${i}`);
    tc.mutate(copy);
    const iso = makeIsolatedEnv(base, zeroBin, { homeName: `home-${i}`, tmpName: `tmp-${i}` });
    const res = runCheck(copy, iso.env);
    assert.equal(res.error, undefined, res.error?.message);
    assert.equal(res.status, 1, `R4 (${tc.name}): expected exit 1, got ${res.status}`);
    assert.match(res.stderr, tc.expectedStderr, `R4 (${tc.name}): unexpected stderr: ${res.stderr}`);
    assert.deepEqual(readdirSync(iso.scriptTmp), [], `R4 (${tc.name}): temp dir must be cleaned on failure`);
  }
});

test('R5: missing zero binary and version mismatch fail with clear cause and clean up temp dir', t => {
  const base = makeTempBase(t, 'm213-r5-');

  // Case 1: missing zero binary (isolated PATH with only node, empty HOME, no ZERO_BIN).
  const emptyBin = join(base, 'empty-bin');
  mkdirSync(emptyBin, { mode: 0o700 });
  symlinkSync(realpathSync(process.execPath), join(emptyBin, 'node'));
  const homeMissing = join(base, 'home-missing');
  const tmpMissing = join(base, 'tmp-missing');
  mkdirSync(homeMissing, { mode: 0o700 });
  mkdirSync(tmpMissing, { mode: 0o700 });
  const missingRes = runCheck(repoRoot, {
    PATH: emptyBin,
    HOME: homeMissing,
    TMPDIR: tmpMissing,
    LANG: 'C',
    LC_ALL: 'C',
  });
  assert.equal(missingRes.error, undefined, missingRes.error?.message);
  assert.equal(missingRes.status, 1, `expected exit 1 for missing zero, got ${missingRes.status}`);
  assert.match(missingRes.stderr, /Cannot find `zero` CLI/, `unexpected stderr: ${missingRes.stderr}`);
  assert.deepEqual(readdirSync(homeMissing), [], 'outer HOME must remain empty');
  assert.deepEqual(readdirSync(tmpMissing), [], 'temp dir must remain empty');

  // Case 2: wrong zero version via executable shim.
  const wrongZero = join(base, 'fake-zero');
  const wrongVersion = lock.zero === '0.19.0' ? '0.18.0' : '0.19.0';
  writeFileSync(
    wrongZero,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "zero ${wrongVersion} (linux-x86_64)"\n  exit 0\nfi\nexit 1\n`,
    { mode: 0o700 }
  );
  const isoWrong = makeIsolatedEnv(base, wrongZero, { homeName: 'home-wrong', tmpName: 'tmp-wrong' });
  const wrongRes = runCheck(repoRoot, isoWrong.env);
  assert.equal(wrongRes.error, undefined, wrongRes.error?.message);
  assert.equal(wrongRes.status, 1, `expected exit 1 for wrong zero version, got ${wrongRes.status}`);
  assert.match(wrongRes.stderr, /zero version mismatch/i, `unexpected stderr: ${wrongRes.stderr}`);
  assert.ok(
    wrongRes.stderr.includes(lock.zero),
    `stderr must state expected version ${lock.zero}: ${wrongRes.stderr}`
  );
  assert.ok(
    wrongRes.stderr.includes(wrongVersion),
    `stderr must state found version ${wrongVersion}: ${wrongRes.stderr}`
  );
  assert.deepEqual(readdirSync(isoWrong.emptyHome), [], 'outer HOME must remain empty');
  assert.deepEqual(readdirSync(isoWrong.scriptTmp), [], 'temp dir must be cleaned on version mismatch');
});

test('R6: init-zerolang-modulator.sh copies templates/project/package.json byte-for-byte', t => {
  const templatePath = join(repoRoot, 'templates/project/package.json');
  const rootPkgPath = join(repoRoot, 'package.json');
  const templateBytes = readFileSync(templatePath);
  const rootPkgBytes = readFileSync(rootPkgPath);

  assert.equal(
    digest(templateBytes),
    '2fece6cd9ab4848cfa368f438f876914870bb2aeb001cd3c0c9398b84eb2fd07',
    'templates/project/package.json must match d89259c package.json byte-for-byte'
  );
  assert.notEqual(
    Buffer.compare(templateBytes, rootPkgBytes),
    0,
    'root package.json must differ from templates/project/package.json'
  );

  const zeroBin = requireZero();
  const nodeBin = realpathSync(process.execPath);
  const modulatorBin = resolveExecutable('modulator', [join(dirname(nodeBin), 'modulator')]);
  const bashBin = resolveExecutable('bash', ['/usr/bin/bash', '/bin/bash']);

  const base = makeTempBase(t, 'm213-r6-');
  const isoHome = join(base, 'home');
  const isoState = join(base, 'modulator-state');
  const targetDir = join(base, 'new-project');
  mkdirSync(isoHome, { mode: 0o700 });
  mkdirSync(isoState, { mode: 0o700 });

  const res = spawnSync(bashBin, [initScript, targetDir], {
    cwd: base,
    env: {
      PATH: [
        dirname(zeroBin),
        dirname(modulatorBin),
        dirname(nodeBin),
        '/usr/bin:/bin',
      ].join(':'),
      HOME: isoHome,
      MODULATOR_STATE_DIR: isoState,
      LANG: 'C',
      LC_ALL: 'C',
    },
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(res.error, undefined, res.error?.message);
  assert.equal(res.status, 0, `init-zerolang-modulator.sh failed: stderr=${res.stderr} stdout=${res.stdout}`);

  const generatedBytes = readFileSync(join(targetDir, 'package.json'));
  assert.equal(
    Buffer.compare(generatedBytes, templateBytes),
    0,
    'generated project package.json must match templates/project/package.json byte-for-byte'
  );
});
