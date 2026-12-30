# M2.1 local runner — implementation and provisioning

M2.1.1 update: see `m2-1-1-corrective-actions.md`. Published live execution is
BLOCKED/EVALUATOR_UNAVAILABLE until a protected evaluator adapter exists.

This is an advisory local runner for reviewed code on Linux x86_64. It never
returns ACCEPTED and is not a merge check. M2.2 evidence verification is
implemented in `scripts/verify-evidence.mjs`; see [m2-2-evidence.md](m2-2-evidence.md).
M2.3 acceptance policy and M2.4 live certification are not implemented here.
No reference is shipped or auto-approved. No host service is installed.

Run with the reviewed Node executable (replace `<control-id>` with the control ID provisioned by the owner for that exact commit):

```sh
node scripts/verify-runner.mjs --repo "$PWD" --profile blueprint \
  --sha "$(git rev-parse HEAD)" --control <control-id>
```

The only four flags are required, unique, and have literal values. The repo
must be a canonical absolute Git root; SHA must be a full commit object ID.
Published uses the same CLI with `--profile published` and its own registration
and reference. Missing reference returns BLOCKED/CONTROL_MISSING after Git
identity checks. Dirty inputs, changed identity, unreviewed controls, and missing
tools fail closed. Node subprocess errors (including EPERM) are BLOCKED.
JSON on stdout is the only CLI result; exit 0 means VERIFIED/LOCAL_ONLY.

## Maintainer provisioning (manual; outside candidate)

Review the runner and all execution surfaces independently first. Create
`~/.config/zero-blueprint/registry.json` and
`~/.config/zero-blueprint/controls/<id>/reference.json` yourself, owned by the
invoking user, with no group/world write permissions and no symlink directories.
Do not populate or approve these automatically from candidate values. The
reference remains `trust: local-reviewed`, `baseline: candidate`; it does not
approve the M1 lock or authorize merging.

Registry shape (substitute canonical real paths and a stable repository ID):

```json
{
  "evidence_root": "/home/USER/evidence/M2/runs",
  "repositories": [
    {
      "root": "/home/USER/src/zerolang-modulator-blueprint",
      "repo_id": "zerolang-modulator-blueprint",
      "profile": "blueprint",
      "controls": ["<control-id>"]
    }
  ]
}
```

The reference has the following fields. This is a provisioning description,
not a ready-to-trust reference; all digests must come from reviewed material.

| Field | Value |
|---|---|
| schema_version | 1 |
| repo_id, profile | Match registry entry |
| trust, baseline | local-reviewed, candidate |
| policy_id | Maintainer-assigned policy revision ID |
| policy | `verified_ranges`, `cases`, `require_audit`, and blueprint `regression_names` |
| policy_digest | SHA-256 of UTF-8 `JSON.stringify(policy)` |
| tools | Entries for node, npm, zero, guest-exec, modulator, bash, git; each has absolute resolved executable `path`, SHA-256 `sha256`, and `version`; zero also requires `target: linux-x86_64` |
| toolchain_digest | SHA-256 of UTF-8 `JSON.stringify(tools)` |
| files | Reviewed candidate controls, each `{path, mode, sha256}` |
| runner_files | Independently reviewed running verifier, same entry format |
| modulator | `{root, commit}`; canonical checkout and full clean commit |
| catalog | `{id, root, home_relative, files}`; reviewed host installation manifest |

`mode` is `100644` or `100755`; file hashes are lowercase SHA-256 of exact bytes.
Lists must include the gate, pack, package.json, `templates/project/package.json`,
all scripts, schemas (`schemas/`), regression fixtures and tests, toolchain lock,
any npm config/lockfile/dependency inputs. Blueprint also requires the stock bootstrap
and all four double-length fixture files, and compares the bootstrapped demo's
`package.json` against `templates/project/package.json`.
`runner_files` includes `scripts/verify-runner.mjs`, `scripts/verify-evidence.mjs`,
every `schemas/` file, and every `scripts/lib/` file
from the verifier checkout actually executing. New executable surfaces must
receive review and a new reference; no lock is updated by the runner.

`policy.cases` uses the public cases format (`name`, `stdin_hex`, `stdout`,
`exit`). Blueprint must pin the supplied empty/ascii/thai cases and one range.
`regression_names` lists all 36 existing test names exactly (plus any separately
reviewed additions to that suite); skipped, missing, extra or duplicate tests
fail. Published requires its own case set and range count; three is not its
default. `require_audit: true` blocks when full verify lacks an explicit audit.

Resolve npm/modulator executable symlinks before recording their paths; review
runtime dependencies along with these executables. Catalog `root` is the normal
host discovery installation, not a caller override. `files` is the exact
recursive regular-file inventory; reject symlinks and extras. `home_relative`
is its reviewed discovery path beneath `.zerolang/` in the isolated HOME.
The runner copies only catalog files there, checks the copied inventory, and
runs a catalog discovery smoke command. It never imports ZERO_BIN,
ZERO_CATALOG_DIR, NODE_OPTIONS, user npmrc, tokens or personal Git configuration.

## Execution and evidence

Both profiles materialize regular blobs from a fixed Git tree, preserve bytes
and executable bits, and compare manifests before/after execution. Symlinks,
gitlinks and LFS pointers are unsupported. Source cleanliness includes direct
tracked-byte checks, even for assume-unchanged files. Source Git/index are never
written. Copies under a private work directory are the only execution targets.

Blueprint runs the original regression, stock bootstrap in a disposable demo,
placeholder rejection, double-length publication, npm test, full/compact direct
gate, named public cases, independent receipt and audit, stale rejection, and a
post-demo-commit gate. Bootstrap approval occurs only inside this reviewed,
disposable demo under a private HOME/state. Demo commits are temporary fixture
identities, never source commits. Published never runs zero write or bootstrap.

Each child has closed stdin, shell=false, explicit argv, a limited environment,
120-second deadline and 2 MiB per-stream cap. Execution has a 600-second budget.
Timeout/cancellation/overflow terminates the child process group and blocks.
The source is checked again even after failure. Unsupported subprocess operation
in the agent sandbox must be rerun on the host, not bypassed.

A UUID run directory is exclusive and mode 0700, artifact files 0600. Inputs,
environment, raw step logs and checks are hashed; manifest.json is renamed last.
Work copies are created outside the evidence tree and cleaned in finally using
an in-memory ownership handle. Completed evidence is never deleted automatically.
Crash leftovers require manual inspection and must never be exported. Pre-run failures can have null run ID/path. Log
export is blocked on recognized credential markers. This is a conservative
screen, not a guarantee that arbitrary untrusted output is safe to export.
Evidence conforms to `schemas/evidence.schema.json` (runner version `m2.2.0`)
and is re-verified independently by `scripts/verify-evidence.mjs`; see
[m2-2-evidence.md](m2-2-evidence.md). Never infer external authenticity from
local checksums alone.

## Tests and host commands

The runner suite labels stage A scenarios T01–T21, T34, T35, T37–T41. Both profiles
are parameterized where applicable. Tests using simulated steps explicitly say
so. Temporary Git fixtures use commit-tree only in temporary test repositories.
There are no source commits. Tests never install or approve a real reference.

Run these in WSL Host, keeping evidence outside this checkout:

```sh
cd ~/src/zerolang-modulator-blueprint
export PATH="$HOME/.nvm/versions/node/v24.24.0/bin:$HOME/.zerolang/bin:/usr/bin:/bin"
mkdir -p /tmp/m2-1-host-evidence
node --test --test-isolation=none --test-reporter=tap \
  regression/public-results.test.mjs regression/runner.test.mjs \
  > /tmp/m2-1-host-evidence/regression.tap 2>&1
# Inspect the exit status immediately; do not pipe the test process.
npm test > /tmp/m2-1-host-evidence/blueprint-check.log 2>&1
```

In the Blueprint repository checkout, `npm test` and `npm run verify` run
`node scripts/check-blueprint.mjs` (rebuilding from source in an isolated `HOME`,
comparing committed artifacts except `seal.mac`, and running
`scripts/zero-gate.mjs` on the rebuilt project). Running
`node scripts/zero-gate.mjs` directly against the repository checkout remains
bound to the original publishing host key and fails with `envelope-mismatch` or
`key-missing` on other machines.

Live runner verification requires a maintainer-reviewed, clean commit containing
this implementation and an external reference for that exact control set. This
session does not create that source commit. After those prerequisites exist,
replace `<control-id>` with the control ID provisioned by the owner for that exact commit:

```sh
node scripts/verify-runner.mjs --repo "$PWD" --profile blueprint \
  --sha "$(git rev-parse HEAD)" --control <control-id>
# For a separately registered clean published project:
node scripts/verify-runner.mjs --repo /absolute/path/to/published-project \
  --profile published \
  --sha "$(git -C /absolute/path/to/published-project rev-parse HEAD)" \
  --control published-local-v1
```

Do not use the current baseline SHA to certify uncommitted runner additions.
Do not repair the existing receipt by editing sealed files, and do not alter
trust or catalog discovery merely to turn a failed check green.

For M2.3 acceptance gate usage, self-pinning of `scripts/acceptance-gate.mjs`,
and the Thai Local Pilot runbook, see [verification-runner.md](verification-runner.md).
