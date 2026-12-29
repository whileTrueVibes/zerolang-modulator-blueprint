import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { mkdtempSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fail, outside } from './runner-core.mjs';
const budgets = new AsyncLocalStorage();
export function withDeadline(task, { ms = 600000, signal, now = () => performance.now() } = {}) {
  return budgets.run({ end: now() + ms, now, signal }, task);
}
export function remaining(cap = 120000) {
  const b = budgets.getStore();
  if (!b) return cap;
  const left = b.end - b.now();
  if (left <= 0 || b.signal?.aborted) fail('INCOMPLETE_RUN');
  return Math.max(1, Math.min(cap, Math.floor(left)));
}
export const checkpoint = () => { remaining(); };
const owned = new WeakMap();
export function createWorkspace(source, evidenceRoot) {
  checkpoint();
  const base = realpathSync(tmpdir());
  if (!outside(source, base) || !outside(evidenceRoot, base)) fail('CONTROL_DRIFT');
  const path = mkdtempSync(join(base, 'zero-runner-'));
  const stat = lstatSync(path);
  const handle = Object.freeze({path});
  owned.set(handle, {dev:stat.dev, ino:stat.ino});
  return handle;
}
export function cleanupWorkspace(handle) {
  if (!handle) return;
  const expected = owned.get(handle);
  if (!expected) fail('CLEANUP_FAILED');
  let stat;
  try { stat = lstatSync(handle.path); } catch (e) { if (e.code === 'ENOENT') { owned.delete(handle); return; } throw e; }
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(handle.path) !== handle.path || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.uid !== process.getuid()) fail('CLEANUP_FAILED');
  // rm removes symlinks as entries; it does not traverse their targets.
  // No glob, request-supplied deletion path, or previous-run workspace is used.
  try { rmSync(handle.path, {recursive:true,force:false,maxRetries:0}); } catch { fail('CLEANUP_FAILED'); }
  owned.delete(handle);
}
