# J-Pilot Mac Sync

A plugin for [J-Pilot](https://github.com/juddmon/jpilot), the desktop organizer for Palm OS
devices. It keeps J-Pilot's Date Book, Address Book and To Do List in step with the Mac's
Calendar, Contacts and Reminders, so a Palm or Sony Clie stays current with the calendars and
contacts you use every day.

J-Pilot still runs the HotSync with the device. J-Pilot Mac Sync only works between J-Pilot's
databases and the Mac:

- **Sync with Mac:** a button on the plugin's page in J-Pilot (Plugins > Mac Sync) sends what
  J-Pilot holds to the Mac, then brings the Mac's changes back into J-Pilot. Your next HotSync
  carries them to the device.
- **On startup:** the same sync runs once each time J-Pilot opens. An option also runs it at
  every HotSync.
- **Mac to Palm only:** any Mac calendar can be added as a one-way feed onto the Palm's single
  Date Book, for example a shared family or school calendar.
- **Merging:** an item edited on both sides is merged field by field. If the same field changed
  on both, both copies are kept.
- **Safety:** the first sync replaces the Palm's copy with the Mac's, so nothing is doubled, and
  J-Pilot's files are backed up before every change. A sync that would empty or mostly empty a
  calendar, contact list or to-do list is refused until you confirm it.

The Memo Pad isn't synced.

## How it fits together

```
Palm  ⇄  HotSync (J-Pilot)  ⇄  ~/.jpilot  ⇄  Mac Sync plugin  ⇄  jpilot-mac-sync daemon  ⇄  Mac helper  ⇄  Calendar, Contacts, Reminders
```

- **The plugin** (`jpilot-plugin/`, C) is the only part J-Pilot loads. It applies the Mac's
  changes as J-Pilot desktop edits and talks to the daemon over a Unix socket; the protocol is
  in [`jpilot-plugin/README.md`](jpilot-plugin/README.md).
- **The daemon** (`jpilot-mac-sync watch`, Node.js, run at login by a launchd agent) holds the
  sync logic and the sync memory, and serves a settings page on 127.0.0.1.
- **The Mac helper** (`native/jpilot-mac-sync-helper`, Swift) reads and writes Calendar and
  Reminders through EventKit and Contacts through the Contacts framework. It is the only part
  that needs Calendar, Reminders and Contacts permission. It never talks to a server: macOS
  keeps those apps in step with iCloud or any other account by itself.

## Requirements

- macOS 14 or later, with the Xcode Command Line Tools (`xcode-select --install`)
- Node.js 22 or later
- J-Pilot 2.1 built from source with plugin support, and its source tree configured
  (tested with J-Pilot 2.1.1); json-c (`brew install json-c`)

## Setup

```sh
JPILOT_SRC=~/src/jpilot ./setup.sh --install-agent   # dependencies, helper, config, plugin, login agent
jpilot-mac-sync permissions                          # allow Calendar, Reminders and Contacts
jpilot-mac-sync ui                                   # choose calendars, contacts and lists
```

`JPILOT_SRC` is your configured J-Pilot source tree, which the plugin compiles against. Restart
J-Pilot afterwards and open **Plugins > Mac Sync**.

Settings, sync memory and backups live in `~/Library/Application Support/jpilot-mac-sync`. The
daemon's log is `~/Library/Logs/jpilot-mac-sync.log`, and the plugin's is
`~/.jpilot/jpilot-mac-sync-plugin.log`.

## Commands

| Command | What it does |
| --- | --- |
| `watch` | Run the daemon (the login agent does this) |
| `status`, `pause`, `resume`, `off`, `on`, `reload`, `restage` | Talk to the running daemon |
| `jpilot-check` | Dry run: what a Sync with Mac would change, without changing anything |
| `jpilot-allow-deletes` | Let the next sync make deletions the safety check would block |
| `permissions` | Ask macOS for Calendar, Reminders and Contacts access |
| `ui` | Open the settings page |
| `forget <targetId>` | Forget the sync memory of one target |
| `replay`, `export` | Push a backup to the Mac again, or write it out as .ics/.vcf for inspection |

## Limitations

- **Contact notes** aren't synced in either direction: reading the Notes field of Mac contacts
  needs an entitlement that Apple grants case by case.
- **Reminder due times** are dropped: the Palm's To Do List stores a date only.
- **Calendars** sync from 1970 to 2031, the Palm's date range.
- **Linked contacts:** a contact the Mac shows as one card may be linked from several accounts.
  Deleting it on the Palm may remove the linked cards too.
- On macOS, J-Pilot runs the HotSync in its main window, so the window waits while a sync with
  the Mac runs (about 10 seconds for 1,000 records).

## Tests

```sh
npm test                                            # the daemon
JPILOT_SRC=~/src/jpilot zsh jpilot-plugin/test/e2e.sh   # the plugin against a real daemon, in a temporary folder
```

## License

GPL-2.0-or-later, the same as J-Pilot. See [LICENSE](LICENSE).
