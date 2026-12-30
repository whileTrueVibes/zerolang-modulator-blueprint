# ZeroLang + Modulator Project Contract (v0.2.0)

## Editable vs. Receipt-Sealed Files
- **Author & edit these files:**
  - **`spec-intent.md`** — staged plain-English specification, non-goals, and ambiguity rulings.
  - **`tests.json`** — staged public cases: `{"cases":[{"name":"basic","stdin_hex":"2829","stdout":"1\n","exit":0}]}` (>= 1 case required).
  - **`leaf.hex`** (or `src/*.hex`) — authored machine code hex bytes with canonical rulers and comments. Never use a C/Rust compiler, assembler, or script to generate machine code.
- **Receipt-sealed & protected files (NEVER edit, overwrite, or delete directly):**
  - `intent.md`, `tests/public.json`, `app`, `current.json`, `project.json`, `revisions/**`, `scripts/zero-gate.mjs`, and `scripts/lib/strict-json.mjs`.
  - Editing `intent.md` or `tests/public.json` directly in place invalidates the active receipt (`receipt-untrusted`). Always publish them from `spec-intent.md` and `tests.json` via `zero write`.

## Standard Build & Publication Loop
1. Inspect ranges or verified catalog routines:
   - `zero observe --project . --flow`
   - `zero catalog search --target linux-x86_64 --q <topic>`
2. Validate and format `.hex` before publishing:
   - `zero verify-leaf --file leaf.hex && zero fmt --file leaf.hex && zero lint --file leaf.hex`
3. Publish verified bytes atomically:
   - First authored write on a `zero new` template freezes criteria from `spec-intent.md` and `tests.json`:
     `zero write --project . --range leaf_main --leaf-file leaf.hex --intent-file spec-intent.md --tests-file tests.json`
   - Subsequent code-only fixes after criteria freeze:
     `zero write --project . --range leaf_main --leaf-file leaf.hex`
4. Run the atomic verification gate (enforced at finish by `.modulator/pack.json`):
   - `node scripts/zero-gate.mjs` (or `npm test`)
