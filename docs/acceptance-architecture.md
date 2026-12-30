# Acceptance architecture

## Agent Finished

An agent can end a turn while checks remain open. At Modulator commit
`6fdb8374c8d51c18499983fbb078663256352339`, the Codex adapter blocks
one attempt per unchanged unresolved state and at most three consecutive
finishes. Another attempt can end with an incomplete verification warning.
A hook process exit of zero alone says nothing about acceptance. These
limits are documented in upstream `docs/adapters/codex-adapter.md` and
implemented in `src/core/conflicts.mjs` and `src/adapters/claude-code/hook.mjs`.

The detector named `command_passed_for_head` compares content digests for
the configured files. Committing already verified files can leave that
digest unchanged. An edit outside the globs may also leave it unchanged.
A saved session, observed command exit and trusted hooks are necessary for
the intended interactive checks. Treat a missing observation or warning
as unresolved. See the M0.1 direct adapter probes for both failure modes.

## Work Accepted

The following is the proposed required CI policy. This repository does
not yet install a CI workflow or change branch protection.

1. Resolve the exact candidate Git SHA, including any merge candidate.
   Check it out cleanly in an isolated Linux worker. Use independently
   reviewed workflow code, gate, pack and approved toolchain hashes.
   Reject an unapproved change to those controls. The M1 lock is a
   candidate until a maintainer records approval.
2. Record the SHA, environment and tool hashes. Run the regression suite
   separately. For a published project run `npm test` directly, preserving
   its exit status and output. For a template change also bootstrap a
   fresh demo, confirm the placeholder failure, publish the example and
   verify it, then check rejection of stale bytes in a copy. Bind the demo
   artifact hashes and results to the source SHA.
3. Require exit zero for positive checks, valid gate JSON, verified receipt,
   positive normalized case count and the expected cases. Require each
   negative check to fail for its intended reason. Reject missing, malformed,
   failed, cancelled, stale or mismatched results. Reject dirty inputs,
   changed HEAD and results from an unauthorized producer.
4. Require a trusted CI check attached to the exact SHA at acceptance.
   Recheck the SHA before merge. A new SHA requires a new run even for
   identical files. A local pass or a completed agent session cannot
   authorize merging. Any required live review stays open until evidenced.

## Evidence and ISO 29110

Retain the run ID, UTC time, Git SHA, reviewed policy and toolchain versions,
artifact hashes, acceptance criteria, raw logs, exit codes, test verdicts,
exceptions, reviewer and decision. Keep access-controlled originals and
sanitized exports in separate immutable run directories for the project's
retention period. Never include credentials or trust stores in exports.
Keep failed attempts and link corrective runs instead of replacing them.

A future ISO 29110 harness can link each requirement and work product
revision to its verification case, CI run, defect or change request,
correction, retest and human acceptance record. The harness should derive
status from authenticated results and keep project management approval
separate from software verification. This design makes no certification claim.
