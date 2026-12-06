// Clie -> Mac half of the sync. Diffs the Clie's records against what was
// pushed last time and applies the difference to each target. Targets are
// independent: one failing doesn't stop the others.
import { parseItems } from './sources.js';
import { contentHash, palmChanged } from './hash.js';
import { passesFilter, newUid, writesMac } from './filter.js';
import { makeSink } from './sinks/index.js';
import { mergeItems, MERGE_PENDING } from './merge.js';

export function selectTargets(cfg, only) {
  return cfg.targets.filter((t) => t.enabled && (!only || only.includes(t.id)));
}

/**
 * Palm databases to read: those of the selected targets, plus (on a full sync)
 * any still holding records of a calendar feed that may need taking off the Clie.
 */
export function neededDbs(cfg, only, state) {
  const names = selectTargets(cfg, only).map((t) => t.source);
  if (!only) for (const key of Object.keys(state?.origins ?? {})) names.push(key.slice(0, key.lastIndexOf(':')));
  return [...new Set(names)];
}

export const label = (item) =>
  item?.summary ||
  [item?.firstName, item?.lastName].filter(Boolean).join(' ') ||
  item?.company ||
  item?.title ||
  (item?.text ? item.text.split('\n')[0].slice(0, 60) : '') ||
  item?.id;

/** Snapshot of the Palm's version, kept for contacts (see mergeContact). */
export const lastOf = (item) => {
  const { id, uniqueId, ...rest } = item;
  return rest;
};

export function planTarget(target, fetched, state, cfg, { staged, pendingKeys } = {}) {
  const buf = fetched.dbs[target.source];
  if (!buf) return { skip: `${target.source} was not read from the device` };

  const origins = state.origins ?? {};
  const cache = staged?.get(target.id)?.cache;
  const items = parseItems(buf, target, { encoding: cfg.palm.encoding }).filter(
    (i) => passesFilter(i, target.filter) && !origins[i.id] // feed items stay out of other calendars
  );
  const known = state.targets[target.id]?.items ?? {};
  const ops = [];
  const seen = new Set();

  for (const item of items) {
    const prev = known[item.id];
    if (target.kind === 'reminders' && item.completed && !target.includeCompleted && !prev) continue;
    seen.add(item.id);
    if (pendingKeys?.has(item.id)) continue;
    const existing = prev?.ref ? cache?.get(prev.ref)?.data : undefined;
    if (!prev) {
      ops.push({ op: 'put', kind: 'create', id: item.id, item, uid: newUid(fetched.userName, target, item.uniqueId) });
    } else if (!prev.ref) {
      ops.push({ op: 'put', kind: 'create', id: item.id, item, uid: prev.uid ?? newUid(fetched.userName, target, item.uniqueId) });
    } else if (palmChanged(prev, item, target)) {
      if (prev.readOnly) {
        ops.push({ op: 'skip', kind: 'readonly', id: item.id, item });
        continue;
      }
      ops.push({ op: 'put', kind: 'update', id: item.id, item, uid: prev.uid, ref: prev.ref, existing, prevItem: prev.last });
    } else {
      if (!prev.palmHash) {
        prev.palmHash = contentHash(item); // migrate v1 state
        delete prev.hash;
      }
      if (target.kind === 'contacts' && !prev.last) prev.last = lastOf(item);
    }
  }
  for (const [id, prev] of Object.entries(known)) {
    if (seen.has(id) || pendingKeys?.has(id) || origins[id]) continue;
    if (!prev.ref) ops.push({ op: 'forget', kind: 'forget', id });
    else if (target.deleteMissing) ops.push({ op: 'delete', kind: 'delete', id, ref: prev.ref, uid: prev.uid });
  }
  return { count: items.length, known: Object.keys(known).length, ops };
}

/**
 * A Clie record whose Mac object also changed since the last sync. J-Pilot runs the HotSync,
 * so jpilot-mac-sync only sees the Clie's changes afterwards, and
 * `macView` (the J-Pilot commit) asks for them to be settled here, by the target's
 * `conflict` rule: "palm" sends the Clie's version, "mac" keeps the Mac's (it reaches the
 * Clie at the next stage), and "duplicate" merges by field and keeps both versions only on
 * a real clash. `macView(t, macItem, palmItem)` is keepPalmOnly from src/twoway.js.
 */
function settleMacConflicts(t, work, { staged, ts, userName, macView, log }) {
  const macOps = new Map((staged?.get(t.id)?.ops ?? []).filter((o) => o.key).map((o) => [o.key, o]));
  const policy = t.conflict ?? 'duplicate';
  for (const o of work) {
    const mo = macOps.get(o.id);
    if (!mo) continue;
    const name = label(o.item) ?? o.id;
    if (o.op === 'delete') {
      if (mo.type === 'update') {
        // Deleted on the Clie but edited on the Mac: the edit wins. Forgetting the link makes
        // the next stage copy the Mac's version back to the Clie as a new record.
        log.info(`[${t.id}] "${name}" deleted on the Clie but edited on the Mac: keeping the Mac's version`);
        o.skip = 'forget';
      }
      continue;
    }
    if (o.kind !== 'update') continue;
    if (mo.type === 'delete') {
      // Deleted on the Mac but edited on the Clie: the edit wins, as a new Mac object.
      log.info(`[${t.id}] "${name}" deleted on the Mac but edited on the Clie: restoring it on the Mac`);
      Object.assign(o, { kind: 'create', ref: undefined, existing: undefined, uid: newUid(userName, t, o.item.uniqueId, Date.now().toString(36)) });
      continue;
    }
    if (policy === 'palm') continue;
    if (policy === 'mac') {
      o.skip = 'mac';
      continue;
    }
    const merged = mergeItems(t.kind, ts.items[o.id]?.last, o.item, macView(t, mo.item, o.item));
    if (merged.item) {
      log.info(`[${t.id}] "${name}" changed on both sides, merged by field`);
      Object.assign(o, { palmItem: o.item, item: merged.item, merged: true });
    } else {
      log.info(`[${t.id}] conflict on "${name}" (${merged.clash.join(', ')}): keeping both versions`);
      Object.assign(o, { kind: 'create', ref: undefined, existing: undefined, uid: newUid(userName, t, o.item.uniqueId, Date.now().toString(36)) });
    }
  }
}

export async function runTargets({ cfg, state, fetched, staged, pendingKeys, only, dryRun = false, allowMassDelete = false, macView = null, log }) {
  let failures = 0;

  for (const t of selectTargets(cfg, only).filter(writesMac)) {
    const tag = `[${t.id}]`;
    try {
      // Without a fresh read of the Mac side we can't merge safely, so wait.
      if (t.direction === 'two-way' && (!staged?.has(t.id) || staged.get(t.id).failed)) {
        log.warn(`${tag} skipped sending Clie changes: the Mac side couldn't be read this time.`);
        continue;
      }
      const plan = planTarget(t, fetched, state, cfg, { staged, pendingKeys });
      if (plan.skip) {
        log.warn(`${tag} skipped: ${plan.skip}`);
        continue;
      }
      const ts = (state.targets[t.id] ??= { items: {} });
      for (const o of plan.ops.filter((o) => o.op === 'forget')) delete ts.items[o.id];
      for (const o of plan.ops.filter((o) => o.op === 'skip')) {
        log.warn(`${tag} "${label(o.item)}" repeats in a way the Clie can't represent, so its Clie edit was ignored; the Mac version is restored on the next HotSync. Edit it on the Mac.`);
      }
      let work = plan.ops.filter((o) => o.op === 'put' || o.op === 'delete');
      if (macView) {
        settleMacConflicts(t, work, { staged, ts, userName: fetched.userName, macView, log });
        if (!dryRun) for (const o of work) if (o.skip === 'forget') delete ts.items[o.id];
        work = work.filter((o) => !o.skip);
      }
      const n = (k) => work.filter((o) => o.kind === k).length;
      const deletes = n('delete');
      log.info(`${tag} Clie: ${plan.count} items; to Mac: ${n('create')} new, ${n('update')} changed, ${deletes} to delete`);
      if (!work.length) continue;

      // Safety net: a half-read or wrong database shouldn't wipe a calendar.
      // Emptying a calendar or list is refused, unless it held only one or two items.
      const wipe = plan.count === 0 && deletes > 2;
      const mass = deletes > 5 && deletes > plan.known / 2;
      if ((wipe || mass) && !allowMassDelete) {
        log.error(`${tag} refusing to delete ${deletes} of ${plan.known} items. If that is intended, run "jpilot-mac-sync jpilot-allow-deletes" and sync again.`);
        failures++;
        continue;
      }

      if (dryRun) {
        for (const o of work.slice(0, 25)) log.info(`${tag}   would ${o.kind}: ${label(o.item) ?? o.id}`);
        if (work.length > 25) log.info(`${tag}   ...and ${work.length - 25} more`);
        continue;
      }

      const sink = makeSink(t, cfg, log, { categories: state.meta?.[t.source]?.categories ?? [] });
      await sink.open();
      const results = await sink.apply(work);
      await sink.close();

      const byId = new Map(work.map((o) => [o.id, o]));
      for (const r of results) {
        const op = byId.get(r.id);
        if (!r.ok) {
          failures++;
          log.warn(`${tag} ${op.kind} "${label(op.item) ?? op.id}" failed: ${r.error}`);
        } else if (op.op === 'delete') {
          delete ts.items[r.id];
        } else {
          const prev = ts.items[r.id] ?? {};
          delete prev.hash;
          // A merged record went to the Mac; the Clie still holds its own version until the
          // next stage brings it the merge (the Mac hash is marked stale for that).
          const palmItem = op.palmItem ?? op.item;
          ts.items[r.id] = {
            ...prev,
            palmHash: contentHash(palmItem),
            macHash: op.merged ? MERGE_PENDING : r.macItem ? contentHash(r.macItem) : prev.macHash,
            uid: op.uid,
            ref: r.ref,
            last: lastOf(palmItem), // the base for a later field merge (src/merge.js)
          };
        }
      }
      log.info(`${tag} done (${results.filter((r) => r.ok).length}/${results.length} succeeded)`);
    } catch (err) {
      failures++;
      log.error(`${tag} ${err.message}`);
    }
  }
  return failures;
}
