#!/usr/bin/env bash
# Self-check for scripts/delegate with a fake claude: states, the folder queue, stop, answer.
#   bash scripts/test-delegate.sh
set -uo pipefail
D="$(dirname "$(realpath "$0")")"
T=$(mktemp -d -p "$HOME/.cache") # delegate refuses folders outside $HOME
export DELEGATE_ROOT="$T/tasks" DELEGATE_CLAUDE="$T/claude" DELEGATE_NOTIFY="$T/notify" DELEGATE_ITEMS="$T/items"
mkdir -p "$T/a" "$T/b" "$DELEGATE_ROOT"
# Fake claude: "sleep N" in the prompt sleeps N seconds; "fail" ends with an error.
cat > "$DELEGATE_CLAUDE" <<'FAKE'
#!/usr/bin/env bash
n=$(grep -o 'sleep [0-9]*' <<<"$2" | head -1 | cut -d' ' -f2); sleep "${n:-0}"
grep -q fail <<<"$2" && { echo '{"is_error": true, "result": ""}'; exit 1; }
echo "{\"is_error\": false, \"result\": \"ok\", \"session_id\": \"${10}\"}"
FAKE
chmod +x "$DELEGATE_CLAUDE"
printf '#!/usr/bin/env bash\necho "$1" >> "%s/notes"\n' "$T" > "$T/notify"; chmod +x "$T/notify"
# Fake items: "add" opens issues 201, 202, ... and logs each call.
printf '#!/usr/bin/env bash\necho "$*" >> "%s/items.log"; echo "backlog#$((200 + $(wc -l < "%s/items.log")))"\n' "$T" "$T" > "$T/items"; chmod +x "$T/items"
failed=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got '$2', want '$3'"; failed=1; fi; }
st() { "$D/delegate" list | awk -v id="$1" '$1 == id { print $2 }'; }
start() { "$D/delegate" start "$@" | awk '{ print $2 }' | tr -d :; }

t0=$SECONDS
a1=$(start "$T/a" "sleep 8")
a2=$(start "$T/a" "sleep 4")
b1=$(start "$T/b" "fail")
check "first task runs" "$(st "$a1")" running
check "second task in the same folder waits" "$(st "$a2")" queued
check "another Claude task waits for its agent" "$(st "$b1")" queued
sleep $((t0 + 10 - SECONDS))
check "the queued task starts when the first ends" "$(st "$a1") $(st "$a2")" "done running"
sleep 4
sleep 1
check "a failed task reads failed" "$(st "$b1")" failed
check "both end done" "$(st "$a1") $(st "$a2")" "done done"

s1=$(start "$T/a" "sleep 30")
s2=$(start "$T/a" "sleep 30")
"$D/delegate" stop "$s1" > /dev/null
check "stop stops the task" "$(st "$s1")" stopped
check "stop starts the next queued task" "$(st "$s2")" running
"$D/delegate" stop "$s2" > /dev/null

rm -f "$DELEGATE_ROOT/$a1/done" # what a crash or reboot leaves
check "no unit and no done file reads stale" "$(st "$a1")" stale
touch "$DELEGATE_ROOT/$a1/done"

"$D/delegate" answer "$a2" "sleep 1" > /dev/null
for attempt in {1..50}; do [ "$(st "$a2")" = done ] && break; sleep .1; done
check "answer resumes the same session" "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["session_id"])' "$DELEGATE_ROOT/$a2/result.json")" "$(cat "$DELEGATE_ROOT/$a2/session")"
check "the earlier round's result is kept" "$(ls "$DELEGATE_ROOT/$a2" | grep -c '^result-')" 1

check "a finished task posts an alert" "$(grep -c "^Task $b1 failed" "$T/notes")" 1
check "with no item, each task opens an issue and takes its number" "$a1 $a2 $b1" "a-201 a-202 b-203"
check "the opened issue has the project and the task's first line" "$(head -1 "$T/items.log")" "add personal sleep 8 sleep 8"
i1=$(start "$T/b" "x" backlog#113)
for attempt in {1..50}; do [ "$(st "$i1")" = done ] && break; sleep .1; done
i2=$(start "$T/b" "x" backlog#113)
for attempt in {1..50}; do [ "$(st "$i2")" = done ] && break; sleep .1; done
check "an item gives its number; a second task for it gets a suffix" "$i1 $i2" "b-113 b-113-2"
check "the task keeps its item" "$(cat "$DELEGATE_ROOT/$i1/item")" backlog#113
check "a bad item is refused" "$("$D/delegate" start "$T/b" x nope 2>&1)" "refused: item nope is not like backlog#113"

# An old id with an item file: renamed to its issue number, the old name still works.
cp -r "$DELEGATE_ROOT/$b1" "$DELEGATE_ROOT/b-012"
echo backlog#150 > "$DELEGATE_ROOT/b-012/item"
"$D/delegate" migrate > /dev/null
check "migrate renames an old id to its issue id" "$(readlink "$DELEGATE_ROOT/b-012")" b-150
check "the old id still shows the task" "$("$D/delegate" show b-012 | sed -n 3p)" "State: failed"
check "migrate leaves ids that match their item" "$(ls "$DELEGATE_ROOT" | grep -c '^b-')" 5

check "a later task in the folder gets the earlier results" "$(grep -c "^Earlier tasks in this folder" "$DELEGATE_ROOT/$s2/prompt")" 1

python3 "$D/test-dual-agent.py" || failed=1

rm -rf "$T"
[ $failed = 0 ] && echo "PASS all" || { echo FAIL; exit 1; }
