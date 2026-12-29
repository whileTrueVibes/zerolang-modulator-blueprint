import { createHash } from 'node:crypto';
import { isAbsolute, resolve, relative, sep } from 'node:path';
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export class Failure extends Error {
  constructor(reason, exit = 2, detail = null) { super(reason); Object.assign(this, { reason, exit, detail }); }
}
export const fail = (reason, exit = 2, detail = null) => { throw new Failure(reason, exit, detail); };
export function outcome(error = null) {
  const exit_code = error?.exit ?? (error ? 2 : 0);
  return { verdict: ['VERIFIED', 'REJECTED', 'BLOCKED'][exit_code] ?? 'USAGE', reason: error?.reason ?? (error ? 'INCOMPLETE_RUN' : 'LOCAL_ONLY'), exit_code };
}
export function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2), value = argv[i + 1];
    if (!['repo', 'profile', 'sha', 'control'].includes(key) || argv[i] !== '--' + key || key in out || !value || value.startsWith('--')) fail('INVALID_ARGUMENT', 64);
    out[key] = value;
  }
  if (Object.keys(out).length !== 4 || !isAbsolute(out.repo) || resolve(out.repo) !== out.repo || !['blueprint', 'published'].includes(out.profile) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(out.sha) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(out.control)) fail('INVALID_ARGUMENT', 64);
  return out;
}
export function safePath(path) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\\') || path.split('/').some(p => !p || p === '.' || p === '..' || p === '.git') || /[\x00-\x1f\x7f]/.test(path)) fail('UNSUPPORTED_INPUT');
  return path;
}
export function outside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return rel === '..' || rel.startsWith('..' + sep);
}
// JSON.parse alone accepts duplicate keys. Walk the token stream first, retaining
// decoded keys per object, including escaped spellings of the same key.
export function json(raw) {
  try {
    let i = 0;
    const ws = () => { while (/\s/.test(raw[i] ?? '') && i < raw.length) i++; };
    function string() { const start = i++; while (i < raw.length) { if (raw[i++] === '"') return JSON.parse(raw.slice(start, i)); if (raw[i - 1] === '\\') i++; } throw Error(); }
    function value() {
      ws(); const c = raw[i];
      if (c === '{') { i++; ws(); const keys = new Set(); if (raw[i] === '}') { i++; return; } do { ws(); if (raw[i] !== '"') throw Error(); const k = string(); if (keys.has(k)) throw Error(); keys.add(k); ws(); if (raw[i++] !== ':') throw Error(); value(); ws(); if (raw[i] === '}') { i++; return; } } while (raw[i++] === ','); throw Error(); }
      if (c === '[') { i++; ws(); if (raw[i] === ']') { i++; return; } do { value(); ws(); if (raw[i] === ']') { i++; return; } } while (raw[i++] === ','); throw Error(); }
      if (c === '"') { string(); return; }
      const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(raw.slice(i)); if (!m) throw Error(); i += m[0].length;
    }
    value(); ws(); if (i !== raw.length) throw Error();
    const parsed = JSON.parse(raw, (_, v) => { if (typeof v === 'number' && (!Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER)) throw Error(); return v; });
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw Error();
    return parsed;
  } catch { fail('INVALID_RESULT', 1); }
}
export function completed(step) {
  if (step.unavailable) fail('TOOL_UNAVAILABLE');
  if (step.signal || step.incomplete) fail('INCOMPLETE_RUN');
}
export function positive(step) { completed(step); if (step.exit_code !== 0) fail('PROCESS_FAILED', 1); return json(step.stdout); }
export function negative(step, kind) {
  completed(step);
  if (/ENOENT|Cannot find|not found|CLI not found/.test(step.stderr)) fail('TOOL_UNAVAILABLE');
  if (/catalog/i.test(step.stderr)) fail('CATALOG_UNAVAILABLE');
  if (/setup 0/.test(step.stderr)) fail('GUEST_SETUP');
  if (step.exit_code !== 1 || !step.stderr.includes(kind === 'placeholder' ? 'unedited starter placeholder' : 'Unpublished edits')) fail('NEGATIVE_CONTROL', 1);
}
export function gate(step, policy, project) {
  const r = positive(step);
  if (r.ok !== true || r.gate !== 'zero-gate/v0.2.0' || r.project !== project || r.receipt !== 'verified' || !Number.isSafeInteger(r.verified_ranges) || r.verified_ranges !== policy.verified_ranges || !Number.isSafeInteger(r.recorded_cases) || r.recorded_cases < 1 || r.recorded_cases !== policy.cases.length || r.unsafe_bytes !== 0) fail('GATE_CONTRACT', 1);
  return r;
}
export function compareOutputs(full, compact) {
  for (const key of ['ok', 'receipt', 'verified_ranges', 'recorded_cases', 'unsafe_bytes', 'gate', 'project']) if (full[key] !== compact[key]) fail('OUTPUT_MISMATCH', 1);
}
export function cases(step, expected, publicBytes) {
  completed(step); const r = json(step.stdout);
  const failures = r.failed ?? r.cases?.filter?.(c => c.ok === false);
  if (r.ok === false && failures?.length === expected.length && new Set(failures.map(c => c.name)).size === expected.length && failures.every(c => expected.some(e => e.name === c.name) && /setup 0/.test(c.detail))) fail('GUEST_SETUP');
  if (step.exit_code !== 0 || r.ok !== true || r.executed !== true) fail('TEST_FAILED', 1);
  if (!Array.isArray(r.cases) || r.recorded_cases !== expected.length || r.cases.length !== expected.length || new Set(r.cases.map(c => c.name)).size !== expected.length || !r.cases.every(c => c.ok === true && expected.some(e => e.name === c.name))) fail('CASE_MISMATCH', 1);
  const actual = json(publicBytes).cases;
  const canonical = a => JSON.stringify(a.map(c => [c.name, c.stdin_hex, c.stdout, c.exit]).sort((a,b) => a[0].localeCompare(b[0])));
  if (!Array.isArray(actual) || canonical(actual) !== canonical(expected)) fail('CASE_MISMATCH', 1);
}
export function audit(step, required) {
  const r = positive(step);
  if (r.ok !== true) fail('GATE_CONTRACT', 1);
  if (!Object.hasOwn(r, 'audit')) {
    if (required) fail('AUDIT_UNAVAILABLE');
    return false;
  }
  if (!r.audit || Array.isArray(r.audit) || typeof r.audit !== 'object' ||
      !Number.isSafeInteger(r.audit.unsafe_bytes) || r.audit.unsafe_bytes < 0 || r.audit.unsafe_bytes !== 0) fail('GATE_CONTRACT', 1);
  return true;
}
export function regression(step, required) {
  completed(step);
  const names = [...step.stdout.matchAll(/^ok \d+ - (.+)$/gm)].map(m => m[1]);
  if (step.exit_code !== 0 || /^(?:not ok|.*# (?:SKIP|TODO)\b)/mi.test(step.stdout) || names.length !== required.length || new Set(names).size !== names.length || required.some(n => !names.includes(n))) fail('REGRESSION_INCOMPLETE', 1);
}

// The caller must obtain this result from an evaluator whose provenance is
// already established, never infer evaluator readiness from candidate JSON.
export function receiptIdentity(step, current, policy) {
  completed(step);
  let r;
  try { r = json(step.stdout); } catch { fail('RECEIPT_INVALID', 1); }
  if (step.exit_code !== 0 || r.ok !== true || r.code !== 'verified') fail('RECEIPT_INVALID', 1);
  const valid = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
  if (!valid(r.revision) || !valid(r.receipt_digest) || !valid(current?.digest) || r.revision !== current.digest ||
      !Number.isSafeInteger(r.ranges) || r.ranges < 1 || r.ranges !== policy.verified_ranges ||
      !Number.isSafeInteger(r.cases) || r.cases < 1 || r.cases !== policy.cases.length) fail('RECEIPT_INVALID', 1);
  return {revision:r.revision, receipt_digest:r.receipt_digest, receipt_stdout_sha256:digest(step.stdout)};
}
export function toolVersion(name, step, expected) {
  completed(step);
  if (step.exit_code !== 0 || typeof step.stdout !== 'string' || !expected) fail('CONTROL_DRIFT');
  const raw = step.stdout.replace(/\r?\n$/, '');
  const semver = '(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)';
  if (name === 'node') {
    if (!new RegExp('^v'+semver+'$').test(raw) || raw !== expected.version) fail('CONTROL_DRIFT');
  } else if (name === 'npm') {
    if (!new RegExp('^'+semver+'$').test(raw) || raw !== expected.version) fail('CONTROL_DRIFT');
  } else if (name === 'zero') {
    const match = new RegExp('^zero ('+semver+') \\(([a-z0-9_-]+)\\)$').exec(raw);
    if (!match || match[1] !== expected.version || match[5] !== expected.target || expected.target !== 'linux-x86_64') fail('CONTROL_DRIFT');
  } else fail('CONTROL_DRIFT');
}
export function gateModes(full, compact, policy, project) {
  // Timeout/cancellation/absent tool cannot be reclassified as output drift.
  completed(full); completed(compact);
  const compactResult = gate(compact, policy, project);
  if (full.exit_code !== 0) fail('OUTPUT_MISMATCH', 1);
  const fullResult = positive(full);
  compareOutputs(fullResult, compactResult);
  gate(full, policy, project);
  return fullResult;
}
