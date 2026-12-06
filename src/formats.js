// iCalendar (RFC 5545) and vCard 3.0 writers, plus "merge" writers that update
// an existing Mac object in place.
//
// Merging matters for two-way sync: the Palm only knows some fields (no event
// location, no contact photo, 5 phone/email slots). When a Palm edit flows back
// to the Mac we replace only the fields the Palm owns and keep everything else.
//
// Times are written as "floating" local times (no time zone). Palm OS has no
// time zones either, so a 9:00 event stays 9:00, and repeating events don't
// shift by an hour across daylight saving changes.
import { unfold, parseLine, parseComponents, selectContactFields, splitStructured, overrideDates, unescapeText, toReminderPriority, PHONE_FROM_TYPES } from './macparse.js';

const CRLF = '\r\n';
const PRODID = '-//jpilot-mac-sync//EN';
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

const pad = (n, w = 2) => String(n).padStart(w, '0');
const ymd = (d) => `${d.y}${pad(d.m)}${pad(d.d)}`;
const local = (d, t) => `${ymd(d)}T${pad(t.h)}${pad(t.m)}00`;
const mins = (t) => t.h * 60 + t.m;
export const esc = (s) =>
  String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');

function addDays(d, n) {
  const dt = new Date(Date.UTC(d.y, d.m - 1, d.d + n));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

function utcStamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
}

/** Fold lines longer than 75 octets, never splitting a UTF-8 character. */
function fold(line) {
  if (Buffer.byteLength(line) <= 75) return line;
  const parts = [];
  let cur = '';
  let len = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (len + n > 75) {
      parts.push(cur);
      cur = ' ' + ch;
      len = 1 + n;
    } else {
      cur += ch;
      len += n;
    }
  }
  parts.push(cur);
  return parts.join(CRLF);
}

const finish = (lines) => lines.filter(Boolean).map(fold).join(CRLF) + CRLF;

// ---------- Events ----------

function rrule(ev, allDay) {
  const r = ev.recurrence;
  const p = [];
  switch (r.freq) {
    case 'daily':
      p.push('FREQ=DAILY');
      break;
    case 'weekly': {
      p.push('FREQ=WEEKLY');
      const days = (r.weekdays ?? []).map((on, i) => (on ? DAYS[i] : null)).filter(Boolean);
      if (days.length) p.push(`BYDAY=${days.join(',')}`);
      p.push(`WKST=${r.wkst === 1 ? 'MO' : 'SU'}`);
      break;
    }
    case 'monthlyByDay': {
      // Palm week 0-3 = 1st-4th, 4 = last.
      const n = r.monthWeek >= 4 ? -1 : r.monthWeek + 1;
      p.push('FREQ=MONTHLY', `BYDAY=${n}${DAYS[r.monthDay]}`);
      break;
    }
    case 'monthlyByDate':
      p.push('FREQ=MONTHLY', `BYMONTHDAY=${ev.date.d}`);
      break;
    case 'yearly':
      p.push('FREQ=YEARLY');
      break;
  }
  if (r.interval > 1) p.push(`INTERVAL=${r.interval}`);
  if (r.until) p.push(`UNTIL=${allDay ? ymd(r.until) : `${ymd(r.until)}T235959`}`);
  return p.join(';');
}

/** The VEVENT properties the Palm owns (everything except UID/DTSTAMP). */
function eventProps(ev, { skipExdates = new Set() } = {}) {
  const allDay = !ev.start;
  const L = [];
  if (allDay) {
    L.push(`DTSTART;VALUE=DATE:${ymd(ev.date)}`, `DTEND;VALUE=DATE:${ymd(addDays(ev.date, 1))}`);
  } else {
    const end = ev.end && mins(ev.end) > mins(ev.start) ? ev.end : ev.start;
    L.push(`DTSTART:${local(ev.date, ev.start)}`, `DTEND:${local(ev.date, end)}`);
  }
  L.push(`SUMMARY:${esc(ev.summary || '(no title)')}`);
  if (ev.note) L.push(`DESCRIPTION:${esc(ev.note)}`);
  if (ev.private) L.push('CLASS:PRIVATE');
  if (ev.recurrence) L.push(`RRULE:${rrule(ev, allDay)}`);
  for (const x of ev.exdates ?? []) {
    if (skipExdates.has(ymd(x))) continue;
    L.push(allDay ? `EXDATE;VALUE=DATE:${ymd(x)}` : `EXDATE:${local(x, ev.start)}`);
  }
  if (ev.alarm) {
    const { value, unit } = ev.alarm;
    const trigger = value === 0 ? 'PT0S' : unit === 'D' ? `-P${value}D` : `-PT${value}${unit}`;
    L.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(ev.summary || 'Reminder')}`);
    L.push(`TRIGGER:${trigger}`, 'END:VALARM');
  }
  return L;
}

export function eventToICS(ev, uid) {
  return finish([
    'BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:${PRODID}`, 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${utcStamp()}`,
    ...eventProps(ev),
    'END:VEVENT', 'END:VCALENDAR',
  ]);
}

const EVENT_OWNED = new Set([
  'DTSTART', 'DTEND', 'DURATION', 'SUMMARY', 'DESCRIPTION', 'RRULE', 'RDATE',
  'EXDATE', 'CLASS', 'DTSTAMP', 'LAST-MODIFIED', 'SEQUENCE',
]);

/**
 * Update an existing calendar object with the Palm's version of the event.
 * Keeps location, URL, attendees, time zone blocks, edited single occurrences
 * and any properties the Palm doesn't know about.
 */
export function mergeEvent(existing, ev, uid) {
  if (!existing) return eventToICS(ev, uid);
  const lines = unfold(existing);
  const skipExdates = overrideDates(existing); // don't hide occurrences the Mac moved
  const out = [];
  let depth = 0; // nesting inside the master VEVENT
  let inMaster = false;
  let inAlarm = false;
  let seq = 0;
  let found = false;

  // Pre-scan to find which VEVENT is the master (no RECURRENCE-ID).
  const masters = [];
  let cur = null;
  for (const l of lines) {
    const p = parseLine(l);
    if (p.name === 'BEGIN' && p.value.toUpperCase() === 'VEVENT') cur = { rid: false };
    else if (cur && p.name === 'RECURRENCE-ID') cur.rid = true;
    else if (p.name === 'END' && p.value.toUpperCase() === 'VEVENT' && cur) {
      masters.push(!cur.rid);
      cur = null;
    }
  }

  let veventIndex = -1;
  for (const l of lines) {
    const p = parseLine(l);
    const v = p.value.toUpperCase();
    if (!inMaster && p.name === 'BEGIN' && v === 'VEVENT') {
      veventIndex++;
      if (masters[veventIndex] && !found) {
        inMaster = true;
        found = true;
        depth = 0;
        out.push(l);
        continue;
      }
    }
    if (inMaster) {
      if (p.name === 'BEGIN') {
        depth++;
        if (v === 'VALARM') inAlarm = true;
        if (inAlarm) continue;
      } else if (p.name === 'END' && depth > 0) {
        depth--;
        if (inAlarm) {
          if (v === 'VALARM') inAlarm = false;
          continue;
        }
      } else if (p.name === 'END' && v === 'VEVENT') {
        out.push(`DTSTAMP:${utcStamp()}`, `SEQUENCE:${seq + 1}`, ...eventProps(ev, { skipExdates }), l);
        inMaster = false;
        continue;
      } else if (inAlarm) {
        continue;
      } else if (p.name === 'SEQUENCE') {
        seq = +p.value || 0;
        continue;
      } else if (EVENT_OWNED.has(p.name)) {
        continue;
      }
    }
    out.push(l);
  }
  return found ? finish(out) : eventToICS(ev, uid);
}

// ---------- Contacts ----------

const TEL_TYPE = {
  work: 'WORK,VOICE',
  home: 'HOME,VOICE',
  fax: 'WORK,FAX',
  other: 'VOICE',
  main: 'MAIN',
  pager: 'PAGER',
  mobile: 'CELL',
};

const telLine = (p, pref) => `TEL;TYPE=${(TEL_TYPE[p.type] ?? 'VOICE') + (pref ? ',pref' : '')}:${esc(p.value)}`;
const emailLine = (e, pref) => `EMAIL;TYPE=INTERNET${pref ? ',pref' : ''}:${esc(e)}`;
const hasAddress = (a) => !!(a.street || a.city || a.state || a.zip || a.country);
const adrLine = (a, label) =>
  `ADR;TYPE=${label}:${['', '', a.street, a.city, a.state, a.zip, a.country].map(esc).join(';')}`;

/** Name, company, title (top of the card). */
function headLines(c, orgRest = []) {
  const L = [`N:${esc(c.lastName)};${esc(c.firstName)};;;`];
  L.push(`FN:${esc([c.firstName, c.lastName].filter(Boolean).join(' ') || c.company || '(no name)')}`);
  if (!c.firstName && !c.lastName && c.company) L.push('X-ABShowAs:COMPANY');
  if (c.company || orgRest.length) L.push(`ORG:${[c.company, ...orgRest].map(esc).join(';')}`);
  if (c.title) L.push(`TITLE:${esc(c.title)}`);
  return L;
}

/** Note, category, privacy, revision (bottom of the card). */
function tailLines(c) {
  const L = [];
  const notes = [c.note, ...c.custom.map((x) => `${x.label}: ${x.value}`)].filter(Boolean);
  if (notes.length) L.push(`NOTE:${esc(notes.join('\n'))}`);
  if (c.category && c.category !== 'Unfiled') L.push(`CATEGORIES:${esc(c.category)}`);
  if (c.private) L.push('CLASS:PRIVATE');
  L.push(`REV:${utcStamp()}`);
  return L;
}

export function contactToVCard(c, uid, { addressLabel = 'HOME' } = {}) {
  const pref = c.phones.findIndex((p) => p.type === c.mainPhone);
  return finish([
    'BEGIN:VCARD', 'VERSION:3.0', `PRODID:${PRODID}`, `UID:${uid}`,
    ...headLines(c),
    ...c.phones.map((p, i) => telLine(p, i === pref)),
    ...c.emails.map((e, i) => emailLine(e, i === 0)),
    ...(hasAddress(c.address) ? [adrLine(c.address, addressLabel)] : []),
    ...tailLines(c),
    'END:VCARD',
  ]);
}

const norm = (v) => String(v).replace(/[^0-9A-Za-z@.+]/g, '').toLowerCase();
const adrKey = (a) => [a.street, a.city, a.state, a.zip, a.country].map((x) => (x ?? '').trim()).join('|');
const adrFromParts = (a) => ({ street: [a[1], a[2]].filter(Boolean).join('\n'), city: a[3] ?? '', state: a[4] ?? '', zip: a[5] ?? '', country: a[6] ?? '' });

const CONTACT_OWNED = new Set(['N', 'FN', 'ORG', 'TITLE', 'NOTE', 'CATEGORIES', 'CLASS', 'REV', 'X-ABSHOWAS', 'VERSION', 'PRODID']);

/**
 * Update an existing vCard with the Palm's version of the contact, editing it
 * in place. `prev` is the Palm's version from the last sync; it tells apart
 * numbers removed on the Palm from numbers that never fit in its 5 slots.
 * Keeps the photo, birthday, URLs, labels, extra addresses and overflow numbers.
 */
export function mergeContact(existing, c, uid, { addressLabel = 'HOME', prev = null } = {}) {
  if (!existing) return contactToVCard(c, uid, { addressLabel });
  const card = parseComponents(existing).children.find((x) => x.name === 'VCARD');
  if (!card) return contactToVCard(c, uid, { addressLabel });

  const sel = selectContactFields(card.props);
  const prevVals = new Set(
    prev
      ? [...prev.phones.map((p) => norm(p.value)), ...prev.emails.map(norm)]
      : [...sel.phones, ...sel.emails].map((x) => norm(x.value))
  );
  const palmPhones = new Map(c.phones.map((p) => [norm(p.value), p]));
  const palmEmails = new Set(c.emails.map(norm));
  const prevAdr = prev ? adrKey(prev.address) : sel.adr ? adrKey(adrFromParts(sel.adr.parts)) : null;
  const adrChanged = adrKey(c.address) !== prevAdr;

  const emitted = new Set();
  let adrReplaced = false;
  const decide = (p) => {
    if (CONTACT_OWNED.has(p.name)) return 'drop';
    if (p.name === 'TEL' || p.name === 'EMAIL') {
      const v = norm(unescapeText(p.value));
      const onPalm = p.name === 'TEL' ? palmPhones.get(v) : palmEmails.has(v) || null;
      if (onPalm && !emitted.has(v)) {
        if (p.name === 'TEL' && PHONE_FROM_TYPES(p.types) !== onPalm.type && onPalm.type !== 'other') return 'drop'; // type changed on Palm
        emitted.add(v);
        return 'keep';
      }
      return onPalm || prevVals.has(v) ? 'drop' : 'keep'; // duplicate / removed on Palm / overflow
    }
    if (p.name === 'ADR' && adrChanged && !adrReplaced && adrKey(adrFromParts(splitStructured(p.value))) === prevAdr) {
      adrReplaced = true;
      return 'drop';
    }
    return 'keep';
  };
  const decisions = card.props.map(decide);
  const dropGroups = new Set(card.props.filter((p, i) => decisions[i] === 'drop' && p.group && !CONTACT_OWNED.has(p.name)).map((p) => p.group));
  const kept = card.props.filter((p, i) => decisions[i] === 'keep' && !(p.group && dropGroups.has(p.group))).map((p) => p.raw);

  const org = card.props.find((p) => p.name === 'ORG');
  const orgRest = org ? splitStructured(org.value).slice(1).filter(Boolean) : [];
  const hasPref = card.props.some((p, i) => p.name === 'TEL' && p.types.has('PREF') && decisions[i] === 'keep');
  const added = [
    ...c.phones.filter((p) => !emitted.has(norm(p.value))).map((p) => telLine(p, !hasPref && p.type === c.mainPhone)),
    ...c.emails.filter((e) => !emitted.has(norm(e))).map((e) => emailLine(e, false)),
    ...(adrChanged && hasAddress(c.address) ? [adrLine(c.address, addressLabel)] : []),
  ];
  return finish(['BEGIN:VCARD', 'VERSION:3.0', ...headLines(c, orgRest), ...kept, ...added, ...tailLines(c), 'END:VCARD']);
}

// ---------- To-dos (VTODO) ----------

function todoProps(t, { completedAt } = {}) {
  const L = [`SUMMARY:${esc(t.title)}`];
  if (t.note) L.push(`DESCRIPTION:${esc(t.note)}`);
  if (t.due) L.push(`DUE;VALUE=DATE:${ymd(t.due)}`);
  const priority = toReminderPriority(t.priority);
  if (priority) L.push(`PRIORITY:${priority}`);
  if (t.completed) L.push('STATUS:COMPLETED', `COMPLETED:${completedAt ?? utcStamp()}`, 'PERCENT-COMPLETE:100');
  else L.push('STATUS:NEEDS-ACTION');
  return L;
}

export function todoToICS(t, uid) {
  return finish([
    'BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:${PRODID}`,
    'BEGIN:VTODO', `UID:${uid}`, `DTSTAMP:${utcStamp()}`,
    ...todoProps(t),
    'END:VTODO', 'END:VCALENDAR',
  ]);
}

const TODO_OWNED = new Set(['SUMMARY', 'DESCRIPTION', 'DUE', 'PRIORITY', 'STATUS', 'COMPLETED', 'PERCENT-COMPLETE', 'DTSTAMP', 'LAST-MODIFIED', 'SEQUENCE']);

/** Update an existing to-do with the Palm's version, keeping alarms, URL and anything else the Palm doesn't hold. */
export function mergeTodo(existing, t, uid) {
  if (!existing) return todoToICS(t, uid);
  const out = [];
  let depth = 0; // nesting inside the VTODO (alarms)
  let inTodo = false;
  let done = false;
  let seq = 0;
  let completedAt;
  for (const l of unfold(existing)) {
    const p = parseLine(l);
    const v = p.value.toUpperCase();
    if (!inTodo) {
      if (p.name === 'BEGIN' && v === 'VTODO' && !done) inTodo = true;
      out.push(l);
      continue;
    }
    if (p.name === 'BEGIN') depth++;
    else if (p.name === 'END' && depth > 0) depth--;
    else if (depth === 0 && p.name === 'END' && v === 'VTODO') {
      out.push(`DTSTAMP:${utcStamp()}`, `SEQUENCE:${seq + 1}`, ...todoProps(t, { completedAt }), l);
      inTodo = false;
      done = true;
      continue;
    } else if (depth === 0 && TODO_OWNED.has(p.name)) {
      if (p.name === 'SEQUENCE') seq = +p.value || 0;
      if (p.name === 'COMPLETED') completedAt = p.value; // keep the original completion time
      continue;
    }
    out.push(l);
  }
  return done ? finish(out) : todoToICS(t, uid);
}
