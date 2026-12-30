# M2.1.1 corrective actions

This revision corrects the M2.1 review; it does not implement M2.2 or authorize
acceptance. The 133 existing test scenarios remain, with positive plan doubles
upgraded to supply a complete verified receipt and an explicitly simulated
published evaluator. New tests are in `regression/corrective-receipt.test.mjs`
and `regression/corrective-actions.test.mjs`.

## Receipt identity and evaluator boundary

A successful receipt now requires process exit zero, `ok: true`,
`code: verified`, lowercase `sha256:<64 hex>` revision and receipt_digest,
revision equality with current.json, and safe positive integer ranges/cases
matching the externally reviewed policy. The actual ZeroLang receipt_digest is
retained unchanged. `receipt_stdout_sha256` separately hashes the raw stdout;
the receipt step's stdout artifact also has its own SHA-256. Whitespace changes
therefore cannot change the asserted receipt identity. The plan checks receipt
before npm and checks revision binding again after the plan.

`RECEIPT_INVALID` (REJECTED, exit 1) is the proposed reason extension for missing,
malformed or inconsistent results from an established evaluator. A failed result
from a trusted evaluator is rejected; an unknown evaluator must not be inferred
from that failure.

Published execution currently has **no production evaluator adapter**. It returns
`EVALUATOR_UNAVAILABLE` (BLOCKED, exit 2; proposed spec extension) before running
candidate npm/gate commands. An earlier argument, identity, control, tool or
snapshot failure still takes precedence. No JSON flag, environment variable or
key-path argument enables published verification. The evaluateReceipt callback
in plan tests is a synthetic in-process dependency, not a CLI or reference
configuration option. Production `run` supplies no callback. Tests for invalid
authenticated receipts simulate an already established evaluator; they are not
cryptographic authentication evidence.

Resolving published readiness requires a maintainer-controlled evaluator boundary
that keeps authentication material inaccessible to candidate scripts and binds
the result to the exact immutable revision. The existing protected gate invokes
receipt verification itself. Supplying a separate receipt result alone cannot
make that gate authenticate in an empty HOME. A reviewed protocol/worker design
must cover both the separate receipt call and the protected gate, without
weakening either. Merely sharing the original HOME, mounting/copying keys,
republishing the project, or treating an envelope mismatch as validity is not a
solution. A separate HOME and temp directory are not an OS security boundary
against code running as the same user. No host service is introduced here.

Blueprint uses only a new disposable demo and its new local evaluator context.
No original evaluator key, credential or trust store is read, copied or exported.
The demo HOME is removed with the workspace after the run.

## Other corrected controls

- Versions: npm accepts exactly its numeric version line; Node exactly `vX.Y.Z`;
  ZeroLang exactly `zero X.Y.Z (linux-x86_64)`. Reference `tools.zero.target`
  must now explicitly be `linux-x86_64`. Prefix/suffix/banner/extra-line and
  alternate-target matches are rejected. Hash checks remain mandatory.
- Audit: absent audit is optional only when policy allows it. Present malformed,
  null, negative, noninteger or nonzero unsafe_bytes always reject. JSON numbers
  outside the safe range reject at the parser before audit evaluation.
- Catalog: validate actual root, descendants (including empty directories), all
  ancestors, ownership, write modes, symlinks, bytes and complete inventory.
  Only a root-owned sticky shared ancestor such as /tmp is allowed; catalog
  directories themselves cannot be group/world writable. Revalidate the actual
  isolated-HOME discovery copy. Do not accept a catalog that shadows tool bin.
- T15: compare a valid compact result with full failure before interpreting npm
  failure. This returns OUTPUT_MISMATCH even when npm also fails. Missing tools,
  timeout/cancellation and malformed compact results retain their own errors.
- Workspace: create a private runner-owned temp directory outside source and
  evidence. Track the root's device/inode in an in-memory handle. Finally removes
  only that run's workspace on success, rejection, cancellation or deadline.
  Refuse forged handles or replaced/symlink roots; never glob or delete previous
  runs. Symlink targets and sibling directories are preserved. CLEANUP_FAILED is
  BLOCKED and requires manual inspection. SIGKILL/crash cannot run finally; a
  leftover workspace must not be exported, and no automatic orphan sweep exists.
- Deadlines: one monotonic 600-second budget covers preflight, Git, execution,
  snapshot traversal and final source/snapshot checks. Each Git/child timeout is
  capped by remaining time. Expiry/cancellation prevents further verification and
  prevents VERIFIED. Cleanup and writing failure diagnostics still run after
  expiry; they do not run candidate code or restart verification. Blocking kernel
  filesystem operations and cleanup are not hard-real-time interruptible; a
  separately supervised worker remains necessary for a strict OS wall-clock SLA.
- Git: ls-tree plus binary-safe cat-file --batch replaces per-blob processes.
  Deduplicate object requests, check exact response IDs/types/lengths, preserve
  NUL/LF bytes and modes, and reject truncated/extra responses. A batch larger
  than the existing 64 MiB buffer cap blocks rather than running partially.

`createRunner` is an in-process dependency-injection factory used to exercise the
actual orchestration/finally/evidence boundary under controlled fixtures. The CLI
is bound to concrete production services and has no injection or approval flag.
All simulated run evidence is temporary and identified as simulated in tests.

## Re-test on WSL Host

No dependency installation or control approval is needed for regression:

```sh
cd ~/src/zerolang-modulator-blueprint
export PATH="$HOME/.nvm/versions/node/v24.24.0/bin:$HOME/.zerolang/bin:/usr/bin:/bin"
node --test --test-isolation=none --test-reporter=tap \
  regression/public-results.test.mjs regression/runner.test.mjs \
  regression/corrective-receipt.test.mjs regression/corrective-actions.test.mjs
```

Use a fresh evidence directory when retaining new logs. The previous Host
133/133 result applies only to M2.1 and must not be relabeled as M2.1.1 evidence.
No full live verification is claimed until the new tests and independent controls
are reviewed and the evaluator architecture is resolved.
