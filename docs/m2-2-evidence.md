# M2.2 evidence verification

`scripts/verify-evidence.mjs` is a read-only verifier for evidence bundles
written by `scripts/verify-runner.mjs` (runner version `m2.2.0`). It reads
Git objects and evidence files without executing candidate code and without
modifying the repository or the evidence directory.

`VERIFIED` / `LOCAL_ONLY` applies strictly to the exact commit passed in
`--sha` under the exact control set passed in `--control`. It never certifies
live `HEAD`, the working tree, or any other commit or control set.

## CLI usage

```sh
node scripts/verify-evidence.mjs \
  --run-id <run-id> \
  --repo /home/USER/src/zerolang-modulator-blueprint \
  --profile blueprint \
  --sha <commit-oid> \
  --control <control-id>
```

All five flags are required, unique, and must use literal values:

| Flag | Requirement |
|---|---|
| `--run-id` | Lowercase UUID identifying the run directory under `evidence_root` |
| `--repo` | Canonical absolute path to the Git repository root |
| `--profile` | `blueprint` or `published` |
| `--sha` | Full commit object ID (40 hex for SHA-1, 64 hex for SHA-256) |
| `--control` | Control ID registered for the repository and profile |

Stdout contains exactly one JSON object with six fields:

```json
{
  "schema_version": 1,
  "run_id": "<run-id>",
  "verdict": "VERIFIED",
  "reason": "LOCAL_ONLY",
  "exit_code": 0,
  "evidence_relpath": "<run-id>/manifest.json"
}
```

## Verdict, reason, and exit codes

| Exit | Verdict | Reason | Meaning |
|---:|---|---|---|
| 0 | `VERIFIED` | `LOCAL_ONLY` | Evidence is intact and passed full independent recomputation for `--sha` and `--control` |
| 1 | `REJECTED` | `RUN_FAILED` | Evidence is intact and self-consistent, and the recorded run ended with `REJECTED` |
| 1 | `REJECTED` | `EVIDENCE_MISMATCH` | Hash, size, permission, step output, malformed step JSON structure/type (M1), nested check, or cross-file consistency failed |
| 1 | `REJECTED` | `CONTEXT_MISMATCH` | Repository ID, profile, policy, controls, toolchain, gate, pack, or runner identity differs |
| 1 | `REJECTED` | `SHA_MISMATCH` | `commit_oid`, `head_before`, or (for passing runs) `head_after` does not equal `--sha` |
| 1 | `REJECTED` | `INVALID_PATH` | Symlink, non-regular file (such as a FIFO), path traversal, or unsafe path detected |
| 1 | `REJECTED` | `UNTRUSTED_PRODUCER` | Evidence claims a producer kind other than `local` |
| 2 | `BLOCKED` | `RUN_BLOCKED` | Evidence is intact and self-consistent, and the recorded run ended with `BLOCKED` |
| 2 | `BLOCKED` | `CONTROL_MISSING` | Registry or control reference is missing |
| 2 | `BLOCKED` | `CONTROL_DRIFT` | Candidate controls or pinned runner/schema files do not match the reference |
| 2 | `BLOCKED` | `EVALUATOR_UNAVAILABLE` | `--profile published` cannot run until a protected evaluator adapter exists |
| 2 | `BLOCKED` | `EVIDENCE_INCOMPLETE` | Missing/truncated/malformed/schema-invalid/oversized evidence, invalid UTF-8, invalid UTC timestamp, or non-passing `checks.json` missing required demo files for its recorded step count (M2) |
| 2 | `BLOCKED` | `RUN_CONFLICT` | Conflict marker (`.lock` or `manifest.pending`) exists alongside `manifest.json` |
| 64 | `USAGE` | `INVALID_ARGUMENT` | Missing, unknown, duplicate, or malformed CLI arguments, or non-commit SHA |

## Verification order

1. **Arguments:** Parse and validate the five literal flags.
2. **Git commit identity:** Inspect `--sha` using read-only Git plumbing only
   (`rev-parse`, `cat-file`, `ls-tree` via `tree()`). Live `HEAD` and worktree
   status are not read.
3. **Controls and self-pinning:** Load the external reference and verify
   candidate control files plus pinned runner and schema files (`runner_files`).
4. **Published evaluator boundary:** Block `--profile published` with
   `EVALUATOR_UNAVAILABLE` (exit 2).
5. **Evidence root, manifest read, and schema:** Reject symlinked or
   group/world-writable directories and files, read `manifest.json` with
   bounded non-blocking `O_NOFOLLOW` I/O, validate JSON strictly against
   `schemas/evidence.schema.json`, and validate calendar timestamps.
6. **Context and SHA binding:** Verify `repo_id`, `profile`, `commit_oid`,
   `head_before`, `head_after` (passing runs), policy/controls/toolchain/gate/pack/runner
   digests, `runner_version`, `producer.kind === 'local'`, `tree_oid`, and `input_digest`.
7. **Artifact integrity:** Validate every path, walk the run directory to reject
   unlisted files, symlinks, and non-regular files, enforce per-file and 64 MiB
   total caps, and verify exact `size_bytes` and SHA-256 hashes.
8. **Stop-point file set and schemas:** Verify required files exist for the
   recorded stop point, validate JSON artifact schemas, and cross-check
   `inputs.json` and `environment.json`.
9. **Independent recomputation:** For passing blueprint runs, recompute all 24
   steps from raw logs and cross-check receipts, gates, demo artifacts, and
   nested audit fields. For intact non-passing runs, validate stop-point
   consistency and return `RUN_FAILED` (1) or `RUN_BLOCKED` (2).

## Required files in a run directory

- **Always required:** `manifest.json`, `checks.json`.
- **Additional files required for a passing blueprint run:**
  - `inputs.json`
  - `environment.json`
  - `steps/<step-id>/stdout.log` and `steps/<step-id>/stderr.log` for all 24 steps
  - `demo/current-before.json`
  - `demo/public.json`
  - `demo/current-after.json`
- **Non-passing runs:** Only the files produced up to the recorded stop point
  are required; later-stage files present before their stop point are rejected
  with `EVIDENCE_MISMATCH`.
  - When `checks.json` uses the `{ result }` shape (`checks_rejected` /
    `checks_blocked`):
    - `steps.length >= 13` requires `demo/current-before.json` (otherwise
      `BLOCKED` / `EVIDENCE_INCOMPLETE`, exit 2).
    - `steps.length >= 18` requires `demo/public.json` (otherwise
      `BLOCKED` / `EVIDENCE_INCOMPLETE`, exit 2).
    - 12 steps with no demo files, 17 steps with only
      `demo/current-before.json`, and 24 steps without `demo/current-after.json`
      remain valid non-passing runs (`RUN_FAILED` / `RUN_BLOCKED`).
  - When `checks.json` uses the `checks_details` shape on a non-passing run,
    missing files or fewer than 24 steps are rejected with `EVIDENCE_MISMATCH`
    (exit 1).
- **Malformed step JSON (M1):** Inside `recomputeBlueprint24Steps`, unexpected
  runtime errors (such as `TypeError` from wrong-typed or `null` elements like
  `cases[0] = null` or non-array/null-element `elf.elf.regions`) are classified
  as `REJECTED` / `EVIDENCE_MISMATCH` (exit 1). Existing `Failure` errors (such
  as invalid UTF-8 in a step log) keep their original reason (for example,
  `BLOCKED` / `EVIDENCE_INCOMPLETE`, exit 2).

### Nested audit checks

In the `audit` step of `recomputeBlueprint24Steps`, `verify-evidence` rejects
the bundle with `EVIDENCE_MISMATCH` (1) unless all of the following hold (missing
or wrong-typed fields are also rejected):

- `elf.ok === true`
- `ranges` is an array of length `policy.verified_ranges` and every entry has `ok === true`
- `waived_ranges === 0`
- When `audit` is present: `audit.ok === true` and `audit.total_exceptions === 0`

Because `scripts/lib/runner-core.mjs` does not validate these nested fields,
it is possible for `verify-runner` to pass while `verify-evidence` rejects the
resulting evidence bundle.

## Compatibility and limitations

- **Incompatibility with M2.1 evidence:** M2.1 provisional evidence uses an
  older layout and runner version and cannot be verified by `verify-evidence`.
- **Pinned file changes:** Whenever any pinned file in `files` or `runner_files`
  (including `schemas/`, `scripts/verify-evidence.mjs`, and
  `scripts/acceptance-gate.mjs`) changes, a new controls set must be reviewed
  and provisioned. See [verification-runner.md](verification-runner.md) for the
  M2.3 acceptance gate and Thai Local Pilot runbook.
- **Same-UID trust limit:** Because both the runner and verifier run under the
  same local OS user, a process or user with the same UID can modify or forge
  the entire evidence directory (including recomputing hashes and rewriting logs).
  Stronger provenance requires isolated CI execution planned for M3.
- **What cannot be proven from evidence alone:**
  - Failure causes originating outside step logs, such as `CLEANUP_FAILED`,
    source changes after the run completed, or timeouts occurring after all 24
    steps finished.
  - What files or contents were actually staged and committed during `demo-add`
    and `demo-commit`.
  - The actual contents of `stale.hex` (only the lint/gate outputs are logged).
  - Whether `ZERO_OUTPUT=compact` was actually set in the environment during the
    `gate-compact` step.
  - The cryptographic HMAC seal on the receipt.
  - Narrative or descriptive fields in tool logs are not all validated.
- **Preparing a new controls set and host re-verification:**
  When pinned files change, draft a new controls set (`<control-id>`) outside
  the repository following the reference provisioning workflow described in
  `docs/m2-1-runner.md`, review the diff against the previous control set, and
  rehearse in disposable temporary directories under `/tmp` before installing
  under `/home/USER/.config/zero-blueprint/`. After installation, re-run on the
  host:

  ```sh
  node scripts/verify-runner.mjs \
    --repo /home/USER/src/zerolang-modulator-blueprint \
    --profile blueprint \
    --sha <commit-oid> \
    --control <control-id>

  node scripts/verify-evidence.mjs \
    --run-id <run-id> \
    --repo /home/USER/src/zerolang-modulator-blueprint \
    --profile blueprint \
    --sha <commit-oid> \
    --control <control-id>
  ```

- **No external authenticity:** Passing local verification only shows internal
  consistency against the local reference installed under
  `/home/USER/.config/zero-blueprint/`. It is not a merge authorization or CI
  certification.
