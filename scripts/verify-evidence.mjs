#!/usr/bin/env node
// Read-only CLI entrypoint for M2.2 evidence verification.
// VERIFIED / LOCAL_ONLY certifies only the exact commit `--sha` under
// `--control`, never current HEAD or the working tree.
import { fileURLToPath } from 'node:url';
import { createEvidenceVerifier, verifyEvidence } from './lib/evidence-verify.mjs';

export { createEvidenceVerifier, verifyEvidence };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = verifyEvidence(process.argv.slice(2));
    process.stdout.write(JSON.stringify(result.cli) + '\n');
    process.exitCode = result.cli.exit_code;
  } catch {
    const fallback = {
      schema_version: 1,
      run_id: null,
      verdict: 'BLOCKED',
      reason: 'EVIDENCE_INCOMPLETE',
      exit_code: 2,
      evidence_relpath: null,
    };
    process.stdout.write(JSON.stringify(fallback) + '\n');
    process.exitCode = 2;
  }
}
