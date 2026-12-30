import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export function readProc(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return null;
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = raw.lastIndexOf(')');
    if (end < 0) return { unreadable: true };
    const f = raw.slice(end + 2).trim().split(/\s+/);
    if (f.length < 20) return { unreadable: true };
    return { pid, ppid: Number(f[1]), group: Number(f[2]), sid: Number(f[3]), start: f[19], state: f[0] };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    return { unreadable: true };
  }
}

export function readUptimeTicks() {
  try {
    const raw = readFileSync('/proc/uptime', 'utf8').trim().split(/\s+/)[0];
    const match = /^([0-9]+)(?:\.([0-9]+))?$/.exec(raw || '');
    if (!match) return null;
    const whole = BigInt(match[1]);
    const frac = BigInt((match[2] || '').padEnd(2, '0').slice(0, 2));
    return (whole * 100n + frac).toString();
  } catch {
    return null;
  }
}

export function listGroupMembers(pgid, { readProcFn = readProc, readdirFn = readdirSync } = {}) {
  if (!Number.isSafeInteger(pgid) || pgid < 2) return [];
  const members = [];
  let entries;
  try {
    entries = readdirFn('/proc');
  } catch {
    return null;
  }
  for (const name of entries) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    const pid = Number(name);
    if (pid < 2) continue;
    const info = readProcFn(pid);
    if (!info || info.unreadable) continue;
    if (info.state === 'Z' || info.state === 'X') continue;
    if (info.group === pgid) members.push(info);
  }
  return members;
}

export function createOwnershipController(pid, deps = {}) {
  const readProcFn = deps.readProc ?? readProc;
  const readUptimeTicksFn = deps.readUptimeTicks ?? readUptimeTicks;
  const listGroupMembersFn = deps.listGroupMembers ?? (pgid => listGroupMembers(pgid, { readProcFn }));
  const killFn = deps.kill ?? ((target, sig) => process.kill(target, sig));

  const own = readProcFn(process.pid);
  const initial = (Number.isSafeInteger(pid) && pid > 1) ? readProcFn(pid) : null;

  let birth = null;
  let invalidReason = null;
  if (
    !own || own.unreadable ||
    !Number.isSafeInteger(own.pid) ||
    !Number.isSafeInteger(own.group) ||
    !Number.isSafeInteger(own.sid)
  ) {
    invalidReason = 'own_proc_unreadable';
  } else if (!initial || initial.unreadable) {
    invalidReason = 'child_proc_unreadable';
  } else if (
    initial.pid !== pid ||
    initial.pid === own.pid ||
    initial.ppid !== own.pid ||
    !/^[0-9]+$/.test(initial.start)
  ) {
    invalidReason = 'birth_identity_mismatch';
  } else if (
    initial.group !== initial.pid ||
    initial.group === own.group ||
    initial.sid !== initial.pid ||
    initial.sid === own.sid
  ) {
    invalidReason = 'group_not_isolated';
  } else {
    birth = Object.freeze({
      pid: initial.pid,
      ppid: initial.ppid,
      group: initial.group,
      sid: initial.sid,
      start: initial.start,
    });
  }

  const state = {
    confirmedStopped: false,
    ownershipFailed: !birth,
    reason: invalidReason,
    signaled: false,
    leaderExitTick: null,
  };

  function markLeaderExited() {
    if (!birth || state.leaderExitTick !== null) return state.leaderExitTick;
    const tick = readUptimeTicksFn();
    if (typeof tick === 'string' && /^[0-9]+$/.test(tick) && BigInt(tick) >= BigInt(birth.start)) {
      state.leaderExitTick = tick;
    }
    return state.leaderExitTick;
  }

  const validMember = (member, { allowLeaderPid = false, maxStartTick = null } = {}) =>
    member &&
    !member.unreadable &&
    Number.isSafeInteger(member.pid) &&
    member.pid > 1 &&
    member.pid !== own.pid &&
    (allowLeaderPid || member.pid !== birth.pid) &&
    member.group === birth.group &&
    member.group !== own.group &&
    member.sid === birth.sid &&
    member.sid !== own.sid &&
    typeof member.start === 'string' &&
    /^[0-9]+$/.test(member.start) &&
    BigInt(member.start) >= BigInt(birth.start) &&
    (maxStartTick === null || BigInt(member.start) <= BigInt(maxStartTick));

  function safeGroupSignal(sig) {
    try {
      killFn(-birth.group, sig);
      state.signaled = true;
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      state.ownershipFailed = true;
      state.reason = error.code || 'signal_failed';
      return false;
    }
  }

  function verifyAndSignal(sig = 'SIGKILL') {
    if (state.confirmedStopped) {
      return { signaled: false, ownership_verified: true, group_stopped: true, reason: 'already_stopped' };
    }
    if (!birth || state.ownershipFailed) {
      return { signaled: false, ownership_verified: false, group_stopped: false, reason: state.reason || 'unverified_birth' };
    }
    const leader = readProcFn(birth.pid);
    if (leader?.unreadable) {
      state.ownershipFailed = true;
      state.reason = 'proc_unreadable';
      return { signaled: false, ownership_verified: false, group_stopped: false, reason: state.reason };
    }
    if (leader) {
      const sameLeader =
        leader.pid === birth.pid &&
        leader.start === birth.start &&
        leader.ppid === own.pid &&
        leader.group === birth.group &&
        leader.sid === birth.sid &&
        leader.group !== own.group &&
        leader.sid !== own.sid;
      if (!sameLeader) {
        state.ownershipFailed = true;
        state.reason = 'identity_mismatch';
        return { signaled: false, ownership_verified: false, group_stopped: false, reason: state.reason };
      }
      if (leader.state === 'Z' || leader.state === 'X') {
        markLeaderExited();
        const members = listGroupMembersFn(birth.group);
        if (members === null) {
          state.ownershipFailed = true;
          state.reason = 'proc_list_failed';
          return { signaled: false, ownership_verified: false, group_stopped: false, reason: state.reason };
        }
        if (members.length === 0) {
          state.confirmedStopped = true;
          return { signaled: false, ownership_verified: true, group_stopped: true, reason: 'already_stopped' };
        }
        if (state.leaderExitTick === null) {
          state.ownershipFailed = true;
          state.reason = 'leader_exit_time_unverified';
          return { signaled: false, ownership_verified: false, group_stopped: false, reason: state.reason };
        }
        if (!members.every(m => validMember(m, { allowLeaderPid: false, maxStartTick: state.leaderExitTick }))) {
          state.ownershipFailed = true;
          state.reason = 'member_identity_mismatch';
          return { signaled: false, ownership_verified: false, group_stopped: false, reason: state.reason };
        }
        const signaled = safeGroupSignal(sig);
        return { signaled, ownership_verified: !state.ownershipFailed, group_stopped: !signaled && !state.ownershipFailed, reason: signaled ? 'signaled_descendants' : 'already_stopped' };
      }
      const signaled = safeGroupSignal(sig);
      return { signaled, ownership_verified: !state.ownershipFailed, group_stopped: false, reason: signaled ? 'signaled_group' : 'already_stopped' };
    }

    // Leader already exited and was reaped; surviving members must prove both
    // matching session ID and a start time bounded by the recorded leader exit tick.
    const members = listGroupMembersFn(birth.group);
    if (members === null) {
      state.ownershipFailed = true;
      state.reason = 'proc_list_failed';
      return { signaled: false, ownership_verified: false, group_stopped: false, reason: state.reason };
    }
    if (members.length === 0) {
      state.confirmedStopped = true;
      return { signaled: false, ownership_verified: true, group_stopped: true, reason: 'already_stopped' };
    }
    if (state.leaderExitTick === null) {
      state.ownershipFailed = true;
      state.reason = 'leader_exit_time_unverified';
      return { signaled: false, ownership_verified: false, group_stopped: false, reason: state.reason };
    }
    if (!members.every(m => validMember(m, { allowLeaderPid: false, maxStartTick: state.leaderExitTick }))) {
      state.ownershipFailed = true;
      state.reason = 'descendant_identity_mismatch';
      return { signaled: false, ownership_verified: false, group_stopped: false, reason: state.reason };
    }
    const signaled = safeGroupSignal(sig);
    return { signaled, ownership_verified: !state.ownershipFailed, group_stopped: !signaled && !state.ownershipFailed, reason: signaled ? 'signaled_orphaned_group' : 'already_stopped' };
  }

  function isGroupStopped() {
    if (state.confirmedStopped) return true;
    if (!birth || state.ownershipFailed) return false;
    const leader = readProcFn(birth.pid);
    if (leader?.unreadable) return false;
    if (leader) {
      const sameLeader =
        leader.pid === birth.pid &&
        leader.start === birth.start &&
        leader.ppid === own.pid &&
        leader.group === birth.group &&
        leader.sid === birth.sid &&
        leader.group !== own.group &&
        leader.sid !== own.sid;
      if (!sameLeader) {
        state.ownershipFailed = true;
        state.reason = 'identity_mismatch';
        return false;
      }
      if (leader.state !== 'Z' && leader.state !== 'X') return false;
      markLeaderExited();
    }
    const members = listGroupMembersFn(birth.group);
    if (members === null) return false;
    if (members.length === 0) {
      state.confirmedStopped = true;
      return true;
    }
    return false;
  }

  async function finalizeCleanup({ waitMs = 300, signal = 'SIGKILL' } = {}) {
    if (state.confirmedStopped) return { cleanup_verified: true, cleanup_reason: null };
    const step = verifyAndSignal(signal);
    if (!step.ownership_verified) {
      return { cleanup_verified: false, cleanup_reason: step.reason };
    }
    if (step.group_stopped || isGroupStopped()) {
      return { cleanup_verified: true, cleanup_reason: null };
    }
    const deadline = performance.now() + waitMs;
    while (performance.now() < deadline) {
      if (isGroupStopped()) return { cleanup_verified: true, cleanup_reason: null };
      if (state.ownershipFailed) return { cleanup_verified: false, cleanup_reason: state.reason };
      await delay(10);
    }
    if (isGroupStopped()) return { cleanup_verified: true, cleanup_reason: null };
    return { cleanup_verified: false, cleanup_reason: state.reason || 'group_still_running' };
  }

  return {
    get birth() { return birth; },
    get valid() { return !!birth; },
    get ownershipFailed() { return state.ownershipFailed; },
    get reason() { return state.reason; },
    get leaderExitTick() { return state.leaderExitTick; },
    markLeaderExited,
    verifyAndSignal,
    isGroupStopped,
    finalizeCleanup,
  };
}
