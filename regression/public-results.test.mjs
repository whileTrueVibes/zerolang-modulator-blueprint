import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseOutput, publicCaseCount } from '../scripts/zero-gate.mjs';

const success = { ok: true, executed: true, code: 'verified' };
// Contract example. Both M0 captures are from ZeroLang 0.20.0.
const legacy = { ...success, recorded_cases: 3 };
const current = { ...success, cases: 3, passed: 3 };

for (const run of ['one', 'two']) {
  test('M0 ' + run, () => {
    const raw = readFileSync(new URL('./fixtures/' + run + '-test.json', import.meta.url), 'utf8');
    assert.equal(publicCaseCount(0, parseOutput(raw)), 3);
  });
}
test('legacy and consistent dual counts', () => {
  assert.equal(publicCaseCount(0, legacy), 3);
  assert.equal(publicCaseCount(0, { ...current, recorded_cases: 3 }), 3);
});

for (const [name, data] of Object.entries({
  empty: { ...success, cases: 0, passed: 0 },
  partial: { ...current, passed: 2 },
  excess: { ...current, passed: 4 },
  missingExecution: { ok: true, recorded_cases: 1 },
  skipped: { ...current, executed: false },
  invalidExecution: { ...current, executed: 1 },
  failed: { ...current, ok: false },
  invalidSuccess: { ...legacy, ok: 'true' },
  wrongCode: { ...legacy, code: 'failed' },
  unknown: { ...success, total: 3 },
  missingPassed: { ...success, cases: 3 },
  incompleteMixed: { ...legacy, passed: 2 },
  conflicting: { ...current, recorded_cases: 4 },
  malformed: parseOutput('{"ok":true,'),
})) {
  test(name, () => assert.equal(publicCaseCount(0, data), null));
}
for (const n of [0, -1, 1.5, '3', null, true, [3], {}, Number.MAX_SAFE_INTEGER + 1]) {
  test('invalid count ' + JSON.stringify(n), () => {
    assert.equal(publicCaseCount(0, { ...legacy, recorded_cases: n }), null);
    assert.equal(publicCaseCount(0, { ...current, cases: n, passed: n }), null);
    assert.equal(publicCaseCount(0, { ...current, recorded_cases: n }), null);
  });
}
test('failed exit', () => assert.equal(publicCaseCount(1, current), null));

const full = {
  ...success, ranges: 1, range: 'leaf_main',
  range_table: [{range_id: 'leaf_main', file_offset: 4352, capacity: 128, used_length: 7}],
  recorded_cases: 3,
  cases: [
    { name: 'empty', ok: true, detail: 'returned 0' },
    { name: 'ascii', ok: true, detail: 'returned 4' },
    { name: 'thai', ok: true, detail: 'returned 6' },
  ],
};
test('WSL host full output', () => assert.equal(publicCaseCount(0, full), 3));
for (const [name, data] of Object.entries({
  wrongCount: { ...full, recorded_cases: 4 },
  noCount: { ...full, recorded_cases: undefined },
  noCases: { ...full, cases: [], recorded_cases: 0 },
  oneFailed: { ...full, cases: [full.cases[0], {ok:false}, full.cases[2]] },
  invalidFlag: { ...full, cases: [{ok:'true'}], recorded_cases: 1 },
  nullEntry: { ...full, cases: [null], recorded_cases: 1 },
  mixedSchema: { ...full, passed: 3 },
  setupFailure: { ok: false, code: 'case-failed', executed: true,
    failed: [{name: 'empty', detail: 'expected 0, got setup 0'}] },
})) {
  test('reject full ' + name, () => assert.equal(publicCaseCount(0, data), null));
}
