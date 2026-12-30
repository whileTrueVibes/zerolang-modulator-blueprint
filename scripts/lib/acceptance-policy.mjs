// Pure acceptance policy evaluator and verifier-result validator for M2.3.
// evaluatePolicy(input) performs no I/O, clock reads, or environment access.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compileSchema } from './schema-validator.mjs';
import { parseObject } from './strict-json.mjs';

export const POLICY_INPUT_LIMIT = 256 * 1024;
const ACCEPTANCE_SCHEMA_PATH = fileURLToPath(new URL('../../schemas/acceptance.schema.json', import.meta.url));
const ACCEPTANCE_VALIDATOR = compileSchema(parseObject(readFileSync(ACCEPTANCE_SCHEMA_PATH)));

const VERDICT_EXIT_MAP = Object.freeze({
  ACCEPTED: 0,
  REJECTED: 1,
  BLOCKED: 2,
  USAGE: 64,
});

const BLOCKED_RUN_CONCLUSIONS = new Set(['cancelled', 'timed_out', 'setup_blocked']);
const PENDING_RUN_CONCLUSIONS = new Set(['queued', 'in_progress']);

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function policyResult(verdict, reason, exit_code) {
  return { verdict, reason, exit_code };
}

function blockedUnavailable() {
  return policyResult('BLOCKED', 'POLICY_UNAVAILABLE', 2);
}

function hasUniqueItems(arr, keyFn = x => x) {
  const seen = new Set();
  for (const item of arr) {
    const k = keyFn(item);
    if (seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}

/**
 * Parse raw JSON bytes/string for a bounded policy input (max 256 KiB).
 */
export function parsePolicyInputJson(raw) {
  return parseObject(raw, POLICY_INPUT_LIMIT);
}

/**
 * Validate the shape of verifyEvidence() output before acceptance-gate uses it.
 */
export function validateVerifierResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { ok: false };
  }
  const cliCheck = ACCEPTANCE_VALIDATOR.validate('verifier_cli_result', result.cli);
  if (!cliCheck.ok) {
    return { ok: false };
  }
  const expectedExit = result.cli.verdict === 'VERIFIED' ? 0 : VERDICT_EXIT_MAP[result.cli.verdict];
  if (result.cli.exit_code !== expectedExit) {
    return { ok: false };
  }
  if (result.cli.verdict === 'VERIFIED') {
    if (typeof result.manifest_digest !== 'string' || !/^[0-9a-f]{64}$/.test(result.manifest_digest)) {
      return { ok: false };
    }
    if (!result.verified_manifest || typeof result.verified_manifest !== 'object' || Array.isArray(result.verified_manifest)) {
      return { ok: false };
    }
  }
  return { ok: true };
}

/**
 * Production invariant guard for M2.3 acceptance-gate CLI output.
 * Never permits ACCEPTED or exit 0, and enforces verdict/exit_code consistency.
 */
export function finalizeProduction(cliResult) {
  const fallbackRunId = (typeof cliResult?.run_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(cliResult.run_id))
    ? cliResult.run_id
    : null;
  const fallbackRel = (typeof cliResult?.evidence_relpath === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/manifest\.json$/.test(cliResult.evidence_relpath))
    ? cliResult.evidence_relpath
    : null;

  const check = ACCEPTANCE_VALIDATOR.validate('cli_result', cliResult);
  if (
    !check.ok ||
    cliResult.verdict === 'ACCEPTED' ||
    cliResult.exit_code === 0 ||
    VERDICT_EXIT_MAP[cliResult.verdict] !== cliResult.exit_code
  ) {
    return {
      schema_version: 1,
      run_id: fallbackRunId,
      verdict: 'BLOCKED',
      reason: 'POLICY_UNAVAILABLE',
      exit_code: 2,
      evidence_relpath: fallbackRel,
    };
  }
  return cliResult;
}

function validatePolicyInputCrossFields(input) {
  if (!hasUniqueItems(input.policy.rules.required_checks)) return false;
  if (!hasUniqueItems(input.policy.rules.permitted_workflows)) return false;
  if (!hasUniqueItems(input.policy.rules.reviewer_quorum, r => r.role)) return false;
  if (!hasUniqueItems(input.reviews, r => r.sequence)) return false;
  if (!hasUniqueItems(input.live.warnings)) return false;
  if (input.ci !== null) {
    if (!hasUniqueItems(input.ci.history.registered_generations)) return false;
    if (!hasUniqueItems(input.ci.history.registered_run_ids)) return false;
  }
  return true;
}

function checkShaStep(subject, local_evidence, ci) {
  if (local_evidence !== null && local_evidence.commit_oid !== subject.commit_oid) {
    return policyResult('REJECTED', 'SHA_MISMATCH', 1);
  }
  if (ci !== null) {
    for (const obs of ci.observations) {
      if (obs.target_sha !== subject.commit_oid || obs.execution_sha !== subject.commit_oid) {
        return policyResult('REJECTED', 'SHA_MISMATCH', 1);
      }
    }
  }
  return null;
}

function checkContextAndProducerStep(subject, local_evidence, policy, ci) {
  if (
    sha256Hex(JSON.stringify(policy.rules)) !== policy.policy_digest ||
    policy.policy_digest !== subject.policy_digest
  ) {
    return policyResult('REJECTED', 'CONTEXT_MISMATCH', 1);
  }
  if (local_evidence !== null) {
    if (
      local_evidence.repo_id !== subject.repo_id ||
      local_evidence.profile !== subject.profile ||
      local_evidence.controls_digest !== subject.controls_digest ||
      local_evidence.toolchain_digest !== subject.toolchain_digest ||
      local_evidence.policy_digest !== subject.policy_digest
    ) {
      return policyResult('REJECTED', 'CONTEXT_MISMATCH', 1);
    }
    if (local_evidence.producer_kind !== 'local') {
      return policyResult('REJECTED', 'UNTRUSTED_PRODUCER', 1);
    }
  }
  if (ci !== null) {
    const permitted = new Set(policy.rules.permitted_workflows);
    for (const obs of ci.observations) {
      if (
        obs.repo_id !== subject.repo_id ||
        obs.profile !== subject.profile ||
        obs.controls_digest !== subject.controls_digest ||
        obs.toolchain_digest !== subject.toolchain_digest ||
        obs.policy_digest !== subject.policy_digest
      ) {
        return policyResult('REJECTED', 'CONTEXT_MISMATCH', 1);
      }
      if (obs.producer_kind !== 'ci' || !permitted.has(obs.workflow_id)) {
        return policyResult('REJECTED', 'UNTRUSTED_PRODUCER', 1);
      }
    }
  }
  return null;
}

function checkEvidenceStep(local_evidence, ci) {
  if (local_evidence !== null && local_evidence.verdict !== 'VERIFIED') {
    return policyResult(local_evidence.verdict, local_evidence.reason, local_evidence.exit_code);
  }
  if (local_evidence === null && ci === null) {
    return policyResult('BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
  }
  if (ci !== null) {
    const runDigests = new Map();
    let maxGen = 0;
    for (const obs of ci.observations) {
      if (obs.generation > maxGen) maxGen = obs.generation;
      const runKey = `${obs.generation}:${obs.external_run_id}:${obs.attempt}`;
      const existing = runDigests.get(runKey);
      if (existing) {
        if (existing.manifest_digest !== obs.manifest_digest || existing.baseline_digest !== obs.baseline_digest) {
          return policyResult('REJECTED', 'EVIDENCE_MISMATCH', 1);
        }
      } else {
        runDigests.set(runKey, { manifest_digest: obs.manifest_digest, baseline_digest: obs.baseline_digest });
      }
    }
    if (maxGen > 0) {
      for (const obs of ci.observations) {
        if (obs.generation === maxGen && obs.conclusion === 'success' && obs.manifest_digest === null) {
          return policyResult('BLOCKED', 'EVIDENCE_INCOMPLETE', 2);
        }
      }
    }
  }
  return null;
}

function checkHistoryAndSelectLatest(ci, requiredChecks) {
  const { pagination_complete, high_water_generation, registered_generations, registered_run_ids } = ci.history;
  if (!pagination_complete || high_water_generation < 1 || ci.observations.length === 0) {
    return { error: policyResult('BLOCKED', 'CI_HISTORY_INCOMPLETE', 2) };
  }
  if (registered_generations.length !== high_water_generation) {
    return { error: policyResult('BLOCKED', 'CI_HISTORY_INCOMPLETE', 2) };
  }
  const genSet = new Set(registered_generations);
  for (let g = 1; g <= high_water_generation; g++) {
    if (!genSet.has(g)) {
      return { error: policyResult('BLOCKED', 'CI_HISTORY_INCOMPLETE', 2) };
    }
  }

  const runIdSet = new Set(registered_run_ids);
  const observedGens = new Set();
  const observedRunIds = new Set();
  const seenCheckAttempt = new Set();

  for (const obs of ci.observations) {
    if (!genSet.has(obs.generation) || !runIdSet.has(obs.external_run_id) || obs.conclusion === 'unknown') {
      return { error: policyResult('BLOCKED', 'CI_HISTORY_INCOMPLETE', 2) };
    }
    const caKey = `${obs.generation}:${obs.check_id}:${obs.attempt}`;
    if (seenCheckAttempt.has(caKey)) {
      return { error: policyResult('BLOCKED', 'CI_HISTORY_INCOMPLETE', 2) };
    }
    seenCheckAttempt.add(caKey);
    observedGens.add(obs.generation);
    observedRunIds.add(obs.external_run_id);
  }

  if (observedGens.size !== high_water_generation || observedRunIds.size !== runIdSet.size) {
    return { error: policyResult('BLOCKED', 'CI_HISTORY_INCOMPLETE', 2) };
  }

  const latestByCheck = new Map();
  for (const obs of ci.observations) {
    if (obs.generation !== high_water_generation) continue;
    const prev = latestByCheck.get(obs.check_id);
    if (!prev || obs.attempt > prev.attempt) {
      latestByCheck.set(obs.check_id, obs);
    }
  }

  for (const req of requiredChecks) {
    if (!latestByCheck.has(req)) {
      return { error: policyResult('BLOCKED', 'CI_HISTORY_INCOMPLETE', 2) };
    }
  }

  return { latestGen: high_water_generation, latestObs: [...latestByCheck.values()] };
}

function checkRunConclusionsStep(latestObs) {
  for (const obs of latestObs) {
    if (PENDING_RUN_CONCLUSIONS.has(obs.conclusion)) {
      return policyResult('BLOCKED', 'CI_PENDING', 2);
    }
    if (BLOCKED_RUN_CONCLUSIONS.has(obs.conclusion)) {
      return policyResult('BLOCKED', 'CI_RUN_BLOCKED', 2);
    }
  }
  for (const obs of latestObs) {
    if (obs.conclusion === 'failure') {
      return policyResult('REJECTED', 'LATEST_RUN_FAILED', 1);
    }
  }
  return null;
}

function checkBaselineStep(latestObs, approvedBaseline) {
  if (approvedBaseline === null) {
    return policyResult('BLOCKED', 'BASELINE_REQUIRED', 2);
  }
  for (const obs of latestObs) {
    if (obs.baseline_digest === null || obs.baseline_digest !== approvedBaseline) {
      return policyResult('BLOCKED', 'BASELINE_REQUIRED', 2);
    }
  }
  return null;
}

function checkReviewsStep(subject, policy, reviews, live, latestGen, latestObs) {
  const latestByReviewer = new Map();
  for (const rev of reviews) {
    const matchesRun = (
      rev.commit_oid === subject.commit_oid &&
      rev.policy_digest === subject.policy_digest &&
      rev.controls_digest === subject.controls_digest &&
      rev.toolchain_digest === subject.toolchain_digest &&
      rev.generation === latestGen &&
      latestObs.some(
        obs =>
          obs.external_run_id === rev.external_run_id &&
          obs.attempt === rev.attempt &&
          obs.manifest_digest === rev.manifest_digest
      )
    );
    if (!matchesRun) continue;
    const prev = latestByReviewer.get(rev.reviewer_id);
    if (!prev || rev.sequence > prev.sequence) {
      latestByReviewer.set(rev.reviewer_id, rev);
    }
  }

  for (const rev of latestByReviewer.values()) {
    if (rev.decision === 'rejected') {
      return policyResult('REJECTED', 'REVIEW_REJECTED', 1);
    }
  }

  const approved = [...latestByReviewer.values()].filter(r => r.decision === 'approved');
  for (const q of policy.rules.reviewer_quorum) {
    const count = approved.filter(r => r.role === q.role).length;
    if (count < q.count) {
      return policyResult('BLOCKED', 'REVIEW_REQUIRED', 2);
    }
  }

  if (policy.rules.live_review_required) {
    if (live.status === 'unknown') {
      return policyResult('BLOCKED', 'REVIEW_REQUIRED', 2);
    }
    if (live.status === 'incomplete') {
      if (live.warnings.length === 0) {
        return policyResult('BLOCKED', 'REVIEW_REQUIRED', 2);
      }
      const closed = new Set();
      for (const rev of approved) {
        for (const w of rev.closed_warnings) closed.add(w);
      }
      for (const w of live.warnings) {
        if (!closed.has(w)) {
          return policyResult('BLOCKED', 'REVIEW_REQUIRED', 2);
        }
      }
    }
  }

  return null;
}

function checkRevalidationStep(subject, ci, reviews, revalidation, latestGen) {
  if (revalidation === null) {
    return policyResult('BLOCKED', 'CI_HISTORY_INCOMPLETE', 2);
  }
  if (revalidation.commit_oid !== subject.commit_oid) {
    return policyResult('REJECTED', 'SHA_MISMATCH', 1);
  }
  if (revalidation.generation !== latestGen || revalidation.fence !== ci.history.fence) {
    return policyResult('BLOCKED', 'CI_HISTORY_INCOMPLETE', 2);
  }
  let maxSeq = 0;
  for (const r of reviews) {
    if (r.sequence > maxSeq) maxSeq = r.sequence;
  }
  if (revalidation.review_sequence !== maxSeq) {
    return policyResult('BLOCKED', 'REVIEW_REQUIRED', 2);
  }
  return null;
}

/**
 * Pure policy evaluator for M2.3 acceptance rules (Steps 2-12).
 */
export function evaluatePolicy(input) {
  try {
    const schemaCheck = ACCEPTANCE_VALIDATOR.validate('policy_input', input);
    if (!schemaCheck.ok || !validatePolicyInputCrossFields(input)) {
      return blockedUnavailable();
    }

    const { subject, local_evidence, policy, ci, reviews, live, revalidation } = input;

    const step2 = checkShaStep(subject, local_evidence, ci);
    if (step2) return step2;

    const step3 = checkContextAndProducerStep(subject, local_evidence, policy, ci);
    if (step3) return step3;

    const step4 = checkEvidenceStep(local_evidence, ci);
    if (step4) return step4;

    if (ci === null) {
      return policyResult('BLOCKED', 'CI_REQUIRED', 2);
    }

    const historyRes = checkHistoryAndSelectLatest(ci, policy.rules.required_checks);
    if (historyRes.error) return historyRes.error;

    const step78 = checkRunConclusionsStep(historyRes.latestObs);
    if (step78) return step78;

    const step9 = checkBaselineStep(historyRes.latestObs, policy.rules.approved_baseline_digest);
    if (step9) return step9;

    const step10 = checkReviewsStep(subject, policy, reviews, live, historyRes.latestGen, historyRes.latestObs);
    if (step10) return step10;

    const step11 = checkRevalidationStep(subject, ci, reviews, revalidation, historyRes.latestGen);
    if (step11) return step11;

    return policyResult('ACCEPTED', 'POLICY_SATISFIED', 0);
  } catch {
    return blockedUnavailable();
  }
}
