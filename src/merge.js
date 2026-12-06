// Field-by-field merge of a record changed on both the Palm and the Mac since the last sync.
//
// `base` is the Palm's version at the last sync (state entry `last`), `palm` and `mac` are
// today's versions in the shared item shape. For each field (or group of fields that only
// make sense together):
//   - changed on one side only  -> that side's value
//   - changed on both, the same -> that value
//   - changed on both, differently -> a clash
// No modification times are involved: Palm records carry none, and the Contacts framework
// exposes none, so "the latest change wins" cannot be decided.
//
// mergeItems() returns { item } when every field resolves, or { clash: [field names] }.
// Without a base it can't tell who changed what, so it returns { clash: ['(no base)'] }.

/** A hash no content has: marks one side as changed so a merged record is sent to it. */
export const MERGE_PENDING = 'merge-pending';

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// A repeat rule and its skipped dates change meaning together; so do a date and its times.
const GROUPS = {
  calendar: [['summary'], ['date', 'start', 'end'], ['recurrence', 'exdates'], ['alarm'], ['note'], ['category'], ['private']],
  reminders: [['title'], ['note'], ['due'], ['completed'], ['priority'], ['category'], ['private']],
  contacts: [['firstName'], ['lastName'], ['company'], ['title'], ['address'], ['note'], ['mainPhone'], ['category'], ['private']],
};

/** The Palm Address Book holds five phone and e-mail entries in all. */
export const PALM_PHONE_SLOTS = 5;

const pick = (item, fields) => Object.fromEntries(fields.map((f) => [f, item?.[f] ?? null]));

/** Three-way merge of one value. Returns { value } or null on a clash. */
function merge3(b, p, m) {
  if (same(p, m)) return { value: p };
  if (same(p, b)) return { value: m };
  if (same(m, b)) return { value: p };
  return null;
}

/**
 * Three-way merge of a keyed list (phones by number, e-mails by address, custom fields by
 * label). `value` gives what may change for a key. Additions and removals on either side are
 * kept; a key removed on one side and changed on the other is a clash.
 */
function mergeKeyed(base, palm, mac, keyOf, value) {
  const index = (list) => new Map((list ?? []).map((x) => [keyOf(x), x]));
  const B = index(base);
  const P = index(palm);
  const M = index(mac);
  const out = [];
  const order = [...P.keys(), ...[...M.keys()].filter((k) => !P.has(k))];
  for (const k of new Set([...order, ...B.keys()])) {
    const [b, p, m] = [B.get(k), P.get(k), M.get(k)];
    if (b && (!p || !m)) {
      // Removed on one side: fine unless the other side changed it.
      const kept = p ?? m;
      if (kept && !same(value(kept), value(b))) return null;
      continue;
    }
    if (!b && p && m && !same(value(p), value(m))) return null; // added on both sides, differently
    if (!b) {
      out.push(p ?? m);
      continue;
    }
    const r = merge3(value(b), value(p), value(m));
    if (!r) return null;
    out.push(same(r.value, value(p)) ? p : m);
  }
  return out;
}

const norm = (s) => String(s ?? '').trim().toLowerCase();

export function mergeItems(kind, base, palm, mac) {
  const groups = GROUPS[kind];
  if (!groups) return { clash: [`(${kind} is not merged by field)`] };
  if (!base) return { clash: ['(no base)'] };
  const item = { ...palm };
  const clash = [];

  for (const fields of groups) {
    const r = merge3(pick(base, fields), pick(palm, fields), pick(mac, fields));
    if (r) Object.assign(item, r.value);
    else clash.push(fields.join('+'));
  }

  if (kind === 'contacts') {
    const phones = mergeKeyed(base.phones, palm.phones, mac.phones, (x) => norm(x.value).replace(/[^0-9a-z+]/g, ''), (x) => x.type);
    const emails = mergeKeyed(base.emails, palm.emails, mac.emails, norm, () => null);
    const custom = mergeKeyed(base.custom, palm.custom, mac.custom, (x) => x.label, (x) => x.value);
    if (phones) item.phones = phones;
    else clash.push('phones');
    if (emails) item.emails = emails;
    else clash.push('emails');
    if (custom) item.custom = custom;
    else clash.push('custom');
    if (phones && emails && phones.length + emails.length > PALM_PHONE_SLOTS) clash.push('phones+emails (more than the Palm holds)');
  }

  return clash.length ? { clash } : { item };
}
