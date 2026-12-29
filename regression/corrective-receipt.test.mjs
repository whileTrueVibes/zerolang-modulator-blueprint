import test from 'node:test';
import assert from 'node:assert/strict';
import { plan } from '../scripts/lib/runner-plan.mjs';
import { fixture, receipt, output } from './helpers/plan-fixture.mjs';
for (const [label,value] of Object.entries({missing:{ok:true},revisionMismatch:{...receipt,revision:'sha256:'+'c'.repeat(64)},malformedDigest:{...receipt,receipt_digest:'bad'},wrongRanges:{...receipt,ranges:2},wrongCases:{...receipt,cases:4},wrongStatus:{...receipt,code:'unverified'}})) {
  test(`CA01 ${label}: plan must reject incomplete receipt identity`,async t=> {
    const f=fixture('blueprint',{receipt:output(value)}); t.after(f.cleanup);
    await assert.rejects(plan(f),e=>e.reason==='RECEIPT_INVALID' && e.exit===1);
  });
}
test('CA01 actual receipt identity is independent of stdout formatting',async t=> {
  const outputs=[];
  for (const spaces of [0,2]) {
    const f=fixture('blueprint',{receipt:{...output(receipt),stdout:JSON.stringify(receipt,null,spaces)+'\n'}}); t.after(f.cleanup);
    outputs.push(await plan(f));
  }
  assert.equal(outputs[0].receipt_digest,receipt.receipt_digest);
  assert.equal(outputs[1].receipt_digest,receipt.receipt_digest);
  assert.notEqual(outputs[0].receipt_stdout_sha256,outputs[1].receipt_stdout_sha256);
});
