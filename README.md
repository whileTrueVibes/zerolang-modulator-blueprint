# ZeroLang + Modulator Blueprint

![Blueprint v0.2.0](https://img.shields.io/badge/blueprint-v0.2.0-5046B8?style=flat-square)
![Node.js 22.19 or later](https://img.shields.io/badge/Node.js-%E2%89%A522.19-257447?style=flat-square)
![Bootstrap with Bash](https://img.shields.io/badge/bootstrap-Bash-344155?style=flat-square)

**Give your coding agent a clear definition of done for machine code.** Describe the behavior in plain English, publish the bytes with [ZeroLang](https://zerolang.ai/), and use [PathGuided Modulator](https://github.com/PathGuided/modulator) to require a passing verification run before the agent finishes.

[Quickstart](#quickstart) · [First publication](#first-publication) · [Verification](#verification) · [Troubleshooting](#troubleshooting) · **[คู่มือภาษาไทย](GUIDE-TH.md)**

| You edit | ZeroLang publishes | Modulator checks |
| --- | --- | --- |
| `spec-intent.md`, `tests.json`, `leaf.hex` | A revision with the executable, intent, tests and receipt | Whether the verification command passed for the current Git HEAD |

## Quickstart

Use **Linux x86-64** for the included starter bytes. On Windows, use a Linux environment such as WSL 2 and install all tools inside it. You need Bash, Git, curl, Node.js **22.19+** and npm.

### 1. Install the CLIs

Skip any tool you already have. Review the [ZeroLang installer](https://zerolang.ai/install.sh) before running it. `npm link` makes the Modulator CLI available globally for your current Node.js installation.

```bash
curl -fsSL https://zerolang.ai/install.sh -o install-zero.sh
# Review install-zero.sh before continuing.
sh install-zero.sh
export PATH="$HOME/.zerolang/bin:$PATH"

git clone https://github.com/PathGuided/modulator.git "$HOME/PathGuided/modulator"
(cd "$HOME/PathGuided/modulator" && npm install --omit=peer && npm link)

node --version
zero --version
modulator doctor
```

Add the PATH export to your shell profile to keep it across sessions.

### 2. Create a project

Choose a directory that **does not exist yet**. The [bootstrap script](scripts/init-zerolang-modulator.sh) creates a Git repository and an initial commit. It also writes the pack digest, validates the pack for `agy` and **approves it for the new repository**. Review the [rules](.modulator/pack.json) first.

```bash
git clone https://github.com/whileTrueVibes/zerolang-modulator-blueprint.git
cd zerolang-modulator-blueprint
bash scripts/init-zerolang-modulator.sh "$HOME/my-zero-app"
cd "$HOME/my-zero-app"
MODULATOR_ROLE=build modulator explain --adapter agy
```

Look for `zerolang-verified-workflow` and check for rejected rules. To enable enforcement in your agent, follow the [adapter instructions](https://github.com/PathGuided/modulator#readme). For Codex, check compatibility with `MODULATOR_ROLE=build modulator explain --adapter codex` and follow the [Codex setup guide](https://github.com/PathGuided/modulator/blob/main/docs/adapters/codex-adapter.md).

> [!IMPORTANT]
> A fresh project still contains starter text. **Expect `npm test` to fail until you publish your first change.** Run it in the generated project, where ZeroLang stores the revision and receipt.

## First publication

Try a small task with a result you can check by hand. Give your agent the [project contract](AGENTS.md) and this prompt in the generated project.

> Return twice the input length in bytes. Specify the behavior in spec-intent.md. Add cases to tests.json for empty input and the two bytes 61 62, expecting 0 and 4 respectively, each followed by a newline. Implement the change in leaf.hex. Stop before publishing so I can review the files.

Review all three files. The first write freezes the criteria, so replace the placeholder and change the starter bytes before proceeding.

```bash
zero verify-leaf --file leaf.hex &&
zero fmt --file leaf.hex &&
zero lint --file leaf.hex &&
zero write --project . --range leaf_main --leaf-file leaf.hex \
  --intent-file spec-intent.md --tests-file tests.json &&
npm test
```

For later code-only fixes, publish the updated leaf and rerun the gate.

```bash
zero write --project . --range leaf_main --leaf-file leaf.hex && npm test
```

## Verification

In a generated project (using [templates/project/package.json](templates/project/package.json)), `npm test` and `npm run verify` run [zero-gate.mjs](scripts/zero-gate.mjs) directly. In this blueprint repository checkout itself, `npm test` and `npm run verify` run [check-blueprint.mjs](scripts/check-blueprint.mjs), which rebuilds from source in a temporary `HOME`, checks that committed artifacts are reproducible (excluding only `seal.mac` in `receipt.json`), and then runs [zero-gate.mjs](scripts/zero-gate.mjs) on the rebuilt copy. The gate stops at the first failure.

| Check | Pass condition |
| --- | --- |
| 1 · Intent | Published `intent.md` is nonempty and free of the starter placeholder. |
| 2 · Lint | At least one hex file exists. All `*.hex` files directly under the root and `src/` pass lint. |
| 3 · Receipt | `zero receipt` accepts the published artifacts. |
| 4 · Published bytes | If root `leaf.hex` exists, its packed bytes match the range reported by `zero observe`. |
| 5 · Full verification | `zero verify --full` succeeds for the project. |
| 6 · Public tests | `zero test` succeeds, reports execution and records at least one case. |

On success, look for `"ok":true` and `"receipt":"verified"` in the JSON output. Add cases for edge conditions that matter to your specification. A passing gate only covers the checks above.

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| Cannot find `zero` | Check `command -v zero` in the agent's shell. For the gate, set `ZERO_BIN` to the absolute CLI path. |
| `revision-exists` on first write | Check whether your leaf still contains the original four bytes. Implement the intended behavior before publishing. |
| `receipt-untrusted` | Inspect the Git diff, recover the published artifacts from a known good revision and reapply your edits through the staging files. |
| `envelope-mismatch` / `key-missing` | Receipts are signed with the publishing machine's local key and only verify on that machine. Never copy or share `~/.zerolang/key` across machines. In the blueprint repository, use `npm test` (which checks reproducibility via `scripts/check-blueprint.mjs`); in a generated project, publish locally with `zero write`. |
| Unpublished edits | Publish the updated leaf with `zero write`, then rerun `npm test`. |

## Benchmark

The [Thai experiment report](benchmark/REPORT-TH.md) records **0/16** holdout cases passed with ZeroLang alone and **16/16** with Modulator on one `flash_lite` task, `paren_depth_unquoted`. The experiment informed v0.2.0. These scores describe that single comparison. See the [Python grader](benchmark/grade-paren-depth.py) for the cases.

---

**ภาษาไทย** · [คู่มือติดตั้งและเชื่อมต่อ Coding Agent](GUIDE-TH.md) · [รายงานการทดลอง A/B](benchmark/REPORT-TH.md)
