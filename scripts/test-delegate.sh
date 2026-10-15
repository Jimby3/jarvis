#!/usr/bin/env bash
# Self-check for scripts/delegate with a fake claude: states, the folder queue, stop, answer.
#   bash scripts/test-delegate.sh
set -uo pipefail
cd "$(dirname "$0")"
T=$(mktemp -d -p "$HOME/.cache") # delegate refuses folders outside $HOME
export DELEGATE_ROOT="$T/tasks" DELEGATE_CLAUDE="$T/claude" DELEGATE_NOTIFY="$T/notify"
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
failed=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got '$2', want '$3'"; failed=1; fi; }
st() { ./delegate list | awk -v id="$1" '$1 == id { print $2 }'; }
start() { ./delegate start "$1" "$2" | awk '{ print $2 }' | tr -d :; }

t0=$SECONDS
a1=$(start "$T/a" "sleep 8")
a2=$(start "$T/a" "sleep 4")
b1=$(start "$T/b" "fail")
check "first task runs" "$(st "$a1")" running
check "second task in the same folder waits" "$(st "$a2")" queued
check "a failed task reads failed" "$(st "$b1")" failed
sleep $((t0 + 10 - SECONDS))
check "the queued task starts when the first ends" "$(st "$a1") $(st "$a2")" "done running"
sleep 4
check "both end done" "$(st "$a1") $(st "$a2")" "done done"

s1=$(start "$T/a" "sleep 30")
s2=$(start "$T/a" "sleep 30")
./delegate stop "$s1" > /dev/null
check "stop stops the task" "$(st "$s1")" stopped
check "stop starts the next queued task" "$(st "$s2")" running
./delegate stop "$s2" > /dev/null

rm -f "$DELEGATE_ROOT/$a1/done" # what a crash or reboot leaves
check "no unit and no done file reads stale" "$(st "$a1")" stale
touch "$DELEGATE_ROOT/$a1/done"

./delegate answer "$a2" "sleep 1" > /dev/null
sleep 2
check "answer resumes the same session" "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["session_id"])' "$DELEGATE_ROOT/$a2/result.json")" "$(cat "$DELEGATE_ROOT/$a2/session")"
check "the earlier round's result is kept" "$(ls "$DELEGATE_ROOT/$a2" | grep -c '^result-')" 1

check "a finished task posts an alert" "$(grep -c "^Task $b1 failed" "$T/notes")" 1
check "ids are <slug>-<n>, counted per project" "$a1 $a2 $b1" "a-001 a-002 b-001"

# An old id: renamed to the next number, the old name still works.
cp -r "$DELEGATE_ROOT/$b1" "$DELEGATE_ROOT/1013-074915"
./delegate migrate > /dev/null
check "migrate renames an old id" "$(readlink "$DELEGATE_ROOT/1013-074915")" b-002
check "the old id still shows the task" "$(./delegate show 1013-074915 | sed -n 3p)" "State: failed"
check "list shows each task once, by its new id" "$(./delegate list | grep -c '^b-')" 2

check "a later task in the folder gets the earlier results" "$(grep -c "^Earlier tasks in this folder" "$DELEGATE_ROOT/$s2/prompt")" 1

rm -rf "$T"
[ $failed = 0 ] && echo "PASS all" || { echo FAIL; exit 1; }
