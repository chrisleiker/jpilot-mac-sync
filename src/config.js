// Config loading, validation and paths.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// JPILOT_MAC_SYNC_DIR moves everything (config, state, backups, socket) to one folder,
// e.g. for testing without touching the real setup.
export const APP_DIR =
  process.env.JPILOT_MAC_SYNC_DIR ||
  (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'jpilot-mac-sync')
    : path.join(os.homedir(), '.config', 'jpilot-mac-sync'));
export const DEFAULT_CONFIG = path.join(APP_DIR, 'config.json');
export const STATE_FILE = path.join(APP_DIR, 'state.json');
export const BACKUP_DIR = path.join(APP_DIR, 'backups');

/**
 * Every target uses this Mac's own Calendar, Contacts or Reminders, through the native helper.
 * macOS keeps them in step with iCloud or any other account by itself.
 */
const LOCAL_KINDS = { calendar: 'Calendar', contacts: 'Contacts', reminders: 'Reminders' };
export const usesLocalStore = (t) => t.kind in LOCAL_KINDS;

const KINDS = new Set(Object.keys(LOCAL_KINDS));
const DIRECTIONS = new Set(['palm-to-mac', 'two-way', 'mac-to-palm']);
const CONFLICTS = new Set(['duplicate', 'palm', 'mac']);

export function loadConfig(file = DEFAULT_CONFIG) {
  if (!fs.existsSync(file)) {
    throw new Error(`No config at ${file}. Copy config.example.json there and edit it.`);
  }
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  cfg.palm = {
    encoding: 'cp1252',
    keepBackups: 30,
    purgeDeleted: true,
    replaceClieOnFirstSync: true, // J-Pilot path: see replaceOnFirstSync in src/jpilot.js
    hotsyncTimeoutMinutes: 15,
    macTimeoutMinutes: 5,
    uiPort: 7353,
    ...(cfg.palm ?? {}),
  };
  delete cfg.accounts; // server accounts are not supported; an old config's are ignored
  cfg.targets ??= [];

  const ids = new Set();
  for (const t of cfg.targets) {
    if (!t.id) throw new Error('Every target needs an "id".');
    if (ids.has(t.id)) throw new Error(`Duplicate target id "${t.id}".`);
    ids.add(t.id);
    if (!KINDS.has(t.kind)) throw new Error(`Target "${t.id}": unknown kind "${t.kind}".`);
    if (!t.source) throw new Error(`Target "${t.id}": missing "source" (e.g. "DatebookDB").`);
    if (t.account) {
      throw new Error(`Target "${t.id}": "account" is not supported. Targets use this Mac's own ${LOCAL_KINDS[t.kind]} app; remove "account".`);
    }
    if (process.platform !== 'darwin') {
      throw new Error(`Target "${t.id}": the ${LOCAL_KINDS[t.kind]} app's data only exists on a Mac.`);
    }
    if (t.kind === 'calendar' && !t.calendarName) {
      throw new Error(`Target "${t.id}": missing "calendarName".`);
    }
    if (t.kind === 'reminders' && !t.listName) {
      throw new Error(`Target "${t.id}": missing "listName".`);
    }
    t.direction ??= 'palm-to-mac';
    if (!DIRECTIONS.has(t.direction)) throw new Error(`Target "${t.id}": unknown direction "${t.direction}".`);
    t.conflict ??= 'duplicate';
    if (!CONFLICTS.has(t.conflict)) throw new Error(`Target "${t.id}": unknown conflict policy "${t.conflict}".`);
    t.enabled ??= true;
    t.deleteMissing ??= t.kind !== 'contacts';
    t.filter = { includePrivate: true, ...(t.filter ?? {}) };
  }
  return cfg;
}

/**
 * Re-read the config file into an existing cfg object, so code holding a reference sees the
 * change. The file is validated first; on error cfg is left as it was. Returns the changes
 * that can't take effect without a restart.
 */
export function reloadConfig(cfg, file = DEFAULT_CONFIG) {
  const fresh = loadConfig(file);
  const needsRestart = ['uiPort'].filter((k) => fresh.palm[k] !== cfg.palm[k]).map((k) => `palm.${k}`);
  for (const k of Object.keys(cfg)) delete cfg[k];
  Object.assign(cfg, fresh);
  return needsRestart;
}

/** The config file as written, without the defaults loadConfig() fills in. */
export function readConfigFile(file = DEFAULT_CONFIG) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Validate and save a whole config. The old file is kept as config.json.bak.
 * Written to a temporary file and renamed, so a reader never sees half a file.
 */
export function writeConfigFile(raw, file = DEFAULT_CONFIG) {
  const text = JSON.stringify(raw, null, 2) + '\n';
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  try {
    loadConfig(tmp);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  fs.renameSync(tmp, file);
  return text;
}
