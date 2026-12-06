// J-Pilot runs the Clie's HotSync; this connects J-Pilot's databases to the Mac.
//
// The J-Pilot plugin (jpilot-plugin/) asks the daemon, over the control socket:
//
//   jpilot-stage   before the HotSync: read the Mac, plan its changes against J-Pilot's copy
//                  of the Clie, and return them for the plugin to apply as desktop edits.
//   jpilot-staged  the plugin's result for each change, with the ID J-Pilot gave the record.
//   jpilot-commit  after the HotSync: read J-Pilot's fresh copy of the Clie, re-match records
//                  whose ID changed, and send the Clie's changes to the Mac.
//
// The Mac -> Clie half is the USB HotSync's own code (stageMac + deviceSession), run against
// JPilotDevice, which records the writes instead of making them. The Clie -> Mac half is
// runTargets, with conflicts settled there (the Clie's edits are only seen after the HotSync).
// This daemon never writes J-Pilot's files: the plugin applies every change through J-Pilot.
// Wire format: jpilot-plugin/README.md (protocol 1). The Memo Pad is out of scope.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pdb from 'palm-pdb';
import { stageMac, deviceSession, keepPalmOnly } from './twoway.js';
import { runTargets, neededDbs } from './engine.js';
import { parseDb, formatName } from './sources.js';
import { contentHash } from './hash.js';
import { readsMac } from './filter.js';
import { BACKUP_DIR } from './config.js';

export const JPILOT_PROTOCOL = 1;
export const JPILOT_DBS = ['DatebookDB', 'AddressDB', 'ToDoDB'];
export const defaultJPilotDir = () => path.join(os.homedir(), '.jpilot');

// PC3RecordHeader record types (J-Pilot's libplugin.h).
export const RT = { PALM_REC: 100, MODIFIED_PALM_REC: 101, DELETED_PALM_REC: 102, NEW_PC_REC: 103, REPLACEMENT_PALM_REC: 106, SPENT: 256 };
const SECRET = 0x10; // dlpRecAttrSecret
// IDs given to records planned in a stage until J-Pilot reports its own. Palm unique IDs are 24-bit.
const PLACEHOLDER_BASE = 0xf00000;

/**
 * Records of a J-Pilot .pc3 file (desktop edits not yet HotSynced), in file order:
 * [{ rt, uniqueId, attrib, data }]. Header: 21 bytes, big-endian, version 2.
 */
export function readPc3(buf) {
  const out = [];
  let at = 0;
  while (at + 4 <= buf.length) {
    const headerLen = buf.readUInt32BE(at);
    if (headerLen < 21 || at + headerLen > buf.length) throw new Error(`bad .pc3 header at byte ${at}`);
    const version = buf.readUInt32BE(at + 4);
    if (version !== 2) throw new Error(`unknown .pc3 header version ${version} at byte ${at}`);
    const recLen = buf.readUInt32BE(at + 8);
    const uniqueId = buf.readUInt32BE(at + 12);
    const rt = buf.readUInt32BE(at + 16);
    const attrib = buf[at + 20];
    const start = at + headerLen;
    if (start + recLen > buf.length) throw new Error(`truncated .pc3 record at byte ${at}`);
    out.push({ rt, uniqueId, attrib, data: buf.subarray(start, start + recLen) });
    at = start + recLen;
  }
  return out;
}

/** One .pc3 record (used by tests to build J-Pilot data). */
export function pc3Record({ rt, uniqueId, attrib = 0, data }) {
  const h = Buffer.alloc(21);
  h.writeUInt32BE(21, 0);
  h.writeUInt32BE(2, 4);
  h.writeUInt32BE(data.length, 8);
  h.writeUInt32BE(uniqueId, 12);
  h.writeUInt32BE(rt, 16);
  h[20] = attrib;
  return Buffer.concat([h, data]);
}

const rawRecord = (uniqueId, attrib, data) => {
  const r = new pdb.RawPdbRecord();
  r.entry.uniqueId = uniqueId;
  r.entry.attributes.category = attrib & 0x0f;
  r.entry.attributes.secret = !!(attrib & SECRET);
  r.data = Buffer.from(data);
  return r;
};

/**
 * What J-Pilot shows for a database: its .pdb (the Clie at the last HotSync) with the .pc3's
 * desktop edits applied, the way jpilot-merge does. Returns { raw, desktopNew, skipped }:
 * desktopNew holds the temporary IDs of records added on the desktop (not on the Clie yet);
 * skipped lists desktop records whose temporary ID collides with a Palm ID.
 */
export function jpilotView(pdbBuf, pc3Buf) {
  const raw = pdb.RawPdbDatabase.from(pdbBuf);
  const palmIds = new Set(raw.records.map((r) => r.entry.uniqueId));
  const byId = new Map(raw.records.map((r) => [r.entry.uniqueId, r]));
  const desktopNew = new Set();
  const skipped = [];
  for (const e of pc3Buf?.length ? readPc3(pc3Buf) : []) {
    if (e.rt & RT.SPENT) continue; // cancelled on the desktop
    if (e.rt === RT.DELETED_PALM_REC || e.rt === RT.MODIFIED_PALM_REC) {
      byId.delete(e.uniqueId); // a MODIFIED record's new content follows as REPLACEMENT
    } else if (e.rt === RT.REPLACEMENT_PALM_REC) {
      byId.set(e.uniqueId, rawRecord(e.uniqueId, e.attrib, e.data));
    } else if (e.rt === RT.NEW_PC_REC) {
      if (palmIds.has(e.uniqueId)) {
        skipped.push(e.uniqueId);
        continue;
      }
      byId.set(e.uniqueId, rawRecord(e.uniqueId, e.attrib, e.data));
      desktopNew.add(e.uniqueId);
    }
  }
  raw.records = [...byId.values()];
  return { raw, desktopNew, skipped };
}

/**
 * J-Pilot's data folder as a stand-in Clie for deviceSession. Reads show what J-Pilot shows
 * (jpilotView). Writes change only an in-memory copy and are recorded in `changes`; nothing
 * on disk is touched. A new record gets a placeholder ID until the plugin reports J-Pilot's.
 */
export class JPilotDevice {
  constructor(dir) {
    this.dir = dir;
    this.images = {}; // name -> serialized database, including this session's writes
    this.desktopNew = {}; // name -> Set of temporary IDs of desktop-only records
    this.skipped = {}; // name -> desktop records left out (ID collision)
    this.changes = []; // { op: 'new'|'modify'|'delete', db, uniqueId, desktop, rec }
    this.nextPlaceholder = PLACEHOLDER_BASE;
  }

  #load(name) {
    if (!this.images[name]) {
      const file = path.join(this.dir, `${name}.pdb`);
      if (!fs.existsSync(file)) throw new Error(`${file} not found`);
      const pc3 = path.join(this.dir, `${name}.pc3`);
      const view = jpilotView(fs.readFileSync(file), fs.existsSync(pc3) ? fs.readFileSync(pc3) : null);
      this.images[name] = view.raw.serialize();
      this.desktopNew[name] = view.desktopNew;
      this.skipped[name] = view.skipped;
    }
    return pdb.RawPdbDatabase.from(this.images[name]);
  }

  async readDb(name) {
    return this.#load(name);
  }

  isPlaceholder(id) {
    return id >= PLACEHOLDER_BASE;
  }

  async openWritable(name) {
    const db = this.#load(name);
    const index = (id) => db.records.findIndex((r) => r.entry.uniqueId === id);
    const planned = (id) => this.changes.find((c) => c.op === 'new' && c.db === name && c.uniqueId === id);
    const desktop = (id) => this.desktopNew[name].has(id);
    return {
      write: async (rec) => {
        const id = rec.entry.uniqueId;
        if (!id) {
          let fresh;
          do fresh = this.nextPlaceholder++;
          while (index(fresh) >= 0);
          rec.entry.uniqueId = fresh;
          db.records.push(rec);
          this.changes.push({ op: 'new', db: name, uniqueId: fresh, desktop: false, rec });
          return fresh;
        }
        const i = index(id);
        if (i >= 0) db.records[i] = rec;
        else db.records.push(rec);
        const earlier = planned(id);
        if (earlier) earlier.rec = rec; // still new: just its content changed
        else this.changes.push({ op: 'modify', db: name, uniqueId: id, desktop: desktop(id), rec });
        return id;
      },
      remove: async (id) => {
        const i = index(id);
        if (i >= 0) db.records.splice(i, 1);
        const earlier = planned(id);
        if (earlier) this.changes.splice(this.changes.indexOf(earlier), 1);
        else this.changes.push({ op: 'delete', db: name, uniqueId: id, desktop: desktop(id) });
      },
      cleanUp: async () => {},
      close: async () => {
        this.images[name] = db.serialize();
      },
    };
  }
}

/** The changes in the plugin's wire format (protocol 1), keyed c1, c2, ... */
export function wireChanges(changes) {
  return changes.map((c, i) => {
    const w = { key: `c${i + 1}`, op: c.op, db: c.db };
    if (c.op !== 'new') w.uniqueId = c.uniqueId;
    if (c.desktop) w.desktop = true;
    if (c.rec) {
      w.category = c.rec.entry.attributes.category ?? 0;
      w.private = !!c.rec.entry.attributes.secret;
      w.data = Buffer.from(c.rec.data).toString('base64');
    }
    return w;
  });
}

// ---------- sync memory helpers ----------

/** The targets J-Pilot carries: Date Book, Address and To Do. The Memo Pad is out of scope. */
export function jpilotConfig(cfg) {
  return { ...cfg, targets: cfg.targets.filter((t) => JPILOT_DBS.includes(t.source)) };
}

/** Every sync-memory entry for a record key, with its feed marker: [{ targetId, entry, origin }]. */
function entriesAt(state, key) {
  return Object.entries(state.targets ?? {})
    .filter(([, ts]) => ts.items?.[key])
    .map(([targetId, ts]) => ({ targetId, entry: structuredClone(ts.items[key]), origin: state.origins?.[key] ?? null }));
}

function restoreAt(state, key, before) {
  for (const ts of Object.values(state.targets ?? {})) delete ts.items?.[key];
  if (state.origins) delete state.origins[key];
  for (const b of before ?? []) {
    (state.targets[b.targetId] ??= { items: {} }).items[key] = b.entry;
    if (b.origin) (state.origins ??= {})[key] = b.origin;
  }
}

function renameKey(state, from, to) {
  if (from === to) return;
  for (const ts of Object.values(state.targets ?? {})) {
    if (ts.items?.[from]) {
      ts.items[to] = ts.items[from];
      delete ts.items[from];
    }
  }
  if (state.origins?.[from]) {
    state.origins[to] = state.origins[from];
    delete state.origins[from];
  }
}

const markPending = (state, key) => {
  for (const ts of Object.values(state.targets ?? {})) if (ts.items?.[key]) ts.items[key].pending = true;
};

/**
 * A stage whose results never came back (the plugin or J-Pilot stopped in between). New
 * records may or may not have been added, so they wait to be re-matched by content after
 * the HotSync. Changes to existing records are undone in the sync memory: if they were
 * applied after all, the next sync sees the same content on both sides and does nothing.
 */
function settleUnanswered(state, log) {
  const st = state.jpilot?.stage;
  if (!st) return;
  log.warn(`J-Pilot never reported the results of ${st.changes.length} staged change(s) (from ${st.at}); re-checking them.`);
  for (const c of st.changes) {
    const key = `${c.db}:${c.uniqueId}`;
    if (c.op === 'new' || (c.op === 'modify' && c.desktop)) markPending(state, key);
    else restoreAt(state, key, c.before);
  }
  delete state.jpilot.stage;
}

function backupUserName() {
  try {
    const dirs = fs.readdirSync(BACKUP_DIR).filter((d) => !d.endsWith('-jpilot')).sort().reverse();
    for (const d of dirs) {
      const meta = path.join(BACKUP_DIR, d, 'meta.json');
      if (fs.existsSync(meta)) return JSON.parse(fs.readFileSync(meta, 'utf8')).userName;
    }
  } catch {
    /* no backups yet */
  }
  return null;
}

/** The Clie's user name, used in the IDs of objects created on the Mac (newUid). */
function userNameOf(state) {
  state.jpilot ??= {};
  state.jpilot.userName ??= backupUserName() ?? 'palm';
  return state.jpilot.userName;
}

/** Copies J-Pilot's databases aside before a stage changes anything. Returns the folder. */
export function backupJPilot(dir, { userName, keep, log, pruneBackups }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(BACKUP_DIR, `${stamp}-jpilot`);
  fs.mkdirSync(dest, { recursive: true });
  for (const name of JPILOT_DBS) {
    for (const ext of ['pdb', 'pc3']) {
      const f = path.join(dir, `${name}.${ext}`);
      if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dest, `${name}.${ext}`));
    }
  }
  fs.writeFileSync(path.join(dest, 'meta.json'), JSON.stringify({ userName, source: 'jpilot', dir, fetchedAt: new Date().toISOString() }, null, 2));
  pruneBackups?.(keep, log);
  return dest;
}

/**
 * First sync of a database (jpilot-mac-sync remembers no record of it, e.g. a new setup or after
 * "forget"): the Clie's records are taken off and the Mac's copied over, instead of the two
 * being added together. Without this, a Clie still holding an old copy of the Mac's calendars
 * would end up with every event twice, and the Mac with the old copies. Only databases whose
 * targets read the Mac are replaced, and only when the Mac side was read. palm.replaceClieOnFirstSync
 * (default true) turns it off; J-Pilot's copy is backed up before every stage.
 * Returns { [database]: records removed }.
 */
async function replaceOnFirstSync({ jcfg, state, device, dbNames, staged, log }) {
  const replaced = {};
  if (jcfg.palm.replaceClieOnFirstSync === false) return replaced;
  for (const name of dbNames) {
    const targets = jcfg.targets.filter((t) => t.enabled && t.source === name && readsMac(t));
    if (!targets.length) continue;
    if (targets.some((t) => Object.keys(state.targets?.[t.id]?.items ?? {}).length)) continue; // not a first sync
    if (targets.some((t) => !staged.has(t.id) || staged.get(t.id).failed)) {
      log.warn(`${name}: not replacing the Clie's records: the Mac side couldn't be read.`);
      continue;
    }
    let raw;
    try {
      raw = await device.readDb(name);
    } catch {
      continue;
    }
    const ids = raw.records.map((r) => r.entry.uniqueId);
    if (!ids.length) continue;
    const w = await device.openWritable(name);
    for (const id of ids) await w.remove(id);
    await w.close();
    replaced[name] = ids.length;
    log.info(`${name}: first sync (jpilot-mac-sync remembers none of its records): replacing the ${ids.length} record(s) on the Clie with the Mac's.`);
  }
  return replaced;
}

// ---------- the three requests ----------

/**
 * jpilot-stage: the Mac's changes, planned against what J-Pilot shows, in wire format.
 * With dryRun the sync memory is not touched and no changes are returned (the log says what
 * would change). Returns { changes, dryRun, summary }.
 */
export async function jpilotStage({ cfg, state, dir, log, dryRun = false, allowMassDelete = false, backup = null }) {
  const jcfg = jpilotConfig(cfg);
  const work = dryRun ? structuredClone(state) : state;
  work.jpilot ??= {};
  settleUnanswered(work, log);
  const before = structuredClone({ targets: work.targets ?? {}, origins: work.origins ?? {} });

  const staged = await stageMac({ cfg: jcfg, state: work, log, allowMassDelete, dryRun });
  const unread = [...staged].filter(([, s]) => s.failed).map(([id]) => id);
  const device = new JPilotDevice(dir);
  const dbNames = neededDbs(jcfg, null, work).filter((n) => JPILOT_DBS.includes(n));
  const userName = userNameOf(work);
  const backupDir = !dryRun && backup ? backup(dir, userName) : null;

  const replaced = await replaceOnFirstSync({ jcfg, state: work, device, dbNames, staged, log });

  // JPilotDevice never writes to disk, so a dry run plans for real, on a throwaway copy of the
  // sync memory (`work`), and just doesn't hand the changes over.
  await deviceSession(device, { cfg: jcfg, state: work, staged, dbNames, userName, dryRun: false, log });
  for (const [name, ids] of Object.entries(device.skipped)) {
    if (ids.length) log.warn(`${name}: ${ids.length} record(s) added in J-Pilot share an ID with a Clie record and were left out until the next HotSync.`);
  }

  const wire = wireChanges(device.changes);
  if (!dryRun && device.changes.length) {
    work.jpilot.stage = {
      at: new Date().toISOString(),
      changes: device.changes.map((c, i) => ({
        key: wire[i].key,
        op: c.op,
        db: c.db,
        uniqueId: c.uniqueId,
        desktop: c.desktop || undefined,
        before: c.op === 'new' ? null : entriesAt(before, `${c.db}:${c.uniqueId}`),
      })),
    };
  }
  const count = (op) => wire.filter((w) => w.op === op).length;
  const counts = `${count('new')} new, ${count('modify')} changed, ${count('delete')} deleted`;
  const summary = dryRun
    ? `Dry run: ${wire.length} Mac change(s) would be staged (${counts}); nothing was.`
    : `${wire.length} Mac change(s): ${counts}.`;
  const lastStage = { at: new Date().toISOString(), changes: wire.length, dryRun, unread, backupDir, replaced };
  if (!dryRun) work.jpilot.lastStage = lastStage;
  return { changes: dryRun ? [] : wire, wouldStage: dryRun ? wire.length : undefined, dryRun, unread, replaced, summary };
}

/**
 * jpilot-staged: what J-Pilot did with each staged change. A new record's placeholder ID is
 * replaced by J-Pilot's temporary ID and marked pending (the Clie assigns the real one at the
 * HotSync). A change J-Pilot couldn't make is undone in the sync memory, so the next stage
 * plans it again.
 */
export function jpilotStaged({ state, applied, log }) {
  const st = state.jpilot?.stage;
  if (!st) return { recorded: 0, failed: 0, unanswered: 0 };
  const answers = new Map((applied ?? []).map((a) => [a.key, a]));
  let recorded = 0;
  let failed = 0;
  const unanswered = [];
  for (const c of st.changes) {
    const a = answers.get(c.key);
    if (!a) {
      unanswered.push(c);
      continue;
    }
    const key = `${c.db}:${c.uniqueId}`;
    if (a.ok) {
      recorded++;
      if (c.op === 'new' || (c.op === 'modify' && c.desktop)) {
        const next = `${c.db}:${a.uniqueId}`;
        renameKey(state, key, next);
        markPending(state, next);
      }
    } else {
      failed++;
      log.warn(`J-Pilot could not apply ${c.op} ${key}: ${a.error ?? 'unknown error'}`);
      if (c.op === 'new') restoreAt(state, key, []);
      else restoreAt(state, key, c.before);
    }
  }
  if (unanswered.length) state.jpilot.stage = { ...st, changes: unanswered };
  else delete state.jpilot.stage;
  return { recorded, failed, unanswered: unanswered.length };
}

/**
 * Records added through J-Pilot get a new unique ID from the Clie at the HotSync. Find each
 * pending record by its content among the records nobody is linked to yet. Returns the keys
 * still pending, which runTargets must not treat as deleted on the Clie. A record missing
 * after two commits never reached the Clie: its link is dropped, so the next stage copies the
 * Mac's version again.
 */
export function rematchPending(state, jcfg, fetched, device, log) {
  const pendingKeys = new Set();
  for (const [name, buf] of Object.entries(fetched.dbs)) {
    const targets = jcfg.targets.filter((t) => t.enabled && t.source === name && readsMac(t));
    if (!targets.length) continue;
    const { items } = parseDb(buf, name, formatName(targets[0]), { encoding: jcfg.palm.encoding });
    const linked = new Set(Object.values(state.targets ?? {}).flatMap((ts) => Object.keys(ts.items ?? {})));
    const unlinked = new Map(); // content hash -> keys of records nobody is linked to
    for (const [key, item] of items) {
      if (linked.has(key)) continue;
      const h = contentHash(item);
      unlinked.set(h, [...(unlinked.get(h) ?? []), key]);
    }
    const desktopNew = device.desktopNew[name] ?? new Set();
    for (const t of targets) {
      const ts = state.targets[t.id];
      for (const [key, e] of Object.entries(ts?.items ?? {})) {
        if (!e.pending) continue;
        const id = Number(key.slice(name.length + 1));
        if (desktopNew.has(id) && items.has(key)) {
          pendingKeys.add(key); // still only in J-Pilot: waiting for a HotSync
          continue;
        }
        if (items.has(key) && contentHash(items.get(key)) === e.palmHash) {
          delete e.pending;
          delete e.misses;
          continue;
        }
        const match = unlinked.get(e.palmHash)?.shift();
        if (match) {
          renameKey(state, key, match);
          delete e.pending;
          delete e.misses;
          log.info(`[${t.id}] ${key} is ${match} on the Clie now`);
          continue;
        }
        e.misses = (e.misses ?? 0) + 1;
        if (e.misses >= 2) {
          log.warn(`[${t.id}] ${key} never reached the Clie; it will be copied from the Mac again.`);
          delete ts.items[key];
          if (state.origins) delete state.origins[key];
        } else {
          pendingKeys.add(key);
        }
      }
    }
  }
  return pendingKeys;
}

/**
 * jpilot-commit: after the HotSync, J-Pilot's databases match the Clie. Re-match records that
 * changed ID, read the Mac again (runTargets needs a fresh copy to merge into), and send the
 * Clie's changes to the Mac, settling records that changed on both sides.
 */
export async function jpilotCommit({ cfg, state, dir, log, dryRun = false, allowMassDelete = false }) {
  const jcfg = jpilotConfig(cfg);
  const work = dryRun ? structuredClone(state) : state;
  work.jpilot ??= {};
  settleUnanswered(work, log);
  const device = new JPilotDevice(dir);
  const fetched = { userName: userNameOf(work), dbs: {}, missing: [] };
  for (const name of [...new Set(jcfg.targets.filter((t) => t.enabled).map((t) => t.source))]) {
    try {
      fetched.dbs[name] = (await device.readDb(name)).serialize();
    } catch (err) {
      fetched.missing.push(name);
      log.warn(`${name}: could not read (${err.message}). Targets using it are skipped.`);
    }
  }
  const pendingKeys = rematchPending(work, jcfg, fetched, device, log);
  const staged = await stageMac({ cfg: jcfg, state: work, log, allowMassDelete, dryRun });
  const failures = await runTargets({ cfg: jcfg, state: work, fetched, staged, pendingKeys, dryRun, allowMassDelete, macView: keepPalmOnly, log });
  // Records added in J-Pilot and not HotSynced yet (a manual "Sync with Mac" between HotSyncs)
  // reached the Mac under J-Pilot's temporary ID. The Clie gives them a new one at the HotSync,
  // so they wait to be re-matched by content, like staged records, instead of looking deleted.
  for (const [name, ids] of Object.entries(device.desktopNew)) {
    for (const ts of Object.values(work.targets ?? {})) {
      for (const [key, e] of Object.entries(ts.items ?? {})) {
        if (key.startsWith(`${name}:`) && ids.has(Number(key.slice(name.length + 1)))) e.pending = true;
      }
    }
  }
  const summary = `${dryRun ? 'Dry run: ' : ''}Clie changes ${failures ? `sent with ${failures} problem(s) (see the jpilot-mac-sync log)` : 'sent to the Mac'}${pendingKeys.size ? `; ${pendingKeys.size} record(s) still waiting to reach the Clie` : ''}.`;
  work.jpilot.lastCommit = { at: new Date().toISOString(), failures, pending: pendingKeys.size, dryRun };
  return { failures, pending: pendingKeys.size, dryRun, summary };
}
