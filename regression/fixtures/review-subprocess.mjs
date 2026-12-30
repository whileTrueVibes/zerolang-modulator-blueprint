// Reviewed, dependency-free Linux fixture. No network, credentials or env dump.
// Every long-lived process self-terminates after eight seconds as a final guard.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const [mode, work, nonce] = process.argv.slice(2);
function self() {
  const raw=readFileSync('/proc/self/stat','utf8'), end=raw.lastIndexOf(')');
  const fields=raw.slice(end+2).trim().split(/\s+/);
  return {pid:process.pid,ppid:Number(fields[1]),group:Number(fields[2]),start:fields[19]};
}
if (mode === 'environment') {
  process.stdout.write(JSON.stringify({
    markerPresent:Object.hasOwn(process.env,'M212_INHERITANCE_MARKER'),
    homeMatches:process.env.HOME===join(work,'home'),
    tmpMatches:process.env.TMPDIR===join(work,'tmp'),
    pathMatches:process.env.PATH===join(work,'bin')+':/usr/bin:/bin',
    optionsAbsent:!Object.hasOwn(process.env,'NODE_OPTIONS'),
    selfStarted:true,
  })+'\n');
} else if (mode === 'tree' || mode === 'descendant') {
  if (!/^[a-f0-9-]{36}$/.test(nonce)) throw Error('invalid test nonce');
  const expiry=setTimeout(()=>process.exit(0),8000);
  if (mode === 'descendant') {
    writeFileSync(join(work,'descendant-ready.json'),JSON.stringify({nonce,process:self()}),{flag:'wx',mode:0o600});
  } else {
    const descendant=spawn(process.execPath,[fileURLToPath(import.meta.url),'descendant',work,nonce],{shell:false,detached:false,env:process.env,stdio:['ignore','ignore','ignore']});
    descendant.once('error',()=>process.exit(3));
    const poll=setInterval(()=>{
      const path=join(work,'descendant-ready.json');
      if (!existsSync(path)) return;
      let report;try{report=JSON.parse(readFileSync(path,'utf8'));}catch{return;}
      if (report.nonce!==nonce || report.process.pid!==descendant.pid) return;
      clearInterval(poll);
      writeFileSync(join(work,'ready.json'),JSON.stringify({nonce,parent:self(),descendant:report.process}),{flag:'wx',mode:0o600});
    },10);
    // On normal expiry, reap the still-owned direct child. Runner cancellation
    // uses its own detached group and does not depend on this fixture cleanup.
    clearTimeout(expiry);
    setTimeout(()=>{clearInterval(poll);descendant.kill('SIGKILL');descendant.once('close',()=>process.exit(0));setTimeout(()=>process.exit(0),250);},8000);
  }
} else {
  throw Error('unsupported fixture mode');
}
