// Real Host gate-protection test suite (M2.1.4).
// Uses real `zero` and pinned `modulator` (`claude-code` PreToolUse hook).
// Missing required Host tools MUST fail (never skip).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const initScript = join(repoRoot, 'scripts/init-zerolang-modulator.sh');
const packPath = join(repoRoot, '.modulator/pack.json');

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

function collectGateModules(rootDir, entry = 'scripts/zero-gate.mjs') {
  const visited = new Set();
  const queue = [entry];
  const patterns = [
    /(?:^|[;{}])\s*import\s+(?:[^'"`]*?\s+from\s+)?(['"])([^'"]+)\1/gm,
    /(?:^|[;{}])\s*export\s+(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+(['"])([^'"]+)\1/gm,
    /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
  ];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (visited.has(rel)) continue;
    const abs = join(rootDir, rel);
    assert.equal(existsSync(abs), true, `Gate module missing on disk: ${rel}`);
    visited.add(rel);
    const source = readFileSync(abs, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const re of patterns) {
      for (const match of source.matchAll(re)) {
        const spec = match[2];
        if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
        const resolved = posix.normalize(posix.join(posix.dirname(rel), spec));
        assert.ok(!resolved.startsWith('../') && resolved !== '..', `Import escapes root: ${resolved}`);
        if (!visited.has(resolved)) queue.push(resolved);
      }
    }
  }
  return [...visited].sort();
}

function makeTempBase(t, prefix = 'm214-host-gate-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(base, 0o700);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

test('P1: modulator rule validate passes for agy, codex, and claude-code', t => {
  const nodeBin = realpathSync(process.execPath);
  const modulatorBin = resolveExecutable('modulator', [join(dirname(nodeBin), 'modulator')]);
  const base = makeTempBase(t, 'm214-p1-validate-');
  const isoHome = join(base, 'home');
  const isoState = join(base, 'modulator-state');
  mkdirSync(isoHome, { mode: 0o700 });
  mkdirSync(isoState, { mode: 0o700 });

  const env = {
    PATH: [dirname(modulatorBin), dirname(nodeBin), '/usr/bin:/bin'].join(':'),
    HOME: isoHome,
    MODULATOR_STATE_DIR: isoState,
    LANG: 'C',
    LC_ALL: 'C',
  };

  for (const adapter of ['agy', 'codex', 'claude-code']) {
    const res = spawnSync(
      nodeBin,
      [modulatorBin, 'rule', 'validate', packPath, '--repo', repoRoot, '--adapter', adapter],
      { cwd: repoRoot, env, encoding: 'utf8', timeout: 30000 }
    );
    assert.equal(res.error, undefined, res.error?.message);
    assert.equal(
      res.status,
      0,
      `modulator rule validate failed for adapter ${adapter}: stderr=${res.stderr} stdout=${res.stdout}`
    );
  }
});

test('P2-P4: init loads pack actively and claude-code PreToolUse hook enforces zero-protect-managed-artifacts', t => {
  const nodeBin = realpathSync(process.execPath);
  const zeroBin = resolveExecutable('zero', [
    process.env.ZERO_BIN,
    join(homedir(), '.zerolang/bin/zero'),
  ]);
  const modulatorBin = resolveExecutable('modulator', [join(dirname(nodeBin), 'modulator')]);
  const bashBin = resolveExecutable('bash', ['/usr/bin/bash', '/bin/bash']);

  const modulatorUpstream = resolve(dirname(modulatorBin), '../..');
  const claudeHook = join(modulatorUpstream, 'src/adapters/claude-code/hook.mjs');
  assert.equal(
    existsSync(claudeHook),
    true,
    `Expected pinned Modulator claude-code hook at ${claudeHook}`
  );

  const base = makeTempBase(t, 'm214-p2-p4-');
  const isoHome = join(base, 'home');
  const isoState = join(base, 'modulator-state');
  const targetDir = join(base, 'project');
  mkdirSync(isoHome, { mode: 0o700 });
  mkdirSync(isoState, { mode: 0o700 });

  const env = {
    PATH: [
      dirname(zeroBin),
      dirname(modulatorBin),
      dirname(nodeBin),
      '/usr/bin:/bin',
    ].join(':'),
    HOME: isoHome,
    MODULATOR_STATE_DIR: isoState,
    MODULATOR_ROLE: 'build',
    LANG: 'C',
    LC_ALL: 'C',
  };

  // P2: init exits 0 in isolated HOME and MODULATOR_STATE_DIR.
  const initRes = spawnSync(bashBin, [initScript, targetDir], {
    cwd: base,
    env,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(initRes.error, undefined, initRes.error?.message);
  assert.equal(
    initRes.status,
    0,
    `init-zerolang-modulator.sh failed: stderr=${initRes.stderr} stdout=${initRes.stdout}`
  );

  // P2: pack is actually loaded (not skipped_unapproved) with 0 rejected rules.
  const explainRes = spawnSync(
    nodeBin,
    [modulatorBin, 'explain', '--adapter', 'claude-code'],
    { cwd: targetDir, env, encoding: 'utf8', timeout: 30000 }
  );
  assert.equal(explainRes.error, undefined, explainRes.error?.message);
  assert.equal(
    explainRes.status,
    0,
    `modulator explain failed: stderr=${explainRes.stderr} stdout=${explainRes.stdout}`
  );
  assert.doesNotMatch(
    explainRes.stdout,
    /skipped_unapproved/i,
    `Pack was skipped as unapproved:\n${explainRes.stdout}`
  );
  assert.match(
    explainRes.stdout,
    /^Rejected Rules \(0\):/m,
    `Expected 0 rejected rules:\n${explainRes.stdout}`
  );
  assert.match(
    explainRes.stdout,
    /^\s+- zerolang-verified-workflow \([^)]*\)\s+\[loaded\]$/m,
    `Expected zerolang-verified-workflow to be [loaded]:\n${explainRes.stdout}`
  );
  assert.match(
    explainRes.stdout,
    /^\s+- zero-protect-managed-artifacts <- zerolang-verified-workflow/m,
    `Expected zero-protect-managed-artifacts active from zerolang-verified-workflow:\n${explainRes.stdout}`
  );

  // Read expected rule refusal message from initialized project's pack.json.
  const projectPack = JSON.parse(readFileSync(join(targetDir, '.modulator/pack.json'), 'utf8'));
  const protectRule = projectPack.rules?.find(r => r.id === 'zero-protect-managed-artifacts');
  assert.ok(protectRule?.do?.refuse, 'Missing do.refuse on zero-protect-managed-artifacts');
  const expectedRefuse = protectRule.do.refuse;
  assert.ok(
    expectedRefuse.includes('scripts/zero-gate.mjs') && expectedRefuse.includes('scripts/lib/strict-json.mjs'),
    `Rule refusal message must name Gate and strict-json.mjs: ${expectedRefuse}`
  );

  // Dynamically discover Gate + every relative module it imports.
  const gateFiles = collectGateModules(targetDir);
  assert.ok(gateFiles.includes('scripts/zero-gate.mjs'), 'Expected scripts/zero-gate.mjs in Gate graph');
  assert.ok(gateFiles.includes('scripts/lib/strict-json.mjs'), 'Expected scripts/lib/strict-json.mjs in Gate graph');

  let seq = 0;
  function sendPreToolUse(toolName, filePath) {
    seq += 1;
    const payload = {
      hook_event_name: 'PreToolUse',
      session_id: `m214-gate-protection-${seq}`,
      cwd: targetDir,
      tool_name: toolName,
      tool_use_id: `call-${seq}`,
      tool_input: { file_path: filePath },
    };
    const res = spawnSync(nodeBin, [claudeHook], {
      cwd: targetDir,
      env,
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(res.error, undefined, res.error?.message);
    assert.equal(
      res.status,
      0,
      `claude-code hook exited ${res.status} for ${toolName} ${filePath}: stderr=${res.stderr} stdout=${res.stdout}`
    );
    let parsed;
    try {
      parsed = JSON.parse(res.stdout);
    } catch (err) {
      assert.fail(`claude-code hook returned non-JSON stdout for ${toolName} ${filePath}: ${res.stdout}`);
    }
    return parsed;
  }

  // P3: Gate and every imported module MUST be refused for both Edit and Write
  // with the exact rule refusal message (not a generic activation-failure deny).
  for (const rel of gateFiles) {
    for (const toolName of ['Edit', 'Write']) {
      for (const filePath of [join(targetDir, rel), rel]) {
        const out = sendPreToolUse(toolName, filePath);
        assert.equal(
          out.hookSpecificOutput?.hookEventName,
          'PreToolUse',
          `Expected PreToolUse hookSpecificOutput for ${toolName} ${filePath}: ${JSON.stringify(out)}`
        );
        assert.equal(
          out.hookSpecificOutput?.permissionDecision,
          'deny',
          `Expected deny for ${toolName} ${filePath}: ${JSON.stringify(out)}`
        );
        assert.equal(
          out.hookSpecificOutput?.permissionDecisionReason,
          expectedRefuse,
          `Expected exact zero-protect-managed-artifacts refusal message for ${toolName} ${filePath}, got: ${out.hookSpecificOutput?.permissionDecisionReason}`
        );
        assert.doesNotMatch(
          out.hookSpecificOutput.permissionDecisionReason,
          /Modulator could not start/i,
          `Refusal must come from rule, not activation error: ${out.hookSpecificOutput.permissionDecisionReason}`
        );
      }
    }
  }

  // P4: leaf.hex and scripts/lib/other.mjs MUST NOT be refused for Edit or Write.
  for (const rel of ['leaf.hex', 'scripts/lib/other.mjs']) {
    for (const toolName of ['Edit', 'Write']) {
      for (const filePath of [join(targetDir, rel), rel]) {
        const out = sendPreToolUse(toolName, filePath);
        assert.notEqual(
          out.hookSpecificOutput?.permissionDecision,
          'deny',
          `Expected allow (not deny) for ${toolName} ${filePath}, got: ${JSON.stringify(out)}`
        );
        assert.equal(
          out.hookSpecificOutput?.permissionDecisionReason,
          undefined,
          `Unexpected permissionDecisionReason for allowed ${toolName} ${filePath}: ${JSON.stringify(out)}`
        );
        assert.doesNotMatch(
          JSON.stringify(out),
          /Modulator could not start/i,
          `Hook failed to activate for ${toolName} ${filePath}: ${JSON.stringify(out)}`
        );
      }
    }
  }
});
