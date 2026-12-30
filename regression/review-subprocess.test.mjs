// Linux Host integration tests. Run explicitly on Host; do not skip or weaken
// them in a sandbox that blocks Node subprocess APIs. No ZeroLang live claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRunner } from '../scripts/verify-runner.mjs';
import { candidateEnvironment } from '../scripts/lib/runner-controls.mjs';
import { execute } from '../scripts/lib/runner-io.mjs';
import { completed, digest } from '../scripts/lib/runner-core.mjs';
import { proc, validateReadiness, sameProcess, stopped, stopOwnedGroup, until } from './helpers/review-process.mjs';
const fixtureSource=fileURLToPath(new URL('./fixtures/review-subprocess.mjs',import.meta.url));
const syntheticOutput=stdout=>({exit_code:0,signal:null,stdout,stderr:'',incomplete:false,duration_ms:0});
function harness({mode,positive=false,marker,deadlineMs=10000}) {
  assert.equal(process.platform,'linux','these integration tests require Linux Host');
  const base=mkdtempSync(join(tmpdir(),'m212-real-test-')),repo=join(base,'repo'),evidence=join(base,'evidence');
  mkdirSync(repo);mkdirSync(evidence);
  const nonce=randomUUID(),controller=new AbortController();
  const state={work:null,fixture:null,ready:null,realExecutions:0,child:null,result:null,promise:null,settled:false};
  const before={commit_oid:'a'.repeat(40),tree_oid:'b'.repeat(40),input_digest:digest('test fixture'),entries:[]};
  const reference={repo_id:'synthetic-controls',evidence_root:evidence,files:[],policy_id:'fixture-only',policy_digest:digest('policy'),toolchain_digest:digest('tools'),controls_digest:digest('controls'),catalog:{id:'not-executed-in-fixture-test'},tools:{node:{path:process.execPath},npm:{path:'/synthetic/npm',version:'11.21.3'},zero:{path:'/synthetic/zero',version:'0.20.0',target:'linux-x86_64'}}};
  const run=createRunner({
    // Control/snapshot setup is simulated. Nothing is registered or approved.
    launchIdentity:()=>{},loadControl:()=>reference,identity:()=>before,compareControls:()=>{},toolsPreflight:()=>{},
    snapshot:(_repo,_entries,path)=>mkdirSync(path),checkSnapshot:()=>{},
    environment:(_ref,work)=>{
      state.work=work;
      for(const p of ['home','tmp','bin','state','cache'])mkdirSync(join(work,p),{mode:0o700});
      state.fixture=join(work,'review-subprocess.mjs');copyFileSync(fixtureSource,state.fixture);
      const env=candidateEnvironment(work);
      // Deliberate positive control is synthetic and exists only in this test.
      if(positive)env.M212_INHERITANCE_MARKER=marker;
      return env;
    },
    execute:async(binary,argv,options)=>{
      if(binary===process.execPath && argv[0]===state.fixture) {
        state.realExecutions++;
        state.child=await execute(binary,argv,options); // production spawn, timeout, group kill
        return state.child;
      }
      // Only prerequisite version/catalog replies are doubles, never the
      // fixture result or its execution/environment/termination/evidence path.
      if(binary==='/synthetic/npm'&&argv[0]==='--version')return syntheticOutput('11.21.3\n');
      if(binary==='/synthetic/zero'&&argv[0]==='--version')return syntheticOutput('zero 0.20.0 (linux-x86_64)\n');
      if(binary==='/synthetic/zero'&&argv[0]==='catalog')return syntheticOutput('{}');
      assert.fail('unexpected executable in fixture integration test');
    },
    plan:async({step,work})=>{
      const child=await step('review-fixture','node',[state.fixture,mode,work,nonce],work);
      completed(child);
      assert.equal(child.exit_code,0,'fixture must actually complete successfully');
      return {coverage:'real-node-fixture-only',child:JSON.parse(child.stdout)};
    },
  },{deadlineMs});
  function start() {
    state.promise=run(['--repo',repo,'--profile','blueprint','--sha',before.commit_oid,'--control','synthetic-controls'],{signal:controller.signal});
    state.promise.then(result=>{state.result=result;state.settled=true;},()=>{state.settled=true;});
    return state.promise;
  }
  async function readiness() {
    const r=await until(()=>{
      if(state.settled)throw Error('fixture exited before readiness; real subprocess coverage unavailable');
      if(!state.work || !existsSync(join(state.work,'ready.json')))return null;
      let report;try{report=JSON.parse(readFileSync(join(state.work,'ready.json'),'utf8'));}catch{return null;}
      validateReadiness(report,nonce,proc(process.pid));
      for(const p of [report.parent,report.descendant])assert.ok(sameProcess(p,proc(p.pid))&&!stopped(p),'fixture process must be alive at handshake');
      state.ready=report;return report;
    },2500,'fixture readiness timeout');
    return r;
  }
  function manifest() {
    assert.ok(state.result.evidence_relpath,'run must persist a completed evidence manifest');
    return JSON.parse(readFileSync(join(evidence,state.result.evidence_relpath),'utf8'));
  }
  async function teardown() {
    controller.abort();
    try {
      if(state.promise)await until(()=>state.settled,2500,'runner did not settle during teardown');
    } finally {
      if(state.ready) {
        stopOwnedGroup(state.ready,nonce);
        await until(()=>stopped(state.ready.parent)&&stopped(state.ready.descendant),1500,'owned fixture group still running');
      }
      // Production runner owns and cleans work; assert that before deleting the
      // test-owned evidence root so a cleanup failure cannot be hidden.
      try {
        assert.equal(getEventListeners(controller.signal,'abort').length,0,'abort listener leaked');
        if(state.work)assert.equal(existsSync(state.work),false,'runner workspace leaked');
      }
      finally {
        rmSync(base,{recursive:true,force:true});
        assert.equal(existsSync(base),false,'fixture root leaked');
      }
    }
  }
  return {state,controller,evidence,nonce,start,readiness,manifest,teardown};
}
function assertNoMarker(root,marker) {
  for(const item of readdirSync(root,{withFileTypes:true})) {
    const path=join(root,item.name);
    if(item.isDirectory())assertNoMarker(path,marker);
    else assert.equal(readFileSync(path).includes(Buffer.from(marker)),false,'synthetic marker leaked into run evidence');
  }
}
test('M01 real environment inheritance with detection positive control', {timeout:15000}, async t=> {
  const name='M212_INHERITANCE_MARKER',prior=process.env[name],marker=randomUUID();
  process.env[name]=marker;
  t.after(()=>{if(prior===undefined)delete process.env[name];else process.env[name]=prior;assert.equal(process.env[name],prior);});
  for(const positive of [false,true]) {
    const h=harness({mode:'environment',positive,marker});t.after(h.teardown);
    const result=await h.start();
    assert.equal(h.state.realExecutions,1);assert.equal(h.state.child.error_code,null);
    assert.equal(result.exit_code,0,JSON.stringify({reason:result.reason,
      childExit:h.state.child.exit_code, stdoutBytes:Buffer.byteLength(h.state.child.stdout)}));
    const data=JSON.parse(h.state.child.stdout);
    assert.deepEqual(data,{markerPresent:positive,homeMatches:true,tmpMatches:true,pathMatches:true,optionsAbsent:true,selfStarted:true});
    assert.equal(h.state.child.stdout.includes(marker),false);assert.equal(h.state.child.stderr.includes(marker),false);
    assert.equal(h.manifest().result.exit_code,0);assertNoMarker(h.evidence,marker);
    assert.equal(existsSync(h.state.work),false);assert.equal(existsSync(h.state.fixture),false);
    t.diagnostic(JSON.stringify({finding:'M01',realChild:true,positiveControl:positive,markerDetected:data.markerPresent,pathsMatched:true,markerExported:false,workspaceRemoved:true}));
  }
});
for(const mode of ['cancellation','deadline'])test(`M02 real process tree ${mode} after readiness`,{timeout:15000},async t=>{
  const h=harness({mode:'tree',deadlineMs:mode==='deadline'?5000:10000});t.after(h.teardown);
  const started=performance.now(),pending=h.start();
  const report=await h.readiness();
  assert.ok(performance.now()-started<3500,'readiness must precede the real deadline with margin');
  if(mode==='cancellation')h.controller.abort();
  const result=await pending;
  assert.equal(h.state.realExecutions,1);assert.equal(h.state.child.error_code,null);
  assert.equal(result.verdict,'BLOCKED');assert.equal(result.reason,'INCOMPLETE_RUN');assert.equal(result.exit_code,2);
  assert.equal(h.state.child.incomplete,true);
  await until(()=>stopped(report.parent)&&stopped(report.descendant),1500,'owned process tree did not stop');
  assert.ok(performance.now()-started<8000,'termination exceeded fixture lifetime bound');
  const m=h.manifest();assert.equal(m.result.verdict,'BLOCKED');assert.equal(m.result.reason,'INCOMPLETE_RUN');assert.equal(m.result.exit_code,2);
  assert.ok(m.steps.some(s=>s.id==='review-fixture'&&s.status!=='PASS'));
  assert.equal(existsSync(h.state.work),false);assert.equal(existsSync(h.state.fixture),false);
  t.diagnostic(JSON.stringify({finding:'M02',mode,runId:m.run_id,nonceMatched:report.nonce===h.nonce,parent:report.parent,descendant:report.descendant,realChildAndDescendantReady:true,ownedGroupStopped:true,workspaceRemoved:true,listenerRemoved:getEventListeners(h.controller.signal,'abort').length===0,manifest:m.result,step:m.steps.find(s=>s.id==='review-fixture').status}));
});
