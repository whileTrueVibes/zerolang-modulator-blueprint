#!/usr/bin/env bash
# Read-only. Exit 0 for complete, 1 for drift, 2 for incomplete checks.
set -uo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P) || exit 2
lock=$root/toolchain.lock.json
rc=0
pass() { printf 'PASS %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*"; rc=1; }
unknown() { printf 'UNKNOWN %s\n' "$*"; if (( rc == 0 )); then rc=2; fi; }
if ! jq -e '.sha256 and .modulator.commit' "$lock" >/dev/null; then
  unknown 'Need jq and a readable toolchain.lock.json'
  exit 2
fi
pin() { jq -er "$1" "$lock"; }
compare() {
  if [[ -z $2 || -z $3 ]]; then unknown "$1 unavailable"
  elif [[ $2 == "$3" ]]; then pass "$1 $2"
  else fail "$1 got $2, expected $3"
  fi
}
checksum() {
  local sum expected
  expected=$(jq -er --arg key "$1" '.sha256[$key]' "$lock")
  sum=$(sha256sum -- "$2") || { unknown "Cannot hash $2"; return 1; }
  compare "$1 sha256" "${sum%% *}" "$expected"
  [[ ${sum%% *} == "$expected" ]]
}
compare OS "$(uname -s)" "$(pin .platform)"
compare CPU "$(uname -m)" "$(pin .architecture)"
compare .nvmrc "$(cat "$root/.nvmrc")" "$(pin .node)"
for name in scripts/zero-gate.mjs scripts/lib/strict-json.mjs .modulator/pack.json; do
  checksum "$name" "$root/$name"
done

declare -A bin
for name in node npm zero modulator codex; do
  path=$(type -P "$name")
  if [[ $name == zero && -n ${ZERO_BIN:-} ]]; then path=$ZERO_BIN; fi
  if [[ -z $path ]] && type -P "$name.exe" >/dev/null; then
    fail "$name only found as Windows executable $(type -P "$name.exe")"
    continue
  fi
  if [[ -z $path || ! -x $path || -d $path ]]; then
    fail "$name missing or not executable ($path)"
    continue
  fi
  real=$(realpath "$path") || { unknown "$name resolution"; continue; }
  case "$path:$real" in
    */mnt/[a-zA-Z]/*|*.exe|*.cmd|*.bat) fail "$name Windows path $real"; continue ;;
  esac
  kind=$(file -Lb "$real") || { unknown "$name executable format"; continue; }
  case "$kind" in
    *PE32*|*MS-DOS*) fail "$name Windows binary $real"; continue ;;
    *ELF*|*script*) pass "$name Linux path $real" ;;
    *) unknown "$name format $kind"; continue ;;
  esac
  bin[$name]=$real
done

if [[ -n ${bin[node]:-} ]]; then
  compare node "$(node -p process.versions.node)" "$(pin .node)"
  checksum node "${bin[node]}"
  if [[ -n ${bin[npm]:-} ]]; then
    # Read the npm distribution metadata without starting npm or creating cache files.
    npm_package=$(dirname "${bin[npm]}")/../package.json
    compare npm "$(jq -er 'select(.name=="npm") | .version' "$npm_package")" "$(pin .npm)"
  fi
else
  unknown 'Node runtime and npm versions'
fi

# Check the installed catalog and every ancestor, including / in a sandbox.
# This is a path ownership check only. ZeroLang still decides catalog trust.
catalog_ownership() {
  local dir uid mode attrs
  dir=$(realpath -e "$1") || { unknown "Catalog path $1"; return; }
  [[ -d $dir ]] || { fail "Expected catalog directory $dir"; return; }
  while :; do
    attrs=$(stat -Lc '%u %a' "$dir") || { unknown "Cannot stat $dir"; return; }
    read -r uid mode <<<"$attrs"
    if (( uid != 0 && uid != EUID )); then
      fail "Catalog ancestor $dir owned by uid $uid, expected 0 or $EUID"
    elif (( (8#$mode & 0022) != 0 )); then
      fail "Catalog ancestor $dir writable by group or others ($mode)"
    else
      pass "Catalog path $dir uid=$uid mode=$mode"
    fi
    [[ $dir == / ]] && break
    dir=$(dirname "$dir")
  done
}

if [[ -n ${bin[zero]:-} ]]; then
  zero_path=${bin[zero]}
  compare zero "$("$zero_path" --version)" "zero $(pin .zero) (linux-x86_64)"
  checksum zero "$zero_path"
  checksum guest-exec "$(dirname "$zero_path")/guest-exec"
  catalog_ownership "$(dirname "$zero_path")/../catalog"
  if [[ -n ${ZERO_CATALOG_DIR:-} ]]; then
    catalog_ownership "$ZERO_CATALOG_DIR"
    unknown 'Explicit ZERO_CATALOG_DIR trust requires review'
  fi
else
  unknown 'Catalog ownership and ZeroLang version'
fi

if [[ -n ${bin[modulator]:-} && -n ${bin[node]:-} ]]; then
  upstream=$(dirname "${bin[modulator]}")/../..
  export GIT_OPTIONAL_LOCKS=0
  head=$(git -C "$upstream" rev-parse HEAD)
  expected=$(pin .modulator.commit)
  compare 'Modulator commit' "$head" "$expected"
  if ! changes=$(git -C "$upstream" status --porcelain); then
    unknown 'Modulator checkout status and adapter discovery'
  elif [[ -n $changes ]]; then
    fail 'Modulator checkout has local changes'
    unknown 'Adapter discovery requires clean Modulator'
  elif [[ -n $head && $head == "$expected" ]]; then
    report=$(modulator doctor --json)
    if jq -e '.checks | type == "array"' <<<"$report" >/dev/null; then
      while IFS=$'\t' read -r status message; do
        case "$status" in
          ok) pass "$message" ;;
          fail) fail "$message" ;;
          none) printf 'INFO %s\n' "$message" ;;
          *) unknown "$message" ;;
        esac
      done < <(jq -r '.checks[] | [.status,.message] | @tsv' <<<"$report")
    else
      unknown 'Adapter discovery unavailable'
    fi
  else
    unknown 'Adapter discovery requires pinned Modulator'
  fi
else
  unknown 'Modulator checkout and adapters'
fi
unknown 'Codex session hook trust requires interactive /hooks review'
exit "$rc"
