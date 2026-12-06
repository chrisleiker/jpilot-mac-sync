// Turns what the native helper reports (EventKit events, Contacts contacts) into the same item
// shapes macparse.js produces from iCalendar and vCard, so the rest of the sync can't tell them apart.
// Reminders already arrive in the shape reminderToTodo() takes.
import { LIMIT_YEAR, clip, dayNum, fromDayNum, mapRRule, occursOn, alarmBefore, selectContactFields } from './macparse.js';
import { esc } from './formats.js';

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']; // EventKit weekdays are 1 (Sunday) .. 7 (Saturday)
const FREQ = { daily: 'DAILY', weekly: 'WEEKLY', monthly: 'MONTHLY', yearly: 'YEARLY' };
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.y}${pad(d.m)}${pad(d.d)}`;

/** An EventKit recurrence rule as an RRULE string, so macparse's mapRRule decides what the Palm can hold. */
export function rruleFromEventKit(r) {
  const parts = [`FREQ=${FREQ[r.freq]}`];
  if (r.interval > 1) parts.push(`INTERVAL=${r.interval}`);
  let byday = (r.daysOfWeek ?? []).map((d) => `${d.week || ''}${DAYS[d.day - 1]}`);
  const pos = r.setPositions ?? [];
  // "the first Monday" is sometimes a weekday plus a set position instead of an ordinal weekday.
  if (r.freq === 'monthly' && pos.length === 1 && byday.length === 1 && !/\d/.test(byday[0])) byday = [`${pos[0]}${byday[0]}`];
  else if (pos.length) parts.push(`BYSETPOS=${pos.join(',')}`);
  if (byday.length) parts.push(`BYDAY=${byday.join(',')}`);
  if (r.daysOfMonth?.length) parts.push(`BYMONTHDAY=${r.daysOfMonth.join(',')}`);
  if (r.monthsOfYear?.length) parts.push(`BYMONTH=${r.monthsOfYear.join(',')}`);
  if (r.daysOfYear?.length) parts.push(`BYYEARDAY=${r.daysOfYear.join(',')}`);
  if (r.weeksOfYear?.length) parts.push(`BYWEEKNO=${r.weeksOfYear.join(',')}`);
  if (r.firstDay === 2) parts.push('WKST=MO'); // mapRRule only distinguishes Monday from Sunday
  if (r.until) parts.push(`UNTIL=${ymd(r.until)}`);
  else if (r.count) parts.push(`COUNT=${r.count}`);
  return parts.join(';');
}

/**
 * A helper event -> { uid, item, readOnly } or { uid, skip }, like icsToEvent().
 * EventKit has no list of deleted occurrences, so they are found by laying the rule over the
 * days and noting which ones EventKit did not return (edited occurrences count as not returned,
 * which hides the original slot on the Palm, as icsToEvent does for RECURRENCE-ID).
 */
export function eventKitToEvent(raw, { fromYear = 1970, toYear = LIMIT_YEAR } = {}) {
  const uid = raw.uid ?? raw.ref ?? null;
  const s = raw.start;
  if (!s || s.y > LIMIT_YEAR || s.y < 1904) return { uid, skip: 'date outside Palm range' };
  const date = { y: s.y, m: s.m, d: s.d };

  const start = raw.allDay ? null : { h: s.h, m: s.mi };
  let end = null;
  let multiDayUntil = null;
  if (raw.allDay) {
    const last = { y: raw.lastDay.y, m: raw.lastDay.m, d: raw.lastDay.d };
    if (dayNum(last) > dayNum(date)) multiDayUntil = last;
  } else {
    const e = raw.end;
    end = dayNum(e) > dayNum(s) ? { h: 23, m: 59 } : { h: e.h, m: e.mi };
    if (end.h * 60 + end.m < start.h * 60 + start.m) end = start;
  }

  let readOnly = false;
  const notes = [];
  let recurrence = null;
  const exdates = [];
  if (raw.rule) {
    const rrule = rruleFromEventKit(raw.rule);
    recurrence = raw.ruleCount > 1 ? null : mapRRule(rrule, date);
    if (!recurrence) {
      readOnly = true;
      notes.push(`[Repeats on the Mac: ${rrule}. Edit this event on the Mac.]`);
    } else if (raw.occurrences) {
      const seen = new Set(raw.occurrences.map((n) => dayNum({ y: Math.floor(n / 10000), m: Math.floor(n / 100) % 100, d: n % 100 })));
      const first = Math.max(dayNum(date), dayNum({ y: fromYear, m: 1, d: 1 }));
      const last = Math.min(recurrence.until ? dayNum(recurrence.until) : Infinity, dayNum({ y: Math.min(toYear, LIMIT_YEAR), m: 12, d: 31 }));
      const expected = new Set();
      for (let n = first; n <= last; n++) {
        const d = fromDayNum(n);
        if (!occursOn(recurrence, date, d)) continue;
        expected.add(n);
        if (!seen.has(n)) exdates.push(d);
      }
      // A day EventKit returned that our reading of the rule does not produce: don't guess, keep it read-only.
      if ([...seen].some((n) => n >= first && n <= last && !expected.has(n))) {
        readOnly = true;
        notes.push('[Some repeats of this event could not be copied exactly. Edit it on the Mac.]');
      }
    }
  } else if (multiDayUntil) {
    // Palm can't span days; Palm Desktop used a daily repeat for this too.
    recurrence = { freq: 'daily', interval: 1, until: multiDayUntil, weekdays: null, wkst: null, monthWeek: null, monthDay: null };
  }

  // The Palm holds one alarm. EventKit returns an event's alarms in no fixed order, so taking
  // "the first" made an event with two alerts look edited on every read. Take the one nearest
  // the start instead, which is the same on every read.
  const leads = (raw.alarms ?? []).filter((m) => m <= 0);
  const before = leads.length ? Math.max(...leads) : undefined;
  const alarm = before === undefined ? null : alarmBefore(-before);

  return {
    uid,
    readOnly,
    item: {
      id: null,
      uniqueId: 0,
      private: false, // EventKit does not expose an event's privacy class
      category: 'Unfiled',
      summary: clip(raw.title ?? '', 255),
      note: clip([raw.notes ?? '', ...notes].filter(Boolean).join('\n'), 4096),
      date,
      start,
      end,
      alarm,
      recurrence,
      exdates: exdates.filter((d) => d.y <= LIMIT_YEAR),
    },
  };
}

/** What the Palm calls each phone slot, from a Contacts label such as "_$!<Mobile>!$_" or "HomeFAX". */
const phoneTypes = (label) => {
  const l = String(label ?? '').toUpperCase();
  return new Set(['FAX', 'MOBILE', 'IPHONE', 'PAGER', 'MAIN', 'WORK', 'HOME'].filter((k) => l.includes(k)));
};

/** The Contacts fields of a helper contact as vCard-like properties, each remembering where it came from. */
function contactProps(raw) {
  const props = [];
  (raw.phones ?? []).forEach((p, i) => p.value && props.push({ name: 'TEL', value: esc(p.value), types: phoneTypes(p.label), from: i }));
  (raw.emails ?? []).forEach((e, i) => e.value && props.push({ name: 'EMAIL', value: esc(e.value), types: new Set(), from: i }));
  const a = (raw.addresses ?? [])[0];
  if (a) props.push({ name: 'ADR', value: ['', '', a.street, a.city, a.state, a.zip, a.country].map(esc).join(';'), types: new Set() });
  return props;
}

const c255 = (s) => clip((s ?? '').trim(), 255);

/**
 * A helper contact -> { uid, item }. Which phones, e-mails and address fit on the Palm is decided by
 * selectContactFields(), the same code the vCard path uses. The Notes field is not available
 * (it needs an entitlement Apple must approve), so `note` stays empty here; the sync keeps the
 * Palm's own note when it copies a Mac change to the Clie (see keepPalmOnly in twoway.js) and
 * never sends a note to the Mac.
 */
export function nativeContactToContact(raw) {
  const sel = selectContactFields(contactProps(raw));
  const parts = sel.adr?.parts ?? [];
  return {
    uid: raw.uid ?? raw.ref ?? null,
    item: {
      id: null,
      uniqueId: 0,
      private: false,
      category: 'Unfiled',
      firstName: c255(raw.givenName),
      lastName: c255(raw.familyName),
      company: c255(raw.org),
      title: c255(raw.jobTitle),
      phones: sel.phones.map((x) => ({ type: x.type, value: c255(x.value) })),
      emails: sel.emails.map((x) => c255(x.value)),
      mainPhone: null, // Contacts has no "preferred" phone
      address: { street: c255(parts[2]), city: c255(parts[3]), state: c255(parts[4]), zip: c255(parts[5]), country: c255(parts[6]) },
      custom: [],
      note: '',
    },
  };
}

// ---------- Palm -> Mac: what to change on an event or contact ----------
//
// The helper edits the Mac's own object in place, so it is only told what to change. A field goes
// into the change list only when the Palm's value differs from what the Mac holds now; everything
// else on the object (and everything the Palm has no field for) is left exactly as it is.

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const mins = (t) => t.h * 60 + t.m;
const dayInt = (d) => d.y * 10000 + d.m * 100 + d.d;
const ALARM_MINUTES = { M: 1, H: 60, D: 1440 };

/** A repeat as comparable text. The week's first day is left out: EventKit decides that itself. */
const ruleKey = (r) =>
  !r ? '' : [r.freq, r.interval || 1, r.until ? dayInt(r.until) : '', r.freq === 'weekly' ? (r.weekdays ?? []).map((on) => (on ? 1 : 0)).join('') : '', r.freq === 'monthlyByDay' ? `${r.monthWeek}/${r.monthDay}` : ''].join('|');

/** A Palm repeat as the helper's rule. */
function ruleToHelper(item) {
  const r = item.recurrence;
  const rule = { freq: { daily: 'daily', weekly: 'weekly', monthlyByDay: 'monthly', monthlyByDate: 'monthly', yearly: 'yearly' }[r.freq], interval: r.interval || 1, until: r.until ?? null };
  if (r.freq === 'weekly') rule.daysOfWeek = (r.weekdays ?? []).map((on, i) => (on ? { day: i + 1, week: 0 } : null)).filter(Boolean);
  if (r.freq === 'monthlyByDay') rule.daysOfWeek = [{ day: r.monthDay + 1, week: r.monthWeek >= 4 ? -1 : r.monthWeek + 1 }]; // Palm week 0-3 = 1st-4th, 4 = last
  if (r.freq === 'monthlyByDate') rule.daysOfMonth = [item.date.d];
  return rule;
}

/**
 * What to tell the helper so the Mac's event matches the Palm's `item`. `current` is the Mac's
 * event as the Palm would see it (eventKitToEvent(...).item), or null for a new event.
 * An occurrence the Clie deleted is removed on the Mac; one the Clie brought back can't be
 * restored through EventKit, so it stays deleted on the Mac.
 */
export function eventToHelper(item, current = null) {
  const p = current ? {} : { full: true };
  if (!current || current.summary !== item.summary) p.title = item.summary || '(no title)';
  if (!current || current.note !== item.note) p.notes = item.note ?? '';

  const whenChanged = !current || !same([current.date, current.start, current.end], [item.date, item.start, item.end]);
  if (whenChanged) {
    const d = item.date;
    if (!item.start) {
      p.when = { allDay: true, start: { ...d, h: 0, mi: 0 }, end: { ...d, h: 23, mi: 59 } };
    } else {
      const end = item.end && mins(item.end) > mins(item.start) ? item.end : item.start;
      p.when = { allDay: false, start: { ...d, h: item.start.h, mi: item.start.m }, end: { ...d, h: end.h, mi: end.m } };
    }
  }
  if (!current || !same(current.alarm, item.alarm)) p.alarm = item.alarm ? item.alarm.value * (ALARM_MINUTES[item.alarm.unit] ?? 1) : null;

  const ruleChanged = ruleKey(current?.recurrence) !== ruleKey(item.recurrence);
  if (ruleChanged) p.rule = item.recurrence ? ruleToHelper(item) : null;
  if (item.recurrence) {
    const gone = new Set((current?.exdates ?? []).map(dayInt));
    const want = (item.exdates ?? []).map(dayInt);
    const remove = !current || ruleChanged || whenChanged ? want : want.filter((n) => !gone.has(n));
    if (remove.length) p.removeDates = remove;
  }
  return p;
}

const PHONE_LABEL = { work: '_$!<Work>!$_', home: '_$!<Home>!$_', mobile: '_$!<Mobile>!$_', fax: '_$!<WorkFAX>!$_', pager: '_$!<Pager>!$_', main: '_$!<Main>!$_', other: '_$!<Other>!$_' };
const digits = (v) => String(v).replace(/[^0-9A-Za-z@.+]/g, '').toLowerCase();
const hasAddress = (a) => !!(a && (a.street || a.city || a.state || a.zip || a.country));

/**
 * What to tell the helper so the Mac's contact matches the Palm's `item`. `raw` is the contact as
 * the helper read it (null for a new one) and `prev` the Palm's version at the last sync, when known.
 * A field is sent only if it changed on the Palm (when `prev` is known) and differs from the Mac's.
 * Phones and e-mails beyond the Palm's five slots stay where they are, and so does each one's label.
 */
export function contactToHelper(item, raw = null, { prev = null, addressLabel = 'HOME' } = {}) {
  if (!raw) {
    const p = { full: true, givenName: item.firstName, familyName: item.lastName, org: item.company, jobTitle: item.title };
    p.phones = item.phones.map((x) => ({ label: PHONE_LABEL[x.type] ?? PHONE_LABEL.other, value: x.value }));
    p.emails = item.emails.map((value) => ({ label: PHONE_LABEL.home, value }));
    if (hasAddress(item.address)) p.address = { ...item.address, label: addressLabel === 'WORK' ? PHONE_LABEL.work : PHONE_LABEL.home };
    return p;
  }
  const props = contactProps(raw);
  const sel = selectContactFields(props);
  const mac = nativeContactToContact(raw).item;
  const edited = (k) => (!prev || !same(prev[k], item[k])) && !same(mac[k], item[k]);
  const p = {};
  if (edited('firstName')) p.givenName = item.firstName;
  if (edited('lastName')) p.familyName = item.lastName;
  if (edited('company')) p.org = item.company;
  if (edited('title')) p.jobTitle = item.title;

  // Rebuild a list: the Palm's entries (re-using the Mac's own entry where the value is the same), then the Mac's entries the Palm never held.
  const rebuild = (list, chosen, wanted, labelFor) => {
    const pool = chosen.map((x) => ({ entry: list[props[x.idx].from], type: x.type, shown: c255(x.value), used: false }));
    const out = wanted.map((w) => {
      const m = pool.find((c) => !c.used && digits(c.shown) === digits(w.value));
      if (!m) return { label: labelFor(w), value: w.value };
      m.used = true;
      return { label: w.type && w.type !== m.type ? labelFor(w) : m.entry.label, value: m.shown === w.value ? m.entry.value : w.value };
    });
    const held = new Set(chosen.map((x) => props[x.idx].from));
    return [...out, ...list.filter((e, i) => !held.has(i) && e.value)];
  };
  if (edited('phones')) p.phones = rebuild(raw.phones ?? [], sel.phones, item.phones, (w) => PHONE_LABEL[w.type] ?? PHONE_LABEL.other);
  if (edited('emails')) p.emails = rebuild(raw.emails ?? [], sel.emails, item.emails.map((value) => ({ value })), () => PHONE_LABEL.home);
  if (edited('address')) p.address = hasAddress(item.address) ? { ...item.address, label: addressLabel === 'WORK' ? PHONE_LABEL.work : PHONE_LABEL.home } : null;
  return p;
}
