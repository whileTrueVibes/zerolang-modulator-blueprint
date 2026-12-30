// Static gate-protection regression tests (M2.1.4).
// Requires no real `zero` or `modulator` binaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = realpathSync(fileURLToPath(new URL('..', import.meta.url)));

function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

// Strip JS line and block comments while preserving string, template, and regex literals.
function stripJsComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let lastSig = '';
  const regexPrev = new Set(['', '(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '+', '-', '*', '%', '~', '^', '<', '>', '\n']);

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }

    // Single or double quoted string
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += source[i];
          i++;
          continue;
        }
        if (c === quote) break;
      }
      lastSig = quote;
      continue;
    }

    // Template literal
    if (ch === '`') {
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += source[i];
          i++;
          continue;
        }
        if (c === '`') break;
      }
      lastSig = '`';
      continue;
    }

    // Regex literal heuristic (sufficient to keep regex tokens like /[[\]{}]/gy intact)
    if (ch === '/' && regexPrev.has(lastSig)) {
      out += ch;
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        out += c;
        i++;
        if (c === '\\' && i < len) {
          out += source[i];
          i++;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
      }
      lastSig = '/';
      continue;
    }

    out += ch;
    if (ch === '\n') lastSig = '\n';
    else if (!/\s/.test(ch)) lastSig = ch;
    i++;
  }
  return out;
}

function extractRelativeImports(source) {
  const code = stripJsComments(source);
  const specs = new Set();
  const patterns = [
    /(?:^|[;{}])\s*import\s+(?:[^'"`]*?\s+from\s+)?(['"])([^'"]+)\1/gm,
    /(?:^|[;{}])\s*export\s+(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+(['"])([^'"]+)\1/gm,
    /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of code.matchAll(re)) {
      const spec = match[2];
      if (spec.startsWith('node:')) continue;
      specs.add(spec);
    }
  }
  return [...specs];
}

function collectGateModules(rootDir, entry = 'scripts/zero-gate.mjs') {
  const visited = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const rel = queue.shift();
    if (visited.has(rel)) continue;
    const abs = join(rootDir, rel);
    assert.equal(existsSync(abs), true, `Gate module missing on disk: ${rel}`);
    visited.add(rel);
    const source = readFileSync(abs, 'utf8');
    for (const spec of extractRelativeImports(source)) {
      assert.ok(
        spec.startsWith('./') || spec.startsWith('../'),
        `Unexpected non-relative, non-builtin import "${spec}" in ${rel}`
      );
      const resolved = posix.normalize(posix.join(posix.dirname(rel), spec));
      assert.ok(
        !resolved.startsWith('../') && resolved !== '..',
        `Gate import escapes repository root: ${spec} from ${rel} -> ${resolved}`
      );
      if (!visited.has(resolved)) queue.push(resolved);
    }
  }
  return [...visited].sort();
}

function parseShellLoopFiles(scriptText, { loopVar, bodyRegex, scriptName }) {
  const lines = scriptText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#')) continue;
    const match = new RegExp(`^for\\s+${loopVar}\\s+in\\s+(.+);\\s*do$`).exec(line);
    if (!match) continue;
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      const inner = lines[j].trim();
      if (inner === 'done') break;
      body.push(inner);
    }
    if (bodyRegex.test(body.join('\n'))) {
      return match[1].trim().split(/\s+/).filter(Boolean);
    }
  }
  assert.fail(`Could not find expected checksum loop for $${loopVar} in ${scriptName}`);
}

function globToRegExp(pattern) {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        re += '(?:.+/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re);
}

test('gate import crawler recursively discovers transitive relative modules', t => {
  const base = mkdtempSync(join(tmpdir(), 'm214-crawler-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  mkdirSync(join(base, 'scripts/lib/nested'), { recursive: true });
  writeFileSync(
    join(base, 'scripts/zero-gate.mjs'),
    [
      "import { spawnSync } from 'node:child_process';",
      "import { a } from './lib/a.mjs';",
      "// import { ignored } from './lib/commented.mjs';",
      '/* export { alsoIgnored } from "./lib/block.mjs"; */',
      'export const ok = a;',
      '',
    ].join('\n')
  );
  writeFileSync(
    join(base, 'scripts/lib/a.mjs'),
    "export { b } from './nested/b.mjs';\nexport const a = 1;\n"
  );
  writeFileSync(
    join(base, 'scripts/lib/nested/b.mjs'),
    "export async function b() { return import('../c.mjs'); }\n"
  );
  writeFileSync(join(base, 'scripts/lib/c.mjs'), 'export const c = 3;\n');

  const discovered = collectGateModules(base);
  assert.deepEqual(discovered, [
    'scripts/lib/a.mjs',
    'scripts/lib/c.mjs',
    'scripts/lib/nested/b.mjs',
    'scripts/zero-gate.mjs',
  ]);
});

test('every Gate module (transitive) and .modulator/pack.json have matching SHA-256 in toolchain.lock.json', () => {
  const gateFiles = collectGateModules(repoRoot);
  assert.ok(gateFiles.includes('scripts/zero-gate.mjs'), 'expected scripts/zero-gate.mjs in Gate graph');
  assert.ok(gateFiles.includes('scripts/lib/strict-json.mjs'), 'expected scripts/lib/strict-json.mjs in Gate graph');

  const lock = JSON.parse(readFileSync(join(repoRoot, 'toolchain.lock.json'), 'utf8'));
  assert.ok(lock && typeof lock.sha256 === 'object' && lock.sha256 !== null, 'toolchain.lock.json missing sha256 object');

  for (const rel of [...gateFiles, '.modulator/pack.json']) {
    assert.ok(
      Object.hasOwn(lock.sha256, rel),
      `toolchain.lock.json is missing sha256 entry for ${rel}`
    );
    const actual = sha256File(join(repoRoot, rel));
    assert.equal(
      actual,
      lock.sha256[rel],
      `toolchain.lock.json sha256 mismatch for ${rel}: disk=${actual}, lock=${lock.sha256[rel]}`
    );
  }
});

test('scripts/doctor.sh verifies hashes for every Gate module and .modulator/pack.json', () => {
  const gateFiles = collectGateModules(repoRoot);
  const doctorText = readFileSync(join(repoRoot, 'scripts/doctor.sh'), 'utf8');
  const checked = parseShellLoopFiles(doctorText, {
    loopVar: 'name',
    bodyRegex: /checksum\s+"\$name"\s+"\$root\/\$name"/,
    scriptName: 'scripts/doctor.sh',
  });

  for (const rel of [...gateFiles, '.modulator/pack.json']) {
    assert.ok(
      checked.includes(rel),
      `scripts/doctor.sh checksum loop is missing ${rel} (found: ${checked.join(', ')})`
    );
  }
});

test('scripts/start-codex-demo.sh verifies hashes for every Gate module and .modulator/pack.json', () => {
  const gateFiles = collectGateModules(repoRoot);
  const codexText = readFileSync(join(repoRoot, 'scripts/start-codex-demo.sh'), 'utf8');
  const checked = parseShellLoopFiles(codexText, {
    loopVar: 'file',
    bodyRegex: /sha256sum\s+-c/,
    scriptName: 'scripts/start-codex-demo.sh',
  });

  for (const rel of [...gateFiles, '.modulator/pack.json']) {
    assert.ok(
      checked.includes(rel),
      `scripts/start-codex-demo.sh sha256sum loop is missing ${rel} (found: ${checked.join(', ')})`
    );
  }
});

test('.modulator/pack.json zero-protect-managed-artifacts covers every Gate module safely without over-blocking', () => {
  const gateFiles = collectGateModules(repoRoot);
  const pack = JSON.parse(readFileSync(join(repoRoot, '.modulator/pack.json'), 'utf8'));
  const rule = pack.rules?.find(r => r.id === 'zero-protect-managed-artifacts');
  assert.ok(rule, 'missing rule zero-protect-managed-artifacts in .modulator/pack.json');

  const tools = rule.when?.tool ?? [];
  assert.ok(tools.includes('edit') && tools.includes('write'), 'rule must apply to both edit and write tools');

  const patterns = rule.when?.path ?? [];
  assert.ok(Array.isArray(patterns) && patterns.length > 0, 'rule when.path must be a non-empty array');

  // Guard against the known pinned-Modulator pitfall and over-broad runner blocking.
  assert.equal(
    patterns.includes('scripts/lib/strict-json.mjs'),
    false,
    'when.path must NOT use literal deep path scripts/lib/strict-json.mjs (pinned Modulator rejects it and skips the pack)'
  );
  assert.equal(
    patterns.includes('scripts/lib/**'),
    false,
    'when.path must NOT use broad scripts/lib/** (would block editing unrelated runner files)'
  );
  assert.ok(
    patterns.includes('**/strict-json.mjs'),
    'when.path must include **/strict-json.mjs'
  );

  const matchers = patterns.map(p => ({ pattern: p, re: globToRegExp(p) }));
  for (const rel of gateFiles) {
    assert.ok(
      matchers.some(m => m.re.test(rel)),
      `.modulator/pack.json zero-protect-managed-artifacts when.path does not cover Gate module ${rel}`
    );
    assert.ok(
      rule.description?.includes(rel),
      `zero-protect-managed-artifacts description must mention ${rel}`
    );
    assert.ok(
      rule.do?.refuse?.includes(rel),
      `zero-protect-managed-artifacts do.refuse must mention ${rel}`
    );
  }

  for (const allowed of ['leaf.hex', 'scripts/lib/other.mjs']) {
    const matched = matchers.find(m => m.re.test(allowed));
    assert.equal(
      matched,
      undefined,
      `zero-protect-managed-artifacts when.path must NOT match allowed file ${allowed} (matched by ${matched?.pattern})`
    );
  }
});
