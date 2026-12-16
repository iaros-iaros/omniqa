#!/usr/bin/env bash
# Follows docs/install.md on a fresh clone of this repository's HEAD (committed work only):
#   the clone's own install (install.sh, its bin/omniqa --version and bin/agent-device --version), then a release's
#   download as section 2 installs it: scripts/build-release.sh builds this machine's archive from the clone, and the one
#   line's own file (install.sh of a release) installs it from that folder into a home folder of the test's own.
#   Everything after runs from that download, on a PATH with no bun in it: --version and --help from another folder,
#   agent-device --version, omniqa doctor before a project, the sample shop,
#   omniqa init --yes, omniqa doctor in that project, the MCP handshake through the command .mcp.json names (omniqa mcp),
#   omniqa test with zero tests.
# With --models <env file> it then runs the quickstart of section 4 with real models: the interview (the guide's answers),
# the OPENROUTER_API_KEY line copied from that file (never printed), omniqa plan --approve, the plan review page applied
# through its own POST, omniqa knowledge build, omniqa write --priority P0 --budget 120, omniqa test, omniqa coverage and
# one omniqa chat question; it records each step's exit code, seconds and model calls, fails above 200 model calls in all,
# and checks that the key's value is in no file but .env.
#
# In CI (CI set) install.sh gets --with-deps, as the guide says for a fresh Linux machine. The model-free part is the
# install job of .github/workflows/ci.yml. Nothing here prints a secret; there is no set -x on purpose.
#
# Usage: scripts/smoke-install.sh [--models <env file>] [--workdir <empty dir>]   (PORT: the shop's port, default 3000)
set -eo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
models=""
work=""
while [ $# -gt 0 ]; do
  case "$1" in
    --models) models="$2"; shift 2 ;;
    --workdir) work="$2"; shift 2 ;;
    *) echo "usage: $0 [--models <env file>] [--workdir <empty dir>]" >&2; exit 2 ;;
  esac
done
work="${work:-$(mktemp -d)}"
mkdir -p "$work/logs"
work="$(cd "$work" && pwd)"
port="${PORT:-3000}"
# The project's .env is the only place keys come from; OMNIQA_NO_OPEN keeps the review page from opening a browser.
unset ANTHROPIC_API_KEY OPENAI_API_KEY OPENROUTER_API_KEY
export OMNIQA_NO_OPEN=1
results="$work/results.md"
printf '| Step | Exit | Seconds | Model calls |\n|---|---|---|---|\n' > "$results"
total=0
pids=()
trap 'for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done' EXIT

fail() { echo "smoke: $*" >&2; exit 1; }

# step <name> <expected exit> <command...>: runs it with its output in logs/<name>.log, checks the exit code, records the time.
step() {
  local name="$1" expect="$2"
  shift 2
  local start=$SECONDS code=0
  "$@" > "$work/logs/$name.log" 2>&1 || code=$?
  last_seconds=$((SECONDS - start))
  last_code=$code
  echo "smoke: $name exit $code in ${last_seconds}s"
  [ "$expect" = any ] || [ "$code" = "$expect" ] || { tail -20 "$work/logs/$name.log" >&2; fail "$name exited $code, expected $expect (log: $work/logs/$name.log)"; }
}

# record <name> <model calls>
record() {
  total=$((total + $2))
  printf '| %s | %s | %s | %s |\n' "$1" "$last_code" "$last_seconds" "$2" >> "$results"
}

# The harness's own Bun (the shop, a number out of a JSON file), by its path: the PATH OmniQA runs on later has none.
bun="$(command -v bun)" || fail "the smoke test builds the clone with Bun, and bun is not on the PATH"

# json <file> <expression over s>: a number from a JSON file, 0 when it is missing.
json() { "$bun" -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(Number(eval(process.argv[2])) || 0)' "$1" "$2"; }

expect_line() { grep -qF -- "$2" "$work/logs/$1.log" || fail "$1: no line \"$2\" (log: $work/logs/$1.log)"; }

echo "smoke: working in $work"
step clone 0 git clone -q "file://$repo" "$work/omniqa"
record clone 0
step install 0 "$work/omniqa/install.sh" ${CI:+--with-deps}
record install.sh 0
version="$("$bun" -p 'require(process.argv[1]).version' "$work/omniqa/packages/omniqa/package.json")"
agent_device="$("$bun" -p 'require(process.argv[1]).dependencies["agent-device"]' "$work/omniqa/packages/device/package.json")"
cd "$work"
step clone-version 0 "$work/omniqa/bin/omniqa" --version
[ "$(cat "$work/logs/clone-version.log")" = "$version" ] || fail "the clone's omniqa --version printed $(cat "$work/logs/clone-version.log")"
step clone-agent-device 0 "$work/omniqa/bin/agent-device" --version
[ "$(cat "$work/logs/clone-agent-device.log")" = "$agent_device" ] || fail "the clone's agent-device --version printed $(cat "$work/logs/clone-agent-device.log")"
record "the clone's omniqa and agent-device --version (made by install.sh)" 0

# A release's download, built from the clone for this machine and installed by the release's own install.sh as the one
# line pipes it into sh, with the folder of archives where the release's address would be. The home folder is the test's
# own (the installer writes a startup file there), and no job's PATH file is written.
step build-release 0 "$work/omniqa/scripts/build-release.sh" "$work/release" --host
record "scripts/build-release.sh --host" 0
mkdir "$work/home"
installer() { env -u GITHUB_PATH HOME="$work/home" SHELL=/bin/bash OMNIQA_RELEASE_URL="file://$work/release" sh < "$work/release/install.sh"; }
step install-release 0 installer
expect_line install-release "omniqa $version installed in $work/home/.omniqa"
if [ "$(uname -s)" = Darwin ]; then startup=.bash_profile; else startup=.bashrc; fi
grep -qxF 'export PATH="$HOME/.omniqa/bin:$PATH"' "$work/home/$startup" || fail "the installer put no PATH line in $startup"
record "install.sh of the release (as curl … | sh runs it)" 0
# From here on OmniQA is the download, and the PATH holds the system's folders alone: no bun, no node.
export PATH="$work/home/.omniqa/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if command -v bun > /dev/null; then fail "bun is on the PATH the download runs with ($(command -v bun)): the run would not show that it needs none"; fi
step version 0 omniqa --version
[ "$(cat "$work/logs/version.log")" = "$version" ] || fail "omniqa --version printed $(cat "$work/logs/version.log")"
step help 0 omniqa --help
expect_line help "omniqa <command> [options]"
record "omniqa --version, --help (the download, from $work)" 0
step agent-device 0 agent-device --version
[ "$(cat "$work/logs/agent-device.log")" = "$agent_device" ] || fail "agent-device --version printed $(cat "$work/logs/agent-device.log")"
record "agent-device --version (the download's)" 0

mkdir "$work/empty" && cd "$work/empty"
step doctor-empty 0 omniqa doctor
[ "$(tail -1 "$work/logs/doctor-empty.log")" = "no omniqa.config.ts here: run omniqa init here to start a project" ] || fail "doctor before a project: $(tail -1 "$work/logs/doctor-empty.log")"
record "omniqa doctor (no project)" 0

PORT="$port" "$bun" "$work/omniqa/examples/shop/server.js" > "$work/logs/shop.log" 2>&1 &
pids+=($!)
for _ in $(seq 50); do grep -q "^Shop on " "$work/logs/shop.log" && break; sleep 0.1; done
shop="$(sed -n 's/^Shop on \(http:[^ ]*\).*/\1/p' "$work/logs/shop.log")"
[ -n "$shop" ] || fail "the shop did not start: $(cat "$work/logs/shop.log")"
curl -fsS "$shop/api/items" | grep -q '"Widget"' || fail "the shop's API did not answer at $shop"
echo "smoke: shop at $shop"

mkdir "$work/blank" && cd "$work/blank"
step init-yes 0 omniqa init --yes --name Blank --url "$shop"
expect_line init-yes "private, type module"
record "omniqa init --yes" 0
step doctor-project 1 omniqa doctor
expect_line doctor-project "!!  ANTHROPIC_API_KEY is not set (models.default, models.executor, models.reviewer)"
expect_line doctor-project "1 problem"
record "omniqa doctor (project, no key)" 0
mcp_in='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
grep -q '"command": "omniqa"' .mcp.json || fail ".mcp.json does not start omniqa: $(cat .mcp.json)"
mcp() { printf '%s\n' "$mcp_in" | omniqa mcp; }
step mcp 0 mcp
expect_line mcp '"protocolVersion":"2025-11-25"'
expect_line mcp '"name":"omniqa_status"'
echo "smoke: MCP tools: $(grep -o '"name":"omniqa_[a-z_]*"' "$work/logs/mcp.log" | sort -u | wc -l | tr -d ' ')"
record "MCP handshake (omniqa mcp)" 0
step test-zero 0 omniqa test
record "omniqa test (zero tests)" 0

if [ -z "$models" ]; then
  echo "smoke: the model-free part passed"
  cat "$results"
  exit 0
fi

# The quickstart: section 4 of docs/install.md.
mkdir "$work/shop-qa" && cd "$work/shop-qa"
# One answer a question, in the interview's order (the table of docs/install.md section 4): the product, the environment with
# its url, tier and mutations, no second environment, no repository, no repository of tests, the shop's README and no other document, the CI and the Pages
# question at their defaults, the kinds, no native app, the provider, then Enter to the end. A question
# added to the interview shifts every answer after it: packages/omniqa/test/init.test.ts runs these answers through it.
answers() {
  printf '%s\n' Shop local "$shop" "" "" "" "" "" ../omniqa/examples/shop/README.md "" "" "" "e2e and api" "" "" \
    3 "" "" "" "" "" "" ""
}
interview() { answers | omniqa init; }
step interview 1 interview
expect_line interview "omniqa init: stage plan needs OPENROUTER_API_KEY in .env (the writer and reviewer models); set it and run omniqa init again"
grep -q 'scope: { e2e: true, api: true }' omniqa.config.ts || fail "the interview's answers shifted: the config has no API kind"
record "omniqa init (the interview; stops for the key)" 0
grep '^OPENROUTER_API_KEY=' "$models" > .env || fail "$models has no OPENROUTER_API_KEY line"
# The shop's demo account, written to the file by hand: omniqa plan --approve asks nothing, so it looks for no account
# (omniqa plan finds this one in the shop's README and asks before it adds it, which is section 4.4 of the guide).
printf 'demo: { email: $OMNIQA_DEMO_EMAIL, password: $OMNIQA_DEMO_PASSWORD }   # role member\n' > .omniqa/test-accounts.yaml
printf 'OMNIQA_DEMO_EMAIL=demo@shop.test\nOMNIQA_DEMO_PASSWORD=demo-password\n' >> .env

step plan 0 omniqa plan --approve
expect_line plan "Plan approved: tests/plan.md is the suite's index."
record "omniqa plan --approve" "$(json .omniqa/state.json 's.plan.modelCalls')"

omniqa plan review > "$work/logs/plan-review.log" 2>&1 &
review_pid=$!
pids+=($review_pid)
for _ in $(seq 100); do grep -q "^Plan review: open " "$work/logs/plan-review.log" && break; sleep 0.1; done
page="$(sed -n 's/^Plan review: open \(http:[^ ]*\).*/\1/p' "$work/logs/plan-review.log")"
[ -n "$page" ] || fail "the plan review page did not start: $(cat "$work/logs/plan-review.log")"
start=$SECONDS
curl -fsS -X POST -H 'content-type: application/json' -d '{"unchecked":[],"feedback":""}' "${page%/}/apply" > /dev/null
last_code=0
wait "$review_pid" || last_code=$?
last_seconds=$((SECONDS - start))
[ "$last_code" = 0 ] || fail "omniqa plan review exited $last_code"
record "omniqa plan review (Apply, nothing unchecked)" 0

step knowledge 0 omniqa knowledge build
record "omniqa knowledge build" "$(json .omniqa/state.json 's.knowledge.modelCalls')"

before="$(json .omniqa/state.json 's.tests && s.tests.modelCalls')"
step write any omniqa write --priority P0 --budget 120
record "omniqa write --priority P0 --budget 120" "$(( $(json .omniqa/state.json 's.tests && s.tests.modelCalls') - before ))"

step test any omniqa test
record "omniqa test" "$(json .omniqa/state.json 's.lastRuns[0].modelCalls')"

step coverage 0 omniqa coverage --tree
record "omniqa coverage" 0

chat() { printf 'what is covered and what failed last?\n/quit\n' | omniqa chat; }
step chat 0 chat
record "omniqa chat (one question)" "$(grep -o '· [0-9]* model call' "$work/logs/chat.log" | awk '{ n += $2 } END { print n + 0 }')"

printf '| total | | | %s |\n' "$total" >> "$results"
cat "$results"

# The key's value must be in .env and nowhere else (file names only are printed).
sed -n 's/^OPENROUTER_API_KEY=//p' .env > "$work/.key"
leaks="$(grep -rlF -f "$work/.key" "$work/shop-qa" "$work/blank" "$work/logs" --exclude=.env --exclude-dir=node_modules 2>/dev/null || true)"
rm -f "$work/.key"
[ -z "$leaks" ] || fail "the key's value is in: $leaks"
[ "$total" -lt 200 ] || fail "$total model calls, the limit is 200"
echo "smoke: the quickstart passed in $total model calls"
