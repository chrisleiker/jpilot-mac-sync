#!/bin/zsh
# End to end: the plugin's daemon logic (test/harness, with stub jp_* calls) against a real
# jpilot-mac-sync daemon, a stand-in Mac helper and a temporary
# J-Pilot folder. Touches nothing outside a temporary folder.
set -e
HERE=${0:A:h}
REPO=${HERE:h:h}
T=$(mktemp -d /tmp/csj.XXXX)
trap 'kill $DPID 2>/dev/null; rm -rf $T' EXIT

mkdir -p $T/home $T/jpilot $T/helper
cp $REPO/test/fixtures/jpilot/DatebookDB.pdb $T/jpilot/
: > $T/jpilot/DatebookDB.pc3
cat > $T/home/config.json <<EOF
{ "palm": { "uiPort": 0, "encoding": "cp1252", "jpilotDir": "$T/jpilot" },
  "targets": [ { "id": "palm-calendar", "kind": "calendar", "source": "DatebookDB", "direction": "two-way", "calendarName": "Palm" } ] }
EOF
cat > $T/helper/answers.json <<'EOF'
{ "status": { "events": "fullAccess", "reminders": "fullAccess", "contacts": "authorized" },
  "lists": { "status": { "events": "fullAccess", "reminders": "fullAccess", "contacts": "authorized" },
             "calendars": [ { "id": "id-Palm", "title": "Palm", "source": "iCloud", "sourceType": "calDAV", "writable": true, "subscribed": false, "immutable": false } ] },
  "read:calendar": { "exists": true, "window": { "fromYear": 1970, "toYear": 2031 },
    "events": [ { "uid": "U1", "ref": "E1", "title": "Dentist", "notes": "", "allDay": false,
                  "start": { "y": 2026, "m": 12, "d": 9, "h": 9, "mi": 0 }, "end": { "y": 2026, "m": 12, "d": 9, "h": 10, "mi": 0 },
                  "lastDay": { "y": 2026, "m": 12, "d": 9, "h": 10, "mi": 0 }, "alarms": [], "ruleCount": 0 } ] } }
EOF
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$(command -v node)" "$REPO/test/fixtures/fake-helper.mjs" > $T/helper/jpilot-mac-sync-helper
chmod +x $T/helper/jpilot-mac-sync-helper

export JPILOT_MAC_SYNC_DIR=$T/home JPILOT_MAC_SYNC_HELPER=$T/helper/jpilot-mac-sync-helper CLIE_FAKE_HELPER=$T/helper/answers.json
node $REPO/src/cli.js watch --config $T/home/config.json > $T/daemon.log 2>&1 &
DPID=$!
for i in {1..50}; do [[ -S $T/home/control.sock ]] && break; sleep 0.2; done

cd $HERE
cc -std=gnu11 -I${JPILOT_SRC:?set JPILOT_SRC to a configured J-Pilot source tree} -I$HOME/.local/include \
   $(pkg-config --cflags gtk+-3.0 json-c) -o harness harness.c $(pkg-config --libs gtk+-3.0 json-c)
export JPILOT_MAC_SYNC_SOCKET=$T/home/control.sock
export JP_HOME=$T/jpilot  # the stub jp_get_home_file_name: the plugin sends this folder as "dir"

echo "== check";  ./harness check
echo "== stage";  ./harness stage
echo "== commit"; ./harness commit
echo "== sync memory"
node -e "const s=require('$T/home/state.json'); console.log(JSON.stringify(s.targets['palm-calendar'].items, (k,v)=>k==='last'?undefined:v)); console.log('stage left unanswered:', !!s.jpilot.stage)"
echo "== daemon log"
grep -E "J-Pilot" $T/daemon.log
