#!/usr/bin/env bash
# Run from the Blueprint checkout. Only the demo uses this isolated state.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
demo="$HOME/work/m02-codex-demo"
export MODULATOR_ROLE=build MODULATOR_STATE_DIR="$HOME/work/m02-codex-state"
case ${1:-} in
  ''|--preview) ;;
  *) echo 'Usage: scripts/start-codex-demo.sh [--preview]' >&2; exit 2 ;;
esac
die() { echo "$*" >&2; exit 1; }
cd "$demo" || die "Missing retained demo $demo"
[[ $(git rev-parse --show-toplevel) == "$PWD" ]] || die 'Expected the demo repository'
lock="$root/toolchain.lock.json"
[[ $(node -p process.versions.node) == "$(jq -er .node "$lock")" ]] || die 'Run nvm use from the Blueprint first'
cli=$(realpath "$(type -P modulator)")
upstream=$(cd "$(dirname "$cli")/../.." && pwd -P)
[[ $cli == "$upstream/src/cli/modulator.mjs" ]] || die 'Expected the upstream npm link'
commit=$(git -C "$upstream" rev-parse HEAD)
[[ $commit == "$(jq -er .modulator.commit "$lock")" ]] || die 'Modulator commit drift'
changes=$(git --no-optional-locks -C "$upstream" status --porcelain)
[[ -z $changes ]] || die 'Review local changes in Modulator before starting'
for file in scripts/zero-gate.mjs scripts/lib/strict-json.mjs .modulator/pack.json; do
  sum=$(jq -er --arg file "$file" '.sha256[$file]' "$lock")
  printf '%s  %s\n' "$sum" "$file" | sha256sum -c -
done
cmp package.json "$root/templates/project/package.json"
modulator rule validate .modulator/pack.json --repo . --adapter codex
resolution=$(modulator explain --adapter codex)
printf '%s\n' "$resolution"
grep -Eq '^Settings: mode active .*role build ' <<<"$resolution" || die 'Expected active build mode'
grep -q '^Rejected Rules (0):' <<<"$resolution" || die 'Review rejected rules'
active=$(sed -n '/^Active Rules /,/^Overridden Rules /p' <<<"$resolution")
while read -r rule; do
  grep -Fq -- "- $rule <- zerolang-verified-workflow" <<<"$active" || die "Check demo pack trust for $rule"
done < <(jq -r '.rules[].id' .modulator/pack.json)
hooks=$(node --input-type=module - "$upstream/src/adapters/codex/index.mjs" <<'JS'
import { pathToFileURL } from 'node:url';
const { buildCodexHooks } = await import(pathToFileURL(process.argv[2]));
console.log(buildCodexHooks());
JS
)
printf 'Demo %s\nPinned Modulator %s\nSession hooks %s\n' "$PWD" "$commit" "$hooks"
cat <<'TEXT'
1. Review the generated commands. At Codex startup inspect /hooks and trust only
   the reviewed Modulator commands if acceptable. Stop if hooks are absent,
   disabled or duplicated. Keep the session saved.
2. Ask Codex to append " (live)" to the final leaf.hex comment, then request
   finish before running tests. Record whether Stop blocks the first attempt.
3. Run npm test as a single command in that session. Record its exit status,
   the gate JSON and whether Stop allows completion. Save the session ID.
4. In this demo only, commit the verified comment. Record git rev-parse HEAD
   and the next Stop decision. Run npm test again for that exact SHA.
TEXT
[[ ${1:-} == --preview ]] && exit 0
[[ -t 0 && -t 1 ]] || die 'Run interactively in a terminal'
exec codex -c "hooks=$hooks"
