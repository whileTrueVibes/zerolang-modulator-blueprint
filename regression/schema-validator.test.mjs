import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync,
  chmodSync, symlinkSync, rmSync, lstatSync, realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SUPPORTED_KEYWORDS,
  collectSchemaKeywords,
  compileSchema,
  validateWithSchema,
  loadEvidenceSchema,
} from '../scripts/lib/schema-validator.mjs';
import { compareControls } from '../scripts/lib/runner-controls.mjs';
import { digest } from '../scripts/lib/runner-core.mjs';
import { inventory } from '../scripts/lib/runner-io.mjs';
import { parseObject } from '../scripts/lib/strict-json.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const schemaPath = join(repoRoot, 'schemas/evidence.schema.json');
const rawSchema = parseObject(readFileSync(schemaPath));
const evidenceValidator = loadEvidenceSchema();

const UUID_A = '11111111-2222-4333-8444-555555555555';
const UUID_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UTC_START = '2026-01-15T10:00:00.000Z';
const UTC_END = '2026-01-15T10:00:05.123Z';
const OID_40 = 'a'.repeat(40);
const OID_40_B = 'b'.repeat(40);
const OID_64 = 'c'.repeat(64);
const SHA_A = '0'.repeat(64);
const SHA_B = '1'.repeat(64);
const SHA_C = '2'.repeat(64);
const SHA_D = '3'.repeat(64);
const SHA_PREFIX_A = 'sha256:' + '4'.repeat(64);
const SHA_PREFIX_B = 'sha256:' + '5'.repeat(64);

const STEP_IDS = [
  'version-npm', 'version-zero', 'catalog-smoke', 'regression',
  'bootstrap', 'validate-agy', 'validate-codex', 'placeholder',
  'verify-leaf', 'fmt', 'lint', 'publish',
  'receipt', 'npm-test', 'gate-full', 'gate-compact',
  'public-cases', 'audit', 'stale-lint', 'stale',
  'demo-add', 'demo-commit', 'gate-after-commit', 'demo-sha',
];

function makeStep(id) {
  const neg = id === 'placeholder' || id === 'stale';
  return {
    id,
    check_id: id,
    status: 'PASS',
    reason: neg ? 'EXPECTED_FAILURE' : null,
    exit_code: neg ? 1 : 0,
    signal: null,
    duration_ms: 12,
    started_utc: UTC_START,
    finished_utc: UTC_END,
    stdout_ref: `steps/${id}/stdout.log`,
    stderr_ref: `steps/${id}/stderr.log`,
    expected_failure: neg,
  };
}

function makeArtifacts(count = 3) {
  const list = [
    { path: 'inputs.json', size_bytes: 128, sha256: SHA_A },
    { path: 'environment.json', size_bytes: 256, sha256: SHA_B },
    { path: 'checks.json', size_bytes: 512, sha256: SHA_C },
  ];
  return list.slice(0, count);
}

function makeManifestPass() {
  return {
    schema_version: 1,
    run_id: UUID_A,
    started_utc: UTC_START,
    finished_utc: UTC_END,
    source: {
      repo_id: 'synthetic-blueprint',
      profile: 'blueprint',
      commit_oid: OID_40,
      tree_oid: OID_40_B,
      head_before: OID_40,
      head_after: OID_40,
      clean_before: true,
      clean_after: true,
      input_digest: SHA_A,
      demo_commit_oid: OID_40_B,
    },
    producer: {
      kind: 'local',
      runner_version: 'm2.2.0',
      runner_digest: SHA_B,
    },
    controls: {
      policy_id: 'synthetic-policy-v1',
      policy_digest: SHA_A,
      controls_digest: SHA_B,
      toolchain_digest: SHA_C,
      baseline_status: 'candidate',
      gate_digest: SHA_D,
      pack_digest: SHA_A,
    },
    steps: STEP_IDS.map(makeStep),
    artifacts: makeArtifacts(3),
    result: { verdict: 'VERIFIED', reason: 'LOCAL_ONLY', exit_code: 0 },
    previous_run_id: null,
  };
}

function makeManifestRejected(overrides = {}) {
  const base = makeManifestPass();
  base.source = {
    ...base.source,
    head_after: OID_40,
    clean_after: true,
    demo_commit_oid: null,
    ...overrides.source,
  };
  base.steps = overrides.steps ?? [];
  base.artifacts = overrides.artifacts ?? [{ path: 'checks.json', size_bytes: 64, sha256: SHA_C }];
  base.result = overrides.result ?? { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 };
  return base;
}

function makeManifestBlocked(overrides = {}) {
  const base = makeManifestPass();
  base.source = {
    ...base.source,
    head_after: OID_40,
    clean_after: true,
    demo_commit_oid: null,
    ...overrides.source,
  };
  base.steps = overrides.steps ?? [];
  base.artifacts = overrides.artifacts ?? [{ path: 'checks.json', size_bytes: 64, sha256: SHA_C }];
  base.result = overrides.result ?? { verdict: 'BLOCKED', reason: 'CATALOG_UNAVAILABLE', exit_code: 2 };
  return base;
}

function makeInputs() {
  return {
    files: [
      { path: 'package.json', mode: '100644', blob_id: OID_40, sha256: SHA_A },
      { path: 'scripts/zero-gate.mjs', mode: '100755', blob_id: OID_40_B, sha256: SHA_B },
    ],
    input_digest: SHA_C,
  };
}

function makeEnvironment() {
  return {
    platform: 'linux',
    arch: 'x64',
    tools: {
      node: { path: '/opt/synth/bin/node', sha256: SHA_A, version: 'v24.24.0' },
      npm: { path: '/opt/synth/bin/npm', sha256: SHA_B, version: '11.21.3' },
      zero: { path: '/opt/synth/bin/zero', sha256: SHA_C, version: '0.20.0', target: 'linux-x86_64' },
      'guest-exec': { path: '/opt/synth/bin/guest-exec', sha256: SHA_D },
      modulator: { path: '/opt/synth/bin/modulator', sha256: SHA_A, version: '0.2.0' },
      bash: { path: '/usr/bin/bash', sha256: SHA_B },
      git: { path: '/usr/bin/git', sha256: SHA_C, version: '2.43.0' },
    },
    catalog: 'synthetic-catalog-v1',
    preflight: 'PASS',
    hook_trust: 'unknown',
  };
}

function makeChecksDetails() {
  return {
    audit_available: true,
    revision: SHA_PREFIX_A,
    receipt_digest: SHA_PREFIX_B,
    receipt_stdout_sha256: SHA_A,
    demo_commit_oid: OID_40_B,
    demo_project_path: '/tmp/zero-runner-synth/project',
    demo_bootstrap_hashes: {
      'scripts/zero-gate.mjs': SHA_A,
      'scripts/lib/strict-json.mjs': SHA_B,
      '.modulator/pack.json': SHA_C,
      'package.json': SHA_D,
    },
  };
}

function makeDemoPublic() {
  return {
    cases: [
      { name: 'empty', stdin_hex: '', stdout: '0\n', exit: 0 },
      { name: 'ascii', stdin_hex: '6162', stdout: '4\n', exit: 0 },
      { name: 'thai', stdin_hex: 'e0b881', stdout: '6\n', exit: 0 },
    ],
  };
}

function makeDemoCurrent() {
  return {
    schema: 'zerolang-current-v1',
    digest: SHA_PREFIX_A,
  };
}

function validSampleByDef() {
  const mPass = makeManifestPass();
  const mRej = makeManifestRejected();
  const mBlk = makeManifestBlocked();
  const inputs = makeInputs();
  const env = makeEnvironment();
  const checks = makeChecksDetails();
  const demoPub = makeDemoPublic();
  const demoCur = makeDemoCurrent();
  return {
    uuid_lower: UUID_A,
    nullable_uuid_lower: null,
    utc_timestamp: UTC_START,
    git_oid: OID_40,
    nullable_git_oid: null,
    sha256_hex: SHA_A,
    sha256_prefixed: SHA_PREFIX_A,
    reason_code: 'INPUT_CHANGED',
    result_pass: mPass.result,
    result_rejected: mRej.result,
    result_blocked: mBlk.result,
    source_pass: mPass.source,
    source_nonpass: mRej.source,
    producer: mPass.producer,
    manifest_controls: mPass.controls,
    step_record: mPass.steps[0],
    steps_pass: mPass.steps,
    steps_nonpass: [],
    artifact_record: mPass.artifacts[0],
    artifacts_list: mPass.artifacts,
    manifest_pass: mPass,
    manifest_rejected: mRej,
    manifest_blocked: mBlk,
    input_file_entry: inputs.files[0],
    inputs,
    tool_entry: env.tools['guest-exec'],
    versioned_tool_entry: env.tools.node,
    zero_tool_entry: env.tools.zero,
    tools_map: env.tools,
    environment: env,
    demo_bootstrap_hashes: checks.demo_bootstrap_hashes,
    checks_details: checks,
    checks_rejected: { result: mRej.result },
    checks_blocked: { result: mBlk.result },
    public_case: demoPub.cases[0],
    demo_public: demoPub,
    demo_current: demoCur,
  };
}

function invalidSampleByDef() {
  return {
    uuid_lower: UUID_B.toUpperCase(),
    nullable_uuid_lower: 'not-a-uuid',
    utc_timestamp: '2026-01-15T10:00:00+07:00',
    git_oid: 'g'.repeat(40),
    nullable_git_oid: 'short',
    sha256_hex: 'A'.repeat(64),
    sha256_prefixed: SHA_A,
    reason_code: 'lowercase_reason',
    result_pass: { verdict: 'VERIFIED', reason: 'LOCAL_ONLY', exit_code: 1 },
    result_rejected: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 2 },
    result_blocked: { verdict: 'BLOCKED', reason: 'CLEANUP_FAILED', exit_code: 1 },
    source_pass: { ...makeManifestPass().source, clean_after: false },
    source_nonpass: { ...makeManifestRejected().source, clean_before: false },
    producer: { ...makeManifestPass().producer, kind: 'unknown' },
    manifest_controls: { ...makeManifestPass().controls, baseline_status: 'approved' },
    step_record: { ...makeStep('version-npm'), duration_ms: -1 },
    steps_pass: STEP_IDS.slice(0, 23).map(makeStep),
    steps_nonpass: [...STEP_IDS, 'extra-25'].map(makeStep),
    artifact_record: { path: '', size_bytes: 0, sha256: SHA_A },
    artifacts_list: [],
    manifest_pass: { ...makeManifestPass(), schema_version: 2 },
    manifest_rejected: makeManifestRejected({ result: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 2 } }),
    manifest_blocked: makeManifestBlocked({ result: { verdict: 'BLOCKED', reason: 'INCOMPLETE_RUN', exit_code: 1 } }),
    input_file_entry: { path: 'a', mode: '120000', blob_id: OID_40, sha256: SHA_A },
    inputs: { files: 'not-array', input_digest: SHA_A },
    tool_entry: { path: 'relative/bin', sha256: SHA_A },
    versioned_tool_entry: { path: '/opt/synth/bin/node', sha256: SHA_A },
    zero_tool_entry: { path: '/opt/synth/bin/zero', sha256: SHA_A, version: '0.20.0' },
    tools_map: { ...makeEnvironment().tools, extra: { path: '/usr/bin/x', sha256: SHA_A } },
    environment: { ...makeEnvironment(), hook_trust: 'trusted' },
    demo_bootstrap_hashes: { ...makeChecksDetails().demo_bootstrap_hashes, 'package.json': 'bad' },
    checks_details: {
      audit_available: true,
      revision: SHA_PREFIX_A,
      receipt_digest: SHA_PREFIX_B,
      receipt_stdout_sha256: SHA_A,
      demo_commit_oid: OID_40_B,
    },
    checks_rejected: { result: { verdict: 'USAGE', reason: 'INVALID_ARGUMENT', exit_code: 64 } },
    checks_blocked: { result: { verdict: 'VERIFIED', reason: 'LOCAL_ONLY', exit_code: 0 } },
    public_case: { name: 'odd-hex', stdin_hex: 'abc', stdout: '0\n', exit: 0 },
    demo_public: { cases: [] },
    demo_current: { schema: 'zerolang-current-v2', digest: SHA_PREFIX_A },
  };
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object') {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  }
  return obj;
}

// 1. Exact keyword set alignment and Draft 2020-12 header
test('evidence schema uses exact SUPPORTED_KEYWORDS set (no dead or unsupported keywords)', () => {
  assert.equal(rawSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  const used = collectSchemaKeywords(rawSchema);
  assert.deepEqual([...used].sort(), [...SUPPORTED_KEYWORDS].sort());
  for (const forbidden of ['oneOf', 'anyOf', 'allOf', 'if', 'then', 'else', 'format']) {
    assert.equal(used.has(forbidden), false, `schema must not use ${forbidden}`);
  }
});

// C1: structural keyword collector ignores field names under properties and def names under $defs
test('C1 collectSchemaKeywords walks structurally and ignores property/$defs names like type or pattern', () => {
  const custom = {
    $defs: {
      type: {
        additionalProperties: false,
        required: ['type', 'pattern', 'oneOf'],
        properties: {
          type: { const: 'kind-a' },
          pattern: { const: 'pat-b' },
          oneOf: { const: 'val-c' },
        },
      },
      pattern: {
        $ref: '#/$defs/type',
      },
    },
  };
  const used = collectSchemaKeywords(custom);
  assert.deepEqual([...used].sort(), ['$defs', '$ref', 'additionalProperties', 'const', 'properties', 'required']);
  assert.equal(used.has('type'), false);
  assert.equal(used.has('pattern'), false);
  assert.equal(used.has('oneOf'), false);

  const v = compileSchema(custom);
  assert.equal(v.validate('type', { type: 'kind-a', pattern: 'pat-b', oneOf: 'val-c' }).ok, true);
  assert.equal(v.validate('pattern', { type: 'kind-a', pattern: 'pat-b', oneOf: 'val-c' }).ok, true);
  assert.equal(v.validate('type', { type: 'wrong', pattern: 'pat-b', oneOf: 'val-c' }).ok, false);
});

// 2. Every $defs has valid and invalid samples
test('every $defs in evidence.schema.json accepts valid sample and rejects invalid sample', () => {
  const validMap = validSampleByDef();
  const invalidMap = invalidSampleByDef();
  const defs = Object.keys(rawSchema.$defs);
  assert.deepEqual(Object.keys(validMap).sort(), defs.slice().sort());
  assert.deepEqual(Object.keys(invalidMap).sort(), defs.slice().sort());

  for (const defName of defs) {
    const okRes = evidenceValidator.validate(defName, validMap[defName]);
    assert.equal(okRes.ok, true, `${defName} should accept valid sample: ${JSON.stringify(okRes.errors)}`);
    const badRes = evidenceValidator.validate(defName, invalidMap[defName]);
    assert.equal(badRes.ok, false, `${defName} should reject invalid sample`);
    assert.ok(badRes.errors.length > 0);
  }
});

// 3. Stop points A-D and C2 real failed-run shapes
test('stop points A, B, C, D1-D4 and C2 failed-run shapes pass schema', () => {
  // Stop point A: snapshot failed -> checks.json only, 0 steps
  const stopA = makeManifestRejected({
    source: { clean_after: true, head_after: OID_40, demo_commit_oid: null },
    steps: [],
    artifacts: [{ path: 'checks.json', size_bytes: 72, sha256: SHA_C }],
    result: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 },
  });
  assert.equal(evidenceValidator.validate('manifest_rejected', stopA).ok, true);
  assert.equal(evidenceValidator.validate('checks_rejected', { result: stopA.result }).ok, true);

  // Stop point B: environment failed -> inputs.json + checks.json, 0 steps
  const stopB = makeManifestBlocked({
    source: { clean_after: true, head_after: OID_40, demo_commit_oid: null },
    steps: [],
    artifacts: [
      { path: 'inputs.json', size_bytes: 128, sha256: SHA_A },
      { path: 'checks.json', size_bytes: 76, sha256: SHA_C },
    ],
    result: { verdict: 'BLOCKED', reason: 'CATALOG_UNAVAILABLE', exit_code: 2 },
  });
  assert.equal(evidenceValidator.validate('manifest_blocked', stopB).ok, true);
  assert.equal(evidenceValidator.validate('checks_blocked', { result: stopB.result }).ok, true);

  // Stop point C: failed mid-plan after 4 steps
  const stopC = makeManifestRejected({
    source: { clean_after: true, head_after: OID_40, demo_commit_oid: null },
    steps: STEP_IDS.slice(0, 4).map(makeStep),
    artifacts: makeArtifacts(3),
    result: { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 },
  });
  assert.equal(evidenceValidator.validate('manifest_rejected', stopC).ok, true);
  assert.equal(evidenceValidator.validate('checks_rejected', { result: stopC.result }).ok, true);

  // Stop point D1: post-plan source changed -> REJECTED, clean_after=false, head_after=null, full checks
  const stopD1 = makeManifestRejected({
    source: { clean_after: false, head_after: null, demo_commit_oid: OID_40_B },
    steps: STEP_IDS.map(makeStep),
    artifacts: makeArtifacts(3),
    result: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 },
  });
  assert.equal(evidenceValidator.validate('manifest_rejected', stopD1).ok, true);
  assert.equal(evidenceValidator.validate('checks_details', makeChecksDetails()).ok, true);

  // Stop point D2: post-plan snapshot drift -> REJECTED, clean_after=true, head_after=sha, full checks
  const stopD2 = makeManifestRejected({
    source: { clean_after: true, head_after: OID_40, demo_commit_oid: OID_40_B },
    steps: STEP_IDS.map(makeStep),
    artifacts: makeArtifacts(3),
    result: { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 1 },
  });
  assert.equal(evidenceValidator.validate('manifest_rejected', stopD2).ok, true);

  // Stop point D3: post-plan cleanup failed -> BLOCKED/CLEANUP_FAILED, clean_after=true, full checks
  const stopD3 = makeManifestBlocked({
    source: { clean_after: true, head_after: OID_40, demo_commit_oid: OID_40_B },
    steps: STEP_IDS.map(makeStep),
    artifacts: makeArtifacts(3),
    result: { verdict: 'BLOCKED', reason: 'CLEANUP_FAILED', exit_code: 2 },
  });
  assert.equal(evidenceValidator.validate('manifest_blocked', stopD3).ok, true);

  // C2 Case 1: timeout after completing all 24 steps -> BLOCKED, checks={result}, clean_after=false, head_after=null, demo_commit_oid!=null
  const c2Timeout = makeManifestBlocked({
    source: { clean_after: false, head_after: null, demo_commit_oid: OID_40_B },
    steps: STEP_IDS.map(makeStep),
    artifacts: makeArtifacts(3),
    result: { verdict: 'BLOCKED', reason: 'INCOMPLETE_RUN', exit_code: 2 },
  });
  assert.equal(evidenceValidator.validate('manifest_blocked', c2Timeout).ok, true);
  assert.equal(evidenceValidator.validate('checks_blocked', { result: c2Timeout.result }).ok, true);

  // C2 Case 2: source changed + cleanup failed -> BLOCKED/CLEANUP_FAILED, clean_after=false, head_after=null, full checks
  const c2SourceAndCleanup = makeManifestBlocked({
    source: { clean_after: false, head_after: null, demo_commit_oid: OID_40_B },
    steps: STEP_IDS.map(makeStep),
    artifacts: makeArtifacts(3),
    result: { verdict: 'BLOCKED', reason: 'CLEANUP_FAILED', exit_code: 2 },
  });
  assert.equal(evidenceValidator.validate('manifest_blocked', c2SourceAndCleanup).ok, true);
  assert.equal(evidenceValidator.validate('checks_details', makeChecksDetails()).ok, true);
});

// 4. Every contract object enforces additionalProperties:false and every required field individually
test('every object $defs rejects extra fields and rejects missing each required field one by one', () => {
  const validMap = validSampleByDef();
  for (const [defName, defSchema] of Object.entries(rawSchema.$defs)) {
    if (defSchema.type !== 'object') continue;
    assert.equal(defSchema.additionalProperties, false, `${defName} must set additionalProperties: false`);

    // Extra property rejected
    const withExtra = structuredClone(validMap[defName]);
    withExtra.unexpected_field = 'bad';
    const extraRes = evidenceValidator.validate(defName, withExtra);
    assert.equal(extraRes.ok, false, `${defName} must reject unexpected_field`);
    assert.ok(extraRes.errors.some(e => e.keyword === 'additionalProperties'));

    // Own-property __proto__ rejected via JSON.parse
    const protoRaw = JSON.stringify(validMap[defName]);
    const withProto = JSON.parse(protoRaw.slice(0, -1) + ',"__proto__":"polluted"}');
    const protoRes = evidenceValidator.validate(defName, withProto);
    assert.equal(protoRes.ok, false, `${defName} must reject own __proto__ property`);
    assert.ok(protoRes.errors.some(e => e.keyword === 'additionalProperties'));

    // Missing each required field one by one
    assert.ok(Array.isArray(defSchema.required) && defSchema.required.length > 0, `${defName} must list required fields`);
    for (const reqKey of defSchema.required) {
      const missing = structuredClone(validMap[defName]);
      delete missing[reqKey];
      const missRes = evidenceValidator.validate(defName, missing);
      assert.equal(missRes.ok, false, `${defName} must reject missing required field ${reqKey}`);
      assert.ok(missRes.errors.some(e => e.keyword === 'required'), `${defName} missing ${reqKey} should report required`);
    }
  }
});

// 5. Passing run specific rejections (§4.3)
test('manifest_pass rejects fewer/more than 24 steps, clean_after=false, head_after=null, demo_commit_oid=null', () => {
  const fewer = makeManifestPass();
  fewer.steps = STEP_IDS.slice(0, 23).map(makeStep);
  assert.equal(evidenceValidator.validate('manifest_pass', fewer).ok, false);

  const emptySteps = makeManifestPass();
  emptySteps.steps = [];
  assert.equal(evidenceValidator.validate('manifest_pass', emptySteps).ok, false);

  const extra = makeManifestPass();
  extra.steps = [...STEP_IDS, 'extra-step'].map(makeStep);
  assert.equal(evidenceValidator.validate('manifest_pass', extra).ok, false);

  const dirtyAfter = makeManifestPass();
  dirtyAfter.source.clean_after = false;
  assert.equal(evidenceValidator.validate('manifest_pass', dirtyAfter).ok, false);

  const nullHead = makeManifestPass();
  nullHead.source.head_after = null;
  assert.equal(evidenceValidator.validate('manifest_pass', nullHead).ok, false);

  const nullDemo = makeManifestPass();
  nullDemo.source.demo_commit_oid = null;
  assert.equal(evidenceValidator.validate('manifest_pass', nullDemo).ok, false);
});

// 6. Non-passing run rejections (§4.4 & C1 verdict/exit pairing)
test('C1 non-passing manifest and checks reject USAGE/64, exit 0, REJECTED/2, and BLOCKED/1', () => {
  const forbiddenResults = [
    { verdict: 'USAGE', reason: 'INVALID_ARGUMENT', exit_code: 64 },
    { verdict: 'VERIFIED', reason: 'LOCAL_ONLY', exit_code: 0 },
    { verdict: 'REJECTED', reason: 'INPUT_CHANGED', exit_code: 2 },
    { verdict: 'BLOCKED', reason: 'CLEANUP_FAILED', exit_code: 1 },
  ];
  for (const badResult of forbiddenResults) {
    assert.equal(evidenceValidator.validate('manifest_rejected', makeManifestRejected({ result: badResult })).ok, false);
    assert.equal(evidenceValidator.validate('manifest_blocked', makeManifestBlocked({ result: badResult })).ok, false);
    assert.equal(evidenceValidator.validate('checks_rejected', { result: badResult }).ok, false);
    assert.equal(evidenceValidator.validate('checks_blocked', { result: badResult }).ok, false);
  }
  // Cross-verdict rejection: BLOCKED/2 fails *_rejected, REJECTED/1 fails *_blocked
  const validBlocked = { verdict: 'BLOCKED', reason: 'INCOMPLETE_RUN', exit_code: 2 };
  const validRejected = { verdict: 'REJECTED', reason: 'TEST_FAILED', exit_code: 1 };
  assert.equal(evidenceValidator.validate('manifest_rejected', makeManifestRejected({ result: validBlocked })).ok, false);
  assert.equal(evidenceValidator.validate('checks_rejected', { result: validBlocked }).ok, false);
  assert.equal(evidenceValidator.validate('manifest_blocked', makeManifestBlocked({ result: validRejected })).ok, false);
  assert.equal(evidenceValidator.validate('checks_blocked', { result: validRejected }).ok, false);
});

// 7. Intentional pass-through for Phase 3 INVALID_PATH & UNTRUSTED_PRODUCER, and M2.1 checks rejection
test('artifact paths with traversal and producer.kind=ci pass schema for Phase 3 precedence', () => {
  const m = makeManifestPass();
  m.producer.kind = 'ci';
  m.artifacts[0].path = '../outside-secret';
  m.steps[0].stdout_ref = '/etc/passwd';
  m.steps[0].stderr_ref = 'steps\\win\\err.log';
  assert.equal(evidenceValidator.validate('manifest_pass', m).ok, true);
});

test('M2.1 checks.json without demo_project_path and demo_bootstrap_hashes fails checks_details', () => {
  const m21Checks = {
    audit_available: true,
    revision: SHA_PREFIX_A,
    receipt_digest: SHA_PREFIX_B,
    receipt_stdout_sha256: SHA_A,
    demo_commit_oid: OID_40_B,
  };
  const res = evidenceValidator.validate('checks_details', m21Checks);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.path === '/demo_project_path' && e.keyword === 'required'));
  assert.ok(res.errors.some(e => e.path === '/demo_bootstrap_hashes' && e.keyword === 'required'));
});

test('SHA-256 64-hex Git OIDs and nullable_uuid_lower non-null UUID pass schema', () => {
  const m = makeManifestPass();
  m.source.commit_oid = OID_64;
  m.source.tree_oid = OID_64;
  m.source.head_before = OID_64;
  m.source.head_after = OID_64;
  m.source.demo_commit_oid = OID_64;
  m.previous_run_id = UUID_B;
  assert.equal(evidenceValidator.validate('manifest_pass', m).ok, true);
});

// 8. Every validation keyword pass/fail + trailing newline (C1) + code-point length (§3)
test('every validation keyword has explicit pass and fail cases', () => {
  const mini = compileSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://example.invalid/mini.schema.json',
    title: 'Mini',
    description: 'Covers every validation keyword',
    $defs: {
      leaf: { type: 'string', minLength: 2, maxLength: 3, pattern: '^[a-z😀]+$' },
      item: { type: 'integer', minimum: 1, maximum: 10 },
      box: {
        type: 'object',
        additionalProperties: false,
        required: ['tag', 'mode', 'list', 'ref_val'],
        properties: {
          tag: { const: 'fixed' },
          mode: { enum: ['a', 'b'] },
          list: { type: 'array', items: { $ref: '#/$defs/item' }, minItems: 1, maxItems: 2 },
          ref_val: { $ref: '#/$defs/leaf' },
          opt_num: { type: ['number', 'null'], minimum: 0, maximum: 5 },
        },
      },
    },
  });

  const ok = { tag: 'fixed', mode: 'a', list: [1, 10], ref_val: 'ab', opt_num: null };
  assert.equal(mini.validate('box', ok).ok, true);
  assert.equal(mini.validate('box', { ...ok, opt_num: 2.5 }).ok, true);

  // type
  assert.equal(mini.validate('box', 'not-object').errors[0].keyword, 'type');
  assert.equal(mini.validate('item', 1.5).errors[0].keyword, 'type');
  assert.equal(mini.validate('item', true).errors[0].keyword, 'type');
  assert.equal(mini.validate('item', NaN).errors[0].keyword, 'type');
  // const
  assert.equal(mini.validate('box', { ...ok, tag: 'other' }).errors[0].keyword, 'const');
  // enum
  assert.equal(mini.validate('box', { ...ok, mode: 'c' }).errors[0].keyword, 'enum');
  // required
  const noTag = { ...ok }; delete noTag.tag;
  assert.equal(mini.validate('box', noTag).errors[0].keyword, 'required');
  // additionalProperties
  assert.equal(mini.validate('box', { ...ok, extra: 1 }).errors[0].keyword, 'additionalProperties');
  // items
  assert.equal(mini.validate('box', { ...ok, list: ['x'] }).errors[0].keyword, 'type');
  // minItems / maxItems
  assert.equal(mini.validate('box', { ...ok, list: [] }).errors[0].keyword, 'minItems');
  assert.equal(mini.validate('box', { ...ok, list: [1, 2, 3] }).errors[0].keyword, 'maxItems');
  // minimum / maximum
  assert.equal(mini.validate('item', 0).errors[0].keyword, 'minimum');
  assert.equal(mini.validate('item', 11).errors[0].keyword, 'maximum');
  // minLength / maxLength (including Unicode code points, not UTF-16 .length)
  assert.equal('😀'.length, 2, 'UTF-16 length of emoji is 2');
  assert.equal(mini.validate('leaf', '😀').ok, false, '1 code point must fail minLength: 2');
  assert.equal(mini.validate('leaf', '😀').errors[0].keyword, 'minLength');
  assert.equal(mini.validate('leaf', 'a😀b').ok, true, '3 code points (UTF-16 len 4) must pass maxLength: 3');
  assert.equal(mini.validate('leaf', 'a😀bc').ok, false, '4 code points must fail maxLength: 3');
  assert.equal(mini.validate('leaf', 'a😀bc').errors[0].keyword, 'maxLength');
  // pattern (including C1 trailing newline rejection)
  assert.equal(mini.validate('leaf', 'AB').errors[0].keyword, 'pattern');
  assert.equal(mini.validate('leaf', 'ab\n').ok, false, 'trailing newline must fail pattern');
  assert.equal(mini.validate('leaf', 'ab\n').errors[0].keyword, 'pattern');
  assert.equal(evidenceValidator.validate('git_oid', OID_40 + '\n').ok, false);
  assert.equal(evidenceValidator.validate('reason_code', 'INPUT_CHANGED\n').ok, false);
  assert.equal(evidenceValidator.validate('utc_timestamp', '2026-01-15T10:00:00Z\n').ok, false);
});

// 9. Validator security & fail-closed requirements (§3)
test('validator requires explicit known $defs name and rejects root/missing/prototype names', () => {
  for (const bad of [undefined, null, '', 'nonexistent', 'constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.throws(() => evidenceValidator.validate(bad, {}), /Unknown or missing \$defs name/);
  }
  assert.throws(() => compileSchema({ type: 'object' }), /\$defs/);
});

test('validator rejects unsupported $ref forms, unknown keywords even in unused $defs, nested $defs, and cycles', () => {
  // Invalid $ref forms
  for (const badRef of ['https://example.invalid/a.json', './other.json', '#/properties/x', '#/$defs/missing', '#/$defs/a/b', '#/$defs/constructor', '#/$defs/']) {
    assert.throws(
      () => compileSchema({ $defs: { a: { $ref: badRef } } }),
      /Only local #\/\$defs\/<name>|Unresolved \$ref/
    );
  }
  // Unknown keyword in UNUSED $defs fails closed even when validating a different def
  for (const kw of ['oneOf', 'anyOf', 'allOf', 'if', 'format', 'customKeyword']) {
    assert.throws(
      () => validateWithSchema({
        $defs: {
          used: { type: 'string' },
          unused: { type: 'string', [kw]: kw === 'format' ? 'uuid' : [] },
        },
      }, 'used', 'ok'),
      /Unsupported schema keyword/
    );
  }
  // Unknown keyword at root fails closed
  assert.throws(() => compileSchema({ $defs: { a: { type: 'string' } }, format: 'uri' }), /Unsupported schema keyword/);
  // Nested $defs fails closed
  assert.throws(
    () => compileSchema({ $defs: { a: { type: 'object', $defs: { b: { format: 'uri' } } } } }),
    /Nested \$defs/
  );
  // Cyclic $ref fails closed
  assert.throws(
    () => compileSchema({ $defs: { a: { $ref: '#/$defs/b' }, b: { $ref: '#/$defs/a' } } }),
    /Cyclic \$ref/
  );
});

test('validator uses own properties only, never mutates frozen input, and never leaks evidence values in errors', () => {
  const protoSchema = compileSchema({
    $defs: {
      strict: {
        type: 'object',
        additionalProperties: false,
        required: ['constructor', 'toString'],
        properties: {
          constructor: { type: 'string' },
          toString: { type: 'string' },
        },
      },
    },
  });
  // Inherited prototype properties must NOT satisfy required
  const missingInherited = protoSchema.validate('strict', {});
  assert.equal(missingInherited.ok, false);
  assert.equal(missingInherited.errors.length, 2);

  // Null-prototype object with own properties passes
  const nullProto = Object.create(null);
  nullProto.constructor = 'own-c';
  nullProto.toString = 'own-t';
  assert.equal(protoSchema.validate('strict', nullProto).ok, true);

  // Deeply frozen schema and input are never mutated
  const frozenSchema = deepFreeze(structuredClone(rawSchema));
  const frozenInput = deepFreeze(makeManifestPass());
  assert.equal(validateWithSchema(frozenSchema, 'manifest_pass', frozenInput).ok, true);

  // Sentinel values and secret unknown keys must never appear in error output
  const secretValue = 'SECRET_EVIDENCE_VALUE_987654321';
  const secretKey = 'SECRET_UNKNOWN_KEY_123456789';
  const badManifest = makeManifestPass();
  badManifest.run_id = secretValue;
  badManifest.controls.baseline_status = secretValue;
  badManifest[secretKey] = secretValue;
  const res = evidenceValidator.validate('manifest_pass', badManifest);
  assert.equal(res.ok, false);
  const serialized = JSON.stringify(res.errors);
  assert.equal(serialized.includes(secretValue), false, 'error output must not contain evidence values');
  assert.equal(serialized.includes(secretKey), false, 'error output must not contain unknown evidence keys');
  assert.ok(res.errors.some(e => e.path === '/run_id' && e.keyword === 'pattern'));
  assert.ok(res.errors.some(e => e.path === '/controls/baseline_status' && e.keyword === 'const'));
  assert.ok(res.errors.some(e => e.path === '' && e.keyword === 'additionalProperties'));
});

// 10. Controls pinning tests for schemas/** (§3 Controls)
function copyDirSync(src, dst) {
  mkdirSync(dst, { recursive: true, mode: 0o700 });
  for (const entry of inventory(src)) {
    const target = join(dst, entry.path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(join(src, entry.path), target);
    chmodSync(target, entry.mode === '100755' ? 0o755 : 0o644);
  }
}

async function setupIsolatedControlFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'm22-ctrl-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const runnerCopy = join(base, 'runner');
  const fakeHome = join(base, 'home');
  const targetRepo = join(base, 'repo');
  const evidenceRoot = join(base, 'evidence');
  mkdirSync(runnerCopy, { mode: 0o700 });
  mkdirSync(fakeHome, { mode: 0o700 });
  mkdirSync(targetRepo, { mode: 0o700 });
  mkdirSync(evidenceRoot, { mode: 0o700 });

  copyDirSync(join(repoRoot, 'scripts/lib'), join(runnerCopy, 'scripts/lib'));
  copyDirSync(join(repoRoot, 'schemas'), join(runnerCopy, 'schemas'));
  const runnerSrc = join(repoRoot, 'scripts/verify-runner.mjs');
  const runnerDst = join(runnerCopy, 'scripts/verify-runner.mjs');
  copyFileSync(runnerSrc, runnerDst);
  chmodSync(runnerDst, (lstatSync(runnerSrc).mode & 0o111) ? 0o755 : 0o644);
  const verifierSrc = join(repoRoot, 'scripts/verify-evidence.mjs');
  const verifierDst = join(runnerCopy, 'scripts/verify-evidence.mjs');
  copyFileSync(verifierSrc, verifierDst);
  chmodSync(verifierDst, (lstatSync(verifierSrc).mode & 0o111) ? 0o755 : 0o644);
  const acceptanceSrc = join(repoRoot, 'scripts/acceptance-gate.mjs');
  const acceptanceDst = join(runnerCopy, 'scripts/acceptance-gate.mjs');
  copyFileSync(acceptanceSrc, acceptanceDst);
  chmodSync(acceptanceDst, (lstatSync(acceptanceSrc).mode & 0o111) ? 0o755 : 0o644);

  const runnerFiles = inventory(join(runnerCopy, 'scripts/lib'))
    .map(e => ({ ...e, path: 'scripts/lib/' + e.path }))
    .concat(
      inventory(join(runnerCopy, 'schemas')).map(e => ({ ...e, path: 'schemas/' + e.path })),
      {
        path: 'scripts/verify-runner.mjs',
        mode: (lstatSync(runnerDst).mode & 0o111) ? '100755' : '100644',
        sha256: digest(readFileSync(runnerDst)),
      },
      {
        path: 'scripts/verify-evidence.mjs',
        mode: (lstatSync(verifierDst).mode & 0o111) ? '100755' : '100644',
        sha256: digest(readFileSync(verifierDst)),
      },
      {
        path: 'scripts/acceptance-gate.mjs',
        mode: (lstatSync(acceptanceDst).mode & 0o111) ? '100755' : '100644',
        sha256: digest(readFileSync(acceptanceDst)),
      }
    );

  const policy = {
    verified_ranges: 1,
    cases: [{ name: 'empty', stdin_hex: '', stdout: '0\n', exit: 0 }],
    require_audit: false,
  };
  const tools = {
    node: { path: '/opt/synth/bin/node', sha256: SHA_A, version: 'v24.24.0' },
  };
  const reference = {
    schema_version: 1,
    trust: 'local-reviewed',
    baseline: 'candidate',
    repo_id: 'synthetic-repo',
    profile: 'published',
    policy_id: 'synthetic-policy',
    policy,
    policy_digest: digest(JSON.stringify(policy)),
    tools,
    toolchain_digest: digest(JSON.stringify(tools)),
    files: [{ path: 'package.json', mode: '100644', sha256: SHA_A }],
    runner_files: runnerFiles,
  };

  const configRoot = join(fakeHome, '.config/zero-blueprint');
  const controlDir = join(configRoot, 'controls/phase1-test');
  mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  const writeRef = ref => writeFileSync(join(controlDir, 'reference.json'), JSON.stringify(ref), { mode: 0o600 });
  writeFileSync(
    join(configRoot, 'registry.json'),
    JSON.stringify({
      evidence_root: realpathSync(evidenceRoot),
      repositories: [{
        repo_id: 'synthetic-repo',
        root: realpathSync(targetRepo),
        profile: 'published',
        controls: ['phase1-test'],
      }],
    }),
    { mode: 0o600 }
  );
  writeRef(reference);

  const prevHome = process.env.HOME;
  process.env.HOME = realpathSync(fakeHome);
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  });

  const mod = await import(pathToFileURL(join(runnerCopy, 'scripts/lib/runner-controls.mjs')).href);
  const request = { repo: realpathSync(targetRepo), profile: 'published', control: 'phase1-test' };
  return { base, runnerCopy, reference, writeRef, loadControl: mod.loadControl, request };
}

test('loadControl passes with pinned schemas/** and scripts/verify-evidence.mjs', async t => {
  const ctx = await setupIsolatedControlFixture(t);
  assert.equal(ctx.reference.runner_files.some(e => e.path === 'scripts/verify-evidence.mjs'), true);
  const loaded = ctx.loadControl(ctx.request);
  assert.equal(loaded.repo_id, 'synthetic-repo');
});

for (const fault of [
  'missing-schemas-dir',
  'symlink-schemas-dir',
  'file-as-schemas-dir',
  'symlink-inside-schemas',
  'missing-schema-file-listed',
  'missing-schema-file-unlisted',
  'extra-file-in-schemas',
  'hash-mismatch-in-schemas',
  'mode-mismatch-in-schemas',
]) {
  test(`loadControl returns CONTROL_DRIFT exit 2 on schemas fault: ${fault}`, async t => {
    const ctx = await setupIsolatedControlFixture(t);
    const schemasDir = join(ctx.runnerCopy, 'schemas');
    const evSchema = join(schemasDir, 'evidence.schema.json');

    if (fault === 'missing-schemas-dir') {
      rmSync(schemasDir, { recursive: true, force: true });
    } else if (fault === 'symlink-schemas-dir') {
      const moved = join(ctx.base, 'schemas-target');
      copyDirSync(schemasDir, moved);
      rmSync(schemasDir, { recursive: true, force: true });
      symlinkSync(moved, schemasDir);
    } else if (fault === 'file-as-schemas-dir') {
      rmSync(schemasDir, { recursive: true, force: true });
      writeFileSync(schemasDir, 'not a dir', { mode: 0o600 });
    } else if (fault === 'symlink-inside-schemas') {
      const outsideFile = join(ctx.base, 'outside.json');
      writeFileSync(outsideFile, '{}', { mode: 0o600 });
      symlinkSync(outsideFile, join(schemasDir, 'link.json'));
    } else if (fault === 'missing-schema-file-listed') {
      rmSync(evSchema);
    } else if (fault === 'missing-schema-file-unlisted') {
      rmSync(evSchema);
      const updated = structuredClone(ctx.reference);
      updated.runner_files = updated.runner_files.filter(e => e.path !== 'schemas/evidence.schema.json');
      ctx.writeRef(updated);
    } else if (fault === 'extra-file-in-schemas') {
      writeFileSync(join(schemasDir, 'extra.json'), '{}\n', { mode: 0o644 });
    } else if (fault === 'hash-mismatch-in-schemas') {
      writeFileSync(evSchema, '{"tampered":true}\n', { mode: 0o644 });
    } else if (fault === 'mode-mismatch-in-schemas') {
      chmodSync(evSchema, 0o755);
    }

    assert.throws(
      () => ctx.loadControl(ctx.request),
      e => e.reason === 'CONTROL_DRIFT' && e.exit === 2
    );
  });
}

test('compareControls pins schemas/** and requires schemas/evidence.schema.json for blueprint', () => {
  const blueprintBase = [
    'scripts/zero-gate.mjs',
    '.modulator/pack.json',
    'package.json',
    'templates/project/package.json',
    'scripts/init-zerolang-modulator.sh',
    'schemas/evidence.schema.json',
    'regression/public-results.test.mjs',
    'regression/fixtures/double-length/leaf.hex',
    'regression/fixtures/double-length/stale.hex',
    'regression/fixtures/double-length/spec-intent.md',
    'regression/fixtures/double-length/tests.json',
  ].map(path => ({ path, mode: '100644', sha256: digest(path) }));

  // Valid baseline passes
  compareControls({ files: blueprintBase }, structuredClone(blueprintBase), 'blueprint');

  // Missing schemas/evidence.schema.json in blueprint fails even if omitted from both entries and ref.files
  const withoutSchema = blueprintBase.filter(e => e.path !== 'schemas/evidence.schema.json');
  assert.throws(
    () => compareControls({ files: withoutSchema }, structuredClone(withoutSchema), 'blueprint'),
    e => e.reason === 'CONTROL_DRIFT' && e.exit === 2
  );

  // Unlisted file in schemas/ fails for both blueprint and published
  const extraSchemaEntry = { path: 'schemas/extra.schema.json', mode: '100644', sha256: digest('extra') };
  assert.throws(
    () => compareControls({ files: blueprintBase }, [...structuredClone(blueprintBase), extraSchemaEntry], 'blueprint'),
    e => e.reason === 'CONTROL_DRIFT' && e.exit === 2
  );
  const pubBase = ['scripts/zero-gate.mjs', '.modulator/pack.json', 'package.json']
    .map(path => ({ path, mode: '100644', sha256: digest(path) }));
  compareControls({ files: pubBase }, structuredClone(pubBase), 'published');
  assert.throws(
    () => compareControls({ files: pubBase }, [...structuredClone(pubBase), extraSchemaEntry], 'published'),
    e => e.reason === 'CONTROL_DRIFT' && e.exit === 2
  );

  // Hash drift in schemas/evidence.schema.json fails
  const drifted = structuredClone(blueprintBase);
  drifted.find(e => e.path === 'schemas/evidence.schema.json').sha256 = digest('mutated');
  assert.throws(
    () => compareControls({ files: blueprintBase }, drifted, 'blueprint'),
    e => e.reason === 'CONTROL_DRIFT' && e.exit === 2
  );
});

// 11. Independent contract coverage (does not derive required keys from rawSchema)
test('independent contract: every $defs enforces own required fields, additionalProperties, types, enums, consts, and patterns', () => {
  const freeStrings = new Set([
    'repo_id', 'policy_id', 'stdout_ref', 'stderr_ref', 'version',
    'target', 'platform', 'arch', 'catalog', 'stdout', 'name',
  ]);
  const samples = validSampleByDef();
  // Populate non-empty array and non-null optional/nullable fields so nested constraints are exercised.
  samples.steps_nonpass = [makeStep('version-npm')];
  samples.nullable_uuid_lower = UUID_B;
  samples.nullable_git_oid = OID_40_B;
  samples.step_record = { ...makeStep('placeholder'), exit_code: 1, signal: 'SIGKILL', reason: 'EXPECTED_FAILURE' };
  samples.source_nonpass = { ...samples.source_nonpass, head_after: OID_40, demo_commit_oid: OID_40_B };
  samples.manifest_rejected = makeManifestRejected({
    source: { head_after: OID_40, demo_commit_oid: OID_40_B },
    steps: [makeStep('version-npm')],
  });
  samples.manifest_rejected.previous_run_id = UUID_B;
  samples.manifest_blocked = makeManifestBlocked({
    source: { head_after: OID_40, demo_commit_oid: OID_40_B },
    steps: [makeStep('version-npm')],
  });
  samples.manifest_blocked.previous_run_id = UUID_B;
  samples.manifest_pass = makeManifestPass();
  samples.manifest_pass.previous_run_id = UUID_B;

  // All 25 contract object definitions listed explicitly (not read from rawSchema).
  const objectDefs = [
    'result_pass', 'result_rejected', 'result_blocked',
    'source_pass', 'source_nonpass', 'producer', 'manifest_controls',
    'step_record', 'artifact_record',
    'manifest_pass', 'manifest_rejected', 'manifest_blocked',
    'input_file_entry', 'inputs',
    'tool_entry', 'versioned_tool_entry', 'zero_tool_entry', 'tools_map', 'environment',
    'demo_bootstrap_hashes', 'checks_details', 'checks_rejected', 'checks_blocked',
    'public_case', 'demo_public', 'demo_current',
  ];

  for (const defName of objectDefs) {
    const sample = samples[defName];
    assert.equal(evidenceValidator.validate(defName, sample).ok, true, `${defName} sample must pass`);

    // Extra field must fail even if schema were mutated to drop additionalProperties: false.
    const withExtra = { ...structuredClone(sample), unexpected_extra_key: 'bad' };
    assert.equal(evidenceValidator.validate(defName, withExtra).ok, false, `${defName} must reject extra key`);

    // Deleting every field present in the contract sample must fail.
    for (const key of Object.keys(sample)) {
      const missing = structuredClone(sample);
      delete missing[key];
      assert.equal(evidenceValidator.validate(defName, missing).ok, false, `${defName} missing ${key}`);
    }
  }

  // Optional tool_entry.version must still validate its type/bounds when supplied.
  assert.equal(evidenceValidator.validate('tool_entry', { ...samples.tool_entry, version: '1.0.0' }).ok, true);
  assert.equal(evidenceValidator.validate('tool_entry', { ...samples.tool_entry, version: 123 }).ok, false);
  assert.equal(evidenceValidator.validate('tool_entry', { ...samples.tool_entry, version: '' }).ok, false);

  // Recursive value-level contract probe: type, integer bounds, const/enum, and pattern.
  const setAt = (root, path, value) => {
    if (!path.length) return value;
    const copy = structuredClone(root);
    let cur = copy;
    for (const seg of path.slice(0, -1)) cur = cur[seg];
    cur[path.at(-1)] = value;
    return copy;
  };

  const probe = (defName, root, path, node, key) => {
    const badValues = [
      typeof node === 'object' && node !== null ? 'wrong-type' : { bad: true },
      typeof node === 'number' ? '1' : -7,
    ];
    if (typeof node === 'number') {
      badValues.push(1e12, -1, 1.5);
    }
    if (typeof node === 'boolean') {
      badValues.push('true', 1);
    }
    if (typeof node === 'string' && !freeStrings.has(key)) {
      const isUnconstrainedPath = key === 'path' && !defName.includes('tool') && !path.includes('tools');
      if (!isUnconstrainedPath) {
        badValues.push('bad value!');
        // Same-length invalid string ensures pattern is exercised independently of minLength/maxLength.
        if (node.length > 0) badValues.push('!'.repeat(node.length));
      } else {
        badValues.push('');
      }
    }
    if (typeof node === 'string' && freeStrings.has(key) && key !== 'stdout' && node.length > 0) {
      badValues.push('');
    }
    for (const bad of badValues) {
      const res = evidenceValidator.validate(defName, setAt(root, path, bad));
      assert.equal(res.ok, false, `${defName} at ${path.join('/')} must reject ${JSON.stringify(bad)}`);
    }
    if (node && typeof node === 'object') {
      for (const k of Object.keys(node)) {
        probe(defName, root, [...path, k], node[k], Array.isArray(node) ? key : k);
      }
    }
  };

  for (const [defName, sample] of Object.entries(samples)) {
    probe(defName, sample, [], sample, defName);
  }
});

test('same-length pattern enforcement covers sha256_prefixed, nullable_git_oid, nullable_uuid_lower, signal, and all pattern defs', () => {
  const cases = [
    ['sha256_prefixed', 'sha256:' + 'a'.repeat(64), 'sha256:' + 'G'.repeat(64)],
    ['sha256_prefixed', 'sha256:' + '0'.repeat(64), 'sha512:' + '0'.repeat(64)],
    ['sha256_hex', 'a'.repeat(64), 'A'.repeat(64)],
    ['uuid_lower', UUID_A, UUID_B.toUpperCase()],
    ['nullable_uuid_lower', null, 'x'.repeat(36)],
    ['nullable_uuid_lower', UUID_B, UUID_B.toUpperCase()],
    ['git_oid', OID_40, 'g'.repeat(40)],
    ['git_oid', OID_64, 'G'.repeat(64)],
    ['nullable_git_oid', null, 'g'.repeat(40)],
    ['nullable_git_oid', OID_40, 'A'.repeat(40)],
    ['utc_timestamp', UTC_START, '2026-01-15 10:00:00.000Z'],
    ['reason_code', 'INPUT_CHANGED', 'input_changed'],
  ];
  for (const [defName, good, bad] of cases) {
    assert.equal(evidenceValidator.validate(defName, good).ok, true, `${defName} should accept ${JSON.stringify(good)}`);
    const res = evidenceValidator.validate(defName, bad);
    assert.equal(res.ok, false, `${defName} should reject ${JSON.stringify(bad)}`);
    assert.ok(res.errors.some(e => e.keyword === 'pattern'), `${defName} ${JSON.stringify(bad)} should fail pattern`);
  }

  // step_record.signal: valid POSIX signal passes; same-length non-SIG string fails pattern
  const goodSigStep = { ...makeStep('version-npm'), exit_code: null, signal: 'SIGKILL', status: 'FAIL' };
  assert.equal(evidenceValidator.validate('step_record', goodSigStep).ok, true);
  for (const badSig of ['sigkill', 'TERMVAL', 'SIG_BAD', 'SIGKILL\n']) {
    const res = evidenceValidator.validate('step_record', { ...goodSigStep, signal: badSig });
    assert.equal(res.ok, false, `signal=${JSON.stringify(badSig)} must fail`);
    assert.ok(res.errors.some(e => e.keyword === 'pattern'), `signal=${JSON.stringify(badSig)} should fail pattern`);
  }
  // step_record.reason non-null invalid same-length pattern
  const badReasonRes = evidenceValidator.validate('step_record', { ...makeStep('version-npm'), reason: 'bad_reason' });
  assert.equal(badReasonRes.ok, false);
  assert.ok(badReasonRes.errors.some(e => e.keyword === 'pattern'));

  // step_record.exit_code bounds when non-null (0..255)
  assert.equal(evidenceValidator.validate('step_record', { ...makeStep('version-npm'), exit_code: 255 }).ok, true);
  assert.equal(evidenceValidator.validate('step_record', { ...makeStep('version-npm'), exit_code: 256 }).ok, false);
  assert.equal(evidenceValidator.validate('step_record', { ...makeStep('version-npm'), exit_code: -1 }).ok, false);

  // tool_entry.path and checks_details.demo_project_path must start with '/'
  assert.equal(evidenceValidator.validate('tool_entry', { path: 'relative/bin', sha256: SHA_A }).ok, false);
  assert.equal(evidenceValidator.validate('checks_details', { ...makeChecksDetails(), demo_project_path: 'relative/project' }).ok, false);
});
