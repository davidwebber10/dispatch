#!/bin/bash
# The memory-guard proof (docs/hosted.md, "Memory guard").
#
# Runs one hosted box from a LOCALLY built image with a 4 GB memory limit and no swap, with a stand-in
# for the platform and a stand-in for the agent harness, and lets commands fill the memory. It shows
# that the command ends and the box keeps answering. No registry, no cloud call. Needs docker, node
# and curl on the host.
#
#   docker/hosted/memguard-proof/run-proof.sh [--image NAME] [--box-port N] [--stub-port N] [--cpus "DOCKER ARGS"]
#
# SAFE FOR THE HOST: every memory-heavy program runs in the container, which gets --memory and
# --memory-swap of the same 4 GB. hog.py refuses to run where there is no memory limit.
# Exit code 0 only when every check passed. About nine minutes.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
IMAGE=dispatch-box-memguard:latest; BOX_PORT=3974; STUB_PORT=3924; DIST=""; CPUS="--cpuset-cpus=0"   # one processor, as the smallest box
while [[ $# -gt 0 ]]; do
  case "$1" in
    --image) IMAGE="$2"; shift ;;
    --box-port) BOX_PORT="$2"; shift ;;
    --stub-port) STUB_PORT="$2"; shift ;;
    --cpus) CPUS="$2"; shift ;;
    --dist) DIST="$2"; shift ;;   # development only: mount a local build over the image's
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
LIMIT_MB=4096
NAME="memguard-proof-$BOX_PORT"; VH="$NAME-home"; VS="$NAME-state"
WORK="$(mktemp -d)"; BASE=/dispatch-native
IN="$(openssl rand -hex 24)"; OUT="$(openssl rand -hex 24)"
pass=0; fail=0
ok()  { printf 'PASS  %-66s %s\n' "$1" "${2:-}"; pass=$((pass+1)); }
bad() { printf 'FAIL  %-66s %s\n' "$1" "${2:-}"; fail=$((fail+1)); }
URL="http://127.0.0.1:$BOX_PORT$BASE"
api() { local m="$1" p="$2" d="${3:-}"; curl -s -m 20 -X "$m" -H "x-dispatch-box-token: $IN" ${d:+-H 'content-type: application/json' -d "$d"} "$URL$p"; }
apic() { curl -s -o /dev/null -w '%{http_code}' -m 5 -H "x-dispatch-box-token: $IN" "$URL$1"; }
jget() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=process.argv[1].split(".").reduce((o,k)=>o?.[k],JSON.parse(s));console.log(v===undefined?"":typeof v==="object"?JSON.stringify(v):v)}catch{console.log("")}})' "$1"; }
inbox() { docker exec "$NAME" "$@"; }   # as root, for READING results only
# One line for each journal item of a thread: `<seq> <kind> <text>`.
journal() { api GET "/api/terminals/$1/journal?limit=500" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{for(const i of JSON.parse(s).items){const p=i.payload??{};const c=p.message?.content;console.log(i.seq,i.kind,(Array.isArray(c)?c.map(b=>b.text??"").join(" "):c??p.message??p.subtype??"").toString().replace(/\s+/g," "))}}catch{}})'; }
wait_journal() { for _ in $(seq 1 "${3:-60}"); do journal "$1" | grep -q -e "$2" && return 0; sleep 1; done; return 1; }
# in_order <thread> <text>...: the texts are in the journal in this order.
in_order() { local t="$1" last=0 n; shift; for x in "$@"; do n="$(journal "$t" | grep -e "$x" | awk -v l="$last" '$1 > l { print $1; exit }')"; [ -n "$n" ] || return 1; last="$n"; done; return 0; }
thread() { api POST "/api/sessions/$SID/terminals" "{\"type\":\"claude-code\",\"label\":\"$1\",\"config\":{\"transport\":\"structured\"}}" | jget id; }
tell() { api POST "/api/terminals/$1/message" "$(node -e 'console.log(JSON.stringify({content: process.argv[1], source: "user"}))' "$2")" >/dev/null; }
boxlog() { docker logs "$NAME" 2>&1 | grep "\"event\":\"$1\""; }
kills() { boxlog memory.kill | grep -c . ; }
last_kill() { boxlog memory.kill | tail -1 | jget "$1"; }
oom_kills() { inbox sh -c 'grep "^oom_kill " /sys/fs/cgroup/memory.events' | cut -d' ' -f2; }
probe_start() { node "$HERE/health-probe.mjs" "$URL/api/host-context" "$IN" "$WORK/health.log" & PROBE_PID=$!; }
probe_stop() { [ -n "${PROBE_PID:-}" ] && kill "$PROBE_PID" 2>/dev/null; wait "${PROBE_PID:-}" 2>/dev/null; PROBE_PID=""; }
now_ms() { node -e 'console.log(Date.now())'; }
health() { node "$HERE/health-probe.mjs" --summary "$WORK/health.log" "${1:-0}"; }

cleanup() {
  probe_stop
  docker rm -f "$NAME" "$NAME-off" >/dev/null 2>&1
  docker volume rm -f "$VH" "$VS" "$VH-off" "$VS-off" >/dev/null 2>&1
  [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null && wait "$STUB_PID" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT
docker rm -f "$NAME" "$NAME-off" >/dev/null 2>&1; docker volume rm -f "$VH" "$VS" "$VH-off" "$VS-off" >/dev/null 2>&1

HOST_GW=""; STUB_EXTRA_HOST=""
if [ "$(uname -s)" = Linux ]; then
  HOST_GW="--add-host=host.docker.internal:host-gateway"
  STUB_EXTRA_HOST="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')"
fi
# The platform stand-in of the privilege-separation proof: it writes each heartbeat's `memory` object to its log.
STUB_EXTRA_HOST="$STUB_EXTRA_HOST" STUB_OUTBOUND_TOKEN="$OUT" node "$HERE/../privsep-proof/os-stub.mjs" "$STUB_PORT" "$WORK/stub.log" >"$WORK/stub.out" 2>&1 &
STUB_PID=$!
sleep 1

# The box as the platform starts it (root, read-only root file system, the platform's capability set),
# with the memory limit and NO swap (--memory-swap equal to --memory).
start_box() { # start_box <name> <port> <home volume> <state volume> [extra docker args...]
  local name="$1" port="$2" home="$3" state="$4"; shift 4
  docker run -d --name "$name" --platform linux/arm64 --user 0 --read-only --memory="${LIMIT_MB}m" --memory-swap="${LIMIT_MB}m" $CPUS \
    --cap-drop AUDIT_WRITE --cap-drop FSETID --cap-drop MKNOD --cap-drop NET_BIND_SERVICE --cap-drop NET_RAW --cap-drop SETFCAP --cap-drop SYS_CHROOT --cap-add SYS_PTRACE \
    --security-opt seccomp=builtin ${HOST_GW:+"$HOST_GW"} -p "127.0.0.1:$port:3456" \
    -v "$home:/home/dispatch" -v "$state:/var/lib/dispatch/state" ${DIST:+-v "$DIST:/app/packages/core/dist:ro"} \
    -v "$HERE/fake-claude:/opt/agents/.local/bin/claude:ro" -v "$HERE/harness.mjs:/opt/proof/harness.mjs:ro" -v "$HERE/hog.py:/opt/proof/hog.py:ro" \
    -e DISPATCH_BOX_TOKEN="$IN" -e OS_BOX_TOKEN="$OUT" -e OS_BASE_URL="http://host.docker.internal:$STUB_PORT" \
    -e DISPATCH_OWNER_EMAIL=person@example.com -e DISPATCH_BOX_ID="$name" -e DISPATCH_BASE_PATH="$BASE" -e DISPATCH_PROFILE=developer \
    "$@" "$IMAGE" >/dev/null || return 1
}
wait_up() { for _ in $(seq 1 "${1:-60}"); do [ "$(apic /api/host-context)" = 200 ] && return 0; sleep 1; done; return 1; }
HOG="python3 /opt/proof/hog.py"

echo "################ image under test: $IMAGE ($(docker image inspect "$IMAGE" --format '{{.Id}}' 2>/dev/null | cut -c1-19)), limit $LIMIT_MB MB, no swap, $CPUS"
echo
echo "################ A. the guard starts only where the host asks for it"
start_box "$NAME-off" "$((BOX_PORT+1))" "$VH-off" "$VS-off" || { echo "cannot start a box"; exit 1; }
start_box "$NAME" "$BOX_PORT" "$VH" "$VS" -e DISPATCH_MEMORY_GUARD=1 -e DISPATCH_MEMORY_LIMIT_MB="$LIMIT_MB" || { echo "cannot start the box"; exit 1; }
if wait_up; then ok "the box starts and answers the platform's health call"; else bad "the box starts"; docker logs "$NAME" 2>&1 | tail -20; exit 1; fi
OFF_URL="http://127.0.0.1:$((BOX_PORT+1))$BASE/api/host-context"
for _ in $(seq 1 60); do [ "$(curl -s -o /dev/null -w '%{http_code}' -m 5 -H "x-dispatch-box-token: $IN" "$OFF_URL")" = 200 ] && break; sleep 1; done
OFF_CAPS="$(curl -s -m 5 -H "x-dispatch-box-token: $IN" "$OFF_URL" | jget capabilities)"
[ -n "$OFF_CAPS" ] && ! echo "$OFF_CAPS" | grep -q memory-guard && ! docker exec "$NAME-off" sh -c 'cat /proc/[0-9]*/cmdline' | tr '\0' ' ' | grep -q memory-guard-helper \
  && ok "no variable: no helper process, no capability" || bad "no variable: no helper process, no capability" "$OFF_CAPS"
docker rm -f "$NAME-off" >/dev/null 2>&1
sleep 2
api GET /api/host-context | jget capabilities | grep -q '"memory-guard-v1"' && ok "DISPATCH_MEMORY_GUARD=1: memory-guard-v1 is reported" || bad "memory-guard-v1 is reported" "$(api GET /api/host-context | jget capabilities)"
START="$(boxlog memory.guard_started | tail -1)"
[ "$(echo "$START" | jget limitMb)" = "$LIMIT_MB" ] && ok "the guard reads the limit and the working set" "limit $(echo "$START" | jget limitMb) MB, used $(echo "$START" | jget usedMb) MB, acts at $(echo "$START" | jget actPercent) %" || bad "the guard reads the limit" "$START"
HELPER="$(inbox sh -c 'for p in /proc/[0-9]*; do tr "\0" " " < $p/cmdline 2>/dev/null | grep -q memory-guard-helper && basename $p; done' | head -1)"
HU="$(inbox stat -c %u "/proc/$HELPER" 2>/dev/null)"
[ -n "$HELPER" ] && [ "$HU" = 1000 ] && ok "the helper is a separate process and runs as the agent user" "pid $HELPER, uid $HU, $(inbox awk '/VmRSS/ {print int($2/1024)}' "/proc/$HELPER/status") MB" || bad "the helper is a separate process as the agent user" "pid=$HELPER uid=$HU"
SID="$(api POST /api/sessions '{"name":"proj1"}' | jget id)"
probe_start

echo
echo "################ B. a command that fills the memory as fast as it can"
T="$(thread fast)"; sleep 2
tell "$T" "RUN $HOG 6000"
wait_journal "$T" 'tool-ended' 30
K="$(kills)"
journal "$T" | grep -q 'tool-ended exit=null signal=SIG' && [ "$K" = 1 ] && ok "the command is stopped by the guard" "$(journal "$T" | grep -o 'signal=SIG[A-Z]* ms=[0-9]*'), at $(last_kill usedMb) of $LIMIT_MB MB, command $(last_kill rssMb) MB, guard late by $(last_kill lagMs) ms" || bad "the command is stopped by the guard" "$(journal "$T" | tail -2)"
[ "$(last_kill thread)" = "$T" ] && ok "the log names the thread and sizes only" "$(boxlog memory.kill | tail -1 | cut -c60-300)" || bad "the log names the thread" "$(boxlog memory.kill | tail -1)"
wait_journal "$T" 'result success' 10
in_order "$T" 'user RUN' 'user The command that was running was stopped because it used too much' 'assistant heard:The command that was running was stopped' 'result success' \
  && ok "the agent reads why, in the same turn (before the turn's result)" "$(journal "$T" | grep -o 'heard:The command.\{0,95\}')" || bad "the agent reads why in the same turn" "$(journal "$T" | cut -c1-120)"
[ "$(oom_kills)" = 0 ] && ok "the kernel's own killer did not run: the guard was first" "peak of the container $(( $(inbox cat /sys/fs/cgroup/memory.peak) / 1048576 )) MB with file cache" || bad "the kernel's own killer did not run" "oom_kill $(oom_kills)"

echo
echo "################ C. a command that fills the memory slowly (150 MB each second)"
T="$(thread slow)"; sleep 2
tell "$T" "RUN $HOG 6000 --rate 150"
wait_journal "$T" 'tool-ended' 60
journal "$T" | grep -q 'tool-ended exit=null signal=SIGTERM' && [ "$(kills)" = 2 ] && [ "$(last_kill signal)" = SIGTERM ] && ok "it gets SIGTERM at the limit of 85 %" "after $(journal "$T" | grep -o 'ms=[0-9]*'), at $(last_kill usedMb) of $LIMIT_MB MB" || bad "it gets SIGTERM at 85 %" "$(journal "$T" | tail -2 | cut -c1-200)"
wait_journal "$T" 'result success' 10
in_order "$T" 'user RUN' 'assistant heard:The command that was running was stopped' 'result success' && ok "the agent reads why, in the same turn" || bad "the agent reads why, in the same turn" "$(journal "$T" | cut -c1-120)"

echo
echo "################ D. a command that ignores SIGTERM"
T="$(thread stubborn)"; sleep 2
tell "$T" "RUN $HOG 6000 --rate 150 --ignore-term"
wait_journal "$T" 'tool-ended' 60
journal "$T" | grep -q 'tool-ended exit=null signal=SIGKILL' && [ "$(kills)" = 3 ] && [ "$(boxlog memory.kill_forced | grep -c .)" = 1 ] && ok "SIGTERM, and SIGKILL one second later" "$(boxlog memory.kill | tail -1 | jget ts) then $(boxlog memory.kill_forced | tail -1 | jget ts)" || bad "SIGTERM, then SIGKILL" "$(journal "$T" | tail -2 | cut -c1-200)"

echo
echo "################ E. one command with six memory-heavy children (6 x 900 MB)"
T="$(thread children)"; sleep 2
tell "$T" "RUN $HOG 900 --children 6 --hold 30"
wait_journal "$T" 'tool-ended' 40
sleep 1
LEFT="$(inbox sh -c 'cat /proc/[0-9]*/cmdline' | tr '\0' ' ' | grep -c 'hog.py')"
[ "$(kills)" = 4 ] && [ "$(last_kill processes)" = 7 ] && [ "$LEFT" = 0 ] && ok "the whole tree goes: the parent and its six children" "$(last_kill processes) processes, $(last_kill rssMb) MB together, at $(last_kill usedMb) MB" || bad "the whole tree goes" "kills=$(kills) processes=$(last_kill processes) left=$LEFT"

echo
echo "################ F. a normal 1.5 GB job, and a runaway command in another thread at the same time"
T="$(thread normal)"; sleep 2
tell "$T" "RUN $HOG 1500 --hold 25"
wait_journal "$T" 'tool-ended' 60
journal "$T" | grep -q 'tool-ended exit=0 signal=null.*finished' && [ "$(kills)" = 4 ] && ok "a 1.5 GB job alone is NOT stopped" "$(journal "$T" | grep -o 'exit=0 signal=null ms=[0-9]*')" || bad "a 1.5 GB job alone is NOT stopped" "$(journal "$T" | tail -1 | cut -c1-200)"
T1="$(thread keeper)"; T2="$(thread runaway)"; sleep 2
tell "$T1" "RUN $HOG 1200 --hold 15"; sleep 4
tell "$T2" "RUN $HOG 6000"
wait_journal "$T2" 'tool-ended' 30; wait_journal "$T1" 'tool-ended' 40
journal "$T1" | grep -q 'tool-ended exit=0 signal=null.*finished' && journal "$T2" | grep -q 'tool-ended exit=null signal=SIGKILL' && [ "$(kills)" = 5 ] && [ "$(last_kill thread)" = "$T2" ] \
  && ok "the larger command goes; the 1.2 GB job in the other thread finishes" "stopped $(last_kill rssMb) MB at $(last_kill usedMb) MB" || bad "the larger command goes; the other job finishes" "$(journal "$T1" | tail -1 | cut -c1-150) / $(journal "$T2" | tail -1 | cut -c1-150)"
! journal "$T1" | grep -q 'was stopped because' && journal "$T2" | grep -q 'heard:The command that was running was stopped' && ok "only the thread of the stopped command is told" || bad "only the thread of the stopped command is told"

echo
echo "################ G. only the harness is large (no command below it holds memory)"
T="$(thread harness)"; sleep 2
HP="$(api GET "/api/terminals/$T" | jget pid)"
[ "$(inbox cat "/proc/$HP/oom_score_adj" 2>/dev/null)" = 500 ] && [ "$(inbox cat /proc/1/oom_score_adj)" = 0 ] && ok "second line: a thread's process has oom_score_adj 500, the daemon 0" "$(boxlog memory.oom_score | tail -1 | cut -c60-200)" || bad "second line: oom_score_adj 500 on a thread's process" "$(inbox cat "/proc/$HP/oom_score_adj" 2>&1)"
tell "$T" "EAT 3800"
for _ in $(seq 1 30); do [ "$(kills)" = 6 ] && break; sleep 1; done
[ "$(kills)" = 6 ] && [ "$(last_kill harness)" = true ] && [ "$(last_kill thread)" = "$T" ] && ok "the thread's process is stopped (nothing smaller can free the memory)" "$(last_kill rssMb) MB at $(last_kill usedMb) MB" || bad "the thread's process is stopped" "kills=$(kills) $(boxlog memory.kill | tail -1 | cut -c60-300)"
wait_journal "$T" 'This thread was stopped because the workspace was almost out of memory' 10 && ! journal "$T" | grep -q 'heard:The command' && ok "the person sees a line in the thread; no message starts the agent again" || bad "the person sees a line in the thread" "$(journal "$T" | tail -2 | cut -c1-200)"
tell "$T" "are you there"
wait_journal "$T" 'heard:are you there' 20 && ok "the next message starts the thread again" || bad "the next message starts the thread again" "$(journal "$T" | tail -2 | cut -c1-200)"

echo
echo "################ H. an agent that does not listen: it runs the same command again each time"
T="$(thread loop)"; sleep 2
tell "$T" "LOOP $HOG 6000"
wait_journal "$T" 'turn-interrupted' 40
N="$(journal "$T" | grep -c 'tool-started')"; TOLD="$(journal "$T" | grep -c 'assistant heard:The command that was running was stopped')"
[ "$N" = 3 ] && [ "$TOLD" = 2 ] && [ "$(kills)" = 9 ] && [ "$(boxlog memory.turn_stopped | jget thread)" = "$T" ] && ok "told twice; the third time the turn is stopped" "$N runs, $TOLD messages, 3 kills" || bad "told twice; the third time the turn is stopped" "runs=$N told=$TOLD kills=$(kills)"
journal "$T" | grep -q 'used too much memory 3 times in ten minutes' && ok "the person sees why the turn was stopped" || bad "the person sees why the turn was stopped" "$(journal "$T" | tail -2 | cut -c1-200)"
sleep 3; [ "$(journal "$T" | grep -c 'tool-started')" = 3 ] && ok "no fourth run" || bad "no fourth run"

echo
echo "################ I. the heartbeat"
for _ in $(seq 1 40); do grep '"p":"/api/dispatch/heartbeat"' "$WORK/stub.log" | tail -1 | grep -q '"kills":9' && break; sleep 1; done
BEAT="$(grep '"p":"/api/dispatch/heartbeat"' "$WORK/stub.log" | tail -1)"; MEM="$(echo "$BEAT" | jget memory)"
[ "$(echo "$MEM" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s);console.log(Object.keys(m).sort().join(","), Number.isInteger(m.limitMb)&&Number.isInteger(m.usedMb)&&Number.isInteger(m.peakMb)&&Number.isInteger(m.kills)&&!isNaN(Date.parse(m.lastKillAt)))})' 2>/dev/null)" = "kills,lastKillAt,limitMb,peakMb,usedMb true" ] \
  && [ "$(echo "$MEM" | jget kills)" = 9 ] && [ "$(echo "$MEM" | jget limitMb)" = "$LIMIT_MB" ] && [ "$(echo "$BEAT" | jget memoryGuard)" = true ] && ok "it carries the memory object and the capability" "$MEM" || bad "it carries the memory object and the capability" "$BEAT"
PEAK="$(grep '"p":"/api/dispatch/heartbeat"' "$WORK/stub.log" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{console.log(Math.max(...s.trim().split("\n").map(l=>JSON.parse(l).memory?.peakMb??0)))})')"
[ "$PEAK" -ge 3400 ] && [ "$PEAK" -le $((LIMIT_MB * 92 / 100)) ] && ok "peakMb shows the highest use between two beats, and it stayed below 92 %" "highest peakMb $PEAK of $LIMIT_MB" || bad "peakMb between 3400 and 92 %" "$PEAK"

echo
echo "################ J. the box kept answering all the time"
probe_stop
H="$(health)"
[ "$(echo "$H" | jget failed)" = 0 ] && [ "$(echo "$H" | jget calls)" -gt 200 ] && [ "$(echo "$H" | jget maxMs)" -lt 1000 ] && ok "every health call was answered, none slower than one second" "$H" || bad "every health call was answered within one second" "$H"
[ "$(oom_kills)" = 0 ] && ok "the kernel's own killer never ran" "oom_kill 0, peak of the container $(( $(inbox cat /sys/fs/cgroup/memory.peak) / 1048576 )) MB with file cache" || bad "the kernel's own killer never ran" "oom_kill $(oom_kills)"
# What the guard costs on an idle box: the helper's processor time over ten seconds (ticks of 10 ms).
C1="$(inbox awk '{print $14+$15}' "/proc/$HELPER/stat")"; sleep 10; C2="$(inbox awk '{print $14+$15}' "/proc/$HELPER/stat")"
[ $((C2 - C1)) -le 20 ] && ok "an idle box: the helper uses little" "$(( (C2 - C1) * 10 )) ms of processor time in 10 s, $(inbox awk '/VmRSS/ {print int($2/1024)}' "/proc/$HELPER/status") MB" || bad "an idle box: the helper uses little" "$(( (C2 - C1) * 10 )) ms in 10 s"

echo
echo "################ K. the box is restarted in the middle of a turn, and the agent runs the same command again"
T="$(thread restart)"; sleep 2
BEFORE="$(kills)"
tell "$T" "RUN sleep 8; $HOG 6000"
wait_journal "$T" 'tool-started' 10; sleep 2
docker kill -s KILL "$NAME" >/dev/null; docker start "$NAME" >/dev/null
SINCE="$(now_ms)"
if wait_up 60; then ok "the box is back"; else bad "the box is back"; fi
probe_start
wait_journal "$T" 'heard:.*restarted while you were working' 60 && ok "the start-up resume sends the thread back to work" || bad "the start-up resume sends the thread back to work" "$(journal "$T" | tail -3 | cut -c1-160)"
wait_journal "$T" 'assistant heard:The command that was running was stopped' 40
sleep 3
in_order "$T" 'heard:.*restarted while you were working' 'tool-started' 'assistant heard:The command that was running was stopped' 'tool-ended exit=null signal=SIGKILL' \
  && [ "$(kills)" = $((BEFORE + 1)) ] && [ "$(journal "$T" | grep -c 'tool-started')" = 2 ] && journal "$T" | tail -1 | grep -q 'result success' && ok "the same command runs again, is stopped, and the agent is told: no loop" "at $(last_kill usedMb) of $LIMIT_MB MB" || bad "the command is stopped after the restart and the agent is told" "kills=$(kills) $(journal "$T" | tail -4 | cut -c1-160)"
probe_stop
H="$(health "$SINCE")"
[ "$(oom_kills)" = 0 ] && [ "$(apic /api/host-context)" = 200 ] && [ "$(echo "$H" | jget failed)" = 0 ] && ok "the box answers after it, and the kernel's own killer did not run" "$H" || bad "the box answers after it" "$H oom_kill $(oom_kills)"

echo
echo "################ L. the image's REAL Claude Code: a message that arrives while a Bash command runs"
# The pinned Claude Code, in a container of its own with no network and a stand-in model on loopback
# (fold-probe.mjs). Its Bash command gets SIGKILL and the guard's message is written on its stdin, as
# the daemon does. The policy file is empty for this run only: it refuses a made-up model token.
echo '{}' > "$WORK/no-policy.json"
NOTICE="The command that was running was stopped because it used too much of the workspace's memory (3400 of 4096 MB)."
FOLD="$(docker run --rm --platform linux/arm64 --network none --memory=1g --memory-swap=1g --security-opt no-new-privileges --cap-drop ALL --entrypoint sh \
  -v "$HERE/fold-probe.mjs:/fold-probe.mjs:ro" -v "$WORK/no-policy.json:/etc/claude-code/managed-settings.json:ro" --tmpfs /run/dispatch/claude-policy \
  -e NOTICE="$NOTICE" "$IMAGE" -c 'node /fold-probe.mjs 9999 "$NOTICE" 2>/dev/null | tail -1' 2>/dev/null)"
[ "$(echo "$FOLD" | jget guardMessageInSameCall)" = true ] && [ "$(echo "$FOLD" | jget turnsUntilRead)" = 1 ] && ok "the model reads the message with the command's result, in the same turn" "$FOLD" || bad "the model reads the message in the same turn" "$FOLD"
! echo "$FOLD" | jget toolResult | grep -qi 'memory' && ok "without the message the model reads only this about the stopped command" "\"$(echo "$FOLD" | jget toolResult)\"" || bad "the tool result alone says nothing about memory" "$FOLD"

echo
echo "################ M. a command that starts its program again each time (a loop, a supervisor)"
hogs() { inbox sh -c 'cat /proc/[0-9]*/cmdline' | tr '\0' ' ' | grep -c 'hog.py'; }
SINCE="$(now_ms)"; probe_start
T="$(thread again)"; sleep 2
BEFORE="$(kills)"
tell "$T" "RUN while true; do $HOG 6000; done"
sleep 30
N=$(( $(kills) - BEFORE )); TOLD="$(journal "$T" | grep -c 'assistant heard:The command that was running was stopped')"
[ "$N" = 2 ] && [ "$(last_kill processes)" -ge 2 ] && [ "$(hogs)" = 0 ] && ok "the second kill takes the loop too: 2 kills in 30 s, nothing left" "kills $N, the second one $(last_kill processes) processes" || bad "the second kill takes the loop too" "kills=$N processes=$(last_kill processes) left=$(hogs)"
[ "$TOLD" -le 2 ] && journal "$T" | tail -1 | grep -q 'result success' && ok "the agent is told at most twice, and its turn ends" "$TOLD messages" || bad "the agent is told at most twice, and its turn ends" "told=$TOLD $(journal "$T" | tail -1 | cut -c1-120)"
# The same loop, started so that it outlives its command (its parent becomes the daemon; it belongs to no thread).
T="$(thread orphan)"; sleep 2
BEFORE="$(kills)"
tell "$T" "RUN nohup bash -c 'while true; do $HOG 6000; done' >/dev/null 2>&1 &"
sleep 30
N=$(( $(kills) - BEFORE ))
[ "$N" = 2 ] && [ "$(hogs)" = 0 ] && [ "$(last_kill thread)" = null ] && ! journal "$T" | grep -q 'used too much' && ok "a loop that left its thread ends the same way; no thread gets a message" "kills $N" || bad "a loop that left its thread ends the same way" "kills=$N left=$(hogs) thread=$(last_kill thread)"

echo
echo "################ N. a large steady job in a thread with no open turn, and a command that grows in another thread"
TB="$(thread steady)"; sleep 2
tell "$TB" "RUN $HOG 2000 --hold 300"
wait_journal "$TB" 'tool-started' 10; sleep 5
SP="$(journal "$TB" | grep -o 'tool-started pid=[0-9]*' | cut -d= -f2)"
api POST "/api/terminals/$TB/interrupt" >/dev/null; wait_journal "$TB" 'turn-interrupted' 10; sleep 2
LINES="$(journal "$TB" | grep -c .)"
BEFORE="$(kills)"
TA="$(thread grower)"; sleep 2
tell "$TA" "RUN $HOG 6000 --rate 300"
wait_journal "$TA" 'tool-ended' 40
[ $(( $(kills) - BEFORE )) = 1 ] && [ "$(last_kill thread)" = "$TA" ] && [ "$(last_kill rssMb)" -lt 2000 ] && inbox test -d "/proc/$SP" && ok "the command that grew goes (300 MB each second); the larger steady job stays" "stopped $(last_kill rssMb) MB at $(last_kill usedMb) MB; the steady job holds 2000 MB" || bad "the command that grew goes; the larger steady job stays" "kills=$(( $(kills) - BEFORE )) thread=$(last_kill thread) rss=$(last_kill rssMb)"
wait_journal "$TA" 'result success' 10
TA="$(thread grower-fast)"; sleep 2
tell "$TA" "RUN $HOG 6000"
wait_journal "$TA" 'tool-ended' 40
[ $(( $(kills) - BEFORE )) = 2 ] && [ "$(last_kill thread)" = "$TA" ] && [ "$(last_kill rssMb)" -lt 2000 ] && inbox test -d "/proc/$SP" && ok "the same with a command that fills the memory as fast as it can" "stopped $(last_kill rssMb) MB at $(last_kill usedMb) MB, $(last_kill signal)" || bad "the same with a command that fills the memory as fast as it can" "kills=$(( $(kills) - BEFORE )) thread=$(last_kill thread) rss=$(last_kill rssMb)"
[ "$(journal "$TB" | grep -c .)" = "$LINES" ] && ok "the thread of the steady job gets nothing: no message, no turn" "status $(api GET "/api/terminals/$TB" | jget status)" || bad "the thread of the steady job gets nothing" "$(journal "$TB" | tail -2 | cut -c1-200)"
inbox kill -TERM "$SP" 2>/dev/null; sleep 2   # the steady job, by its pid
# A command of a thread with no open turn is the one that grows: the person gets a line, the agent no message.
TI="$(thread idle)"; sleep 2
tell "$TI" "RUN sleep 6; $HOG 6000 --rate 300"
wait_journal "$TI" 'tool-started' 10
api POST "/api/terminals/$TI/interrupt" >/dev/null; wait_journal "$TI" 'turn-interrupted' 10
wait_journal "$TI" 'A command of this thread was stopped because it used too much' 40
sleep 3
[ $(( $(kills) - BEFORE )) = 3 ] && [ "$(last_kill thread)" = "$TI" ] && journal "$TI" | grep -q 'A command of this thread was stopped because it used too much' && ! journal "$TI" | grep -q 'heard:' \
  && ok "a thread with no open turn: a line for the person, no message that starts the agent" "$(journal "$TI" | grep -o 'A command of this thread.\{0,80\}')" || bad "a thread with no open turn: a line for the person, no message for the agent" "$(journal "$TI" | tail -3 | cut -c1-160)"
probe_stop
H="$(health "$SINCE")"
[ "$(oom_kills)" = 0 ] && [ "$(echo "$H" | jget failed)" = 0 ] && [ "$(echo "$H" | jget maxMs)" -lt 1000 ] && ok "the box answered during M and N, and the kernel's own killer did not run" "$H" || bad "the box answered during M and N" "$H oom_kill $(oom_kills)"

echo
echo "################ O. short memory and nothing to stop: what the helper costs"
# A container of its own with a 1 GB limit and no swap. The memory is filled through /dev/shm (no process holds it).
NV="$(docker run --rm --platform linux/arm64 --memory=1024m --memory-swap=1024m --shm-size=1g --cpuset-cpus=0 --user 1000 --network none --cap-drop ALL --entrypoint node \
  -v "$HERE/no-victim-probe.mjs:/no-victim-probe.mjs:ro" ${DIST:+-v "$DIST:/app/packages/core/dist:ro"} "$IMAGE" /no-victim-probe.mjs 2>&1 | tail -1)"
[ "$(echo "$NV" | jget kills)" = 0 ] && [ "$(echo "$NV" | jget shortMb)" -ge 880 ] && node -e 'process.exit(Number(process.argv[1]) < 10 ? 0 : 1)' "$(echo "$NV" | jget shortPercent)" \
  && ok "at 88 % used with no victim the helper takes less than a tenth of one processor" "$NV" || bad "at 88 % used with no victim the helper takes less than a tenth of one processor" "$NV"

echo
echo "################ result: $pass passed, $fail failed"
[ "$fail" = 0 ]
