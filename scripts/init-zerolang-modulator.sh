#!/usr/bin/env bash
# Bootstrap a new ZeroLang + Modulator v0.2.0 project in one command.
# Usage: ./init-zerolang-modulator.sh <target-project-dir> [--template elf64-pie]

set -euo pipefail

if [ $# -lt 1 ]; then
  echo "Usage: $0 <target-project-dir> [--template <name>]" >&2
  exit 1
fi

TARGET_DIR="$1"
shift

BLUEPRINT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.zerolang/bin:$PATH"

command -v node >/dev/null 2>&1 || { echo "Error: node (>= 22.19) is required." >&2; exit 1; }
command -v zero >/dev/null 2>&1 || { echo "Error: zero CLI not found. Install via: curl -fsSL https://zerolang.ai/install.sh | sh" >&2; exit 1; }
command -v modulator >/dev/null 2>&1 || { echo "Error: modulator CLI not found. Run 'npm link' inside your modulator checkout." >&2; exit 1; }

if [ -e "$TARGET_DIR" ]; then
  echo "Error: target directory '$TARGET_DIR' already exists." >&2
  exit 1
fi

echo "1/4 Creating verified ZeroLang skeleton at $TARGET_DIR ..."
zero new "$TARGET_DIR" "$@" >/dev/null
TARGET_ABS="$(cd "$TARGET_DIR" && pwd)"

echo "2/4 Installing Modulator v0.2.0 rule pack, atomic gate, and staging files ..."
mkdir -p "$TARGET_ABS/.modulator" "$TARGET_ABS/scripts/lib"
cp "$BLUEPRINT_DIR/scripts/lib/strict-json.mjs" "$TARGET_ABS/scripts/lib/strict-json.mjs"
cp "$BLUEPRINT_DIR/scripts/zero-gate.mjs" "$TARGET_ABS/scripts/zero-gate.mjs"
chmod +x "$TARGET_ABS/scripts/zero-gate.mjs"
cp "$BLUEPRINT_DIR/.modulator/pack.json" "$TARGET_ABS/.modulator/pack.json"
cp "$BLUEPRINT_DIR/templates/project/package.json" "$TARGET_ABS/package.json"
cp "$BLUEPRINT_DIR/AGENTS.md" "$TARGET_ABS/AGENTS.md"

cat << 'EOF' > "$TARGET_ABS/leaf.hex"
0000: 48 89 f0 ; mov rax, rsi
0003: c3       ; ret
EOF
zero fmt --file "$TARGET_ABS/leaf.hex" >/dev/null

cp "$TARGET_ABS/intent.md" "$TARGET_ABS/spec-intent.md"
cat << 'EOF' > "$TARGET_ABS/tests.json"
{
  "cases": [
    {
      "name": "empty",
      "stdin_hex": "",
      "stdout": "0\n",
      "exit": 0
    }
  ]
}
EOF

echo "3/4 Initializing Git repository ..."
git -C "$TARGET_ABS" init -q -b main
git -C "$TARGET_ABS" add -A
git -C "$TARGET_ABS" -c user.name="zerolang-init" -c user.email="init@local" commit -qm "chore: bootstrap ZeroLang + Modulator v0.2.0"

echo "4/4 Validating and approving SHA-256 trust for Modulator rule pack ..."
modulator rule digest "$TARGET_ABS/.modulator/pack.json" --write >/dev/null
modulator rule validate "$TARGET_ABS/.modulator/pack.json" --repo "$TARGET_ABS" --adapter agy >/dev/null
modulator trust approve --pack-id zerolang-verified-workflow --repo "$TARGET_ABS"

echo ""
echo "Ready! Project initialized at: $TARGET_ABS"
echo "Next steps:"
echo "  1. Edit $TARGET_ABS/spec-intent.md and $TARGET_ABS/tests.json"
echo "  2. Start your coding agent in build mode (e.g. MODULATOR_ROLE=build agy)"
