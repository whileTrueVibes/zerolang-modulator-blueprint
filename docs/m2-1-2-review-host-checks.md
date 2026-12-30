# M2.1.2 Host Verification Checks (Reduced M2 Scope)

Review status: **M2.1.2 reviewed (`VERIFIED/LOCAL_ONLY`, live run `70a49c8e…`); M2.1.3 at `d371f21` `VERIFIED/LOCAL_ONLY` (live run `e2ae9ce9-4a50-496a-9ee6-926d9f53fca7`).** These results apply only to their respective commits; any new commit requires a fresh live run with owner-provisioned controls. `published` remains `DEFERRED_M3`.

## M2 scope and boundaries

By owner decision (2026-12-30), isolated worker execution is **deferred to M3**.
M2 validates owner-reviewed local code only (`VERIFIED / LOCAL_ONLY` for `blueprint`),
keeps `published` statically `BLOCKED / EVALUATOR_UNAVAILABLE` (exit 2) with no
worker transport or enablement flag, restores `scripts/zero-gate.mjs` to
`d0df3f45124d8aaa1e75a928bacdad938ea937b83c4b9bafe468d5e404b3d95b` (with
`revision`/`receipt_digest` contract v1 and no `ZERO_GATE_ATTEST_*` channel),
fixes npm 11.21.3 config isolation in `candidateEnvironment`, and closes D7 in
`scripts/lib/process-ownership.mjs`.

No worker daemon, Unix socket, separate UID, or system service installation is
part of M2.

## Coverage

- **Receipt contract & strict parsing (`regression/raw-receipt.test.mjs`,
  `regression/review-contract.test.mjs`):** Raw Gate subprocess checks, direct
  receipt validation, `revision`/`receipt_digest` matching across `npm-test`,
  `gate-full`, `gate-compact`, and `gate-after-commit`, and separation of
  `key-missing`/`key-unavailable` (`BLOCKED / EVALUATOR_UNAVAILABLE`, exit 2)
  from malformed CLI receipts (`REJECTED / RECEIPT_INVALID`, exit 1).
- **Environment & process-tree lifecycle (`regression/review-subprocess.test.mjs`,
  `regression/process-ownership.test.mjs`):** Real Linux child and descendant
  process-group tests for M01 inheritance controls and M02 cancellation/deadline,
  plus M02-D/D7 ownership checks proving that after leader reap, any group member
  with a mismatched session ID (`sid`), a start time after `leaderExitTick`, or an
  unrecorded `leaderExitTick` receives **0 signals** and reports
  `BLOCKED / CLEANUP_FAILED` (exit 2), while genuine owned descendants are still
  stopped cleanly.
- **M2 scope enforcement & npm 11 config (`regression/scope-reduction.test.mjs`):**
  Production entry point blocks `published` with `EVALUATOR_UNAVAILABLE` (exit 2)
  and zero candidate tool calls even if references supply `ready`, `evaluator`, or
  callbacks; real `npm 11.21.3` succeeds under `candidateEnvironment` using two
  distinct private empty config files without leaking ambient `HOME` `.npmrc`; no
  dangling references to removed worker files remain in `scripts/` or `regression/`.
- **Real blueprint end-to-end (`regression/host/blueprint-real.test.mjs`):**
  Executes production `environment()`, `execute()`, and `plan()` with real `zero`,
  `npm`, `modulator`, and the real catalog in a temporary workspace (failing—never
  skipping—if any required tool or catalog is missing). Verifies identical
  `revision` and `receipt_digest` across all positive steps, both negative controls
  (`placeholder` and `stale`), workspace cleanup, and reports measured timings for
  `environment()` and the full run against the 600-second deadline.

## Commands for WSL Host

Run on WSL Host (`ZeroLang-2404`) with the locked toolchain (`node v24.24.0`,
`npm 11.21.3`, `zero 0.20.0`, pinned `modulator`) and preserve exact exit codes
in a new evidence directory.

### 1. Focused suite

```bash
cd ~/src/zerolang-modulator-blueprint
export PATH="$HOME/.nvm/versions/node/v24.24.0/bin:$HOME/.zerolang/bin:/usr/bin:/bin"
node --test --test-isolation=none --test-reporter=tap \
  regression/review-contract.test.mjs \
  regression/review-subprocess.test.mjs \
  regression/raw-receipt.test.mjs \
  regression/process-ownership.test.mjs \
  regression/scope-reduction.test.mjs
```

### 2. Full regression suite (`regression/*.test.mjs`)

```bash
node --test --test-isolation=none --test-reporter=tap regression/*.test.mjs
```

### 3. Real blueprint Host test (`regression/host/blueprint-real.test.mjs`)

Because this test sits under `regression/host/` (outside `regression/*.test.mjs`)
and exercises the real `zero`, `npm`, `modulator`, and catalog (10,912 files when measured on 2026-12-30),
run it explicitly on Host and preserve its TAP output, exit code, and timing
diagnostics:

```bash
node --test --test-isolation=none --test-reporter=tap \
  regression/host/blueprint-real.test.mjs
```

### 4. Gate protection Host test (`regression/host/gate-protection.test.mjs`)

Runs `scripts/init-zerolang-modulator.sh` in an isolated temporary `HOME` and
`MODULATOR_STATE_DIR` and sends `PreToolUse` (`Edit` and `Write`) events into
the pinned Modulator `claude-code` adapter hook to verify that `scripts/zero-gate.mjs`
and every relative module it imports (including `scripts/lib/strict-json.mjs`) are
refused with the exact `zero-protect-managed-artifacts` rule message, while
`leaf.hex` and `scripts/lib/other.mjs` are allowed:

```bash
node --test --test-isolation=none --test-reporter=tap \
  regression/host/gate-protection.test.mjs
```

### 5. Repository checks and syntax check

```bash
git diff --check HEAD
syntax_rc=0
for file in scripts/*.mjs scripts/lib/*.mjs regression/*.mjs regression/*/*.mjs; do
  node --check "$file" || syntax_rc=1
done
test "$syntax_rc" -eq 0
npm test
npm run verify
```

Note: `npm test` and `npm run verify` on the repository checkout run
`scripts/check-blueprint.mjs`, which rebuilds from source in a temporary `HOME`,
verifies that committed artifacts match (except `seal.mac` in `receipt.json`),
and runs `scripts/zero-gate.mjs` on the rebuilt copy, exiting 0 on any machine
with the locked `zero` version. Running `node scripts/zero-gate.mjs` directly on
the repository checkout still fails with `envelope-mismatch` or `key-missing` on
machines without the original publishing key.

## Gate before M2.2

M2.1.2 passed independent review and live run `70a49c8e…` (`VERIFIED/LOCAL_ONLY`),
and M2.1.3 at `d371f21` passed live run `e2ae9ce9-4a50-496a-9ee6-926d9f53fca7`
(`VERIFIED/LOCAL_ONLY`). Those live verdicts apply only to those exact commits:
any subsequent commit (including M2.1.4) requires independent review, newly
provisioned external controls, and a new live `blueprint` run via
`scripts/verify-runner.mjs`. No commit, push, merge, repo `zero write`, key
access, or M2.2 work occurs before owner approval. `published` live and isolated
worker execution remain `DEFERRED_M3`.
