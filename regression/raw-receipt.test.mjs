import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { receiptIdentity, gate } from '../scripts/lib/runner-core.mjs';

const gatePath = fileURLToPath(new URL('../scripts/zero-gate.mjs', import.meta.url));
const revision = 'sha256:' + 'a'.repeat(64);
const receipt = {ok:true, code:'verified', revision, receipt_digest:revision, ranges:1, cases:1};
const valid = JSON.stringify(receipt);
const policy = {verified_ranges:1, cases:[{}]};
const samples = {
  valid,
  duplicate:valid.replace('"ranges":1', '"ranges":0,"ranges":1'),
  escaped:valid.replace('"cases":1', '"cas\\u0065s":0,"cases":1'),
  forbidden:JSON.stringify({...receipt, receipt_contract_version:1}),
  wrongType:JSON.stringify({...receipt, ranges:'1'}),
  wrongDigest:JSON.stringify({...receipt, revision:'invalid'}),
  missing:JSON.stringify({...receipt, cases:undefined}),
  truncated:valid.slice(0,-1),
  trailing:valid+'{}',
  oversized:' '.repeat(65536)+valid,
};
const step = stdout => ({stdout, stderr:'', exit_code:0, signal:null});

for (const [name, raw] of Object.entries(samples)) {
  test('H01-G raw receipt through Gate '+name, t => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-receipt-'));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    writeFileSync(join(dir,'intent.md'),'fixture');
    writeFileSync(join(dir,'fixture.hex'),'00');
    writeFileSync(join(dir,'reply'),raw);
    const cli = join(dir,'fixture-cli');
    writeFileSync(cli, '#!/bin/sh\ncase "$1" in\nreceipt) cat reply;;\nlint) echo \'{"ok":true}\';;\nverify) echo \'{"ok":true,"verified_ranges":1}\';;\ntest) echo \'{"ok":true,"executed":true,"recorded_cases":1}\';;\n*) exit 9;;\nesac\n', {mode:0o700});
    const result = spawnSync(process.execPath, [gatePath, dir], {
      env:{ZERO_BIN:cli, PATH:'/usr/bin:/bin'}, encoding:'utf8', timeout:10000,
    });
    assert.ifError(result.error);
    if (name === 'valid') {
      assert.equal(result.status,0,result.stderr);
      assert.equal(JSON.parse(result.stdout).revision,revision);
    } else {
      assert.equal(result.status,1);
      assert.match(result.stderr,/receipt/i);
      assert.equal(result.stdout,'');
    }
  });
  test('H01-G direct receipt '+name, () => {
    const read = () => receiptIdentity(step(raw),{digest:revision},policy);
    if (name === 'valid') assert.equal(read().revision,revision);
    else assert.throws(read,e=>e.reason==='RECEIPT_INVALID' && e.exit===1);
  });
}
test('H01-G runner rejects unknown Gate report fields', () => {
  const raw = JSON.stringify({gate:'zero-gate/v0.2.0', ok:true, project:'/fixture',
    verified_ranges:1, recorded_cases:1, unsafe_bytes:0, receipt:'verified',
    receipt_contract_version:1, revision, receipt_digest:revision, extra:true});
  assert.throws(()=>gate(step(raw),policy,'/fixture'),e=>e.reason==='GATE_CONTRACT');
});

test('H01-G full receipt from pinned CLI schema includes envelope digest', () => {
  assert.equal(receiptIdentity(step(JSON.stringify({...receipt,envelope_digest:revision})),
    {digest:revision},policy).revision,revision);
});

test('H01-G Gate parser preserves raw duplicate and framing evidence', async () => {
  const {parseOutput}=await import('../scripts/zero-gate.mjs');
  assert.deepEqual(parseOutput(Buffer.from(valid),65536),receipt);
  for (const raw of [samples.duplicate,samples.escaped,samples.truncated,samples.trailing,samples.oversized]) {
    assert.equal(parseOutput(Buffer.from(raw),65536),null);
  }
});

test('H01-G raw receipt rejects invalid UTF-8 and nested duplicate members', async () => {
  const {parseOutput}=await import('../scripts/zero-gate.mjs');
  for (const raw of [Buffer.from([123,34,255,34,58,49,125]),Buffer.from('{"x":[{"a":0,"\\u0061":1}]}')]) {
    assert.equal(parseOutput(raw,65536),null);
  }
});

test('H01-G direct receipt rejects raw invalid UTF-8 bytes as REJECTED/RECEIPT_INVALID exit 1', () => {
  const raw = Buffer.from([123, 34, 255, 34, 58, 49, 125]);
  assert.throws(
    () => receiptIdentity({ stdout: raw.toString('utf8'), stdout_bytes: raw, stderr: '', exit_code: 0, signal: null }, { digest: revision }, policy),
    e => e.reason === 'RECEIPT_INVALID' && e.exit === 1
  );
});

test('H01-G direct receipt rejects malformed receipt_digest and mismatched revision', () => {
  const badDigest = JSON.stringify({ ...receipt, receipt_digest: 'invalid' });
  const mismatchRevision = JSON.stringify({ ...receipt, revision: 'sha256:' + 'f'.repeat(64) });
  for (const raw of [badDigest, mismatchRevision]) {
    assert.throws(
      () => receiptIdentity(step(raw), { digest: revision }, policy),
      e => e.reason === 'RECEIPT_INVALID' && e.exit === 1
    );
  }
});

for (const code of ['key-missing', 'key-unavailable']) {
  test(`H01-G direct receipt separates ${code} as BLOCKED/EVALUATOR_UNAVAILABLE exit 2`, () => {
    const raw = Buffer.from(JSON.stringify({ ok: false, code }));
    assert.throws(
      () => receiptIdentity({ stdout: raw.toString('utf8'), stdout_bytes: raw, stderr: '', exit_code: 1, signal: null }, { digest: revision }, policy),
      e => e.reason === 'EVALUATOR_UNAVAILABLE' && e.exit === 2
    );
  });
}
