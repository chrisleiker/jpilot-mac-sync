// Content hashes used to detect changes on each side independently.
import crypto from 'node:crypto';

const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

/** Hash of an item's content, ignoring Palm IDs and bookkeeping fields. */
export function contentHash(item) {
  const { id, uniqueId, readOnly, ...content } = item;
  return sha1(JSON.stringify(content));
}

/** The v1 (one-way only) hash, used once to migrate older state files. */
export function legacyHash(item, uid, target) {
  return sha1(JSON.stringify({ SCHEMA: 1, uid, item, addressLabel: target.addressLabel ?? null }));
}

/** Has the Palm side changed since we last synced this entry? */
export function palmChanged(entry, item, target) {
  if (!item) return true;
  if (entry.palmHash) return entry.palmHash !== contentHash(item);
  if (entry.hash) return entry.hash !== legacyHash(item, entry.uid, target);
  return true;
}
