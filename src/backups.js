// Backups of J-Pilot's databases (and older HotSync backups), and an in-memory stand-in for a
// Clie used by tests. J-Pilot runs the HotSync, so nothing here talks to the Clie itself.
import fs from 'node:fs';
import path from 'node:path';
import pdb from 'palm-pdb';
import { BACKUP_DIR } from './config.js';

/** In-memory stand-in for a Clie, built from a backup. Used by --simulate and tests. */
export class FakeDevice {
  constructor(dbs) {
    this.dbs = Object.fromEntries(Object.entries(dbs).map(([k, v]) => [k, Buffer.from(v)]));
    this.apps = new Map(); // name -> serialized .prc / .pdb installed during the simulation
  }

  async readDb(name) {
    if (this.apps.has(name)) {
      const buf = this.apps.get(name);
      return pdb.DatabaseHdrType.from(buf).attributes.resDB ? pdb.RawPrcDatabase.from(buf) : pdb.RawPdbDatabase.from(buf);
    }
    if (!this.dbs[name]) throw new Error('not found');
    return pdb.RawPdbDatabase.from(this.dbs[name]);
  }

  async listApps() {
    return [...this.apps.values()].map((buf) => {
      const { name, type, creator, version, attributes } = pdb.DatabaseHdrType.from(buf);
      return { name, type, creator, version, resDB: !!attributes.resDB };
    });
  }

  async installDb(raw) {
    this.apps.set(raw.header.name, raw.serialize());
  }

  async deleteDb(name) {
    if (!this.apps.delete(name)) throw new Error('not found');
  }

  async openWritable(name) {
    const db = await this.readDb(name);
    const find = (id) => db.records.findIndex((r) => r.entry.uniqueId === id);
    return {
      write: async (rec) => {
        if (!rec.entry.uniqueId) {
          do rec.entry.uniqueId = 1 + Math.floor(Math.random() * 0xfffffe);
          while (find(rec.entry.uniqueId) >= 0);
          db.records.push(rec);
        } else {
          const i = find(rec.entry.uniqueId);
          if (i >= 0) db.records[i] = rec;
          else db.records.push(rec);
        }
        return rec.entry.uniqueId;
      },
      remove: async (id) => {
        const i = find(id);
        if (i >= 0) db.records.splice(i, 1);
      },
      cleanUp: async () => {},
      close: async () => {
        this.dbs[name] = db.serialize();
      },
    };
  }
}

export function latestBackup() {
  if (!fs.existsSync(BACKUP_DIR)) return null;
  const dirs = fs.readdirSync(BACKUP_DIR).filter((d) => fs.existsSync(path.join(BACKUP_DIR, d, 'meta.json')));
  dirs.sort();
  return dirs.length ? path.join(BACKUP_DIR, dirs[dirs.length - 1]) : null;
}

export function loadBackup(dir) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const dbs = {};
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.pdb')) dbs[f.slice(0, -4)] = fs.readFileSync(path.join(dir, f));
  }
  return { userName: meta.userName, dbs, missing: meta.missing ?? [], apps: meta.apps, fetchedAt: meta.fetchedAt, backupDir: dir };
}

export function pruneBackups(keep, log) {
  if (!fs.existsSync(BACKUP_DIR) || !keep) return;
  const dirs = fs.readdirSync(BACKUP_DIR).sort();
  for (const d of dirs.slice(0, Math.max(0, dirs.length - keep))) {
    fs.rmSync(path.join(BACKUP_DIR, d), { recursive: true, force: true });
    log.debug(`Pruned old backup ${d}`);
  }
}
