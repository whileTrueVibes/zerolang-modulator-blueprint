#!/usr/bin/env node
// Closed acceptance gate CLI entrypoint for M2.3.
// Always fails closed when local verification fails or trusted CI is unavailable.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { verifyEvidence, parseVerifyArgs } from './lib/evidence-verify.mjs';
import { validateVerifierResult, finalizeProduction } from './lib/acceptance-policy.mjs';

const TRUSTED_CI_AVAILABLE = false;

function makeOutput(run_id, verdict, reason, exit_code, evidence_relpath = null) {
  return finalizeProduction({
    schema_version: 1,
    run_id,
    verdict,
    reason,
    exit_code,
    evidence_relpath,
  });
}

function parseAcceptanceArgs(argv) {
  if (!Array.isArray(argv) || argv.length !== 12) {
    return null;
  }
  const verifierArgv = [];
  let target = null;
  let seenTarget = false;
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--target') {
      if (seenTarget || value !== 'merge') return null;
      seenTarget = true;
      target = value;
    } else {
      verifierArgv.push(flag, value);
    }
  }
  if (!seenTarget || target !== 'merge' || verifierArgv.length !== 10) {
    return null;
  }
  try {
    const parsed = parseVerifyArgs(verifierArgv);
    return { request: parsed, verifierArgv };
  } catch {
    return null;
  }
}

function runAcceptanceGate(argv) {
  const parsed = parseAcceptanceArgs(argv);
  if (!parsed) {
    return makeOutput(null, 'USAGE', 'INVALID_ARGUMENT', 64, null);
  }

  let verifierResult;
  try {
    verifierResult = verifyEvidence(parsed.verifierArgv);
  } catch {
    return makeOutput(parsed.request.run_id, 'BLOCKED', 'POLICY_UNAVAILABLE', 2, null);
  }

  if (!validateVerifierResult(verifierResult).ok) {
    return makeOutput(parsed.request.run_id, 'BLOCKED', 'POLICY_UNAVAILABLE', 2, null);
  }

  const { cli, manifest_digest, verified_manifest } = verifierResult;
  if (cli.verdict !== 'VERIFIED') {
    return makeOutput(cli.run_id, cli.verdict, cli.reason, cli.exit_code, cli.evidence_relpath);
  }

  if (typeof manifest_digest !== 'string' || !/^[0-9a-f]{64}$/.test(manifest_digest) || !verified_manifest) {
    return makeOutput(cli.run_id, 'BLOCKED', 'POLICY_UNAVAILABLE', 2, cli.evidence_relpath);
  }

  if (verified_manifest.source?.commit_oid !== parsed.request.sha) {
    return makeOutput(cli.run_id, 'REJECTED', 'SHA_MISMATCH', 1, cli.evidence_relpath);
  }
  if (
    verified_manifest.run_id !== parsed.request.run_id ||
    verified_manifest.source?.profile !== parsed.request.profile
  ) {
    return makeOutput(cli.run_id, 'REJECTED', 'CONTEXT_MISMATCH', 1, cli.evidence_relpath);
  }
  if (verified_manifest.producer?.kind !== 'local') {
    return makeOutput(cli.run_id, 'REJECTED', 'UNTRUSTED_PRODUCER', 1, cli.evidence_relpath);
  }

  if (!TRUSTED_CI_AVAILABLE) {
    return makeOutput(cli.run_id, 'BLOCKED', 'CI_REQUIRED', 2, cli.evidence_relpath);
  }

  return makeOutput(cli.run_id, 'BLOCKED', 'POLICY_UNAVAILABLE', 2, cli.evidence_relpath);
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  let out;
  try {
    out = runAcceptanceGate(process.argv.slice(2));
  } catch {
    out = makeOutput(null, 'BLOCKED', 'POLICY_UNAVAILABLE', 2, null);
  }
  const finalized = finalizeProduction(out);
  process.stdout.write(JSON.stringify(finalized) + '\n');
  process.exitCode = finalized.exit_code;
}
