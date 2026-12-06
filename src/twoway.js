// Mac -> Clie half of two-way sync.
//
//   stageMac()       Before the HotSync: read each Mac calendar/address book/list
//                    and work out what changed since the last sync.
//   deviceSession()  During the HotSync: read the Clie, resolve conflicts, write
//                    the Mac's changes to the Clie, and re-read the result.
//
// The Clie only waits so long during a HotSync, so all network access happens
// in stageMac(); deviceSession() is local work plus Palm I/O.
//
// Change detection compares content hashes against the last sync on each side
// (state entry: palmHash, macHash). It does not rely on the Palm's dirty flags,
// so it stays correct even if the Clie also HotSyncs with Palm Desktop elsewhere.
import { contentHash, palmChanged } from './hash.js';
import { parseDb, formatName, categoryLabels } from './sources.js';
import { buildRawRecord } from './palmwrite.js';
import { passesFilter, newUid, readsMac } from './filter.js';
import { makeSink } from './sinks/index.js';
import { selectTargets, lastOf } from './engine.js';
import { usesLocalStore } from './config.js';
import { mergeItems, MERGE_PENDING } from './merge.js';

const describe = (item) =>
  item?.summary || [item?.firstName, item?.lastName].filter(Boolean).join(' ') || item?.company || item?.title || (item?.text ? item.text.split('\n')[0].slice(0, 60) : '') || '(item)';

// What only the Clie knows must survive a Mac edit being copied to it.
//  - This Mac's Contacts: the note can't be read (Apple restricts it), and there is no Palm category,
//    private flag, custom field or "shown in the list" phone on the Mac.
//  - This Mac's Calendar: EventKit doesn't report an event's private flag.
export const keepPalmOnly = (t, item, palmItem) => {
  if (!usesLocalStore(t)) return item;
  if (t.kind === 'contacts') {
    const mainPhone = item.phones.some((p) => p.type === palmItem.mainPhone) ? palmItem.mainPhone : null;
    return { ...item, note: palmItem.note ?? '', category: palmItem.category, private: !!palmItem.private, custom: palmItem.custom ?? [], mainPhone };
  }
  if (t.kind === 'calendar') return { ...item, private: !!palmItem.private, category: palmItem.category };
  return item;
};

/**
 * Read the Mac side of every two-way / mac-to-palm target.
 * Returns Map(targetId -> { cache: Map(ref -> object), ops: [...] }).
 */
export async function stageMac({ cfg, state, only, log, allowMassDelete = false, dryRun = false, include = () => true }) {
  const staged = new Map();
  for (const t of selectTargets(cfg, only).filter(readsMac).filter(include)) {
    const tag = `[${t.id}]`;
    try {
      const categories = state.meta?.[t.source]?.categories ?? [];
      const sink = makeSink(t, cfg, log, { categories });
      await sink.open({ create: !dryRun });
      const objs = await sink.fetchAll();
      const ts = (state.targets[t.id] ??= { items: {} });
      const linked = Object.entries(ts.items).filter(([, e]) => e.ref);

      if (objs === null) {
        if (linked.length) throw new Error(`"${t.listName}" not found on the Mac; not treating that as "everything deleted".`);
        staged.set(t.id, { cache: new Map(), ops: [] });
        continue;
      }

      const cache = new Map(objs.map((o) => [o.ref, o]));
      const knownRefs = new Set(linked.map(([, e]) => e.ref));
      const ops = [];

      for (const [key, e] of linked) {
        const o = cache.get(e.ref);
        if (!o) {
          ops.push({ type: 'delete', key, ref: e.ref });
          continue;
        }
        if (o.skip) continue;
        const hash = contentHash(o.item);
        if (!e.macHash) {
          e.macHash = hash; // first two-way run: today's Mac version is the baseline
          continue;
        }
        if (hash !== e.macHash) ops.push({ type: 'update', key, ref: o.ref, uid: o.uid, item: o.item, hash, readOnly: !!o.readOnly });
      }

      for (const o of objs) {
        if (knownRefs.has(o.ref)) continue;
        if (o.skip) {
          log.debug(`${tag} not copying "${o.ref}" to the Clie: ${o.skip}`);
          continue;
        }
        if (!passesFilter(o.item, t.filter)) continue;
        if (t.kind === 'reminders' && o.item.completed && !t.includeCompleted) continue;
        // An object we created earlier but forgot about (e.g. after "forget"): relink, don't duplicate.
        const m = /^clie-.+-(\d+)$/.exec(o.uid ?? '');
        const hint = o.uid?.includes(`-${t.id}-`) && m ? +m[1] : null;
        ops.push({ type: 'create', ref: o.ref, uid: o.uid, item: o.item, hash: contentHash(o.item), readOnly: !!o.readOnly, palmHint: hint });
      }

      const deletes = ops.filter((o) => o.type === 'delete').length;
      // Emptying a calendar or list is refused, unless it held only one or two items.
      const wipe = objs.length === 0 && deletes > 2;
      const mass = deletes > 5 && deletes > linked.length / 2;
      if ((wipe || mass) && !allowMassDelete) {
        log.error(`${tag} the Mac side is missing ${deletes} of ${linked.length} items; skipping Mac changes. If that is intended, run "jpilot-mac-sync jpilot-allow-deletes" and sync again.`);
        staged.set(t.id, { cache, ops: [] });
        continue;
      }

      const n = (k) => ops.filter((o) => o.type === k).length;
      log.info(`${tag} Mac: ${n('create')} new, ${n('update')} changed, ${deletes} deleted`);
      staged.set(t.id, { cache, ops });
    } catch (err) {
      log.error(`${tag} reading the Mac side failed: ${err.message}`);
      staged.set(t.id, { failed: true, cache: new Map(), ops: [] });
    }
  }
  return staged;
}

/**
 * Bring the feed markers (state.origins: Palm record key -> feed target id) in
 * line with the config, and queue removal of records that no longer belong on
 * the Clie. A feed's records are marked as its own; a target that stopped being
 * a feed (made two-way) adopts its records instead. Records of a feed that was
 * switched off, removed or forgotten are taken off the Clie, and so are those of
 * a switched-off calendar: they are copies of Mac events, so nothing is lost,
 * and switching the calendar back on copies them again. (A record that never
 * reached the Mac stays.) Returns how many records were queued for removal.
 */
function settleFeeds(name, raw, { cfg, state, remove }) {
  for (const t of cfg.targets.filter((x) => x.source === name)) {
    const items = state.targets[t.id]?.items ?? {};
    if (t.direction === 'mac-to-palm' || (!t.enabled && t.kind === 'calendar')) {
      for (const [key, e] of Object.entries(items)) if (e.ref) state.origins[key] = t.id;
    } else if (t.enabled) {
      for (const [key, id] of Object.entries(state.origins)) if (id === t.id) delete state.origins[key];
    }
  }
  const active = cfg.targets.filter((t) => t.enabled && t.source === name);

  const feeds = new Set(active.filter((t) => t.direction === 'mac-to-palm').map((t) => t.id));
  const onClie = new Set(raw.records.map((r) => r.entry.uniqueId));
  let removed = 0;
  for (const [key, id] of Object.entries(state.origins)) {
    if (!key.startsWith(`${name}:`)) continue;
    if (feeds.has(id) && state.targets[id]?.items?.[key]) continue;
    delete state.origins[key];
    if (state.targets[id]) delete state.targets[id].items[key];
    const uniqueId = Number(key.slice(name.length + 1));
    if (onClie.has(uniqueId)) {
      remove(uniqueId, null);
      removed++;
    }
  }
  return removed;
}

/**
 * Run inside the HotSync. `device` is J-Pilot's recording device (or a test fake).
 * Mutates `state`; returns { dbs, missing } with the final database images.
 */
export async function deviceSession(device, { cfg, state, staged, dbNames, userName, only, dryRun = false, log }) {
  const result = { dbs: {}, missing: [] };
  const encoding = cfg.palm.encoding;
  state.meta ??= {};
  state.origins ??= {};

  for (const name of dbNames) {
    let raw;
    try {
      raw = await device.readDb(name);
    } catch (err) {
      result.missing.push(name);
      log.warn(`  ${name}: could not read (${err.message}). Targets using it are skipped.`);
      continue;
    }
    log.info(`  ${name}: ${raw.records.length} records`);

    const targets = selectTargets(cfg, only).filter((t) => t.source === name && readsMac(t));
    const format = targets.length ? formatName(targets[0]) : null;
    const before = format ? parseDb(raw.serialize(), name, format, { encoding }) : null;
    if (before) state.meta[name] = { categories: categoryLabels(before.db) };

    const actions = [];
    const write = (item, uniqueId, onWritten, label) =>
      actions.push({ kind: 'write', item, uniqueId, onWritten, label });
    const remove = (uniqueId, label) => actions.push({ kind: 'delete', uniqueId, label });

    // Skipped with --only, which can't tell a feed that was switched off from one left out.
    if (!only) {
      const n = settleFeeds(name, raw, { cfg, state, remove });
      if (n) log.info(`    ${dryRun ? 'would remove' : 'removing'} ${n} record(s) of calendars no longer copied to the Clie`);
    }

    for (const t of targets) {
      const ts = (state.targets[t.id] ??= { items: {} });
      const st = staged?.get(t.id);
      const feed = t.direction === 'mac-to-palm';
      const policy = feed ? 'mac' : t.conflict ?? 'duplicate';
      const touched = new Set();
      const fresh = (id) => newUid(userName, t, id, Date.now().toString(36));

      const link = (op, extra = {}) => (newId) => {
        const key = `${name}:${newId}`;
        ts.items[key] = { macHash: op.hash, uid: op.uid, ref: op.ref, readOnly: op.readOnly || undefined, refresh: true, ...extra };
        if (feed) state.origins[key] = t.id;
      };
      const drop = (key) => {
        delete ts.items[key];
        if (state.origins[key] === t.id) delete state.origins[key];
      };

      for (const op of st?.ops ?? []) {
        const label = describe(op.item);
        if (op.type === 'create') {
          const hintKey = op.palmHint ? `${name}:${op.palmHint}` : null;
          if (hintKey && before.items.has(hintKey) && !ts.items[hintKey]) {
            ts.items[hintKey] = { macHash: op.hash, uid: op.uid, ref: op.ref }; // relink; Phase C reconciles content
            continue;
          }
          write(op.item, 0, link(op), `new from Mac: ${label}`);
          continue;
        }

        const e = ts.items[op.key];
        const palmItem = before.items.get(op.key);
        touched.add(op.key);

        if (op.type === 'update') {
          if (!palmItem) {
            // Deleted on the Clie but edited on the Mac: the edit wins.
            drop(op.key);
            write(op.item, 0, link(op), `restore (edited on Mac): ${label}`);
          } else if (policy === 'mac' || !palmChanged(e, palmItem, t)) {
            write(keepPalmOnly(t, op.item, palmItem), palmItem.uniqueId, () => Object.assign(e, { macHash: op.hash, uid: op.uid, readOnly: op.readOnly || undefined, refresh: true }), `update: ${label}`);
          } else if (policy === 'palm') {
            e.macHash = op.hash; // Clie wins; the Clie's version goes to the Mac afterwards
            log.info(`  conflict on "${label}": keeping the Clie's version`);
          } else {
            // Changed on both sides: merge field by field (src/merge.js). Only a real clash on
            // the same field keeps both versions, like Palm Desktop did.
            const merged = mergeItems(t.kind, e.last, palmItem, keepPalmOnly(t, op.item, palmItem));
            if (merged.item) {
              log.info(`  changed on both sides, merged by field: "${label}"`);
              // pushMac: the merged record must also reach the Mac, so its Palm hash is left stale below.
              write(merged.item, palmItem.uniqueId, () => Object.assign(e, { macHash: op.hash, uid: op.uid, readOnly: op.readOnly || undefined, refresh: true, pushMac: true }), `merge: ${label}`);
            } else {
              // Duplicate, like Palm Desktop: both versions end up on both sides.
              log.info(`  conflict on "${label}" (${merged.clash.join(', ')}): keeping both versions`);
              write(op.item, 0, link(op), `conflict copy: ${label}`);
              Object.assign(e, { ref: null, uid: fresh(palmItem.uniqueId), macHash: null });
            }
          }
        } else if (op.type === 'delete') {
          if (!palmItem) drop(op.key);
          else if (policy !== 'mac' && palmChanged(e, palmItem, t)) {
            // Deleted on the Mac but edited on the Clie: the edit wins.
            Object.assign(e, { ref: null, uid: fresh(palmItem.uniqueId), macHash: null });
          } else {
            remove(palmItem.uniqueId, `delete: ${describe(palmItem)}`);
            drop(op.key);
          }
        }
      }

      // Feeds, and events whose repeat rule the Clie can't represent, are owned
      // by the Mac: undo edits or deletions made on the Clie.
      {
        for (const [key, e] of Object.entries(ts.items)) {
          if (touched.has(key) || !(feed || e.readOnly)) continue;
          const o = st?.cache.get(e.ref);
          if (!o || o.skip) continue;
          const palmItem = before.items.get(key);
          const op = { hash: contentHash(o.item), uid: o.uid, ref: o.ref, readOnly: !!o.readOnly };
          if (!palmItem) {
            drop(key);
            write(o.item, 0, link(op), `restore Mac version: ${describe(o.item)}`);
          } else if (palmChanged(e, palmItem, t)) {
            write(keepPalmOnly(t, o.item, palmItem), palmItem.uniqueId, () => Object.assign(e, { refresh: true }), `restore Mac version: ${describe(o.item)}`);
          }
        }
      }
    }

    if (!actions.length) {
      result.dbs[name] = raw.serialize();
      continue;
    }
    for (const a of actions) if (a.label) log.info(`    ${dryRun ? 'would ' : ''}${a.label}`);
    if (dryRun) {
      result.dbs[name] = raw.serialize();
      continue;
    }

    const w = await device.openWritable(name);
    try {
      for (const a of actions) {
        if (a.kind === 'delete') {
          await w.remove(a.uniqueId);
          continue;
        }
        const rec = buildRawRecord(format, a.item, { appInfo: before.db.appInfo, encoding, uniqueId: a.uniqueId });
        const newId = await w.write(rec);
        a.onWritten?.(newId || a.uniqueId);
      }
      if (cfg.palm.purgeDeleted) await w.cleanUp();
    } finally {
      await w.close();
    }

    // Re-read so the stored Palm baseline matches exactly what the Clie now holds.
    const after = await device.readDb(name);
    // No format when only feed records were removed (no target reads this database).
    const parsed = format ? parseDb(after.serialize(), name, format, { encoding }) : null;
    for (const t of parsed ? targets : []) {
      for (const [key, e] of Object.entries(state.targets[t.id].items)) {
        if (!e.refresh) continue;
        delete e.refresh;
        delete e.hash;
        const item = parsed.items.get(key);
        if (item) {
          e.palmHash = contentHash(item);
          e.last = lastOf(item); // the base for a later field merge (src/merge.js)
          if (e.pushMac) {
            e.palmHash = MERGE_PENDING; // looks changed, so the merged version goes to the Mac next
            delete e.pushMac;
          }
        }
      }
    }
    result.dbs[name] = after.serialize();
  }
  return result;
}
