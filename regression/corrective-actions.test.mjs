import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, symlinkSync, renameSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { args, audit, receiptIdentity, toolVersion, digest, fail } from '../scripts/lib/runner-core.mjs';
import { catalogPreflight, compareControls, directoryMetadata, controlDigests, toolFile } from '../scripts/lib/runner-controls.mjs';
import { parseBlobBatch, git, execute, gitEnv } from '../scripts/lib/runner-io.mjs';
import { withDeadline, checkpoint, remaining, createWorkspace, cleanupWorkspace } from '../scripts/lib/runner-lifecycle.mjs';
import { plan } from '../scripts/lib/runner-plan.mjs';
import { createRunner } from '../scripts/verify-runner.mjs';
import { fixture, receipt, output } from './helpers/plan-fixture.mjs';
const reject = (fn,reason,exit=1) => assert.throws(fn,e=>e.reason===reason && e.exit===exit);
const temp = t => { const root=mkdtempSync(join(tmpdir(),'m211-test-')); t.after(()=>rmSync(root,{recursive:true,force:true})); return root; };
for(const profile of ['blueprint','published']) {
  test(`CA01 ${profile}: verified receipt and counts bind plan`,async t=> {
    const f=fixture(profile); t.after(f.cleanup);
    if(profile==='published') f.evaluateReceipt=async()=>output(receipt); // isolated evaluator double only
    assert.equal((await plan(f)).receipt_digest,receipt.receipt_digest);
  });
  test(`CA01 ${profile}: authenticated invalid receipt rejects before npm`,async t=> {
    const bad={...output({...receipt,ok:false,code:'envelope-mismatch'}),exit_code:1};
    const f=fixture(profile,{receipt:bad}); t.after(f.cleanup);
    if(profile==='published') f.evaluateReceipt=async()=>bad;
    await assert.rejects(plan(f),e=>e.reason==='RECEIPT_INVALID' && e.exit===1);
    assert.equal(f.calls.some(c=>c.tool==='npm' && c.id==='npm-test'),false);
  });
  for(const mode of ['npm-fails','npm-passes','invalid-compact','timeout-full']) test(`CA05 ${profile}: T15 plan ${mode}`,async t=> {
    const overrides={'gate-full':{...output({ok:true}),exit_code:1},'npm-test':{...output({ok:true}),exit_code:mode==='npm-fails'?1:0}};
    if(mode==='invalid-compact') overrides['gate-compact']={...output({}),stdout:'malformed'};
    if(mode==='timeout-full') overrides['gate-full']={...output({}),signal:'SIGKILL',incomplete:true};
    const f=fixture(profile,overrides); t.after(f.cleanup);
    if(profile==='published') f.evaluateReceipt=async()=>output(receipt);
    const reason=mode==='invalid-compact'?'INVALID_RESULT':mode==='timeout-full'?'INCOMPLETE_RUN':'OUTPUT_MISMATCH';
    await assert.rejects(plan(f),e=>e.reason===reason && e.exit===(mode==='timeout-full'?2:1));
  });
}
test('CA02 published unavailable evaluator blocks before candidate execution',async t=> {
  const f=fixture('published'); t.after(f.cleanup);
  f.ref.evaluator={ready:true,trusted:true}; // JSON assertions cannot enable an adapter.
  await assert.rejects(plan(f),e=>e.reason==='EVALUATOR_UNAVAILABLE' && e.exit===2);
  assert.deepEqual(f.calls,[]);
});
for(const patch of [{ok:'true'},{code:null},{revision:null},{receipt_digest:'sha256:'+'A'.repeat(64)},{ranges:'1'},{ranges:0},{cases:-1},{cases:1.5},{cases:null}]) test(`CA01 strict receipt ${JSON.stringify(patch)}`,()=> {
  reject(()=>receiptIdentity(output({...receipt,...patch}),{digest:receipt.revision},{verified_ranges:1,cases:[1,2,3]}),'RECEIPT_INVALID');
});
for(const raw of ['', '{"ok":true,','{"ok":true,"ok":true}']) test(`CA01 malformed raw receipt ${raw}`,()=>reject(()=>receiptIdentity({...output({}),stdout:raw},{digest:receipt.revision},{verified_ranges:1,cases:[1,2,3]}),'RECEIPT_INVALID'));
for(const required of [false,true]) for(const value of [null,[],{},-1,'0',true,{unsafe_bytes:-1},{unsafe_bytes:'0'},{unsafe_bytes:null},{unsafe_bytes:0.5},{unsafe_bytes:1},{unsafe_bytes:9007199254740992}]) test(`CA04 audit required=${required} ${JSON.stringify(value)}`,()=>reject(()=>audit(output({ok:true,audit:value}),required),value?.unsafe_bytes===9007199254740992?'INVALID_RESULT':'GATE_CONTRACT'));
test('CA04 audit absent versus explicit zero',()=> { assert.equal(audit(output({ok:true}),false),false); reject(()=>audit(output({ok:true}),true),'AUDIT_UNAVAILABLE',2); assert.equal(audit(output({ok:true,audit:{unsafe_bytes:0}}),false),true); });
for(const [name,raw,expected] of [
  ['zero','zero 0.20.0 (linux-x86_64)\n',{version:'0.20.0',target:'linux-x86_64'}],
  ['npm','11.21.3\n',{version:'11.21.3'}],['node','v24.24.0\n',{version:'v24.24.0'}]
]) {
  test(`CA03 ${name} exact version accepted`,()=>toolVersion(name,{...output({}),stdout:raw},expected));
  for(const invalid of ['prefix '+raw,raw+'extra\n',raw+'\n','0'+raw,raw.replace('linux-x86_64','darwin-arm64'),raw.replace(/\d/, '9')].filter(x=>x!==raw)) test(`CA03 ${name} rejects ${JSON.stringify(invalid)}`,()=>reject(()=>toolVersion(name,{...output({}),stdout:invalid},expected),'CONTROL_DRIFT',2));
}
test('CA03 zero target must be explicit',()=>reject(()=>toolVersion('zero',{...output({}),stdout:'zero 0.20.0 (linux-x86_64)\n'},{version:'0.20.0'}),'CONTROL_DRIFT',2));
for(const kind of ['valid','writable-root','writable-child','writable-ancestor','symlink-ancestor']) test(`CA06 catalog ${kind}`,t=> {
  const parent=temp(t), root=join(parent,'catalog'); mkdirSync(root); mkdirSync(join(root,'nested')); writeFileSync(join(root,'nested','item'),'reviewed');
  const c={root,files:[{path:'nested/item',mode:'100644',sha256:digest('reviewed')}]};
  if(kind==='writable-root') chmodSync(root,0o777);
  if(kind==='writable-child') chmodSync(join(root,'nested'),0o777);
  if(kind==='writable-ancestor') chmodSync(parent,0o777);
  if(kind==='symlink-ancestor') { const alias=join(parent,'alias'); symlinkSync(root,alias); c.root=alias; }
  if(kind==='valid') catalogPreflight(c); else reject(()=>catalogPreflight(c),'CATALOG_UNAVAILABLE',2);
});
for(const target of ['package.json','scripts/zero-gate.mjs','.modulator/pack.json']) test(`CA09 controls valid baseline then only ${target} drift`,()=> {
  const files=['package.json','scripts/zero-gate.mjs','.modulator/pack.json'].map(path=>({path,mode:'100644',sha256:digest('reviewed')}));
  compareControls({files},structuredClone(files),'published');
  const changed=structuredClone(files); changed.find(e=>e.path===target).sha256=digest('changed');
  reject(()=>compareControls({files},changed,'published'),'CONTROL_DRIFT',2);
});
test('CA09 unknown flag appended to otherwise valid CLI',()=>reject(()=>args(['--repo','/tmp/repo','--profile','blueprint','--sha','a'.repeat(40),'--control','review','--shell','bash']),'INVALID_ARGUMENT',64));
for(const finish of ['success','throw','cancel']) test(`CA07 workspace cleanup ${finish} keeps siblings and symlink targets`,async t=> {
  const evidence=temp(t), other=temp(t), owned=createWorkspace('/source',evidence);
  writeFileSync(join(other,'keep'),'keep'); symlinkSync(other,join(owned.path,'link'));
  try { if(finish==='throw') throw Error('fixture failure'); if(finish==='cancel') { const a=new AbortController(); a.abort(); reject(()=>withDeadline(()=>checkpoint(),{signal:a.signal}),'INCOMPLETE_RUN',2); } }
  catch {} finally { cleanupWorkspace(owned); }
  assert.equal(existsSync(owned.path),false); assert.equal(readFileSync(join(other,'keep'),'utf8'),'keep');
});
test('CA07 refuses a forged cleanup handle and replaced root',t=> {
  const evidence=temp(t), owned=createWorkspace('/source',evidence), moved=owned.path+'-moved';
  t.after(()=>rmSync(moved,{recursive:true,force:true})); t.after(()=>rmSync(owned.path,{force:true}));
  reject(()=>cleanupWorkspace({path:evidence}),'CLEANUP_FAILED',2);
  renameSync(owned.path,moved); symlinkSync(evidence,owned.path);
  reject(()=>cleanupWorkspace(owned),'CLEANUP_FAILED',2); assert.equal(existsSync(evidence),true);
});
test('CA08 one budget is shared across preflight, operations and final check',()=> {
  let now=0;
  withDeadline(()=>{ assert.equal(remaining(),100); now=75; assert.equal(remaining(),25); now=100; reject(()=>checkpoint(),'INCOMPLETE_RUN',2); },{ms:100,now:()=>now});
});
test('CA08 expired budget prevents Git spawn',()=>reject(()=>withDeadline(()=>git('/nonexistent',['status']),{ms:0}),'INCOMPLETE_RUN',2));
test('CA08 cancelled budget prevents execution',async()=> {
  const abort=new AbortController(); abort.abort();
  await assert.rejects(withDeadline(()=>execute('/nonexistent',[]),{signal:abort.signal}),e=>e.reason==='INCOMPLETE_RUN');
});
test('CA10 batch parser preserves binary NUL and LF, empty and repeated blobs',()=> {
  const ids=['a'.repeat(40),'b'.repeat(40)], bytes=Buffer.from([0,10,255]);
  const raw=Buffer.concat([Buffer.from(ids[0]+' blob 3\n'),bytes,Buffer.from('\n'+ids[1]+' blob 0\n\n')]);
  const parsed=parseBlobBatch(raw,ids); assert.deepEqual(parsed.get(ids[0]),bytes); assert.equal(parsed.get(ids[1]).length,0);
});
for(const kind of ['missing','wrong-id','wrong-type','truncated','extra','bad-size']) test(`CA10 malformed batch ${kind}`,()=> {
  const id='a'.repeat(40); let raw=id+' blob 1\nx\n';
  if(kind==='missing') raw=id+' missing\n';
  if(kind==='wrong-id') raw='b'.repeat(40)+' blob 1\nx\n';
  if(kind==='wrong-type') raw=id+' tree 1\nx\n';
  if(kind==='truncated') raw=id+' blob 5\nx\n';
  if(kind==='extra') raw+='extra';
  if(kind==='bad-size') raw=id+' blob -1\n\n';
  reject(()=>parseBlobBatch(Buffer.from(raw),[id]),'UNSUPPORTED_INPUT',2);
});
// Exercise the actual run() orchestration, persistence, finally block and
// deadlines, replacing host-specific boundaries with controlled functions.
for(const scenario of ['success','failure','cancel','deadline-preflight','deadline-final']) test(`CA11 run boundary ${scenario} (simulated host)`,async t=> {
  const evidence=temp(t), repo=temp(t), calls=[]; let workspace, clock=0;
  const before={commit_oid:'a'.repeat(40),tree_oid:'b'.repeat(40),input_digest:digest('inputs'),entries:[]};
  const reference={evidence_root:evidence,repo_id:'fixture',policy_id:'fixture',policy_digest:digest('policy'),toolchain_digest:digest('tools'),controls_digest:digest('controls'),files:[],catalog:{id:'fixture'},tools:{npm:{path:'/fake/npm',version:'11.21.3'},zero:{path:'/fake/zero',version:'0.20.0',target:'linux-x86_64'}}};
  const run=createRunner({
    launchIdentity:()=>{if(scenario==='deadline-preflight') clock=100;},loadControl:()=>reference,
    identity:(_r,initial=true)=>{ if(!initial && scenario==='deadline-final') clock=100; return before; },compareControls:()=>{},toolsPreflight:()=>{},
    snapshot:(_r,_e,path)=>mkdirSync(path),checkSnapshot:()=>{},
    environment:(_r,work)=>{workspace=work;return {};},
    execute:async(tool,args)=>{calls.push([tool,args]); return {...output({ok:true}),stdout:args[0]==='--version'?(tool==='/fake/npm'?'11.21.3\n':'zero 0.20.0 (linux-x86_64)\n'):'{}',duration_ms:0};},
    plan:async()=>{ if(scenario==='failure') fail('TEST_FAILED',1); if(scenario==='cancel') process.listeners('SIGINT').at(-1)(); return {simulated:true}; }
  },{deadlineMs:100,now:()=>clock});
  const result=await run(['--repo',repo,'--profile','blueprint','--sha',before.commit_oid,'--control','fixture']);
  assert.equal(result.reason,scenario==='success'?'LOCAL_ONLY':scenario==='failure'?'TEST_FAILED':'INCOMPLETE_RUN');
  assert.equal(result.exit_code,scenario==='success'?0:scenario==='failure'?1:2);
  if(workspace) assert.equal(existsSync(workspace),false);
  assert.equal(readdirSync(evidence).some(n=>n.startsWith('.work-')),false);
  if(result.evidence_relpath) {
    const manifest=JSON.parse(readFileSync(join(evidence,result.evidence_relpath),'utf8'));
    assert.equal(manifest.result.reason,result.reason);
    assert.equal(manifest.artifacts.some(a=>a.path.includes('home')),false);
  }
});
for(const variation of ['valid','bad-owner','group-writable','world-writable','symlink','not-directory','sticky-catalog','sticky-ancestor']) test(`CA06 directory metadata ${variation} (controlled stat)`,()=> {
  const s={path:'/tmp/catalog',directory:true,symlink:false,uid:1000,mode:0o40700};
  if(variation==='bad-owner') s.uid=12345;
  if(variation==='group-writable') s.mode=0o40770;
  if(variation==='world-writable') s.mode=0o40707;
  if(variation==='symlink') s.symlink=true;
  if(variation==='not-directory') s.directory=false;
  if(variation==='sticky-catalog') {s.mode=0o41777;s.uid=0;}
  if(variation==='sticky-ancestor') {s.path='/tmp';s.mode=0o41777;s.uid=0;}
  if(['valid','sticky-ancestor'].includes(variation)) directoryMetadata(s,'/tmp/catalog',1000);
  else reject(()=>directoryMetadata(s,'/tmp/catalog',1000),'CATALOG_UNAVAILABLE',2);
});
for(const field of ['policy','tools']) test(`CA09 ${field} digest independently detects drift`,()=> {
  const ref={policy:{require_audit:true},tools:{node:{version:'v24.24.0'}}};
  ref.policy_digest=digest(JSON.stringify(ref.policy)); ref.toolchain_digest=digest(JSON.stringify(ref.tools));
  controlDigests(ref);
  ref[field].changed=true;
  reject(()=>controlDigests(ref),'CONTROL_DRIFT',2);
});
test('CA09 actual tool file hash differs after mutation',t=> {
  const root=temp(t), path=join(root,'tool'); writeFileSync(path,'reviewed',{mode:0o700});
  const tool={path,sha256:digest('reviewed')}; toolFile(tool,'fixture');
  writeFileSync(path,'changed'); reject(()=>toolFile(tool,'fixture'),'CONTROL_DRIFT',2);
});
test('CA05 published unpublished leaf remains TEST_FAILED when both modes fail',async t=> {
  const failed={...output({}),exit_code:1,stderr:'Unpublished edits'};
  const f=fixture('published',{'gate-full':failed,'gate-compact':failed,'npm-test':failed}); t.after(f.cleanup);
  f.evaluateReceipt=async()=>output(receipt);
  await assert.rejects(plan(f),e=>e.reason==='TEST_FAILED' && e.exit===1);
});
test('CA01 revision mutation after receipt is rejected at plan completion',async t=> {
  const f=fixture('published',{'audit':({project})=>{writeFileSync(join(project,'current.json'),JSON.stringify({digest:'sha256:'+'f'.repeat(64)}));return output({ok:true});}});t.after(f.cleanup);
  f.evaluateReceipt=async()=>output(receipt);
  await assert.rejects(plan(f),e=>e.reason==='RECEIPT_INVALID' && e.exit===1);
});
test('CA08 parallel runs keep distinct deadlines',async()=> {
  const values=await Promise.all([10,20].map(ms=>withDeadline(async()=>{await Promise.resolve();return remaining();},{ms,now:()=>0})));
  assert.deepEqual(values,[10,20]);
});
test('CA08 actual child respects the shared deadline (host subprocess)',async()=> {
  const result=await withDeadline(()=>execute(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:tmpdir(),env:gitEnv,timeout:120000}),{ms:40});
  assert.equal(result.error_code,null); assert.equal(result.incomplete,true); assert.equal(result.signal,'SIGKILL');
  assert.ok(result.duration_ms<2000);
});
test('CA10 stderr output cap (host subprocess)',async()=> {
  const result=await execute(process.execPath,['-e','process.stderr.write("x".repeat(8192))'],{cwd:tmpdir(),env:gitEnv,limit:64});
  assert.equal(result.error_code,null); assert.equal(Buffer.byteLength(result.stderr),64); assert.equal(result.incomplete,true);
});
