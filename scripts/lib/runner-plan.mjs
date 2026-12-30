import { readFileSync, copyFileSync, cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { checkpoint } from './runner-lifecycle.mjs';
import {
  fail, positive, completed, negative, gate, cases, audit, regression,
  digest, json, receiptIdentity, gateModes, checkGateReceipt,
} from './runner-core.mjs';

export async function plan({ request, ref, snapshot, work, step, evaluateReceipt, save }) {
  checkpoint();
  const project = join(work, 'project');
  const demo_bootstrap_hashes = {};
  const zero = (id, args, cwd = project, mode = 'full') => step(id, 'zero', args, cwd, mode);
  const directGate = (id, cwd = project, mode = 'full') => step(id, 'node', [join(snapshot, 'scripts/zero-gate.mjs'), cwd], cwd, mode);
  const command = async (id, tool, args, cwd = project) => { const r = await step(id,tool,args,cwd); completed(r); if (r.exit_code !== 0) fail('PROCESS_FAILED',1); return r; };
  if (request.profile === 'blueprint') {
    regression(await step('regression','node',['--test','--test-isolation=none','--test-reporter=tap','regression/public-results.test.mjs'], snapshot),ref.policy.regression_names);
    await command('bootstrap','bash',[join(snapshot,'scripts/init-zerolang-modulator.sh'),project],work);
    for (const [dest, src] of [['scripts/zero-gate.mjs','scripts/zero-gate.mjs'],['scripts/lib/strict-json.mjs','scripts/lib/strict-json.mjs'],['.modulator/pack.json','.modulator/pack.json'],['package.json','templates/project/package.json']]) {
      const expectedHash = ref.files.find(e => e.path === src)?.sha256;
      if (!expectedHash) fail('CONTROL_DRIFT');
      const actualHash = digest(readFileSync(join(project,dest)));
      if (actualHash !== expectedHash) fail('CONTROL_DRIFT');
      demo_bootstrap_hashes[dest] = actualHash;
    }
    for (const adapter of ['agy','codex']) await command('validate-'+adapter,'modulator',['rule','validate',join(project,'.modulator/pack.json'),'--repo',project,'--adapter',adapter]);
    negative(await step('placeholder','npm',['test'],project),'placeholder');
    for (const path of ['leaf.hex','spec-intent.md','tests.json']) copyFileSync(join(snapshot,'regression/fixtures/double-length',path),join(project,path));
    for (const cmd of ['verify-leaf','fmt','lint']) await command(cmd,'zero',[cmd,'--file',join(project,'leaf.hex')]);
    positive(await zero('publish',['write','--project',project,'--range','leaf_main','--leaf-file',join(project,'leaf.hex'),'--intent-file',join(project,'spec-intent.md'),'--tests-file',join(project,'tests.json')]));
  } else {
    for (const path of ['app','current.json','project.json','intent.md','tests/public.json','revisions']) if (!existsSync(join(snapshot,path))) fail('UNSUPPORTED_INPUT',2,{missing:path});
    // Without an isolated evaluator (deferred to M3) or controlled synthetic test double, published fails closed.
    if (typeof evaluateReceipt !== 'function') fail('EVALUATOR_UNAVAILABLE');
    cpSync(snapshot,project,{recursive:true,errorOnExist:true,force:false,filter:()=>{checkpoint();return true;}});
  }
  const currentBeforeBytes = readFileSync(join(project,'current.json'));
  save?.('demo/current-before.json', currentBeforeBytes);
  const current = json(currentBeforeBytes);
  const receiptStep = request.profile === 'published'
    ? await evaluateReceipt(project)
    : await zero('receipt',['receipt','--project',project]);
  const receipt = receiptIdentity(receiptStep, current, ref.policy);
  // Diagnose public failures independently; never replace a failing gate with a
  // successful diagnostic. Keep both raw observations even when npm fails.
  const npm = await step('npm-test','npm',['test'],project);
  const full = await directGate('gate-full');
  const compact = await directGate('gate-compact',project,'compact');
  const test = await zero('public-cases',['test','--project',project]);
  completed(npm); completed(full); completed(compact);
  const publicBytes = readFileSync(join(project,'tests/public.json'));
  save?.('demo/public.json', publicBytes);
  cases(test,ref.policy.cases,publicBytes);
  completed(npm);
  if (compact.exit_code !== 0 && /Unpublished edits/.test(full.stderr + npm.stderr)) fail('TEST_FAILED',1);
  gateModes(full, compact, ref.policy, project, receipt);
  if (/Unpublished edits/.test(full.stderr + npm.stderr)) fail('TEST_FAILED',1);
  if (npm.exit_code !== 0) fail('PROCESS_FAILED',1);
  // npm writes its lifecycle banner before the reviewed Gate's one-line report.
  const npmLines = npm.stdout.trimEnd().split('\n');
  const reports = npmLines.filter(line => line.trimStart().startsWith('{'));
  if (reports.length !== 1 || reports[0] !== npmLines.at(-1)) fail('GATE_CONTRACT', 1);
  checkGateReceipt(gate({...npm, stdout_bytes:undefined, stdout:reports[0]}, ref.policy, project), receipt);
  const audit_available = audit(await zero('audit',['verify','--project',project,'--full','--json']),ref.policy.require_audit);
  if (request.profile === 'blueprint') {
    const stale = join(work,'stale'); cpSync(project,stale,{recursive:true,filter:()=>{checkpoint();return true;}});
    copyFileSync(join(snapshot,'regression/fixtures/double-length/stale.hex'),join(stale,'leaf.hex'));
    await command('stale-lint','zero',['lint','--file',join(stale,'leaf.hex')],stale);
    negative(await step('stale','npm',['test'],stale),'stale');
    // Identity is confined to the disposable demo, never the source repository.
    await command('demo-add','git',['add','-A']);
    await command('demo-commit','git',['-c','user.name=M2 fixture','-c','user.email=m2-fixture@local','-c','commit.gpgsign=false','commit','-qm','Publish reviewed fixture']);
    checkGateReceipt(gate(await directGate('gate-after-commit'),ref.policy,project), receipt);
  }
  const demo = request.profile === 'blueprint' ? (await command('demo-sha','git',['rev-parse','HEAD'])).stdout.trim() : null;
  const currentAfterBytes = readFileSync(join(project,'current.json'));
  save?.('demo/current-after.json', currentAfterBytes);
  if (json(currentAfterBytes).digest !== receipt.revision) fail('RECEIPT_INVALID',1);
  return {
    audit_available,
    ...receipt,
    demo_commit_oid: demo,
    ...(request.profile === 'blueprint' ? { demo_project_path: project, demo_bootstrap_hashes } : {}),
  };
}
