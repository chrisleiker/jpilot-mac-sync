// Calendar and Contacts on this Mac, through the native helper (Apple's EventKit and Contacts
// frameworks). macOS syncs the data with iCloud (or whatever account it belongs to) by itself,
// so no password is needed.
//
// What matters about this interface:
//  - `ref` is the Mac's own identifier and `data` is the object as the helper read it.
//  - A put tells the helper only what changed, and the helper edits the Mac's object in place,
//    so fields the Palm can't hold are kept by the Mac itself.
//  - After writing, the Mac is read again, so the remembered Mac version is exactly what the
//    next read will return (a write never looks like a later Mac edit).
//  - Without full access the helper refuses to answer, so "not allowed" never looks like "empty".
import { runHelper } from '../helper.js';
import { eventKitToEvent, nativeContactToContact, eventToHelper, contactToHelper } from '../applemap.js';

/** Calendars on this Mac that hold events: [{ name, source, subscribed (read-only), id }]. */
export async function listLocalCalendars() {
  const res = await runHelper({ mode: 'lists' });
  needAccess(res.status, 'events', 'fullAccess', 'Calendar');
  return (res.calendars ?? []).map((c) => ({ name: c.title, source: c.source, subscribed: !c.writable || c.immutable, id: c.id }));
}

/** Address books (accounts) in Contacts on this Mac: [{ name, id }]. */
export async function listLocalAddressBooks() {
  const res = await runHelper({ mode: 'lists' });
  needAccess(res.status, 'contacts', 'authorized', 'Contacts');
  return (res.contactContainers ?? []).map((c) => ({ name: c.name, id: c.id })).filter((c) => c.name);
}

function needAccess(status, key, wanted, what) {
  if (status?.[key] === wanted) return;
  throw new Error(`${what} access has not been granted on this Mac (status: ${status?.[key] ?? 'unknown'}). Run "jpilot-mac-sync permissions", or allow it under System Settings > Privacy & Security.`);
}

/** Turn helper results into sink results, adding the Mac's version of everything that was saved. */
function withMacItems(results, ops, fresh) {
  const byId = new Map(ops.map((o) => [o.id, o]));
  return results.map((r) => {
    if (!r.ok || byId.get(r.id)?.op !== 'put') return r;
    const now = fresh?.get(r.ref);
    return now && !now.skip ? { ...r, macItem: now.item } : r;
  });
}

export class AppleCalendarSink {
  constructor(target, _account, log) {
    Object.assign(this, { target, log });
  }

  /** How the helper finds the calendar: by name, plus the account's name when two accounts use the same one. */
  get where() {
    return { name: this.target.calendarName, ...(this.target.calendarSource ? { source: this.target.calendarSource } : {}) };
  }

  async open({ create = true } = {}) {
    const name = this.target.calendarName;
    const all = (await listLocalCalendars()).filter((c) => c.name === name && (!this.target.calendarSource || c.source === this.target.calendarSource));
    if (all.length > 1) {
      throw new Error(`More than one calendar on this Mac is called "${name}" (in: ${all.map((c) => c.source).join(', ')}). Set "calendarSource" on the target to one of those.`);
    }
    this.missing = !all.length;
    if (this.missing) {
      if (!this.target.createIfMissing) throw new Error(`Calendar "${name}" not found on this Mac. Create it in Calendar, or set "createIfMissing": true.`);
      if (!create) throw new Error(`Calendar "${name}" doesn't exist yet (it will be created on a real run).`);
    } else if (all[0].subscribed && this.target.direction !== 'mac-to-palm') {
      throw new Error(`"${name}" is read-only on this Mac (a subscribed, holiday or birthday calendar), so it can only be copied to the Clie ("direction": "mac-to-palm").`);
    }
  }

  async read() {
    const res = await runHelper({ mode: 'read', kind: 'calendar', ...this.where });
    return res.exists ? res.events.map((e) => ({ ref: e.ref, data: e, ...eventKitToEvent(e, res.window) })) : null;
  }

  /** Every event in the calendar as { ref, data, uid, item | skip, readOnly }. */
  async fetchAll() {
    if (this.missing) return []; // about to be created
    const objs = await this.read();
    if (!objs) throw new Error(`Calendar "${this.target.calendarName}" disappeared from this Mac while it was being read.`);
    return objs;
  }

  async apply(ops) {
    if (!ops.length) return [];
    const job = {
      mode: 'apply',
      kind: 'calendar',
      ...this.where,
      create: !!this.target.createIfMissing,
      ops: ops.map((op) => ({
        op: op.op,
        id: op.id,
        ref: op.ref ?? null,
        item: op.item && eventToHelper(op.item, op.existing ? eventKitToEvent(op.existing).item ?? null : null),
      })),
    };
    const { results } = await runHelper(job);
    this.missing = false;
    const fresh = new Map(((await this.read().catch(() => null)) ?? []).map((o) => [o.ref, o]));
    return withMacItems(results, ops, fresh);
  }

  async close() {}
}

export class AppleContactsSink {
  constructor(target, _account, log) {
    Object.assign(this, { target, log });
  }

  /** "addressBookName" picks one account's contacts; without it, every contact on this Mac. */
  get where() {
    return this.target.addressBookName ? { container: this.target.addressBookName } : {};
  }

  async open() {
    const books = await listLocalAddressBooks(); // also checks access
    const wanted = this.target.addressBookName;
    if (wanted && !books.some((b) => b.name === wanted || b.id === wanted)) {
      throw new Error(`Address book "${wanted}" not found on this Mac (found: ${books.map((b) => b.name).join(', ') || 'none'}).`);
    }
  }

  async read() {
    const res = await runHelper({ mode: 'read', kind: 'contacts', ...this.where });
    if (!res.exists) throw new Error(`Address book "${this.target.addressBookName}" disappeared from this Mac while it was being read.`);
    return res.contacts.map((c) => ({ ref: c.ref, data: c, ...nativeContactToContact(c) }));
  }

  fetchAll() {
    return this.read();
  }

  async apply(ops) {
    if (!ops.length) return [];
    const opts = { addressLabel: this.target.addressLabel };
    const job = {
      mode: 'apply',
      kind: 'contacts',
      ...this.where,
      ops: ops.map((op) => ({
        op: op.op,
        id: op.id,
        ref: op.ref ?? null,
        item: op.item && contactToHelper(op.item, op.existing ?? null, { ...opts, prev: op.prevItem ?? null }),
      })),
    };
    const { results } = await runHelper(job);
    const fresh = new Map(((await this.read().catch(() => null)) ?? []).map((o) => [o.ref, o]));
    return withMacItems(results, ops, fresh);
  }

  async close() {}
}
