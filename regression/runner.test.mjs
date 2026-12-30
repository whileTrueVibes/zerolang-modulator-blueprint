import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, symlinkSync, existsSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { args, json, outcome, negative, gate, cases, audit, regression, compareOutputs, positive, digest } from '../scripts/lib/runner-core.mjs';
import { execute, git, identity, snapshot, checkSnapshot, tree, gitEnv } from '../scripts/lib/runner-io.mjs';
import { compareControls, loadControl, toolsPreflight, catalogPreflight } from '../scripts/lib/runner-controls.mjs';
import { plan } from '../scripts/lib/runner-plan.mjs';
import { withDeadline } from '../scripts/lib/runner-lifecycle.mjs';
import { createRunner } from '../scripts/verify-runner.mjs';
const fixture = new URL('./fixtures/double-length/',import.meta.url);
const expected = JSON.parse(readFileSync(new URL('tests.json',fixture))).cases;
const policy = { cases:expected, verified_ranges:1, require_audit:false };
const step = obj => ({exit_code:0,signal:null,stdout:JSON.stringify(obj),stderr:'',incomplete:false});
const good = project => ({ok:true,gate:'zero-gate/v0.2.0',receipt_contract_version:1,revision:'sha256:'+'a'.repeat(64),receipt_digest:'sha256:'+'d'.repeat(64),project,receipt:'verified',verified_ranges:1,recorded_cases:3,unsafe_bytes:0});
const report = {ok:true,executed:true,recorded_cases:3,cases:expected.map(c => ({name:c.name,ok:true}))};
const publicBytes = JSON.stringify({cases:expected});
const rejects = (fn,reason,exit=1) => assert.throws(fn,e => e.reason === reason && e.exit === exit);
const temp = () => mkdtempSync(join(tmpdir(),'m2-runner-test-'));
function repo() {
  const root = temp();
  const call = (argv,input) => {
    const p = spawnSync('/usr/bin/git',['-C',root,...argv],{input,encoding:'utf8',timeout:2000,env:{...gitEnv,GIT_AUTHOR_NAME:'fixture',GIT_AUTHOR_EMAIL:'fixture@local',GIT_COMMITTER_NAME:'fixture',GIT_COMMITTER_EMAIL:'fixture@local'}});
    assert.equal(p.error,undefined,p.error?.message); assert.equal(p.status,0,p.stderr); return p.stdout.trim();
  };
  call(['init','-q']);
  writeFileSync(join(root,'input'),'original'); writeFileSync(join(root,'.gitignore'),'ignored\n');
  call(['add','.']); const t = call(['write-tree']); const sha = call(['commit-tree',t], 'fixture\n'); call(['update-ref','HEAD',sha]);
  return {root,sha,call,request:{repo:root,sha,profile:'blueprint',control:'fixture'}};
}
for (const profile of ['blueprint','published']) {
  test(`T01 T35 ${profile}: positive contract and advisory hook trust`,() => { assert.equal(gate(step(good('/demo')),policy,'/demo').ok,true); cases(step(report),expected,publicBytes); assert.equal(outcome().verdict,'VERIFIED'); });
  test(`T02 T38 ${profile}: exact commit, including same-tree commit`,() => { const r=repo(); const newer=r.call(['commit-tree',r.call(['rev-parse','HEAD^{tree}']),'-p',r.sha],'same tree\n'); r.call(['update-ref','HEAD',newer]); rejects(()=>identity({...r.request,profile}),'SHA_MISMATCH'); });
  for (const kind of ['staged','unstaged','untracked']) test(`T03 ${profile} ${kind}`,()=> { const r=repo(); writeFileSync(join(r.root,kind==='untracked'?'extra':'input'),'changed'); if(kind==='staged') r.call(['add','.']); rejects(()=>identity({...r.request,profile}),'DIRTY_SOURCE',2); });
  for (const kind of ['HEAD','tracked']) test(`T04 ${profile} ${kind}`,()=> { const r=repo(); identity(r.request); if(kind==='tracked') writeFileSync(join(r.root,'input'),'changed'); else { const n=r.call(['commit-tree',r.call(['rev-parse','HEAD^{tree}']),'-p',r.sha],'changed\n'); r.call(['update-ref','HEAD',n]); } rejects(()=>identity(r.request,false),'INPUT_CHANGED'); });
  test(`T05 ${profile}: snapshot excludes ignored local file`,()=> { const r=repo(); writeFileSync(join(r.root,'ignored'),'private'); const before=identity(r.request); const dest=join(temp(),'snapshot'); snapshot(r.root,before.entries,dest); assert.equal(existsSync(join(dest,'ignored')),false); assert.equal(existsSync(join(dest,'.git')),false); assert.equal(readFileSync(join(dest,'input'),'utf8'),'original'); assert.equal(identity(r.request).input_digest,before.input_digest); });
  for(const mode of ['120000','160000']) test(`T06 ${profile} unsupported ${mode}`,()=> { const r=repo(); const oid=mode==='120000'?r.call(['hash-object','-w','--stdin'],'/etc/passwd'):r.sha; const t=r.call(['mktree'],`${mode} ${mode==='120000'?'blob':'commit'} ${oid}\tbad\n`); const sha=r.call(['commit-tree',t],'unsupported\n'); rejects(()=>tree(r.root,sha),'UNSUPPORTED_INPUT',2); });
  test(`T07 T21 ${profile}: unreviewed package and control digest`,()=> { const entries=[{path:'package.json',mode:'100644',sha256:digest('changed')}]; const ref={files:['package.json','scripts/zero-gate.mjs','.modulator/pack.json'].map(path=>({path,mode:'100644',sha256:digest('original')}))}; rejects(()=>compareControls(ref,entries,profile),'CONTROL_DRIFT',2); });
  for (const argv of [['--shell','sh'],['--trusted','true'],['--repo','/tmp','--repo','/tmp'],['--sha','HEAD'],['--control','../x']]) test(`T08 ${profile} ${argv.join(' ')}`,()=>rejects(()=>args(argv),'INVALID_ARGUMENT',64));
  test(`T09 ${profile}: all named cases fail guest setup`,()=>rejects(()=>cases({...step({ok:false,failed:expected.map(c=>({name:c.name,detail:'expected output, got setup 0'}))}),exit_code:1},expected,publicBytes),'GUEST_SETUP',2));
  test(`T10 ${profile}: actual timeout kills child group`,async()=>{ const r=await execute(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:tmpdir(),env:gitEnv,timeout:40}); assert.equal(r.error_code,null); assert.equal(r.signal,'SIGKILL'); assert.equal(r.incomplete,true); rejects(()=>positive(r),'INCOMPLETE_RUN',2); });
  test(`T10 ${profile}: actual cancellation`,async()=> { const signal=new AbortController(); setTimeout(()=>signal.abort(),40); const r=await execute(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:tmpdir(),env:gitEnv,signal:signal.signal}); assert.equal(r.error_code,null); assert.equal(r.signal,'SIGKILL'); rejects(()=>positive(r),'INCOMPLETE_RUN',2); });
  test(`T11 ${profile}`,()=>rejects(()=>positive({...step({ok:true}),exit_code:1}),'PROCESS_FAILED'));
  for(const raw of ['', '{"ok":true', '{"ok":true,"ok":true}', '{"ok":true,"\\u006fk":false}', '{}\n{}']) test(`T12 ${profile} ${raw}`,()=>rejects(()=>positive({...step({}),stdout:raw}),'INVALID_RESULT'));
  for(const patch of [{receipt:'unverified'},{recorded_cases:0},{verified_ranges:2},{unsafe_bytes:1}]) test(`T13 ${profile} ${JSON.stringify(patch)}`,()=>rejects(()=>gate(step({...good('/demo'),...patch}),policy,'/demo'),'GATE_CONTRACT'));
  for(const change of ['output','name']) test(`T14 ${profile} ${change}`,()=> { const changed=structuredClone(expected); if(change==='output') changed[0].stdout='99\n'; else changed[0].name='unknown'; rejects(()=>cases(step(report),expected,JSON.stringify({cases:changed})),'CASE_MISMATCH'); });
  test(`T15 ${profile}: inconsistent modes`,()=>rejects(()=>compareOutputs(good('/demo'),{...good('/demo'),recorded_cases:4}),'OUTPUT_MISMATCH'));
  for (const kind of ['missing','changed','extra','symlink']) test(`T34 ${profile} catalog ${kind}`,()=> {
    const root=temp(); writeFileSync(join(root,'catalog'),'reviewed');
    const c={root,files:[{path:'catalog',mode:'100644',sha256:digest('reviewed')}]};
    if(kind==='missing') c.root=join(root,'missing');
    if(kind==='changed') writeFileSync(join(root,'catalog'),'changed');
    if(kind==='extra') writeFileSync(join(root,'extra'),'unexpected');
    if(kind==='symlink') symlinkSync('/etc/passwd',join(root,'link'));
    rejects(()=>catalogPreflight(c),'CATALOG_UNAVAILABLE',2);
  });
  test(`T37 ${profile}: no external reference`,()=>rejects(()=>loadControl({repo:'/tmp/unregistered',profile,control:'m2-test-no-such-control'}),'CONTROL_MISSING',2));
  for(const change of ['bytes','mode']) test(`T39 ${profile} ${change}`,()=> { const r=repo(), b=identity(r.request), dest=join(temp(),'snapshot'); snapshot(r.root,b.entries,dest); if(change==='bytes') writeFileSync(join(dest,'input'),'changed'); else chmodSync(join(dest,'input'),0o755); rejects(()=>checkSnapshot(dest,b.entries),'INPUT_CHANGED'); });
  test(`T40 ${profile}: actual output limit`,async()=> { const r=await execute(process.execPath,['-e','process.stdout.write("x".repeat(8192))'],{cwd:tmpdir(),env:gitEnv,limit:64}); assert.equal(r.error_code,null); assert.equal(Buffer.byteLength(r.stdout),64); rejects(()=>positive(r),'INCOMPLETE_RUN',2); });
  test(`T41 ${profile}: missing explicit audit`,()=>rejects(()=>audit(step({ok:true}),true),'AUDIT_UNAVAILABLE',2));
}
for(const kind of ['placeholder','stale']) {
  test(`T16 blueprint intended ${kind}`,()=>negative({exit_code:1,stderr:kind==='placeholder'?'unedited starter placeholder':'Unpublished edits'},kind));
  test(`T17 blueprint missing binary ${kind}`,()=>rejects(()=>negative({exit_code:1,stderr:'Cannot find zero CLI'},kind),'TOOL_UNAVAILABLE',2));
  test(`T18 blueprint unexpected acceptance ${kind}`,()=>rejects(()=>negative({exit_code:0,stderr:''},kind),'NEGATIVE_CONTROL'));
}
for(const kind of ['missing','skip']) test(`T19 blueprint ${kind}`,()=>rejects(()=>regression({exit_code:0,stdout:kind==='skip'?'ok 1 - required # SKIP':'ok 1 - different'},['required']),'REGRESSION_INCOMPLETE'));
test('T20 published actual public-case failure',()=>rejects(()=>cases({...step({ok:false,executed:true,failed:[{name:'ascii',detail:'got 2'}]}),exit_code:1},expected,publicBytes),'TEST_FAILED'));
test('strict JSON rejects unsafe number and trailing data',()=> { for(const s of ['{"x":1e999}','{"x":9007199254740992}','{}junk']) rejects(()=>json(s),'INVALID_RESULT'); assert.deepEqual(json('{"a":[{"b":"x\\\""},true,null]}'),{a:[{b:'x"'},true,null]}); });
test('CLI valid flags and no request environment surface',()=>assert.equal(args(['--repo','/tmp/demo','--profile','published','--sha','a'.repeat(40),'--control','review-v1']).profile,'published'));
test('actual ENOENT is blocked',async()=> { const r=await execute('/nonexistent-m2-tool',[],{cwd:tmpdir(),env:gitEnv}); rejects(()=>positive(r),'TOOL_UNAVAILABLE',2); });
// These are execution-plan doubles, explicitly not live ZeroLang evidence.
for(const profile of ['blueprint','published']) test(`T01 ${profile} complete fixed plan (simulated tools)`,async()=> {
  const work=temp(), source=join(work,'snapshot'), project=join(work,'project'), calls=[];
  mkdirSync(source); mkdirSync(join(source,'scripts'));
  const put=(base,path,bytes)=> { const parts=path.split('/'); parts.pop(); mkdirSync(join(base,...parts),{recursive:true}); writeFileSync(join(base,path),bytes); };
  const contents={
    'scripts/zero-gate.mjs':'reviewed',
    'scripts/lib/strict-json.mjs':'reviewed',
    '.modulator/pack.json':'reviewed',
    'package.json':'reviewed-root-package',
    'templates/project/package.json':'reviewed-project-template-package',
  };
  const files=Object.entries(contents).map(([path,bytes])=>({path,sha256:digest(bytes)}));
  for(const [path,bytes] of Object.entries(contents)) put(source,path,bytes);
  for(const path of ['leaf.hex','stale.hex','spec-intent.md','tests.json']) put(source,'regression/fixtures/double-length/'+path,readFileSync(new URL(path,fixture)));
  const materialize=base=> { put(base,'app','fixture only'); put(base,'current.json',JSON.stringify({digest:'sha256:'+'a'.repeat(64)})); put(base,'project.json','{}'); put(base,'intent.md','fixture'); put(base,'tests/public.json',publicBytes); put(base,'revisions/example','fixture'); };
  if(profile==='published') materialize(source);
  const fakeStep=async(id,tool,argv,cwd,mode)=> {
    calls.push({id,tool,argv,cwd,mode});
    if(id==='bootstrap') {
      materialize(project);
      put(project,'scripts/zero-gate.mjs',contents['scripts/zero-gate.mjs']);
      put(project,'scripts/lib/strict-json.mjs',contents['scripts/lib/strict-json.mjs']);
      put(project,'.modulator/pack.json',contents['.modulator/pack.json']);
      put(project,'package.json',contents['templates/project/package.json']);
    }
    if(id==='regression') return {...step({}),stdout:'ok 1 - baseline\n'};
    if(id==='placeholder') return {exit_code:1,stderr:'unedited starter placeholder'};
    if(id==='stale') return {exit_code:1,stderr:'Unpublished edits'};
    if(id==='npm-test' || id.startsWith('gate-')) return step(good(project));
    if(id==='public-cases') return step(report);
    if(id==='receipt') return step({ok:true,code:'verified',revision:'sha256:'+'a'.repeat(64),receipt_digest:'sha256:'+'d'.repeat(64),ranges:1,cases:3});
    if(id==='demo-sha') return {...step({}),stdout:'b'.repeat(40)+'\n'};
    return step({ok:true});
  };
  const result=await plan({request:{profile},ref:{files,policy:{...policy,regression_names:['baseline']}},snapshot:source,work,step:fakeStep,evaluateReceipt:()=>fakeStep('receipt')});
  assert.equal(result.audit_available,false);
  assert.ok(calls.some(c=>c.id==='gate-full' && c.mode==='full'));
  assert.ok(calls.some(c=>c.id==='gate-compact' && c.mode==='compact'));
  assert.ok(calls.some(c=>c.tool==='npm' && c.argv.join(' ')==='test'));
  assert.equal(calls.some(c=>c.id==='publish'),profile==='blueprint');
  assert.equal(result.demo_commit_oid,profile==='blueprint'?'b'.repeat(40):null);
});
for(const kind of ['matches-root-instead-of-template','mutated-bytes','missing-template-in-controls']) test(`M2.1.3 blueprint demo package.json template check (${kind})`,async()=> {
  const work=temp(), source=join(work,'snapshot'), project=join(work,'project');
  mkdirSync(source); mkdirSync(join(source,'scripts'));
  const put=(base,path,bytes)=> { const parts=path.split('/'); parts.pop(); mkdirSync(join(base,...parts),{recursive:true}); writeFileSync(join(base,path),bytes); };
  const rootBytes='{"name":"root-repo-pkg","scripts":{"test":"node scripts/check-blueprint.mjs"}}\n';
  const templateBytes='{"name":"project-template-pkg","scripts":{"test":"node scripts/zero-gate.mjs"}}\n';
  assert.notEqual(digest(rootBytes),digest(templateBytes),'root and template fixture bytes must differ');
  const contents={
    'scripts/zero-gate.mjs':'reviewed',
    'scripts/lib/strict-json.mjs':'reviewed',
    '.modulator/pack.json':'reviewed',
    'package.json':rootBytes,
    'templates/project/package.json':templateBytes,
  };
  const files=Object.entries(contents)
    .filter(([path])=>!(kind==='missing-template-in-controls' && path==='templates/project/package.json'))
    .map(([path,bytes])=>({path,sha256:digest(bytes)}));
  for(const [path,bytes] of Object.entries(contents)) put(source,path,bytes);
  for(const path of ['leaf.hex','stale.hex','spec-intent.md','tests.json']) put(source,'regression/fixtures/double-length/'+path,readFileSync(new URL(path,fixture)));
  const fakeStep=async(id)=> {
    if(id==='regression') return {...step({}),stdout:'ok 1 - baseline\n'};
    if(id==='bootstrap') {
      put(project,'scripts/zero-gate.mjs',contents['scripts/zero-gate.mjs']);
      put(project,'scripts/lib/strict-json.mjs',contents['scripts/lib/strict-json.mjs']);
      put(project,'.modulator/pack.json',contents['.modulator/pack.json']);
      const demoPkg=kind==='mutated-bytes'?'{"name":"drifted"}\n':rootBytes;
      put(project,'package.json',demoPkg);
      return step({ok:true});
    }
    assert.fail(`unexpected step after bootstrap drift: ${id}`);
  };
  await assert.rejects(plan({request:{profile:'blueprint'},ref:{files,policy:{...policy,regression_names:['baseline']}},snapshot:source,work,step:fakeStep}),e=>e.reason==='CONTROL_DRIFT' && e.exit===2);
});
test('M2.1.3 compareControls pins templates/project/package.json automatically',()=> {
  const base=[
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
  ].map(path=>({path,mode:'100644',sha256:digest(path)}));
  compareControls({files:base},structuredClone(base),'blueprint');
  const withoutTemplate=base.filter(e=>e.path!=='templates/project/package.json');
  rejects(()=>compareControls({files:withoutTemplate},structuredClone(base),'blueprint'),'CONTROL_DRIFT',2);
  const drifted=structuredClone(base);
  drifted.find(e=>e.path==='templates/project/package.json').sha256=digest('tampered');
  rejects(()=>compareControls({files:base},drifted,'blueprint'),'CONTROL_DRIFT',2);
});
test('T06 published missing tracked receipt is blocked (plan double)',async()=> { const work=temp(),source=join(work,'snapshot'); mkdirSync(source); await assert.rejects(plan({request:{profile:'published'},ref:{policy},snapshot:source,work,step:()=>assert.fail('must not execute')}),e=>e.reason==='UNSUPPORTED_INPUT'); });

// M2.2 Phase 2: Runner evidence hardening tests
test('M2.2.2 post-run identity converts moved .git and moved repo into INPUT_CHANGED (1), preserving INCOMPLETE_RUN', t => {
  const r1 = repo();
  t.after(() => rmSync(r1.root, { recursive: true, force: true }));
  identity(r1.request, true);
  renameSync(join(r1.root, '.git'), join(r1.root, '.git-moved'));
  rejects(() => identity(r1.request, false), 'INPUT_CHANGED', 1);

  const r2 = repo();
  const movedRoot = r2.root + '-moved';
  t.after(() => rmSync(movedRoot, { recursive: true, force: true }));
  identity(r2.request, true);
  renameSync(r2.root, movedRoot);
  rejects(() => identity(r2.request, false), 'INPUT_CHANGED', 1);

  const r3 = repo();
  t.after(() => rmSync(r3.root, { recursive: true, force: true }));
  rejects(() => withDeadline(() => identity(r3.request, false), { ms: 0 }), 'INCOMPLETE_RUN', 2);
});

test('M2.2.2 plan saves raw demo Buffer files (public.json after public-cases) and returns demo_project_path and demo_bootstrap_hashes', async t => {
  const work = temp(), source = join(work, 'snapshot'), project = join(work, 'project');
  t.after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(source); mkdirSync(join(source, 'scripts'));
  const put = (base, p, bytes) => { const parts = p.split('/'); parts.pop(); mkdirSync(join(base, ...parts), { recursive: true }); writeFileSync(join(base, p), bytes); };
  const contents = {
    'scripts/zero-gate.mjs': 'reviewed-gate\n',
    'scripts/lib/strict-json.mjs': 'reviewed-strict\n',
    '.modulator/pack.json': '{"reviewed":true}\n',
    'package.json': '{"name":"root"}\n',
    'templates/project/package.json': '{"name":"template"}\n',
  };
  const files = Object.entries(contents).map(([p, bytes]) => ({ path: p, sha256: digest(bytes) }));
  for (const [p, bytes] of Object.entries(contents)) put(source, p, bytes);
  for (const p of ['leaf.hex', 'stale.hex', 'spec-intent.md', 'tests.json']) put(source, 'regression/fixtures/double-length/' + p, readFileSync(new URL(p, fixture)));

  const currentRaw = Buffer.from(JSON.stringify({ schema: 'zerolang-current-v1', digest: 'sha256:' + 'a'.repeat(64) }, null, 2) + '\n');
  const publicRaw = Buffer.from(publicBytes);
  const events = [];
  const saved = new Map();
  const fakeStep = async (id, tool, argv, cwd, mode) => {
    events.push('step:' + id);
    if (id === 'bootstrap') {
      put(project, 'app', 'fixture');
      put(project, 'current.json', currentRaw);
      put(project, 'project.json', '{}');
      put(project, 'intent.md', 'fixture');
      put(project, 'tests/public.json', publicRaw);
      put(project, 'revisions/example', 'fixture');
      put(project, 'scripts/zero-gate.mjs', contents['scripts/zero-gate.mjs']);
      put(project, 'scripts/lib/strict-json.mjs', contents['scripts/lib/strict-json.mjs']);
      put(project, '.modulator/pack.json', contents['.modulator/pack.json']);
      put(project, 'package.json', contents['templates/project/package.json']);
    }
    if (id === 'regression') return { ...step({}), stdout: 'ok 1 - baseline\n' };
    if (id === 'placeholder') return { exit_code: 1, stderr: 'unedited starter placeholder' };
    if (id === 'stale') return { exit_code: 1, stderr: 'Unpublished edits' };
    if (id === 'npm-test' || id.startsWith('gate-')) return step(good(project));
    if (id === 'public-cases') return step(report);
    if (id === 'receipt') return step({ ok: true, code: 'verified', revision: 'sha256:' + 'a'.repeat(64), receipt_digest: 'sha256:' + 'd'.repeat(64), ranges: 1, cases: 3 });
    if (id === 'demo-sha') return { ...step({}), stdout: 'b'.repeat(40) + '\n' };
    return step({ ok: true });
  };
  const save = (relPath, bytes) => {
    events.push('save:' + relPath);
    assert.equal(Buffer.isBuffer(bytes), true, `${relPath} must be saved as raw Buffer`);
    saved.set(relPath, Buffer.from(bytes));
  };

  const result = await plan({ request: { profile: 'blueprint' }, ref: { files, policy: { ...policy, regression_names: ['baseline'] } }, snapshot: source, work, step: fakeStep, save });
  assert.equal(result.demo_project_path, project);
  assert.deepEqual(result.demo_bootstrap_hashes, {
    'scripts/zero-gate.mjs': digest(contents['scripts/zero-gate.mjs']),
    'scripts/lib/strict-json.mjs': digest(contents['scripts/lib/strict-json.mjs']),
    '.modulator/pack.json': digest(contents['.modulator/pack.json']),
    'package.json': digest(contents['templates/project/package.json']),
  });
  assert.deepEqual(saved.get('demo/current-before.json'), currentRaw);
  assert.deepEqual(saved.get('demo/public.json'), publicRaw);
  assert.deepEqual(saved.get('demo/current-after.json'), currentRaw);
  assert.ok(events.indexOf('save:demo/public.json') > events.indexOf('step:public-cases'), 'demo/public.json must be read and saved after public-cases');
  assert.ok(events.indexOf('save:demo/current-before.json') < events.indexOf('step:receipt'));
  assert.ok(events.indexOf('save:demo/current-after.json') > events.indexOf('step:demo-sha'));
});

function makeSimulatedRunnerFixture(t, overrides = {}) {
  const evidence = temp(), repoDir = temp();
  t.after(() => rmSync(evidence, { recursive: true, force: true }));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  const before = { commit_oid: 'a'.repeat(40), tree_oid: 'b'.repeat(40), input_digest: digest('inputs'), entries: [] };
  const ref = {
    evidence_root: evidence,
    repo_id: 'synthetic-runner',
    policy_id: 'synthetic-policy',
    policy_digest: digest('policy'),
    toolchain_digest: digest('tools'),
    controls_digest: digest('controls'),
    files: [
      { path: 'scripts/zero-gate.mjs', mode: '100755', sha256: digest('gate') },
      { path: '.modulator/pack.json', mode: '100644', sha256: digest('pack') },
    ],
    catalog: { id: 'synthetic-cat' },
    tools: {
      npm: { path: '/fake/npm', version: '11.21.3' },
      zero: { path: '/fake/zero', version: '0.20.0', target: 'linux-x86_64' },
    },
  };
  const run = createRunner({
    launchIdentity: () => {},
    loadControl: () => ref,
    identity: () => before,
    compareControls: () => {},
    toolsPreflight: () => {},
    snapshot: (_r, _e, dest) => mkdirSync(dest),
    checkSnapshot: () => {},
    environment: () => ({}),
    execute: async (tool, argv) => ({
      exit_code: 0, signal: null, incomplete: false, unavailable: false, cleanup_verified: true,
      stdout: argv[0] === '--version' ? (tool === '/fake/npm' ? '11.21.3\n' : 'zero 0.20.0 (linux-x86_64)\n') : '{"ok":true,"total_scanned":1}\n',
      stderr: '', duration_ms: 1, started_utc: '2026-01-15T10:00:00.000Z', finished_utc: '2026-01-15T10:00:00.001Z',
    }),
    plan: async ({ save }) => {
      save('demo/public.json', Buffer.from('{"cases":[{"name":"empty","stdin_hex":"","stdout":"0\\n","exit":0}]}\n'));
      return { demo_commit_oid: 'c'.repeat(40) };
    },
    ...overrides,
  });
  return { evidence, repoDir, before, run };
}

test('M2.2.2 verify-runner saves raw Buffer bytes, sets runner_version m2.2.0, and removes .lock before final manifest', async t => {
  const rawBuf = Buffer.from('{"cases":[{"name":"empty","stdin_hex":"","stdout":"0\\n","exit":0}]}\n');
  const { evidence, repoDir, before, run } = makeSimulatedRunnerFixture(t, {
    plan: async ({ save }) => {
      save('demo/public.json', rawBuf);
      return { demo_commit_oid: 'c'.repeat(40) };
    },
  });
  const res = await run(['--repo', repoDir, '--profile', 'blueprint', '--sha', before.commit_oid, '--control', 'fixture']);
  assert.equal(res.verdict, 'VERIFIED');
  assert.equal(res.exit_code, 0);
  const runDir = join(evidence, res.run_id);
  assert.equal(existsSync(join(runDir, '.lock')), false, '.lock must be removed before rename');
  assert.equal(existsSync(join(runDir, 'manifest.pending')), false);
  assert.equal(existsSync(join(runDir, 'manifest.json')), true);

  const savedBytes = readFileSync(join(runDir, 'demo/public.json'));
  assert.deepEqual(savedBytes, rawBuf, 'Buffer must be written as raw bytes, not JSON.stringify(Buffer)');
  const manifest = JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.producer.runner_version, 'm2.2.0');
  const pubArtifact = manifest.artifacts.find(a => a.path === 'demo/public.json');
  assert.equal(pubArtifact.size_bytes, rawBuf.length);
  assert.equal(pubArtifact.sha256, digest(rawBuf));
});

test('M2.2.2 verify-runner does not write manifest.json if .lock cannot be removed', async t => {
  const fixedId = '11111111-2222-4333-8444-555555555555';
  let evidenceDir;
  const { evidence, repoDir, before, run } = makeSimulatedRunnerFixture(t, {
    randomUUID: () => fixedId,
    plan: async () => {
      // Remove .lock prematurely so unlinkSync fails before renameSync.
      unlinkSync(join(evidenceDir, fixedId, '.lock'));
      return { demo_commit_oid: 'c'.repeat(40) };
    },
  });
  evidenceDir = evidence;
  const res = await run(['--repo', repoDir, '--profile', 'blueprint', '--sha', before.commit_oid, '--control', 'fixture']);
  assert.equal(res.verdict, 'BLOCKED');
  assert.equal(res.reason, 'EVIDENCE_INCOMPLETE');
  assert.equal(res.exit_code, 2);
  assert.equal(res.evidence_relpath, null);
  assert.equal(existsSync(join(evidence, fixedId, 'manifest.json')), false, 'manifest.json must not exist if .lock unlink fails');
});

for (const withChecks of [false, true]) {
  test(`M2.2.2 T26 runner rejects colliding run_id without overwriting existing run (withChecks=${withChecks})`, async t => {
    const fixedId = '22222222-3333-4444-8555-666666666666';
    const { evidence, repoDir, before, run } = makeSimulatedRunnerFixture(t, {
      randomUUID: () => fixedId,
    });
    const existingDir = join(evidence, fixedId);
    mkdirSync(existingDir, { mode: 0o700 });
    const oldManifest = '{"preserved":"original-manifest"}\n';
    const oldChecks = '{"preserved":"original-checks"}\n';
    writeFileSync(join(existingDir, 'manifest.json'), oldManifest, { mode: 0o600 });
    if (withChecks) writeFileSync(join(existingDir, 'checks.json'), oldChecks, { mode: 0o600 });

    const res = await run(['--repo', repoDir, '--profile', 'blueprint', '--sha', before.commit_oid, '--control', 'fixture']);
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.reason, 'RUN_CONFLICT');
    assert.equal(res.exit_code, 2);
    assert.equal(res.run_id, null);
    assert.equal(res.evidence_relpath, null);
    assert.equal(readFileSync(join(existingDir, 'manifest.json'), 'utf8'), oldManifest);
    if (withChecks) assert.equal(readFileSync(join(existingDir, 'checks.json'), 'utf8'), oldChecks);
    else assert.equal(existsSync(join(existingDir, 'checks.json')), false);
  });
}

test('M2.2.2 T26 EEXIST thrown inside plan remains INCOMPLETE_RUN (2), not RUN_CONFLICT', async t => {
  const { repoDir, before, run } = makeSimulatedRunnerFixture(t, {
    plan: async () => { throw Object.assign(new Error('already exists'), { code: 'EEXIST' }); },
  });
  const res = await run(['--repo', repoDir, '--profile', 'blueprint', '--sha', before.commit_oid, '--control', 'fixture']);
  assert.equal(res.verdict, 'BLOCKED');
  assert.equal(res.reason, 'INCOMPLETE_RUN');
  assert.equal(res.exit_code, 2);
});
