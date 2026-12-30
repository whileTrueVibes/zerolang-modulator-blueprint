# ADR 0001 — Keep published verification blocked in M2; defer isolated evaluator to M3

**Status:** Accepted for M2 scope reduction (Owner decision 2026-12-30);
isolated evaluator architecture **Deferred to M3** (Option B as default starting
direction, not yet approved for implementation).

---

## Owner decision (2026-12-30)

The owner decided to **defer isolated worker execution to M3** and keep the
`published` verification profile statically **`BLOCKED / EVALUATOR_UNAVAILABLE`
(exit 2)** throughout M2.

This decision supersedes the worker/provenance implementation requirements of
M2.1.2 Option 1 and the prior draft local-worker architecture proposal.

### What stays in M2

1. **Scope and trust model:** M2 operates strictly on owner-reviewed, trusted
   local code. Its highest achievable verdict is `VERIFIED / LOCAL_ONLY` (exit 0)
   for the `blueprint` profile, as defined in `M2.0-Verification-Spec-TH.md`. M2
   does not claim to defend against malicious candidate code or isolate evaluator
   credentials.
2. **Gate receipt identity contract (v1):** `scripts/zero-gate.mjs` is restored
   byte-for-byte to SHA-256
   `d0df3f45124d8aaa1e75a928bacdad938ea937b83c4b9bafe468d5e404b3d95b`
   (matching `toolchain.lock.json`), retaining `receipt_contract_version: 1`,
   `revision`, and `receipt_digest` emitted from the actual `zero receipt`
   subprocess, and removing the unhardened `ZERO_GATE_ATTEST_*` socket channel.
3. **Closed `published` boundary:** `scripts/lib/runner-evaluator.mjs` provides
   static closed readiness only—no worker transport, no worker imports, and no
   flag, environment variable, or reference field (`ready`, `evaluator`, callback)
   can open `published`. `scripts/verify-runner.mjs` stops `published` with
   `BLOCKED / EVALUATOR_UNAVAILABLE` (exit 2) before executing any candidate tool
   or plan step.
4. **Blueprint verification path:** `scripts/lib/runner-plan.mjs` runs the
   non-worker blueprint plan directly using real `zero`, `npm`, `modulator`, and
   the reviewed Gate, verifying identical `revision` and `receipt_digest` across
   direct receipt, `npm test`, `gate-full`, `gate-compact`, and `gate-after-commit`,
   along with `placeholder`/`stale` negative controls, public cases, and audit.
5. **Runtime fixes landed in M2:**
   - **npm 11.21.3 config isolation:** `candidateEnvironment` in
     `scripts/lib/runner-controls.mjs` creates two distinct private empty config
     files (`0600` in a `0700` directory inside the run workspace) for
     `npm_config_userconfig` and `npm_config_globalconfig`, avoiding npm 11's
     `double-loading config` failure on `/dev/null` while preventing ambient user
     or system npm config leakage.
   - **Process ownership hardening (D7):** `scripts/lib/process-ownership.mjs`
     and `scripts/lib/runner-io.mjs` check session ID (`sid`) and record the
     kernel uptime tick bound (`leaderExitTick`) when the leader exits. After
     leader reap, any surviving group member whose session does not match or
     whose start tick exceeds `leaderExitTick` (or when `leaderExitTick` cannot
     be verified) receives **0 signals** and reports `BLOCKED / CLEANUP_FAILED`
     (exit 2).

### Rationale

Independent review of run `754970dd-dace-4a35-a053-4f3a43936dd5` confirmed nine
design defects (D1–D9) in the local single-daemon worker draft (same-UID npm
fallback, `0700` `private_root` traversal, `run_id` injection mismatch,
`statvfs(None)` crash on blueprint, random `/tmp` staging crossing a trust
boundary, blueprint/evaluator `HOME` key mismatch, D7 post-reap ownership gap,
missing artifact lifecycle/janitor, and cross-UID `SIGKILL` `EPERM`), plus an
unhardened `ZERO_GATE_ATTEST_SOCKET` path in Gate. Meanwhile, direct rehearsal of
the non-worker blueprint plan with real `zero 0.20.0`, `npm 11.21.3`, `modulator`,
and Gate `d0df3f45…` passed all 21 steps once the npm config `/dev/null` bug was
fixed. Separating local trusted verification (M2) from multi-principal /
isolated evaluator execution (M3) keeps M2 small, auditable, and free of
unverified local daemons.

---

## Pinned upstream findings (retained context)

ZeroLang `v0.20.0` (`a190f28a8db42c6913c92c54128565d32e05ec90`) requires an
authenticated evaluator context for `zero receipt`, `zero test`, and
`zero observe`, and exposes no public-verification or remote-evaluator flag on
`zero receipt`. `zero verify --full` checks bytes independently but does not
substitute for receipt authentication or `npm test`. Direct receipt validation
separates missing/unavailable evaluator contexts (`key-missing`,
`key-unavailable` → `BLOCKED / EVALUATOR_UNAVAILABLE`, exit 2) from malformed or
mismatched receipts (`REJECTED / RECEIPT_INVALID`, exit 1).

---

## Isolated Evaluator Proposal — `Deferred to M3`

All worker source and test files from the 33-file overlay were archived and
hash-verified in `worker-m3-reference.tar.gz` before removal from M2.

**Default starting direction for M3 (not yet approved for implementation):**
**Option B — Isolated Ephemeral VM / Dedicated CI Evaluator**, where evaluation
runs outside the coding agent's machine/distro and emits verifiable attestations,
avoiding persistent local daemons and shared-host key exposure.

Any M3 design and prototype MUST satisfy all seven mandatory conditions below:

1. **No second WSL distro as an isolation boundary:** A second WSL2 distro on the
   same Windows host is NOT an acceptable isolation boundary because a coding
   agent running in the current distro can invoke `wsl.exe` to reach other
   distros.
2. **Separate `blueprint` and `published` jobs:** Isolate the `blueprint` job
   from the `published` job completely, and NEVER inject the `published`
   evaluator key into any job that executes bootstrap code from a commit.
3. **Owner-controlled workflow and verifier:** The evaluation workflow definition
   and verifier code must come strictly from an owner-controlled source, never
   from the commit under verification.
4. **Redesign the Gate authentication channel:** Re-design how candidate `npm test`
   interacts with receipt authentication, explicitly accounting for the facts
   that Node.js has no built-in API for `SO_PEERCRED` and that callers can
   override `ZERO_BIN`.
5. **Re-evaluate archived worker files from §2:** Audit the 33-file M3 reference
   archive (`worker-m3-reference.tar.gz`) to decide which components can be
   reused and which should be discarded rather than assuming reuse.
6. **Prove one prototype environment with real privileges first:** Select a
   single concrete prototype environment and prove isolation, real tool execution,
   cancellation, and cleanup under real OS/CI privileges before full
   implementation.
7. **Evaluator key prerequisite for live `published`:** Live `published`
   verification requires an evaluator key capable of authenticating the target
   published revision (never republish sealed artifacts inside the verifier).
