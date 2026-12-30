#!/usr/bin/env node
import { mkdirSync, readFileSync, renameSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withDeadline, remaining, checkpoint, createWorkspace, cleanupWorkspace } from './lib/runner-lifecycle.mjs';
import { args, outcome, digest, fail, outside, completed, negative, toolVersion } from './lib/runner-core.mjs';
import { launchIdentity, identity, snapshot, checkSnapshot, execute, privateFile } from './lib/runner-io.mjs';
import { loadControl, compareControls, toolsPreflight, environment } from './lib/runner-controls.mjs';
import { plan } from './lib/runner-plan.mjs';
import { requireEvaluator } from './lib/runner-evaluator.mjs';
import { isEntrypoint } from './lib/entrypoint.mjs';
// Dependency injection is an in-process test seam, never a CLI/config option.
// The exported production run below is bound to these concrete services.
export function createRunner(overrides = {}, {deadlineMs = 600000, now} = {}) {
  const services = {launchIdentity, identity, snapshot, checkSnapshot, execute,
    loadControl, compareControls, toolsPreflight, environment, plan, randomUUID, ...overrides};
  return async function run(argv, {signal} = {}) {
    const abort = new AbortController();
    // Library callers can cancel an in-flight run without signalling the whole
    // embedding process. CLI cancellation still uses the existing OS handlers.
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, {once:true});
    if (signal?.aborted) cancel();
    try {
      return await withDeadline(() => runWithinDeadline(argv, abort), {ms:deadlineMs,signal:abort.signal,now});
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  };
  async function runWithinDeadline(argv, abort) {
  let request, ref, before, run_id = null, evidence_relpath = null, runDir, snapshotDir, work, workspace, final, details = null, sourceAfter = null;
  const started_utc = new Date().toISOString(), steps = [], artifacts = [];
  const cancel = () => abort.abort();
  process.once('SIGTERM',cancel); process.once('SIGINT',cancel);
  const save = (path, bytes) => {
    const data = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(typeof bytes === 'string' ? bytes : JSON.stringify(bytes, null, 2) + '\n', 'utf8');
    privateFile(join(runDir, path), data);
    artifacts.push({ path, size_bytes: data.length, sha256: digest(data) });
  };
  try {
    request = args(argv);
    services.launchIdentity(request);
    ref = services.loadControl(request);
    before = services.identity(request);
    services.compareControls(ref,before.entries,request.profile);
    // This production boundary is deliberately not dependency-injectable.
    // Published verification remains blocked in M2 (isolated worker deferred to M3);
    // a direct-receipt callback, evaluator field, or reference ready flag cannot open it.
    if (request.profile === 'published') requireEvaluator(request.profile);
    services.toolsPreflight(ref);
    mkdirSync(ref.evidence_root,{recursive:true,mode:0o700});
    if (realpathSync(ref.evidence_root) !== ref.evidence_root || !outside(request.repo,ref.evidence_root)) fail('CONTROL_DRIFT');
    const candidateId = services.randomUUID();
    const candidateDir = join(ref.evidence_root, candidateId);
    try { mkdirSync(candidateDir, { mode: 0o700 }); }
    catch (error) { if (error?.code === 'EEXIST') fail('RUN_CONFLICT', 2); throw error; }
    run_id = candidateId;
    runDir = candidateDir;
    privateFile(join(runDir,'.lock'),'running\n');
    evidence_relpath = run_id + '/manifest.json';
    workspace = createWorkspace(request.repo, ref.evidence_root);
    work = workspace.path;
    snapshotDir = join(work,'snapshot'); services.snapshot(request.repo,before.entries,snapshotDir);
    save('inputs.json',{files:before.entries,input_digest:before.input_digest});
    const env = services.environment(ref,work);
    save('environment.json',{platform:process.platform,arch:process.arch,tools:ref.tools,catalog:ref.catalog.id,preflight:'PASS',hook_trust:'unknown'});
    const step = async (id,tool,argv,cwd,mode='full') => {
      if (steps.some(s => s.id === id)) fail('INCOMPLETE_RUN');
      checkpoint();
      const r = await services.execute(ref.tools[tool].path,argv,{cwd,env:{...env,ZERO_OUTPUT:mode},timeout:remaining(),signal:abort.signal});
      // Never export credential-like content; retain no potentially sensitive log.
      if (/(?:-----BEGIN .*PRIVATE KEY|(?:authorization|access_token|api_key|password)\s*[:=]\s*\S+)/i.test(r.stdout+r.stderr)) fail('EVIDENCE_INCOMPLETE');
      const stdout_ref = 'steps/'+id+'/stdout.log', stderr_ref = 'steps/'+id+'/stderr.log';
      save(stdout_ref,r.stdout); save(stderr_ref,r.stderr);
      steps.push({id,check_id:id,status:r.exit_code === 0 && !r.incomplete && r.cleanup_verified !== false ? 'PASS':'FAIL',reason:r.cleanup_verified === false ? 'CLEANUP_FAILED' : null,exit_code:r.exit_code,signal:r.signal,duration_ms:r.duration_ms,started_utc:r.started_utc,finished_utc:r.finished_utc,stdout_ref,stderr_ref,expected_failure:['placeholder','stale'].includes(id)});
      if (['placeholder','stale'].includes(id)) { negative(r,id); steps.at(-1).status = 'PASS'; steps.at(-1).reason = 'EXPECTED_FAILURE'; }
      return r;
    };
    for (const name of ['npm','zero']) {
      const r = await step('version-'+name,name,['--version'],work); completed(r);
      toolVersion(name,r,ref.tools[name]);
    }
    const smoke = await step('catalog-smoke','zero',['catalog','search','--target','linux-x86_64','--q','length'],work); completed(smoke); if (smoke.exit_code !== 0) fail('CATALOG_UNAVAILABLE');
    checkpoint();
    details = await services.plan({request,ref,snapshot:snapshotDir,work,step,save});
    checkpoint();
    save('checks.json',details);
    final = outcome();
  } catch (error) { final = outcome(error); if (error.detail) process.stderr.write(JSON.stringify(error.detail)+'\n'); }
  finally {
    if (before) {
      try { checkpoint(); sourceAfter = services.identity(request,false); if (sourceAfter.commit_oid !== request.sha || sourceAfter.tree_oid !== before.tree_oid || sourceAfter.input_digest !== before.input_digest) fail('INPUT_CHANGED',1); if (snapshotDir) services.checkSnapshot(snapshotDir,before.entries); }
      catch (error) { final = outcome(error.reason ? error : {reason:'INPUT_CHANGED',exit:1}); }
    }
    try { cleanupWorkspace(workspace); } catch (error) { final = outcome(error); }
    process.removeListener('SIGTERM',cancel); process.removeListener('SIGINT',cancel);
    try { checkpoint(); } catch (error) { final = outcome(error); }
  }
  if (runDir) {
    try {
      if (!artifacts.some(a => a.path === 'checks.json')) save('checks.json',{result:final});
      const manifest = {schema_version:1,run_id,started_utc,finished_utc:new Date().toISOString(),source:{repo_id:ref.repo_id,profile:request.profile,commit_oid:request.sha,tree_oid:before.tree_oid,head_before:before.commit_oid,head_after:sourceAfter?.commit_oid??null,clean_before:true,clean_after:!!sourceAfter,input_digest:before.input_digest,demo_commit_oid:details?.demo_commit_oid??null},producer:{kind:'local',runner_version:'m2.2.0',runner_digest:digest(readFileSync(fileURLToPath(import.meta.url)))},controls:{policy_id:ref.policy_id,policy_digest:ref.policy_digest,controls_digest:ref.controls_digest,toolchain_digest:ref.toolchain_digest,baseline_status:'candidate',gate_digest:ref.files.find(e=>e.path==='scripts/zero-gate.mjs')?.sha256,pack_digest:ref.files.find(e=>e.path==='.modulator/pack.json')?.sha256},steps,artifacts,result:final,previous_run_id:null};
      privateFile(join(runDir,'manifest.pending'),JSON.stringify(manifest,null,2)+'\n');
      unlinkSync(join(runDir,'.lock'));
      renameSync(join(runDir,'manifest.pending'),join(runDir,'manifest.json'));
    } catch { final = outcome({reason:'EVIDENCE_INCOMPLETE',exit:2}); evidence_relpath = null; }
  }
  return {schema_version:1,run_id,...final,evidence_relpath};
  }
}
export const run = createRunner();
if (isEntrypoint(import.meta.url)) {
  const result = await run(process.argv.slice(2)); process.stdout.write(JSON.stringify(result)+'\n'); process.exitCode = result.exit_code;
}
