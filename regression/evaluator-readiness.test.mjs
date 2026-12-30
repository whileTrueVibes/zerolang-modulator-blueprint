import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { args, fail, digest, receiptIdentity } from '../scripts/lib/runner-core.mjs';
import { candidateEnvironment } from '../scripts/lib/runner-controls.mjs';
import { evaluatorReadiness, requireEvaluator, publishedCallPaths } from '../scripts/lib/runner-evaluator.mjs';
import { createRunner } from '../scripts/verify-runner.mjs';
import { plan } from '../scripts/lib/runner-plan.mjs';
import { fixture, receipt, output } from './helpers/plan-fixture.mjs';

// Tests below simulate host boundaries. They never load an evaluator credential,
// execute candidate npm code, approve controls, or claim live verification.
function boundary(t, scenario = '') {
  const base=mkdtempSync(join(tmpdir(),'m212-boundary-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const repo=join(base,'repo'), evidence=join(base,'evidence'); mkdirSync(repo);mkdirSync(evidence);
  const before={commit_oid:'a'.repeat(40),tree_oid:'b'.repeat(40),input_digest:digest('same-inputs'),entries:[]};
  const ref={evidence_root:evidence,repo_id:'synthetic',policy_id:'synthetic',policy_digest:digest('policy'),toolchain_digest:digest('tools'),controls_digest:digest('controls'),files:[],catalog:{id:'synthetic'},tools:{npm:{path:'/synthetic/npm',version:'11.21.3'},zero:{path:'/synthetic/zero',version:'0.20.0',target:'linux-x86_64'}}};
  const observed={calls:[],planCalls:0,environment:null,work:null,clock:0};
  const services={
    launchIdentity:()=>{},loadControl:()=>{if(scenario==='missing-control') fail('CONTROL_MISSING');return ref;},
    identity:(_request,initial=true)=>!initial&&scenario==='new-sha'?{...before,commit_oid:'c'.repeat(40)}:before,
    compareControls:()=>{},toolsPreflight:()=>{},snapshot:(_repo,_entries,path)=>mkdirSync(path),checkSnapshot:()=>{},
    environment:(_ref,work)=>{observed.work=work;observed.environment=candidateEnvironment(work);return observed.environment;},
    execute:async(tool,argv,options)=>{observed.calls.push({tool,argv,env:options.env});return {...output({ok:true}),duration_ms:0,stdout:argv[0]==='--version'?(tool===ref.tools.npm.path?'11.21.3\n':'zero 0.20.0 (linux-x86_64)\n'):'{}'};},
    plan:async()=>{observed.planCalls++;if(scenario==='cancel') process.listeners('SIGINT').at(-1)();if(scenario==='deadline')observed.clock=100;return {simulated:true};},
  };
  const run=createRunner(services,{deadlineMs:100,now:()=>observed.clock});
  const argv=profile=>['--repo',repo,'--profile',profile,'--sha',before.commit_oid,'--control','synthetic'];
  return {run,argv,ref,observed,evidence,services};
}
test('EV01 missing external reference blocks before candidate work (simulated)',async t=> {
  const b=boundary(t,'missing-control');const r=await b.run(b.argv('blueprint'));
  assert.equal(r.reason,'CONTROL_MISSING');assert.equal(r.exit_code,2);assert.equal(b.observed.calls.length,0);assert.equal(b.observed.planCalls,0);
});
test('EV02 registered controls cannot replace missing published evaluator (simulated)',async t=> {
  const b=boundary(t);b.ref.evaluator={ready:true,registered:true};
  const r=await b.run(b.argv('published'));
  assert.equal(r.reason,'EVALUATOR_UNAVAILABLE');assert.equal(r.exit_code,2);assert.deepEqual(b.observed.calls,[]);assert.equal(b.observed.planCalls,0);
});
test('EV03 a direct receipt callback cannot authorize protected Gate paths (simulated)',async t=> {
  const b=boundary(t);let callbacks=0;
  b.ref.evaluateReceipt=async()=>{callbacks++;return output(receipt);};
  const run=createRunner({...b.services,evaluateReceipt:b.ref.evaluateReceipt,plan:async()=>{await b.ref.evaluateReceipt();return {ready:true};}});
  const r=await run(b.argv('published'));
  assert.equal(r.reason,'EVALUATOR_UNAVAILABLE');assert.equal(r.exit_code,2);assert.equal(callbacks,0);assert.equal(b.observed.calls.length,0);
  assert.deepEqual(evaluatorReadiness('published').supported_paths,[]);
  assert.deepEqual(publishedCallPaths,['direct-receipt','npm-test','gate-full','gate-compact','public-cases','audit']);
});
for(const flag of ['--ready','--trusted','--key-path','--evaluator','--env']) test(`EV04 ${flag} rejected with otherwise complete arguments (unit)`,()=> {
  assert.throws(()=>args(['--repo','/synthetic','--profile','published','--sha','a'.repeat(40),'--control','synthetic',flag,'dummy']),e=>e.reason==='INVALID_ARGUMENT'&&e.exit===64);
});
for(const [id,patch] of [['EV05',{revision:'sha256:'+'c'.repeat(64)}],['EV06',{receipt_digest:undefined}],['EV06',{cases:4}]]) test(`${id} inconsistent receipt rejects within plan (simulated evaluator) ${JSON.stringify(patch)}`,async t=> {
  const f=fixture('published');t.after(f.cleanup);f.evaluateReceipt=async()=>output({...receipt,...patch});
  await assert.rejects(plan(f),e=>e.reason==='RECEIPT_INVALID'&&e.exit===1);
  assert.equal(f.calls.some(c=>c.tool==='npm'),false);
});
test('EV07 formatting changes stdout checksum only (unit)',()=> {
  const policy={verified_ranges:1,cases:[1,2,3]}, current={digest:receipt.revision};
  const a=receiptIdentity(output(receipt),current,policy);
  const b=receiptIdentity({...output(receipt),stdout:JSON.stringify(receipt,null,2)+'\n'},current,policy);
  assert.equal(a.receipt_digest,b.receipt_digest);assert.notEqual(a.receipt_stdout_sha256,b.receipt_stdout_sha256);
});
test('EV08 synthetic caller marker is excluded from child env and evidence (simulated)',async t=> {
  const name='M212_CALLER_MARKER', previous=process.env[name], marker='M212_SYNTHETIC_'+randomUUID();
  process.env[name]=marker;t.after(()=>{if(previous===undefined)delete process.env[name];else process.env[name]=previous;});
  const b=boundary(t), result=await b.run(b.argv('blueprint'));
  assert.equal(result.exit_code,0);assert.ok(b.observed.calls.length>0);
  for(const call of b.observed.calls){assert.equal(name in call.env,false);assert.equal(JSON.stringify(call.env).includes(marker),false);assert.notEqual(call.env.HOME,process.env.HOME);}
  const walk=dir=>{for(const entry of readdirSync(dir,{withFileTypes:true})){const path=join(dir,entry.name);if(entry.isDirectory())walk(path);else assert.equal(readFileSync(path,'utf8').includes(marker),false);}};
  walk(b.evidence);assert.equal(existsSync(b.observed.work),false);
});
test('EV09 all setup failures are BLOCKED in full plan (simulated)',async t=> {
  const f=fixture('blueprint',{'public-cases':{...output({ok:false,executed:true,failed:['empty','ascii','thai'].map(name=>({name,detail:'got setup 0'}))}),exit_code:1}});t.after(f.cleanup);
  await assert.rejects(plan(f),e=>e.reason==='GUEST_SETUP'&&e.exit===2);
});
test('EV10 same tree with changed SHA rejects final run (simulated identity)',async t=> {
  const b=boundary(t,'new-sha'), result=await b.run(b.argv('blueprint'));
  assert.equal(result.reason,'INPUT_CHANGED');assert.equal(result.exit_code,1);
  const manifest=JSON.parse(readFileSync(join(b.evidence,result.evidence_relpath),'utf8'));
  assert.notEqual(manifest.source.head_before,manifest.source.head_after);assert.equal(manifest.result.reason,'INPUT_CHANGED');
  assert.equal(existsSync(b.observed.work),false);
});
test('EV11 blueprint fixed plan includes positive and negative controls (simulated, not live)',async t=> {
  const f=fixture('blueprint');t.after(f.cleanup);const result=await plan(f);
  const ids=f.calls.map(c=>c.id);
  for(const id of ['regression','bootstrap','placeholder','publish','receipt','npm-test','gate-full','gate-compact','public-cases','audit','stale-lint','stale','demo-commit','gate-after-commit','demo-sha'])assert.equal(ids.filter(x=>x===id).length,1,id);
  assert.ok(ids.indexOf('placeholder')<ids.indexOf('publish'));assert.ok(ids.indexOf('stale')>ids.indexOf('gate-compact'));
  assert.equal(f.calls.find(c=>c.id==='gate-full').mode,'full');assert.equal(f.calls.find(c=>c.id==='gate-compact').mode,'compact');
  assert.deepEqual(f.ref.policy.cases.map(c=>c.stdout),['0\n','4\n','6\n']);assert.equal(result.receipt_digest,receipt.receipt_digest);assert.equal(result.demo_commit_oid,'c'.repeat(40));
});
test('EV12 no production adapter is registered (unit, live remains BLOCKED)',()=> {
  assert.throws(()=>requireEvaluator('published'),e=>e.reason==='EVALUATOR_UNAVAILABLE'&&e.exit===2);
  assert.equal(evaluatorReadiness('published').adapter_id,null);assert.throws(()=>requireEvaluator('blueprint'),e=>e.reason==='EVALUATOR_UNAVAILABLE'&&e.exit===2);
});
for(const scenario of ['cancel','deadline'])test(`EV13 ${scenario} cannot leave a passing manifest or workspace (simulated)`,async t=> {
  const b=boundary(t,scenario), r=await b.run(b.argv('blueprint'));
  assert.equal(r.reason,'INCOMPLETE_RUN');assert.equal(r.exit_code,2);assert.equal(existsSync(b.observed.work),false);
  const m=JSON.parse(readFileSync(join(b.evidence,r.evidence_relpath),'utf8'));assert.equal(m.result.exit_code,2);assert.equal(m.result.verdict,'BLOCKED');
});
test('EV13 reruns get distinct run IDs (simulated)',async t=> {
  const b=boundary(t);const a=await b.run(b.argv('blueprint')), c=await b.run(b.argv('blueprint'));
  assert.notEqual(a.run_id,c.run_id);assert.equal(a.exit_code,0);assert.equal(c.exit_code,0);
});

for(const code of ['key-missing','key-unavailable']) test(`EV02 unavailable evaluator context ${code} is blocked, not artifact rejection (unit)`,()=> {
  assert.throws(()=>receiptIdentity({...output({ok:false,code}),exit_code:1},{digest:receipt.revision},{verified_ranges:1,cases:[1,2,3]}),e=>e.reason==='EVALUATOR_UNAVAILABLE'&&e.exit===2);
});
