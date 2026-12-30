import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnershipController } from '../scripts/lib/process-ownership.mjs';
import { execute } from '../scripts/lib/runner-io.mjs';
import { completed } from '../scripts/lib/runner-core.mjs';
import { proc, stopped, until } from './helpers/review-process.mjs';

test('M02-D controlled ownership refuses signaling when leader PID or group identity mismatches', async () => {
  const signals = [];
  let phase = 'spawn';
  const own = { pid: process.pid, ppid: 1, group: 999, sid: 999, start: '10', state: 'S' };
  const fakeChildPid = 54321;
  const res = await execute(process.execPath, ['-e', 'setTimeout(()=>process.exit(0),200)'], {
    cwd: tmpdir(),
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    timeout: 60,
    _ownership: {
      readProc: pid => {
        if (pid === process.pid) return own;
        if (phase === 'spawn') {
          phase = 'reused';
          return { pid, ppid: process.pid, group: pid, sid: pid, start: '1000', state: 'S' };
        }
        // Simulate PID reused by an unrelated process with a different start time & ppid.
        return { pid, ppid: 1, group: pid, sid: pid, start: '9999', state: 'S' };
      },
      readUptimeTicks: () => '1500',
      listGroupMembers: () => [{ pid: fakeChildPid, ppid: 1, group: fakeChildPid, sid: fakeChildPid, start: '9999', state: 'S' }],
      kill: (target, sig) => { signals.push([target, sig]); },
      forceFinishMs: 50,
    },
  });
  assert.deepEqual(signals, [], 'must never signal when PID/birth identity mismatched');
  assert.equal(res.cleanup_verified, false, 'must record nonpassing cleanup when ownership cannot be verified');
  assert.equal(res.incomplete, true);
  assert.throws(() => completed(res), e => e.reason === 'CLEANUP_FAILED' && e.exit === 2);
});

test('M02-D controlled ownership refuses signaling when leader group equals runner group or descendant predates leader', async () => {
  for (const mode of ['own-group', 'predating-descendant']) {
    const signals = [];
    let readCount = 0;
    const own = { pid: process.pid, ppid: 1, group: 777, sid: 777, start: '10', state: 'S' };
    const res = await execute(process.execPath, ['-e', 'setTimeout(()=>process.exit(0),200)'], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      timeout: 60,
      _ownership: {
        readProc: pid => {
          if (pid === process.pid) return own;
          readCount++;
          if (mode === 'own-group') {
            return { pid, ppid: process.pid, group: own.group, sid: pid, start: '1000', state: 'S' };
          }
          if (readCount === 1) return { pid, ppid: process.pid, group: pid, sid: pid, start: '2000', state: 'S' };
          return null; // leader reaped
        },
        readUptimeTicks: () => '2500',
        listGroupMembers: pgid => mode === 'predating-descendant'
          ? [{ pid: pgid + 1, ppid: 1, group: pgid, sid: pgid, start: '1500', state: 'S' }]
          : [],
        kill: (target, sig) => { signals.push([target, sig]); },
        forceFinishMs: 50,
      },
    });
    assert.deepEqual(signals, [], `must never signal in ${mode}`);
    assert.equal(res.cleanup_verified, false, `must record nonpassing cleanup in ${mode}`);
    assert.throws(() => completed(res), e => e.reason === 'CLEANUP_FAILED' && e.exit === 2);
  }
});

test('M02-D D7 refuses signaling when post-reap group member has mismatched session (sid)', async () => {
  const signals = [];
  let reads = 0;
  const own = { pid: process.pid, ppid: 1, group: 777, sid: 777, start: '10', state: 'S' };
  const ctrl = createOwnershipController(60000, {
    readProc: pid => {
      if (pid === process.pid) return own;
      reads++;
      return reads === 1
        ? { pid: 60000, ppid: process.pid, group: 60000, sid: 60000, start: '2000', state: 'S' }
        : null;
    },
    readUptimeTicks: () => '2500',
    listGroupMembers: pgid => [{ pid: 60001, ppid: 1, group: pgid, sid: 99999, start: '2050', state: 'S' }],
    kill: (target, sig) => { signals.push([target, sig]); },
  });
  ctrl.markLeaderExited();
  const clean = await ctrl.finalizeCleanup({ waitMs: 50 });
  assert.deepEqual(signals, [], 'must send 0 signals when member session does not match birth sid');
  assert.equal(clean.cleanup_verified, false);
  assert.equal(clean.cleanup_reason, 'descendant_identity_mismatch');

  // Verify end-to-end execute() -> completed() maps D7 session mismatch to CLEANUP_FAILED exit 2.
  const execSignals = [];
  let execReads = 0;
  const res = await execute(process.execPath, ['-e', 'process.exit(0)'], {
    cwd: tmpdir(),
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    timeout: 5000,
    _ownership: {
      readProc: pid => {
        if (pid === process.pid) return own;
        execReads++;
        return execReads === 1
          ? { pid, ppid: process.pid, group: pid, sid: pid, start: '2000', state: 'S' }
          : null;
      },
      readUptimeTicks: () => '2500',
      listGroupMembers: pgid => [{ pid: pgid + 1, ppid: 1, group: pgid, sid: 99999, start: '2050', state: 'S' }],
      kill: (target, sig) => { execSignals.push([target, sig]); },
      forceFinishMs: 50,
    },
  });
  assert.deepEqual(execSignals, []);
  assert.equal(res.cleanup_verified, false);
  assert.throws(() => completed(res), e => e.reason === 'CLEANUP_FAILED' && e.exit === 2);
});

test('M02-D D7 refuses signaling when post-reap group member started after leaderExitTick', async () => {
  const signals = [];
  let reads = 0;
  const own = { pid: process.pid, ppid: 1, group: 777, sid: 777, start: '10', state: 'S' };
  const ctrl = createOwnershipController(60000, {
    readProc: pid => {
      if (pid === process.pid) return own;
      reads++;
      return reads === 1
        ? { pid: 60000, ppid: process.pid, group: 60000, sid: 60000, start: '2000', state: 'S' }
        : null;
    },
    readUptimeTicks: () => '2500',
    listGroupMembers: pgid => [{ pid: 60002, ppid: 1, group: pgid, sid: 60000, start: '2501', state: 'S' }],
    kill: (target, sig) => { signals.push([target, sig]); },
  });
  ctrl.markLeaderExited();
  assert.equal(ctrl.leaderExitTick, '2500');
  const clean = await ctrl.finalizeCleanup({ waitMs: 50 });
  assert.deepEqual(signals, [], 'must send 0 signals when member started after leader exited');
  assert.equal(clean.cleanup_verified, false);
  assert.equal(clean.cleanup_reason, 'descendant_identity_mismatch');

  // Verify through execute() -> completed() => CLEANUP_FAILED exit 2.
  const execSignals = [];
  let execReads = 0;
  const res = await execute(process.execPath, ['-e', 'process.exit(0)'], {
    cwd: tmpdir(),
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    timeout: 5000,
    _ownership: {
      readProc: pid => {
        if (pid === process.pid) return own;
        execReads++;
        return execReads === 1
          ? { pid, ppid: process.pid, group: pid, sid: pid, start: '2000', state: 'S' }
          : null;
      },
      readUptimeTicks: () => '2500',
      listGroupMembers: pgid => [{ pid: pgid + 2, ppid: 1, group: pgid, sid: pgid, start: '3000', state: 'S' }],
      kill: (target, sig) => { execSignals.push([target, sig]); },
      forceFinishMs: 50,
    },
  });
  assert.deepEqual(execSignals, []);
  assert.equal(res.cleanup_verified, false);
  assert.throws(() => completed(res), e => e.reason === 'CLEANUP_FAILED' && e.exit === 2);
});

test('M02-D D7 refuses signaling when leader is reaped without recorded leaderExitTick', async () => {
  const signals = [];
  let reads = 0;
  const own = { pid: process.pid, ppid: 1, group: 777, sid: 777, start: '10', state: 'S' };
  const ctrl = createOwnershipController(60000, {
    readProc: pid => {
      if (pid === process.pid) return own;
      reads++;
      return reads === 1
        ? { pid: 60000, ppid: process.pid, group: 60000, sid: 60000, start: '2000', state: 'S' }
        : null;
    },
    readUptimeTicks: () => null,
    listGroupMembers: pgid => [{ pid: 60003, ppid: 1, group: pgid, sid: 60000, start: '2050', state: 'S' }],
    kill: (target, sig) => { signals.push([target, sig]); },
  });
  // Leader reaped without a valid exit tick recorded -> cannot prove time bound.
  const clean = await ctrl.finalizeCleanup({ waitMs: 50 });
  assert.deepEqual(signals, [], 'must send 0 signals when leaderExitTick cannot be verified');
  assert.equal(clean.cleanup_verified, false);
  assert.equal(clean.cleanup_reason, 'leader_exit_time_unverified');
});

test('M02-D D7 controlled positive control signals post-reap member matching sid and exit tick bound', async () => {
  const signals = [];
  let reads = 0;
  let memberAlive = true;
  const own = { pid: process.pid, ppid: 1, group: 777, sid: 777, start: '10', state: 'S' };
  const ctrl = createOwnershipController(60000, {
    readProc: pid => {
      if (pid === process.pid) return own;
      reads++;
      return reads === 1
        ? { pid: 60000, ppid: process.pid, group: 60000, sid: 60000, start: '2000', state: 'S' }
        : null;
    },
    readUptimeTicks: () => '2500',
    listGroupMembers: pgid => memberAlive
      ? [{ pid: 60004, ppid: 1, group: pgid, sid: 60000, start: '2400', state: 'S' }]
      : [],
    kill: (target, sig) => { signals.push([target, sig]); memberAlive = false; },
  });
  ctrl.markLeaderExited();
  const clean = await ctrl.finalizeCleanup({ waitMs: 50 });
  assert.deepEqual(signals, [[-60000, 'SIGKILL']]);
  assert.deepEqual(clean, { cleanup_verified: true, cleanup_reason: null });
});

test('M02-D real subprocess leader exiting before descendant still stops owned descendant group cleanly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'm212-leader-exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const infoPath = join(dir, 'desc.json');
  // Leader spawns a descendant in the same process group & session (stdio closed), writes its proc identity, and exits 0 immediately.
  const leaderScript = `
    import { spawn } from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    const d = spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(0), 6000)'], {
      stdio: 'ignore', detached: false,
    });
    const raw = readFileSync('/proc/' + d.pid + '/stat', 'utf8');
    const f = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\\s+/);
    writeFileSync(${JSON.stringify(infoPath)}, JSON.stringify({
      pid: d.pid, ppid: Number(f[1]), group: Number(f[2]), sid: Number(f[3]), start: f[19]
    }));
    d.unref();
    process.exit(0);
  `;
  const res = await execute(process.execPath, ['--input-type=module', '-e', leaderScript], {
    cwd: dir,
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    timeout: 5000,
  });
  assert.equal(res.error_code, null);
  assert.equal(res.cleanup_verified, true, 'verified owned descendant group should be stopped on teardown');
  assert.equal(existsSync(infoPath), true);
  const desc = JSON.parse(readFileSync(infoPath, 'utf8'));
  assert.equal(desc.sid, desc.group, 'descendant must belong to leader session');
  await until(() => stopped(desc), 1500, 'surviving owned descendant must be stopped after leader exited');
  assert.equal(stopped(desc), true);
  assert.equal(proc(desc.pid) === null || stopped(desc), true);
});

test('M02-D abort racing with close and repeated cleanup is idempotent and never signals after stopped', async () => {
  const signals = [];
  const own = { pid: process.pid, ppid: 1, group: 500, sid: 500, start: '10', state: 'S' };
  let alive = true;
  const ctrl = createOwnershipController(60000, {
    readProc: pid => {
      if (pid === process.pid) return own;
      return alive ? { pid: 60000, ppid: process.pid, group: 60000, sid: 60000, start: '2000', state: 'S' } : null;
    },
    readUptimeTicks: () => '2500',
    listGroupMembers: () => [],
    kill: (target, sig) => { signals.push([target, sig]); alive = false; },
  });
  const first = ctrl.verifyAndSignal('SIGKILL');
  assert.equal(first.signaled, true);
  assert.equal(first.ownership_verified, true);
  const clean1 = await ctrl.finalizeCleanup({ waitMs: 50 });
  const clean2 = await ctrl.finalizeCleanup({ waitMs: 50 });
  const secondSignal = ctrl.verifyAndSignal('SIGKILL');
  assert.deepEqual(clean1, { cleanup_verified: true, cleanup_reason: null });
  assert.deepEqual(clean2, { cleanup_verified: true, cleanup_reason: null });
  assert.equal(secondSignal.signaled, false);
  assert.equal(signals.length, 1, 'repeated cleanup must not re-signal an already stopped group');

  // Also test real abort racing with fast child exit/close.
  const ac = new AbortController();
  const pending = execute(process.execPath, ['-e', 'process.exit(0)'], {
    cwd: tmpdir(),
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    timeout: 5000,
    signal: ac.signal,
  });
  ac.abort();
  const res = await pending;
  assert.equal(res.cleanup_verified, true);
});
