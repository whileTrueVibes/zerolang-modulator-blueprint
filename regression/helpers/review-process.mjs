import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
export function proc(pid) {
  if (!Number.isSafeInteger(pid) || pid<2) throw Error('invalid test pid');
  try {
    const raw=readFileSync(`/proc/${pid}/stat`,'utf8'),end=raw.lastIndexOf(')');
    const f=raw.slice(end+2).trim().split(/\s+/);
    return {pid,ppid:Number(f[1]),group:Number(f[2]),start:f[19],state:f[0]};
  } catch(e) {if(e.code==='ENOENT'||e.code==='ESRCH')return null;throw e;}
}
export function sameProcess(expected,actual) {
  return !!actual && expected.pid===actual.pid && expected.start===actual.start && expected.group===actual.group;
}
export function stopped(expected) {
  const actual=proc(expected.pid);
  return !sameProcess(expected,actual) || actual.state==='Z' || actual.state==='X';
}
export function validateReadiness(report,nonce,testProcess) {
  if(report?.nonce!==nonce) throw Error('readiness nonce mismatch');
  const {parent,descendant}=report;
  for(const p of [parent,descendant]) {
    if(!p||!Number.isSafeInteger(p.pid)||p.pid<2||!Number.isSafeInteger(p.group)||!/^[0-9]+$/.test(p.start))throw Error('invalid readiness process identity');
  }
  if(parent.pid===testProcess.pid || descendant.pid===testProcess.pid || parent.pid===descendant.pid || parent.ppid!==testProcess.pid ||
     parent.group!==parent.pid || descendant.group!==parent.group || descendant.ppid!==parent.pid || parent.group===testProcess.group)throw Error('fixture does not own an isolated process group');
  return report;
}
export async function until(check, milliseconds, message) {
  const end=performance.now()+milliseconds;
  while(performance.now()<end) {const value=check();if(value)return value;await delay(10);}
  throw Error(message);
}
// Teardown only: never signal a group unless an original, birth-identified
// fixture member still belongs to it. Refuse own/test group and stale PID reuse.
export function stopOwnedGroup(report,nonce) {
  validateReadiness(report,nonce,proc(process.pid));
  if (![report.parent,report.descendant].some(p=>sameProcess(p,proc(p.pid))&&!stopped(p)))return;
  try{process.kill(-report.parent.group,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw e;}
}
