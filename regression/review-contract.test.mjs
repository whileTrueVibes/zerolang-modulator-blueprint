import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { gateModes, fail } from '../scripts/lib/runner-core.mjs';
import { checkpoint } from '../scripts/lib/runner-lifecycle.mjs';
import { createRunner } from '../scripts/verify-runner.mjs';
import { validateReadiness, sameProcess } from './helpers/review-process.mjs';

const identity = {revision:'sha256:'+'a'.repeat(64), receipt_digest:'sha256:'+'b'.repeat(64)};
const report = {ok:true, gate:'zero-gate/v0.2.0', project:'/synthetic', receipt:'verified',
  verified_ranges:1, recorded_cases:3, unsafe_bytes:0, receipt_contract_version:1, ...identity};
const step = data => ({exit_code:0,signal:null,stdout:JSON.stringify(data),stderr:''});
const policy = {verified_ranges:1,cases:[1,2,3]};
for (const field of ['revision', 'receipt_digest']) {
  for (const mode of ['full', 'compact']) test(`H01 rejects ${mode} ${field} mismatch`, () => {
    const changed = step({...report, [field]:'sha256:'+'c'.repeat(64)});
    assert.throws(() => gateModes(mode === 'full' ? changed : step(report),
      mode === 'compact' ? changed : step(report), policy, '/synthetic', identity),
      e => e.reason === 'RECEIPT_INVALID' && e.exit === 1);
  });
}
test('H01 rejects missing receipt identity', () => {
  const missing = step({...report, revision:undefined});
  assert.throws(() => gateModes(missing, missing, policy, '/synthetic', identity),
    e => e.reason === 'GATE_CONTRACT' && e.exit === 1);
});
const owner={pid:10,group:9};
const ready={nonce:'synthetic',parent:{pid:20,ppid:10,group:20,start:'100'},descendant:{pid:21,ppid:20,group:20,start:'101'}};
test('M02 readiness ownership accepts only a separate child-owned group (unit)',()=>assert.equal(validateReadiness(ready,'synthetic',owner),ready));
for(const kind of ['nonce','own-group','unrelated-parent','unrelated-descendant'])test(`M02 readiness ownership rejects ${kind} before any signal (unit)`,()=> {
  const r=structuredClone(ready);
  if(kind==='nonce')r.nonce='other';
  if(kind==='own-group')r.parent.group=owner.group;
  if(kind==='unrelated-parent')r.parent.ppid=999;
  if(kind==='unrelated-descendant')r.descendant.group=99;
  assert.throws(()=>validateReadiness(r,'synthetic',owner));
});
test('M02 birth identity refuses reused PID (unit)',()=> {
  assert.equal(sameProcess(ready.parent,{...ready.parent,start:'200'}),false);
  assert.equal(sameProcess(ready.parent,{...ready.parent}),true);
});
const argv=['--repo','/synthetic','--profile','blueprint','--sha','a'.repeat(40),'--control','synthetic'];
test('M02 caller AbortSignal is honored before verification (unit)',async()=> {
  const controller=new AbortController();controller.abort();
  const run=createRunner({launchIdentity:()=>checkpoint()});
  const r=await run(argv,{signal:controller.signal});
  assert.equal(r.exit_code,2);assert.equal(r.reason,'INCOMPLETE_RUN');assert.equal(r.run_id,null);
});
test('M02 caller AbortSignal listener is removed on early failure (unit)',async()=> {
  const controller=new AbortController(),before=getEventListeners(controller.signal,'abort').length;
  const run=createRunner({launchIdentity:()=>fail('CONTROL_MISSING')});
  const r=await run(argv,{signal:controller.signal});
  assert.equal(r.reason,'CONTROL_MISSING');assert.equal(getEventListeners(controller.signal,'abort').length,before);
});

for (const invocation of ['npm-test', 'gate-after-commit']) {
  test(`H01 plan rejects receipt substitution at ${invocation}`, async t => {
    const { fixture, output } = await import('./helpers/plan-fixture.mjs');
    const { plan } = await import('../scripts/lib/runner-plan.mjs');
    const scenario = fixture('blueprint', {
      [invocation]: ({project}) => output({...report, project, revision:'sha256:'+'c'.repeat(64)}),
    });
    t.after(scenario.cleanup);
    await assert.rejects(plan(scenario), error => error.reason === 'RECEIPT_INVALID' && error.exit === 1);
  });
}
