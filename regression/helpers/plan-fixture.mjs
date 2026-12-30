// Synthetic plan inputs. These never authenticate a real ZeroLang receipt.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { digest } from '../../scripts/lib/runner-core.mjs';
export const receipt = {ok:true,code:'verified',revision:'sha256:'+'a'.repeat(64),receipt_digest:'sha256:'+'b'.repeat(64),ranges:1,cases:3};
export const output = data => ({exit_code:0,signal:null,stdout:JSON.stringify(data),stderr:'',incomplete:false});
export function fixture(profile='blueprint', overrides={}) {
  const work=mkdtempSync(join(tmpdir(),'m211-plan-')), snapshot=join(work,'snapshot'), project=join(work,'project'), calls=[];
  const put=(base,path,data)=> { mkdirSync(dirname(join(base,path)),{recursive:true}); writeFileSync(join(base,path),data); };
  const base=new URL('../fixtures/double-length/',import.meta.url);
  const expected=JSON.parse(readFileSync(new URL('tests.json',base))).cases;
  const contents={
    'scripts/zero-gate.mjs':'reviewed',
    'scripts/lib/strict-json.mjs':'reviewed',
    '.modulator/pack.json':'reviewed',
    'package.json':'reviewed-root-package',
    'templates/project/package.json':'reviewed-project-template-package',
  };
  const files=Object.entries(contents).map(([path,data])=>({path,sha256:digest(data)}));
  for(const [path,data] of Object.entries(contents)) put(snapshot,path,data);
  for(const path of ['leaf.hex','stale.hex','spec-intent.md','tests.json']) put(snapshot,'regression/fixtures/double-length/'+path,readFileSync(new URL(path,base)));
  const materialize=where=> { for(const [path,data] of Object.entries({'app':'fixture','current.json':JSON.stringify({digest:receipt.revision}),'project.json':'{}','intent.md':'fixture','tests/public.json':JSON.stringify({cases:expected}),'revisions/example':'fixture'})) put(where,path,data); };
  if(profile==='published') materialize(snapshot);
  const step=async(id,tool,argv,cwd,mode)=> {
    calls.push({id,tool,argv,cwd,mode});
    if(id==='bootstrap') {
      materialize(project);
      put(project,'scripts/zero-gate.mjs',contents['scripts/zero-gate.mjs']);
      put(project,'scripts/lib/strict-json.mjs',contents['scripts/lib/strict-json.mjs']);
      put(project,'.modulator/pack.json',contents['.modulator/pack.json']);
      put(project,'package.json',contents['templates/project/package.json']);
    }
    if(id in overrides) return typeof overrides[id]==='function' ? overrides[id]({project,calls}) : overrides[id];
    if(id==='regression') return {...output({}),stdout:'ok 1 - baseline\n'};
    if(id==='placeholder' || id==='stale') return {exit_code:1,stderr:id==='stale'?'Unpublished edits':'unedited starter placeholder'};
    if(id==='npm-test' || id.startsWith('gate-')) return output({ok:true,gate:'zero-gate/v0.2.0',receipt_contract_version:1,revision:receipt.revision,receipt_digest:receipt.receipt_digest,project,receipt:'verified',verified_ranges:1,recorded_cases:3,unsafe_bytes:0});
    if(id==='public-cases') return output({ok:true,executed:true,recorded_cases:3,cases:expected.map(c=>({name:c.name,ok:true}))});
    if(id==='receipt') return output(receipt);
    if(id==='demo-sha') return {...output({}),stdout:'c'.repeat(40)+'\n'};
    return output({ok:true});
  };
  return {request:{profile},ref:{files,policy:{cases:expected,verified_ranges:1,require_audit:false,regression_names:['baseline']}},snapshot,work,step,calls,cleanup:()=>rmSync(work,{recursive:true,force:true})};
}
