// Read-only independent evidence verifier for M2.2.
// VERIFIED / LOCAL_ONLY applies strictly to the exact commit `--sha` under
// `--control`, never to live HEAD or the working tree.
import { realpathSync } from 'node:fs';
import { isAbsolute, resolve, join, dirname } from 'node:path';
import {
  Failure, fail, outcome, digest, completed, positive, negative,
  gate, cases, audit, regression, receiptIdentity, toolVersion,
  gateModes, checkGateReceipt,
} from './runner-core.mjs';
import { git, tree, manifestDigest } from './runner-io.mjs';
import { loadControl, compareControls } from './runner-controls.mjs';
import { requireEvaluator } from './runner-evaluator.mjs';
import { parseObject, receiptLimit } from './strict-json.mjs';
import { loadEvidenceSchema } from './schema-validator.mjs';
import {
  EVIDENCE_LIMITS, limitForArtifact, safeEvidencePath, checkEvidenceRoot,
  checkPrivateDir, checkAncestorChain, inspectRunRoot, readRegularFileBounded,
  walkRunDirectory, parseEvidenceJson, decodeUtf8Strict,
} from './evidence-io.mjs';

export const EXPECTED_RUNNER_VERSION = 'm2.2.0';
export const BLUEPRINT_STEP_IDS = Object.freeze([
  'version-npm', 'version-zero', 'catalog-smoke', 'regression',
  'bootstrap', 'validate-agy', 'validate-codex', 'placeholder',
  'verify-leaf', 'fmt', 'lint', 'publish',
  'receipt', 'npm-test', 'gate-full', 'gate-compact',
  'public-cases', 'audit', 'stale-lint', 'stale',
  'demo-add', 'demo-commit', 'gate-after-commit', 'demo-sha',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const SHA_PREFIX_RE = /^sha256:[0-9a-f]{64}$/;
const NEGATIVE_STEPS = new Set(['placeholder', 'stale']);

export function parseVerifyArgs(argv) {
  if (!Array.isArray(argv)) fail('INVALID_ARGUMENT', 64);
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i], value = argv[i + 1];
    const key = typeof flag === 'string' && flag.startsWith('--') ? flag.slice(2) : '';
    if (!['run-id', 'repo', 'profile', 'sha', 'control'].includes(key) || flag !== '--' + key || key in out || typeof value !== 'string' || !value || value.startsWith('--')) {
      fail('INVALID_ARGUMENT', 64);
    }
    out[key] = value;
  }
  if (
    Object.keys(out).length !== 5 ||
    !UUID_RE.test(out['run-id']) ||
    !isAbsolute(out.repo) ||
    resolve(out.repo) !== out.repo ||
    !['blueprint', 'published'].includes(out.profile) ||
    !OID_RE.test(out.sha) ||
    !CONTROL_RE.test(out.control)
  ) {
    fail('INVALID_ARGUMENT', 64);
  }
  return {
    run_id: out['run-id'],
    repo: out.repo,
    profile: out.profile,
    sha: out.sha,
    control: out.control,
  };
}

// Read-only commit identity from Git object store only (6 allowed plumbing commands).
// Never inspects live HEAD or working tree status; VERIFIED binds only to --sha.
export function commitIdentity(request) {
  let realRepo;
  try {
    realRepo = realpathSync(request.repo);
  } catch {
    fail('INVALID_ARGUMENT', 64);
  }
  if (realRepo !== request.repo) fail('INVALID_ARGUMENT', 64);

  let topLevel;
  try {
    topLevel = git(request.repo, ['rev-parse', '--show-toplevel']);
  } catch (error) {
    if (error?.reason === 'UNSUPPORTED_INPUT') fail('INVALID_ARGUMENT', 64);
    throw error;
  }
  if (topLevel !== request.repo) fail('INVALID_ARGUMENT', 64);

  let format;
  try {
    format = git(request.repo, ['rev-parse', '--show-object-format']);
  } catch (error) {
    if (error?.reason === 'UNSUPPORTED_INPUT') fail('INVALID_ARGUMENT', 64);
    throw error;
  }
  if (request.sha.length !== (format === 'sha256' ? 64 : 40)) fail('INVALID_ARGUMENT', 64);

  let type;
  try {
    type = git(request.repo, ['cat-file', '-t', request.sha]);
  } catch (error) {
    if (error?.reason === 'UNSUPPORTED_INPUT') fail('INVALID_ARGUMENT', 64);
    throw error;
  }
  if (type !== 'commit') fail('INVALID_ARGUMENT', 64);

  const tree_oid = git(request.repo, ['rev-parse', request.sha + '^{tree}']);
  const entries = tree(request.repo, request.sha);
  return {
    commit_oid: request.sha,
    tree_oid,
    entries,
    input_digest: manifestDigest(entries),
  };
}

function isValidUtcCalendarTimestamp(ts) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/.exec(ts);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const h = Number(m[4]), mi = Number(m[5]), s = Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
    return true;
  }
  return false;
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object') {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  }
  return obj;
}

function selectManifestDef(manifest) {
  const r = manifest?.result;
  if (!r || typeof r !== 'object' || Array.isArray(r)) fail('EVIDENCE_INCOMPLETE', 2);
  if (r.verdict === 'VERIFIED' && r.exit_code === 0) return 'manifest_pass';
  if (r.verdict === 'REJECTED' && r.exit_code === 1) return 'manifest_rejected';
  if (r.verdict === 'BLOCKED' && r.exit_code === 2) return 'manifest_blocked';
  fail('EVIDENCE_INCOMPLETE', 2);
}

function selectChecksDef(checksObj, isPassing) {
  if (isPassing) return 'checks_details';
  if (Object.hasOwn(checksObj, 'result')) {
    const r = checksObj.result;
    if (!r || typeof r !== 'object' || Array.isArray(r)) fail('EVIDENCE_INCOMPLETE', 2);
    if (r.verdict === 'REJECTED' && r.exit_code === 1) return 'checks_rejected';
    if (r.verdict === 'BLOCKED' && r.exit_code === 2) return 'checks_blocked';
    fail('EVIDENCE_INCOMPLETE', 2);
  }
  return 'checks_details';
}

function requireSchemaValid(validator, defName, data) {
  const res = validator.validate(defName, data);
  if (!res.ok) fail('EVIDENCE_INCOMPLETE', 2);
}

function verifyManifestTimestamps(manifest) {
  if (!isValidUtcCalendarTimestamp(manifest.started_utc) || !isValidUtcCalendarTimestamp(manifest.finished_utc)) {
    fail('EVIDENCE_INCOMPLETE', 2);
  }
  for (const s of manifest.steps) {
    if (!isValidUtcCalendarTimestamp(s.started_utc) || !isValidUtcCalendarTimestamp(s.finished_utc)) {
      fail('EVIDENCE_INCOMPLETE', 2);
    }
  }
}

function verifyStepPrefix(steps, artifactMap) {
  if (steps.length > BLUEPRINT_STEP_IDS.length) fail('EVIDENCE_MISMATCH', 1);
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const expectedId = BLUEPRINT_STEP_IDS[i];
    if (s.id !== expectedId || s.check_id !== expectedId) fail('EVIDENCE_MISMATCH', 1);
    const expectedOut = `steps/${expectedId}/stdout.log`;
    const expectedErr = `steps/${expectedId}/stderr.log`;
    if (s.stdout_ref !== expectedOut || s.stderr_ref !== expectedErr) fail('EVIDENCE_MISMATCH', 1);
    if (s.expected_failure !== NEGATIVE_STEPS.has(expectedId)) fail('EVIDENCE_MISMATCH', 1);
    if (!artifactMap.has(expectedOut) || !artifactMap.has(expectedErr)) fail('EVIDENCE_INCOMPLETE', 2);
  }
}

function parseStepJsonOrMismatch(bytes, limit = EVIDENCE_LIMITS.stepLog) {
  try {
    return parseObject(bytes, limit);
  } catch {
    fail('EVIDENCE_MISMATCH', 1);
  }
}

function asMismatch(fn) {
  try {
    return fn();
  } catch {
    fail('EVIDENCE_MISMATCH', 1);
  }
}

function buildStepInput(stepRec, artifactMap) {
  const stdoutBuf = artifactMap.get(stepRec.stdout_ref);
  const stderrBuf = artifactMap.get(stepRec.stderr_ref);
  if (!stdoutBuf || !stderrBuf) fail('EVIDENCE_INCOMPLETE', 2);
  return {
    exit_code: stepRec.exit_code,
    signal: stepRec.signal,
    incomplete: false,
    unavailable: false,
    cleanup_verified: stepRec.reason !== 'CLEANUP_FAILED',
    stdout_bytes: stdoutBuf,
    stdout: decodeUtf8Strict(stdoutBuf),
    stderr: decodeUtf8Strict(stderrBuf),
  };
}

function recomputeBlueprint24Steps({ manifest, ref, artifactMap, checks, currentBefore, currentAfter }) {
  try {
    if (manifest.steps.length !== BLUEPRINT_STEP_IDS.length) fail('EVIDENCE_MISMATCH', 1);
  const stepById = new Map();
  for (let i = 0; i < BLUEPRINT_STEP_IDS.length; i++) {
    const rec = manifest.steps[i];
    const id = BLUEPRINT_STEP_IDS[i];
    if (rec.id !== id || rec.check_id !== id) fail('EVIDENCE_MISMATCH', 1);
    if (rec.status !== 'PASS' || rec.signal !== null) fail('EVIDENCE_MISMATCH', 1);
    if (NEGATIVE_STEPS.has(id)) {
      if (rec.exit_code !== 1 || rec.reason !== 'EXPECTED_FAILURE' || rec.expected_failure !== true) {
        fail('EVIDENCE_MISMATCH', 1);
      }
    } else {
      if (rec.exit_code !== 0 || rec.reason !== null || rec.expected_failure !== false) {
        fail('EVIDENCE_MISMATCH', 1);
      }
    }
    stepById.set(id, buildStepInput(rec, artifactMap));
  }

  // Step 1-2: version-npm, version-zero
  const npmVer = stepById.get('version-npm');
  const zeroVer = stepById.get('version-zero');
  asMismatch(() => { completed(npmVer); toolVersion('npm', npmVer, ref.tools.npm); });
  asMismatch(() => { completed(zeroVer); toolVersion('zero', zeroVer, ref.tools.zero); });

  // Step 3: catalog-smoke
  const smokeSt = stepById.get('catalog-smoke');
  asMismatch(() => completed(smokeSt));
  const smokeJson = parseStepJsonOrMismatch(smokeSt.stdout_bytes);
  if (smokeJson.ok !== true || !Number.isSafeInteger(smokeJson.total_scanned) || smokeJson.total_scanned < 1) {
    fail('EVIDENCE_MISMATCH', 1);
  }

  // Step 4: regression
  const regSt = stepById.get('regression');
  asMismatch(() => regression(regSt, ref.policy.regression_names));

  // Step 5: bootstrap
  const bootSt = stepById.get('bootstrap');
  asMismatch(() => completed(bootSt));
  const readyMatch = /^Ready! Project initialized at: (.+)$/m.exec(bootSt.stdout);
  const approvedMatch = /^approved: zerolang-verified-workflow @ (.+) \((sha256:[0-9a-f]{64})\)$/m.exec(bootSt.stdout);
  if (!readyMatch || !approvedMatch) fail('EVIDENCE_MISMATCH', 1);
  if (readyMatch[1] !== checks.demo_project_path || approvedMatch[1] !== checks.demo_project_path) {
    fail('EVIDENCE_MISMATCH', 1);
  }
  const bootstrapPackDigest = approvedMatch[2];
  const bootstrapPairs = [
    ['scripts/zero-gate.mjs', 'scripts/zero-gate.mjs'],
    ['scripts/lib/strict-json.mjs', 'scripts/lib/strict-json.mjs'],
    ['.modulator/pack.json', '.modulator/pack.json'],
    ['package.json', 'templates/project/package.json'],
  ];
  for (const [dest, src] of bootstrapPairs) {
    const expected = ref.files.find(e => e.path === src)?.sha256;
    if (!expected || checks.demo_bootstrap_hashes[dest] !== expected) {
      fail('EVIDENCE_MISMATCH', 1);
    }
  }

  // Step 6-7: validate-agy, validate-codex
  for (const adapter of ['agy', 'codex']) {
    const valSt = stepById.get('validate-' + adapter);
    asMismatch(() => completed(valSt));
    if (!/^VALID: zerolang-verified-workflow@0\.2\.0\b/m.test(valSt.stdout)) fail('EVIDENCE_MISMATCH', 1);
    if (!new RegExp('^\\s*adapter: ' + adapter + '\\b', 'm').test(valSt.stdout)) fail('EVIDENCE_MISMATCH', 1);
    const digMatch = /^\s*digest: OK \((sha256:[0-9a-f]{64})\)$/m.exec(valSt.stdout);
    if (!digMatch || digMatch[1] !== bootstrapPackDigest) fail('EVIDENCE_MISMATCH', 1);
  }

  // Step 8: placeholder
  asMismatch(() => negative(stepById.get('placeholder'), 'placeholder'));

  // Step 9: verify-leaf
  const vlSt = stepById.get('verify-leaf');
  asMismatch(() => completed(vlSt));
  const vlJson = parseStepJsonOrMismatch(vlSt.stdout_bytes);
  if (
    vlJson.ok !== true ||
    vlJson.code !== 'verified' ||
    typeof vlJson.leaf?.sha256 !== 'string' ||
    !SHA_PREFIX_RE.test(vlJson.leaf.sha256) ||
    !Number.isSafeInteger(vlJson.leaf?.bytes) ||
    vlJson.leaf.bytes < 1
  ) {
    fail('EVIDENCE_MISMATCH', 1);
  }
  const leafSha = vlJson.leaf.sha256;
  const leafBytes = vlJson.leaf.bytes;

  // Step 10: fmt
  const fmtSt = stepById.get('fmt');
  asMismatch(() => completed(fmtSt));
  const fmtJson = parseStepJsonOrMismatch(fmtSt.stdout_bytes);
  if (
    fmtJson.ok !== true ||
    fmtJson.code !== 'format-ok' ||
    fmtJson.file !== checks.demo_project_path + '/leaf.hex' ||
    fmtJson.bytes !== leafBytes
  ) {
    fail('EVIDENCE_MISMATCH', 1);
  }

  // Step 11: lint
  const lintSt = stepById.get('lint');
  asMismatch(() => completed(lintSt));
  const lintJson = parseStepJsonOrMismatch(lintSt.stdout_bytes);
  if (
    lintJson.ok !== true ||
    lintJson.code !== 'lint-clean' ||
    lintJson.file !== checks.demo_project_path + '/leaf.hex' ||
    !Array.isArray(lintJson.problems) ||
    lintJson.problems.length !== 0
  ) {
    fail('EVIDENCE_MISMATCH', 1);
  }

  // Step 12: publish
  const pubSt = stepById.get('publish');
  const pubJson = asMismatch(() => positive(pubSt));
  if (
    pubJson.ok !== true ||
    pubJson.range !== 'leaf_main' ||
    pubJson.used_length !== leafBytes ||
    typeof pubJson.revision !== 'string' ||
    !SHA_PREFIX_RE.test(pubJson.revision) ||
    !Array.isArray(pubJson.cases) ||
    pubJson.cases.length !== ref.policy.cases.length ||
    new Set(pubJson.cases.map(c => c.name)).size !== ref.policy.cases.length ||
    !pubJson.cases.every(c => c.ok === true && ref.policy.cases.some(e => e.name === c.name))
  ) {
    fail('EVIDENCE_MISMATCH', 1);
  }
  if (Array.isArray(pubJson.verified_ranges) && pubJson.verified_ranges.length !== ref.policy.verified_ranges) {
    fail('EVIDENCE_MISMATCH', 1);
  }

  // Step 13: receipt
  const recSt = stepById.get('receipt');
  const rec = asMismatch(() => receiptIdentity(recSt, currentBefore, ref.policy));
  const recRaw = parseStepJsonOrMismatch(recSt.stdout_bytes, receiptLimit);
  if (
    digest(recSt.stdout_bytes) !== checks.receipt_stdout_sha256 ||
    rec.revision !== checks.revision ||
    rec.receipt_digest !== checks.receipt_digest ||
    rec.revision !== pubJson.revision
  ) {
    fail('EVIDENCE_MISMATCH', 1);
  }

  // Step 14: npm-test
  const npmSt = stepById.get('npm-test');
  asMismatch(() => completed(npmSt));
  if (/Unpublished edits/.test(npmSt.stderr)) fail('EVIDENCE_MISMATCH', 1);
  const npmLines = npmSt.stdout.trimEnd().split('\n');
  const reports = npmLines.filter(line => line.trimStart().startsWith('{'));
  if (reports.length !== 1 || reports[0] !== npmLines.at(-1)) fail('EVIDENCE_MISMATCH', 1);
  asMismatch(() => checkGateReceipt(gate({ ...npmSt, stdout_bytes: undefined, stdout: reports[0] }, ref.policy, checks.demo_project_path), rec));

  // Step 15-16: gate-full & gate-compact
  const fullSt = stepById.get('gate-full');
  const compactSt = stepById.get('gate-compact');
  if (/Unpublished edits/.test(fullSt.stderr + compactSt.stderr)) fail('EVIDENCE_MISMATCH', 1);
  asMismatch(() => gateModes(fullSt, compactSt, ref.policy, checks.demo_project_path, rec));

  // Step 17: public-cases
  const pubCasesSt = stepById.get('public-cases');
  asMismatch(() => cases(pubCasesSt, ref.policy.cases, artifactMap.get('demo/public.json')));

  // Step 18: audit
  const auditSt = stepById.get('audit');
  const auditAvailable = asMismatch(() => audit(auditSt, ref.policy.require_audit));
  if (auditAvailable !== checks.audit_available) fail('EVIDENCE_MISMATCH', 1);
  const auditJson = parseStepJsonOrMismatch(auditSt.stdout_bytes);
  if (
    auditJson.project !== checks.demo_project_path ||
    auditJson.verified_ranges !== ref.policy.verified_ranges ||
    auditJson.waived_ranges !== 0 ||
    auditJson.elf?.ok !== true ||
    auditJson.elf?.elf?.sha256 !== rec.revision ||
    !Array.isArray(auditJson.ranges) ||
    auditJson.ranges.length !== ref.policy.verified_ranges ||
    !auditJson.ranges.every(r => r && typeof r === 'object' && !Array.isArray(r) && r.ok === true)
  ) {
    fail('EVIDENCE_MISMATCH', 1);
  }
  if (auditAvailable && (
    auditJson.audit.project !== checks.demo_project_path ||
    auditJson.audit.ok !== true ||
    auditJson.audit.total_exceptions !== 0
  )) {
    fail('EVIDENCE_MISMATCH', 1);
  }
  if (Object.hasOwn(recRaw, 'envelope_digest') && auditJson.elf?.elf?.envelope?.sha256 !== recRaw.envelope_digest) {
    fail('EVIDENCE_MISMATCH', 1);
  }
  const leafRegion = auditJson.elf?.elf?.regions?.find(r => r.range_id === 'leaf_main');
  if (!leafRegion || leafRegion.sha256 !== leafSha || leafRegion.used_length !== leafBytes) {
    fail('EVIDENCE_MISMATCH', 1);
  }

  // Step 19: stale-lint
  const staleLintSt = stepById.get('stale-lint');
  asMismatch(() => completed(staleLintSt));
  const staleLintJson = parseStepJsonOrMismatch(staleLintSt.stdout_bytes);
  if (
    staleLintJson.ok !== true ||
    staleLintJson.code !== 'lint-clean' ||
    staleLintJson.file !== dirname(checks.demo_project_path) + '/stale/leaf.hex' ||
    !Array.isArray(staleLintJson.problems) ||
    staleLintJson.problems.length !== 0
  ) {
    fail('EVIDENCE_MISMATCH', 1);
  }

  // Step 20: stale
  asMismatch(() => negative(stepById.get('stale'), 'stale'));

  // Step 21-22: demo-add, demo-commit
  for (const id of ['demo-add', 'demo-commit']) {
    const st = stepById.get(id);
    asMismatch(() => completed(st));
    if (st.stdout !== '' || st.stderr !== '') fail('EVIDENCE_MISMATCH', 1);
  }

  // Step 23: gate-after-commit
  const postGateSt = stepById.get('gate-after-commit');
  if (/Unpublished edits/.test(postGateSt.stderr)) fail('EVIDENCE_MISMATCH', 1);
  asMismatch(() => checkGateReceipt(gate(postGateSt, ref.policy, checks.demo_project_path), rec));
  if (currentAfter.digest !== rec.revision) fail('EVIDENCE_MISMATCH', 1);

    // Step 24: demo-sha
    const demoShaSt = stepById.get('demo-sha');
    asMismatch(() => completed(demoShaSt));
    const demoSha = demoShaSt.stdout.trim();
    if (!OID_RE.test(demoSha) || demoSha !== checks.demo_commit_oid || demoSha !== manifest.source.demo_commit_oid) {
      fail('EVIDENCE_MISMATCH', 1);
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    fail('EVIDENCE_MISMATCH', 1);
  }
}

export function createEvidenceVerifier(overrides = {}) {
  const services = {
    commitIdentity,
    loadControl,
    compareControls,
    loadEvidenceSchema,
    ioHooks: {},
    ...overrides,
  };

  return function verifyEvidence(argv) {
    let run_id = null;
    let evidence_relpath = null;
    let manifest_digest = null;
    let verified_manifest = null;

    try {
      // Stage 1: Arguments
      const request = parseVerifyArgs(argv);
      run_id = request.run_id;

      // Stage 2: Target Git Repo & Commit Identity (read-only plumbing)
      const commit = services.commitIdentity(request);

      // Stage 3: Controls & Self-Pinning
      const ref = services.loadControl(request);
      services.compareControls(ref, commit.entries, request.profile);

      // Stage 4: Published Evaluator Boundary (ADR 0001; not dependency-injectable)
      if (request.profile === 'published') requireEvaluator(request.profile);

      // Stage 5: Evidence Dir, Safe Manifest Read & Schema
      checkEvidenceRoot(ref.evidence_root);
      const runDir = join(ref.evidence_root, request.run_id);
      checkPrivateDir(runDir, { missingReason: 'EVIDENCE_INCOMPLETE', missingExit: 2 });
      const { manifestPath } = inspectRunRoot(runDir);
      const manifestBytes = readRegularFileBounded(manifestPath, EVIDENCE_LIMITS.manifest, services.ioHooks);
      manifest_digest = digest(manifestBytes);
      evidence_relpath = `${request.run_id}/manifest.json`;

      const manifest = parseEvidenceJson(manifestBytes, EVIDENCE_LIMITS.manifest);
      const validator = services.loadEvidenceSchema();
      const manifestDef = selectManifestDef(manifest);
      requireSchemaValid(validator, manifestDef, manifest);
      verifyManifestTimestamps(manifest);

      if (manifest.run_id !== request.run_id) fail('EVIDENCE_MISMATCH', 1);
      verified_manifest = deepFreeze(structuredClone(manifest));

      // Stage 6: Context & SHA Identity Binding (6a -> 6b -> 6c -> 6d -> 6e)
      // 6a: repo_id & profile
      if (manifest.source.repo_id !== ref.repo_id || manifest.source.profile !== request.profile) {
        fail('CONTEXT_MISMATCH', 1);
      }
      // 6b: commit_oid, head_before, and head_after (for passing run)
      const isPassing = manifestDef === 'manifest_pass';
      if (
        manifest.source.commit_oid !== request.sha ||
        manifest.source.head_before !== request.sha ||
        (isPassing && manifest.source.head_after !== request.sha)
      ) {
        fail('SHA_MISMATCH', 1);
      }
      // 6c: controls & runner identity
      const expectedGateDigest = ref.files.find(e => e.path === 'scripts/zero-gate.mjs')?.sha256;
      const expectedPackDigest = ref.files.find(e => e.path === '.modulator/pack.json')?.sha256;
      const expectedRunnerDigest = ref.runner_files.find(e => e.path === 'scripts/verify-runner.mjs')?.sha256;
      if (
        manifest.controls.policy_id !== ref.policy_id ||
        manifest.controls.policy_digest !== ref.policy_digest ||
        manifest.controls.controls_digest !== ref.controls_digest ||
        manifest.controls.toolchain_digest !== ref.toolchain_digest ||
        manifest.controls.baseline_status !== ref.baseline ||
        !expectedGateDigest || manifest.controls.gate_digest !== expectedGateDigest ||
        !expectedPackDigest || manifest.controls.pack_digest !== expectedPackDigest ||
        !expectedRunnerDigest || manifest.producer.runner_digest !== expectedRunnerDigest ||
        manifest.producer.runner_version !== EXPECTED_RUNNER_VERSION
      ) {
        fail('CONTEXT_MISMATCH', 1);
      }
      // 6d: producer trust
      if (manifest.producer.kind !== 'local') fail('UNTRUSTED_PRODUCER', 1);
      // 6e: tree_oid & input_digest
      if (manifest.source.tree_oid !== commit.tree_oid || manifest.source.input_digest !== commit.input_digest) {
        fail('EVIDENCE_MISMATCH', 1);
      }

      // Stage 7: Artifact Paths, Run Walk & Hash Integrity
      const declaredArtifacts = new Map();
      for (const entry of manifest.artifacts) {
        safeEvidencePath(entry.path);
        if (declaredArtifacts.has(entry.path)) fail('EVIDENCE_MISMATCH', 1);
        declaredArtifacts.set(entry.path, entry);
      }
      for (const stepRec of manifest.steps) {
        safeEvidencePath(stepRec.stdout_ref);
        safeEvidencePath(stepRec.stderr_ref);
      }

      const diskFiles = walkRunDirectory(runDir);
      for (const rel of diskFiles) {
        if (rel === 'manifest.json') continue;
        if (!declaredArtifacts.has(rel)) fail('EVIDENCE_MISMATCH', 1);
      }

      const artifactMap = new Map();
      let totalBytes = manifestBytes.length;
      for (const [relPath, entry] of declaredArtifacts) {
        checkAncestorChain(runDir, relPath);
        const bytes = readRegularFileBounded(join(runDir, relPath), limitForArtifact(relPath), services.ioHooks);
        totalBytes += bytes.length;
        if (totalBytes > EVIDENCE_LIMITS.totalRun) fail('EVIDENCE_INCOMPLETE', 2);
        if (bytes.length !== entry.size_bytes || digest(bytes) !== entry.sha256) {
          fail('EVIDENCE_MISMATCH', 1);
        }
        artifactMap.set(relPath, bytes);
      }

      // Stage 8: Stop-Point File Set, JSON Artifact Schemas & Cross-Check
      if (!artifactMap.has('checks.json')) fail('EVIDENCE_INCOMPLETE', 2);
      const hasInputs = artifactMap.has('inputs.json');
      const hasEnv = artifactMap.has('environment.json');
      const hasCurBefore = artifactMap.has('demo/current-before.json');
      const hasDemoPub = artifactMap.has('demo/public.json');
      const hasCurAfter = artifactMap.has('demo/current-after.json');

      if (isPassing) {
        if (!hasInputs || !hasEnv || !hasCurBefore || !hasDemoPub || !hasCurAfter) {
          fail('EVIDENCE_INCOMPLETE', 2);
        }
      } else {
        if (hasEnv && !hasInputs) fail('EVIDENCE_MISMATCH', 1);
        if (manifest.steps.length > 0 && !hasEnv) fail('EVIDENCE_MISMATCH', 1);
        if (hasCurBefore && (!hasEnv || manifest.steps.length < 12)) fail('EVIDENCE_MISMATCH', 1);
        // C3: demo/public.json is read and saved after step 17 (public-cases).
        if (hasDemoPub && (!hasCurBefore || manifest.steps.length < 17)) fail('EVIDENCE_MISMATCH', 1);
        if (hasCurAfter && (!hasDemoPub || manifest.steps.length < 24)) fail('EVIDENCE_MISMATCH', 1);
      }

      verifyStepPrefix(manifest.steps, artifactMap);

      const allowedPaths = new Set(['checks.json']);
      if (hasInputs) allowedPaths.add('inputs.json');
      if (hasEnv) allowedPaths.add('environment.json');
      if (hasCurBefore) allowedPaths.add('demo/current-before.json');
      if (hasDemoPub) allowedPaths.add('demo/public.json');
      if (hasCurAfter) allowedPaths.add('demo/current-after.json');
      for (const s of manifest.steps) {
        allowedPaths.add(s.stdout_ref);
        allowedPaths.add(s.stderr_ref);
      }
      for (const rel of artifactMap.keys()) {
        if (!allowedPaths.has(rel)) fail('EVIDENCE_MISMATCH', 1);
      }

      if (hasInputs) {
        const inputsObj = parseEvidenceJson(artifactMap.get('inputs.json'), EVIDENCE_LIMITS.inputs);
        requireSchemaValid(validator, 'inputs', inputsObj);
        if (inputsObj.input_digest !== commit.input_digest || !deepEqual(inputsObj.files, commit.entries)) {
          fail('EVIDENCE_MISMATCH', 1);
        }
      }

      if (hasEnv) {
        const envObj = parseEvidenceJson(artifactMap.get('environment.json'), EVIDENCE_LIMITS.environment);
        requireSchemaValid(validator, 'environment', envObj);
        if (
          envObj.catalog !== ref.catalog.id ||
          !deepEqual(envObj.tools, ref.tools) ||
          digest(JSON.stringify(envObj.tools)) !== ref.toolchain_digest
        ) {
          fail('CONTEXT_MISMATCH', 1);
        }
        if (envObj.platform !== 'linux' || envObj.arch !== 'x64' || envObj.preflight !== 'PASS' || envObj.hook_trust !== 'unknown') {
          fail('EVIDENCE_MISMATCH', 1);
        }
      }

      const checksObj = parseEvidenceJson(artifactMap.get('checks.json'), EVIDENCE_LIMITS.checks);
      const checksDef = selectChecksDef(checksObj, isPassing);
      requireSchemaValid(validator, checksDef, checksObj);

      let currentBeforeObj = null;
      if (hasCurBefore) {
        currentBeforeObj = parseEvidenceJson(artifactMap.get('demo/current-before.json'), EVIDENCE_LIMITS.demo);
        requireSchemaValid(validator, 'demo_current', currentBeforeObj);
      }
      if (hasDemoPub) {
        const demoPubObj = parseEvidenceJson(artifactMap.get('demo/public.json'), EVIDENCE_LIMITS.demo);
        requireSchemaValid(validator, 'demo_public', demoPubObj);
      }
      let currentAfterObj = null;
      if (hasCurAfter) {
        currentAfterObj = parseEvidenceJson(artifactMap.get('demo/current-after.json'), EVIDENCE_LIMITS.demo);
        requireSchemaValid(validator, 'demo_current', currentAfterObj);
      }

      // Stage 9: Independent Recomputation & Verdict
      if (!isPassing) {
        if (manifest.source.clean_after === true && manifest.source.head_after !== manifest.source.commit_oid) {
          fail('EVIDENCE_MISMATCH', 1);
        }
        if (manifest.source.clean_after === false && manifest.source.head_after !== null) {
          fail('EVIDENCE_MISMATCH', 1);
        }
        if (manifest.source.demo_commit_oid !== null && manifest.steps.length < BLUEPRINT_STEP_IDS.length) {
          fail('EVIDENCE_MISMATCH', 1);
        }

        if (checksDef === 'checks_details') {
          if (!hasInputs || !hasEnv || !hasCurBefore || !hasDemoPub || !hasCurAfter || manifest.steps.length !== BLUEPRINT_STEP_IDS.length) {
            fail('EVIDENCE_MISMATCH', 1);
          }
          if (checksObj.demo_commit_oid !== manifest.source.demo_commit_oid) {
            fail('EVIDENCE_MISMATCH', 1);
          }
          recomputeBlueprint24Steps({
            manifest,
            ref,
            artifactMap,
            checks: checksObj,
            currentBefore: currentBeforeObj,
            currentAfter: currentAfterObj,
          });
        } else {
          if (manifest.steps.length >= 13 && !hasCurBefore) fail('EVIDENCE_INCOMPLETE', 2);
          if (manifest.steps.length >= 18 && !hasDemoPub) fail('EVIDENCE_INCOMPLETE', 2);
          if (
            checksObj.result.verdict !== manifest.result.verdict ||
            checksObj.result.reason !== manifest.result.reason ||
            checksObj.result.exit_code !== manifest.result.exit_code
          ) {
            fail('EVIDENCE_MISMATCH', 1);
          }
        }

        const nonPassResult = manifest.result.verdict === 'REJECTED'
          ? { verdict: 'REJECTED', reason: 'RUN_FAILED', exit_code: 1 }
          : { verdict: 'BLOCKED', reason: 'RUN_BLOCKED', exit_code: 2 };
        return {
          cli: { schema_version: 1, run_id, ...nonPassResult, evidence_relpath },
          manifest_digest,
          verified_manifest,
        };
      }

      // Passing run: strict full 24-step independent recomputation.
      if (
        manifest.source.clean_before !== true ||
        manifest.source.clean_after !== true ||
        manifest.source.head_after !== request.sha ||
        manifest.source.demo_commit_oid === null
      ) {
        fail('EVIDENCE_MISMATCH', 1);
      }

      recomputeBlueprint24Steps({
        manifest,
        ref,
        artifactMap,
        checks: checksObj,
        currentBefore: currentBeforeObj,
        currentAfter: currentAfterObj,
      });

      const passResult = outcome();
      return {
        cli: { schema_version: 1, run_id, ...passResult, evidence_relpath },
        manifest_digest,
        verified_manifest,
      };
    } catch (error) {
      // Never leak stack traces or evidence contents; always emit clean 6-field non-zero JSON.
      const finalResult = error instanceof Failure
        ? outcome(error)
        : outcome({ reason: 'EVIDENCE_INCOMPLETE', exit: 2 });
      return {
        cli: { schema_version: 1, run_id, ...finalResult, evidence_relpath },
        manifest_digest,
        verified_manifest,
      };
    }
  };
}

export const verifyEvidence = createEvidenceVerifier();
