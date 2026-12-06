# jpilot-mac-sync plugin for J-Pilot

J-Pilot owns the Clie's HotSync. This plugin connects J-Pilot's databases to the Mac's
Calendar, Contacts and Reminders through the running jpilot-mac-sync daemon. A full sync is
`jpilot-commit` (J-Pilot's records to the Mac) then `jpilot-stage` and `jpilot-staged` (the Mac's
changes into J-Pilot, applied as desktop edits with `jp_pc_write` and `jp_delete_record`, which
the next HotSync carries to the Clie).

| When | What happens |
| --- | --- |
| J-Pilot opens (`plugin_startup`, after 2 s) | A full sync, then J-Pilot redraws its page. |
| Plugins > Mac Sync > **Sync with Mac** | A full sync. **Check the daemon** sends `status`. |
| A HotSync, only with "Also sync with the Mac at every HotSync" ticked | `jpilot-stage` before (`plugin_pre_sync_pre_connect`), `jpilot-commit` after (`plugin_post_sync`). Off by default; the setting is `sync_at_hotsync` in `~/.jpilot/jpilot-mac-sync-plugin.rc`. |

The plugin never touches the Mac and keeps no sync memory of its own. The Memo Pad is out of
scope: only `DatebookDB`, `AddressDB` and `ToDoDB` are accepted.

On macOS J-Pilot runs the HotSync in its main process (`SYNC_NO_FORK`, bug 1924), so the window
waits while the daemon works. There is no timeout, by design. If the daemon isn't running the
plugin says so at once and the HotSync carries on without Mac changes.

Activity goes to J-Pilot's output window and to `~/.jpilot/jpilot-mac-sync-plugin.log`.

## Build and install

```sh
make JPILOT_SRC=~/src/jpilot   # a configured J-Pilot 2.1 tree, and json-c (brew install json-c)
make install JPILOT_SRC=~/src/jpilot   # copies libjpilot_mac_sync.so to ~/.local/lib/jpilot/plugins
```

Restart J-Pilot afterwards. J-Pilot refuses plugins that report a version below 0.99.

## Protocol 1

The daemon's control socket (`control.sock` in jpilot-mac-sync's app folder, or `JPILOT_MAC_SYNC_SOCKET`).
One request per connection: a JSON object and a newline. The daemon answers
`{"result": ...}` or `{"error": "message"}` and closes the connection. Every request carries
`"protocol": 1`, `"dir"` (J-Pilot's data folder, with a trailing slash) and usually `"reason"`
(`"HotSync"` or `"Sync with Mac"`).

The daemon refuses a `dir`
other than its `palm.jpilotDir` (default `~/.jpilot`). A request may add `"dryRun": true`;
the daemon's Debug-tab dry-run switch has the same effect on every request.

### `jpilot-stage`

Reply: `{"result": {"changes": [change, ...], "summary": "...", "dryRun": false}}`. In a dry run
`changes` is empty and `wouldStage` says how many there would have been. Each change:

| Field | Meaning |
| --- | --- |
| `key` | The daemon's own identifier for this change; echoed back in `jpilot-staged`. |
| `op` | `new`, `modify` or `delete`. |
| `db` | `DatebookDB`, `AddressDB` or `ToDoDB`. Anything else is refused. |
| `uniqueId` | For `modify` and `delete`: the record's unique ID as J-Pilot shows it. |
| `desktop` | `true` when that record was added in J-Pilot and isn't on the Clie yet. Its ID is J-Pilot's temporary one, which can equal a Clie record's ID, so the plugin only looks among desktop records. |
| `category` | 0 to 15. |
| `private` | `true` sets the Palm secret flag. |
| `data` | For `new` and `modify`: the packed Palm record, base64. |

A `modify` of a record that is already on the Clie keeps its unique ID (`REPLACEMENT_PALM_REC`).
A `modify` of a record added on the desktop since the last HotSync gets a new temporary ID.

### `jpilot-staged`

Sent after every stage, even when nothing changed: `{"applied": [result, ...]}`, one result per
change, in order: `{"key", "ok": true, "uniqueId"}` or `{"key", "ok": false, "error"}`.
`uniqueId` is the ID the record has in J-Pilot now; for a new record it is a temporary desktop
ID that the Clie replaces at the HotSync. The daemon keeps these as pending records and
re-matches them by content after the HotSync.

### `jpilot-commit`

Reply: `{"result": {"summary": "one line for the log"}}`.

### `status`

The daemon's existing status command, used only to check that it is reachable.

## Tests

`test/harness.c` builds the plugin's daemon logic with stub `jp_*` functions, and
`test/mock_daemon.py` answers protocol 1 with one change of each kind:

```sh
cd test
cc -std=gnu11 -I$JPILOT_SRC -I$HOME/.local/include \
   $(pkg-config --cflags gtk+-3.0 json-c) -o harness harness.c $(pkg-config --libs gtk+-3.0 json-c)
python3 mock_daemon.py /tmp/mock.sock /tmp/requests.jsonl &
JPILOT_MAC_SYNC_SOCKET=/tmp/mock.sock JP_HOME=/tmp ./harness stage
JPILOT_MAC_SYNC_SOCKET=/tmp/mock.sock JP_HOME=/tmp ./harness commit
```
