# M2.1.2 Host readiness

The starting commit is `3166185266adc9c094680296a6ad12b529135f3c` on
`feature/m2-1-verification-runner`.

## M2 scope decision (2026-12-30)

By owner decision on 2026-12-30, the isolated evaluator worker is **deferred to M3**.
M2 applies to owner-reviewed, trusted local code only:

- **`blueprint` profile:** highest achievable verdict is `VERIFIED / LOCAL_ONLY`
  (exit 0), as defined in `M2.0-Verification-Spec-TH.md`. It verifies the reviewed
  bootstrap, Modulator validation, placeholder/stale negative controls, real `zero`
  publish/receipt/verify/test, real `npm test` invoking the reviewed Gate
  (`scripts/zero-gate.mjs`, SHA-256 `d0df3f45124d8aaa1e75a928bacdad938ea937b83c4b9bafe468d5e404b3d95b`),
  full/compact parity with matching `revision` and `receipt_digest`, and post-commit
  Gate verification in a disposable temporary workspace. It makes **no claim** of
  defending against malicious candidate code or isolating evaluator credentials.
- **`published` profile:** remains statically **`BLOCKED / EVALUATOR_UNAVAILABLE`
  (exit 2)** in M2 before any candidate tool or plan step runs. No worker daemon,
  Unix socket, systemd unit, or enablement flag/config exists in M2. See
  `docs/adr/0001-published-evaluator-boundary.md` for M3 conditions.

## Maintainer checklist (review material, not a provisioned reference)

- Review the runner diff, restored Gate (`d0df3f45…`), `toolchain.lock.json`,
  `process-ownership.mjs` (D7), `candidateEnvironment` npm config isolation, and
  all regression tests. Changes in the working tree are not part of starting commit
  `3166185266adc9c094680296a6ad12b529135f3c`.
- Independently select the repo identity, canonical root, profile, and policy.
  Check every expected name/input/output/range, audit requirement, and test name.
- Confirm exact versions/hashes of Node (`v24.24.0`), npm (`11.21.3`), zero
  (`0.20.0`), guest-exec, Modulator (clean commit), normal catalog discovery, full
  catalog inventory, and directory/ancestor ownership and modes.
- Choose an evidence root outside source and workspace. Provision registration
  and controls manually after independent review. No worker service, extra Linux
  UID, or evaluator credential setup is required or supported in M2.
- Do not run `zero write` in the repository checkout or edit receipt-sealed files.
- Keep `published` blocked until M3 delivers an approved isolated evaluator boundary
  and an evaluator key capable of authenticating the target revision.

## Necessary Host commands

Run the verification suites on Linux Host with the locked toolchain (`node v24.24.0`,
`npm 11.21.3`, `zero 0.20.0`, pinned `modulator`) and preserve TAP output and actual
exit codes in a new evidence directory. See `docs/m2-1-2-review-host-checks.md` for
the exact focused, full, and real-blueprint Host commands.

Only after independent review, a clean owner-approved commit SHA, and independently
provisioned external controls for that SHA (replace `<control-id>` with the control
ID provisioned by the owner for that exact commit):

```sh
node scripts/verify-runner.mjs --repo "$PWD" --profile blueprint \
  --sha "$(git rev-parse HEAD)" --control <control-id>
```

Expected highest verdict: `VERIFIED / LOCAL_ONLY` (exit 0) for `blueprint` when all
required positive and negative checks pass. Running `--profile published` returns
`BLOCKED / EVALUATOR_UNAVAILABLE` (exit 2) without executing candidate tools.
