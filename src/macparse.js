// Parses Mac-side data (iCalendar, vCard, Reminders) into the same item shapes
// that sources.js produces from Palm records, so both sides can be compared.
import { zonedToDate, toLocal, isKnownZone } from './tz.js';

// ---------- Content-line parsing (shared by iCalendar and vCard) ----------

export function unfold(text) {
  return String(text)
    .replace(/\r?\n[ \t]/g, '')
    .split(/\r?\n/)
    .filter((l) => l.length);
}

/** Split a content line into group, name, params and raw value. */
export function parseLine(line) {
  let i = 0;
  let inQuote = false;
  for (; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ':' && !inQuote) break;
  }
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  const parts = [];
  let cur = '';
  inQuote = false;
  for (const ch of head) {
    if (ch === '"') inQuote = !inQuote;
    if (ch === ';' && !inQuote) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  const [fullName, ...rawParams] = parts;
  const dot = fullName.indexOf('.');
  const group = dot >= 0 ? fullName.slice(0, dot) : null;
  const name = (dot >= 0 ? fullName.slice(dot + 1) : fullName).toUpperCase();
  const params = {};
  const types = new Set();
  for (const p of rawParams) {
    const eq = p.indexOf('=');
    if (eq < 0) {
      types.add(p.toUpperCase()); // vCard 2.1 bare type, e.g. TEL;CELL
      continue;
    }
    const k = p.slice(0, eq).toUpperCase();
    const v = p.slice(eq + 1).replace(/^"|"$/g, '');
    params[k] = params[k] ? `${params[k]},${v}` : v;
    if (k === 'TYPE') v.split(',').forEach((t) => types.add(t.toUpperCase()));
    if (k === 'PREF') types.add('PREF');
  }
  return { group, name, params, types, value, raw: line };
}

export const unescapeText = (s) =>
  String(s ?? '').replace(/\\([\\;,nN])/g, (_, c) => (c === 'n' || c === 'N' ? '\n' : c));

/** Split a structured value (N, ADR, ORG) on unescaped semicolons. */
export function splitStructured(s) {
  const out = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) {
      cur += s[i] + s[i + 1];
      i++;
    } else if (s[i] === ';') {
      out.push(unescapeText(cur));
      cur = '';
    } else cur += s[i];
  }
  out.push(unescapeText(cur));
  return out;
}

/** Turn unfolded lines into a component tree. */
export function parseComponents(text) {
  const root = { name: 'ROOT', props: [], children: [] };
  const stack = [root];
  for (const raw of unfold(text)) {
    const p = parseLine(raw);
    if (p.name === 'BEGIN') {
      const c = { name: p.value.toUpperCase(), props: [], children: [] };
      stack[stack.length - 1].children.push(c);
      stack.push(c);
    } else if (p.name === 'END') {
      if (stack.length > 1) stack.pop();
    } else {
      stack[stack.length - 1].props.push(p);
    }
  }
  return root;
}

const prop = (c, name) => c.props.find((p) => p.name === name);

// ---------- Dates ----------

export const LIMIT_YEAR = 2031; // Palm dates are 1904..2031

/** Parse a DATE or DATE-TIME property into local Palm-style date/time. */
export function parseDateProp(p) {
  const v = p.value.trim();
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(v);
  if (!m) return null;
  const [, Y, Mo, D, h, mi, s, z] = m;
  const date = { y: +Y, m: +Mo, d: +D };
  if (h === undefined || p.params.VALUE === 'DATE') return { date, time: null, allDay: true };
  let instant;
  if (z) instant = new Date(Date.UTC(+Y, +Mo - 1, +D, +h, +mi, +(s ?? 0)));
  else if (p.params.TZID && isKnownZone(p.params.TZID)) {
    instant = zonedToDate(+Y, +Mo, +D, +h, +mi, +(s ?? 0), p.params.TZID);
  } else {
    return { date, time: { h: +h, m: +mi }, allDay: false }; // floating
  }
  const loc = toLocal(instant);
  return { ...loc, allDay: false };
}

export const dayNum = (d) => Date.UTC(d.y, d.m - 1, d.d) / 86400000;
export const fromDayNum = (n) => {
  const dt = new Date(n * 86400000);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
};
const weekday = (d) => new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay();
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function parseDuration(s) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(s.trim());
  if (!m) return null;
  const [, sign, w, d, h, mi, sec] = m;
  const mins = (+(w ?? 0) * 7 + +(d ?? 0)) * 1440 + +(h ?? 0) * 60 + +(mi ?? 0) + Math.floor(+(sec ?? 0) / 60);
  return sign === '-' ? -mins : mins;
}

// ---------- Recurrence ----------

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

export function occursOn(rec, start, date) {
  const diff = dayNum(date) - dayNum(start);
  if (diff < 0) return false;
  const months = (date.y - start.y) * 12 + (date.m - start.m);
  switch (rec.freq) {
    case 'daily':
      return diff % rec.interval === 0;
    case 'weekly': {
      if (!rec.weekdays[weekday(date)]) return false;
      const align = (d) => dayNum(d) - ((weekday(d) - rec.wkst + 7) % 7);
      return ((align(date) - align(start)) / 7) % rec.interval === 0;
    }
    case 'monthlyByDate':
      return date.d === start.d && months % rec.interval === 0;
    case 'monthlyByDay': {
      if (months % rec.interval !== 0 || weekday(date) !== rec.monthDay) return false;
      return rec.monthWeek >= 4 ? date.d + 7 > daysInMonth(date.y, date.m) : Math.floor((date.d - 1) / 7) === rec.monthWeek;
    }
    case 'yearly':
      return date.m === start.m && date.d === start.d && (date.y - start.y) % rec.interval === 0;
  }
  return false;
}

/** Map an RRULE onto Palm's recurrence model, or return null if it can't be represented. */
export function mapRRule(value, start) {
  const r = Object.fromEntries(
    value.split(';').map((kv) => {
      const [k, v = ''] = kv.split('=');
      return [k.toUpperCase(), v.toUpperCase()];
    })
  );
  const known = new Set(['FREQ', 'INTERVAL', 'UNTIL', 'COUNT', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'WKST']);
  if (Object.keys(r).some((k) => !known.has(k))) return null;
  const interval = r.INTERVAL ? +r.INTERVAL : 1;
  if (!(interval >= 1 && interval <= 99)) return null;
  const wd = weekday(start);
  const rec = { freq: null, interval, until: null, weekdays: null, wkst: null, monthWeek: null, monthDay: null };

  switch (r.FREQ) {
    case 'DAILY':
      if (r.BYDAY || r.BYMONTHDAY || r.BYMONTH) return null;
      rec.freq = 'daily';
      break;
    case 'WEEKLY': {
      if (r.BYMONTHDAY || r.BYMONTH) return null;
      const days = r.BYDAY ? r.BYDAY.split(',') : [DAYS[wd]];
      if (days.some((d) => !DAYS.includes(d))) return null; // ordinals not allowed here
      rec.freq = 'weekly';
      rec.weekdays = DAYS.map((d) => days.includes(d));
      rec.wkst = r.WKST === 'MO' ? 1 : 0;
      break;
    }
    case 'MONTHLY':
      if (r.BYMONTH) return null;
      if (r.BYDAY) {
        const m = /^([+-]?\d)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(r.BYDAY);
        if (!m || r.BYMONTHDAY) return null;
        const n = m[1] ? +m[1] : Math.floor((start.d - 1) / 7) + 1;
        if (!(n === -1 || (n >= 1 && n <= 4))) return null;
        rec.freq = 'monthlyByDay';
        rec.monthWeek = n === -1 ? 4 : n - 1;
        rec.monthDay = DAYS.indexOf(m[2]);
      } else {
        if (r.BYMONTHDAY && +r.BYMONTHDAY !== start.d) return null;
        rec.freq = 'monthlyByDate';
      }
      break;
    case 'YEARLY':
      if (r.BYDAY) return null;
      if (r.BYMONTH && +r.BYMONTH !== start.m) return null;
      if (r.BYMONTHDAY && +r.BYMONTHDAY !== start.d) return null;
      rec.freq = 'yearly';
      break;
    default:
      return null;
  }

  if (r.UNTIL) {
    const u = parseDateProp({ value: r.UNTIL, params: {} });
    if (!u) return null;
    rec.until = u.date.y > LIMIT_YEAR ? null : u.date;
  } else if (r.COUNT) {
    // Palm has no "N times"; find the date of the Nth occurrence instead.
    let left = +r.COUNT;
    let n = dayNum(start);
    for (let i = 0; i < 365 * 30 && left > 0; i++, n++) {
      const d = fromDayNum(n);
      if (occursOn(rec, start, d) && --left === 0) rec.until = d;
    }
    if (left > 0) return null;
  }
  return rec;
}

// ---------- Events ----------

/** An alarm N minutes before the start, as the Palm stores it (value + unit, at most 99). */
export function alarmBefore(before) {
  if (before % 1440 === 0 && before > 0) return { value: Math.min(99, before / 1440), unit: 'D' };
  if (before % 60 === 0 && before > 0) return { value: Math.min(99, before / 60), unit: 'H' };
  if (before <= 99) return { value: before, unit: 'M' };
  return { value: Math.min(99, Math.round(before / 60)), unit: 'H' };
}

export const clip = (s, n) => (s.length > n ? s.slice(0, n) : s);

/**
 * VCALENDAR text -> { uid, item, readOnly } or { uid, skip: reason }.
 * readOnly means the Palm got a simplified copy that must not be written back.
 */
export function icsToEvent(text) {
  const root = parseComponents(text);
  const cal = root.children.find((c) => c.name === 'VCALENDAR') ?? root;
  const events = cal.children.filter((c) => c.name === 'VEVENT');
  const master = events.find((e) => !prop(e, 'RECURRENCE-ID'));
  if (!master) return { uid: null, skip: 'no master event' };
  const uid = prop(master, 'UID')?.value ?? null;

  const ds = prop(master, 'DTSTART') && parseDateProp(prop(master, 'DTSTART'));
  if (!ds) return { uid, skip: 'no start date' };
  if (ds.date.y > LIMIT_YEAR || ds.date.y < 1904) return { uid, skip: 'date outside Palm range' };

  let readOnly = false;
  const notes = [];
  let start = ds.allDay ? null : ds.time;
  let end = null;
  let multiDayUntil = null;

  const de = prop(master, 'DTEND') && parseDateProp(prop(master, 'DTEND'));
  const dur = prop(master, 'DURATION') && parseDuration(prop(master, 'DURATION').value);
  if (ds.allDay) {
    const last = de ? dayNum(de.date) - 1 : dur ? dayNum(ds.date) + Math.ceil(dur / 1440) - 1 : dayNum(ds.date);
    if (last > dayNum(ds.date)) multiDayUntil = fromDayNum(last);
  } else if (de && !de.allDay) {
    end = dayNum(de.date) > dayNum(ds.date) ? { h: 23, m: 59 } : de.time;
  } else if (dur != null) {
    const endMins = start.h * 60 + start.m + dur;
    end = endMins >= 1440 ? { h: 23, m: 59 } : { h: Math.floor(endMins / 60), m: endMins % 60 };
  } else {
    end = start;
  }
  if (end && end.h * 60 + end.m < start.h * 60 + start.m) end = start;

  let recurrence = null;
  const rr = prop(master, 'RRULE');
  if (rr) {
    recurrence = mapRRule(rr.value, ds.date);
    if (!recurrence) {
      readOnly = true;
      notes.push(`[Repeats on the Mac: ${rr.value}. Edit this event on the Mac.]`);
    }
  } else if (multiDayUntil) {
    // Palm can't span days; Palm Desktop used a daily repeat for this too.
    recurrence = { freq: 'daily', interval: 1, until: multiDayUntil, weekdays: null, wkst: null, monthWeek: null, monthDay: null };
  }
  if (master.props.some((p) => p.name === 'RDATE')) readOnly = true;

  const exdates = [];
  for (const p of master.props.filter((p) => p.name === 'EXDATE')) {
    for (const v of p.value.split(',')) {
      const x = parseDateProp({ value: v, params: p.params });
      if (x) exdates.push(x.date);
    }
  }
  // Moved/edited single occurrences: hide the original slot on the Palm.
  for (const o of events.filter((e) => prop(e, 'RECURRENCE-ID'))) {
    const x = parseDateProp(prop(o, 'RECURRENCE-ID'));
    if (x) exdates.push(x.date);
  }
  const seen = new Set();
  const uniqEx = exdates
    .filter((d) => d.y <= LIMIT_YEAR && !seen.has(dayNum(d)) && seen.add(dayNum(d)))
    .sort((a, b) => dayNum(a) - dayNum(b));

  let alarm = null;
  const valarm = master.children.find((c) => c.name === 'VALARM');
  const trig = valarm && prop(valarm, 'TRIGGER');
  if (trig && trig.params.VALUE !== 'DATE-TIME' && trig.params.RELATED !== 'END') {
    const mins = parseDuration(trig.value);
    if (mins != null && mins <= 0) alarm = alarmBefore(-mins);
  }

  const cls = prop(master, 'CLASS')?.value?.toUpperCase();
  const desc = unescapeText(prop(master, 'DESCRIPTION')?.value ?? '');
  return {
    uid,
    readOnly,
    item: {
      id: null,
      uniqueId: 0,
      private: cls === 'PRIVATE' || cls === 'CONFIDENTIAL',
      category: 'Unfiled',
      summary: clip(unescapeText(prop(master, 'SUMMARY')?.value ?? ''), 255),
      note: clip([desc, ...notes].filter(Boolean).join('\n'), 4096),
      date: ds.date,
      start,
      end,
      alarm,
      recurrence,
      exdates: uniqEx,
    },
  };
}

/** Override dates (RECURRENCE-ID) in an existing calendar object, as yyyymmdd. */
export function overrideDates(text) {
  const root = parseComponents(text);
  const cal = root.children.find((c) => c.name === 'VCALENDAR') ?? root;
  return new Set(
    cal.children
      .filter((c) => c.name === 'VEVENT' && prop(c, 'RECURRENCE-ID'))
      .map((c) => prop(c, 'RECURRENCE-ID').value.slice(0, 8))
  );
}

// ---------- Contacts ----------

export const PHONE_FROM_TYPES = (t) =>
  t.has('FAX') ? 'fax'
  : t.has('CELL') || t.has('IPHONE') || t.has('MOBILE') ? 'mobile'
  : t.has('PAGER') ? 'pager'
  : t.has('MAIN') ? 'main'
  : t.has('WORK') ? 'work'
  : t.has('HOME') ? 'home'
  : 'other';

const SLOTS = 5; // Palm has 5 phone/email slots per contact

/**
 * Decide which TEL/EMAIL/ADR lines fit on the Palm. Returned indexes are into
 * the vCard's property list; the merge step uses them to keep everything else.
 */
export function selectContactFields(props) {
  const phones = [];
  const emails = [];
  const adrs = [];
  props.forEach((p, idx) => {
    if (p.name === 'TEL' && p.value.trim()) {
      phones.push({ idx, type: PHONE_FROM_TYPES(p.types), value: unescapeText(p.value).trim(), pref: p.types.has('PREF') });
    } else if (p.name === 'EMAIL' && p.value.trim()) {
      emails.push({ idx, value: unescapeText(p.value).trim(), pref: p.types.has('PREF') });
    } else if (p.name === 'ADR') {
      adrs.push({ idx, pref: p.types.has('PREF'), parts: splitStructured(p.value) });
    }
  });
  const prefFirst = (a) => [...a.filter((x) => x.pref), ...a.filter((x) => !x.pref)];
  const ph = prefFirst(phones);
  const em = prefFirst(emails);
  let e = Math.min(em.length, 2);
  const p = Math.min(ph.length, SLOTS - e);
  e = Math.min(em.length, SLOTS - p);
  const adr = adrs.find((a) => a.pref) ?? adrs[0] ?? null;
  return { phones: ph.slice(0, p), emails: em.slice(0, e), adr };
}

/** vCard text -> { uid, item } or { uid, skip }. */
export function vcardToContact(text, { categories = [] } = {}) {
  const root = parseComponents(text);
  const card = root.children.find((c) => c.name === 'VCARD');
  if (!card) return { uid: null, skip: 'not a vCard' };
  const props = card.props;
  const uid = prop(card, 'UID')?.value ?? null;
  const kind = (prop(card, 'X-ADDRESSBOOKSERVER-KIND') ?? prop(card, 'KIND'))?.value?.toLowerCase();
  if (kind === 'group') return { uid, skip: 'contact group' };

  const n = prop(card, 'N') ? splitStructured(prop(card, 'N').value) : [];
  const org = prop(card, 'ORG') ? splitStructured(prop(card, 'ORG').value)[0] : '';
  const sel = selectContactFields(props);
  const a = sel.adr?.parts ?? [];
  const street = [a[1], a[2]].filter(Boolean).join('\n');
  const cats = (prop(card, 'CATEGORIES')?.value ?? '').split(',').map(unescapeText);
  const category = cats.find((c) => categories.includes(c)) ?? 'Unfiled';
  const main = sel.phones.find((x) => x.pref) ?? null;
  const c255 = (s) => clip((s ?? '').trim(), 255);

  return {
    uid,
    item: {
      id: null,
      uniqueId: 0,
      private: (prop(card, 'CLASS')?.value ?? '').toUpperCase() === 'PRIVATE',
      category,
      firstName: c255(n[1]),
      lastName: c255(n[0]),
      company: c255(org),
      title: c255(unescapeText(prop(card, 'TITLE')?.value ?? '')),
      phones: sel.phones.map((x) => ({ type: x.type, value: c255(x.value) })),
      emails: sel.emails.map((x) => c255(x.value)),
      mainPhone: main ? main.type : null,
      address: { street: c255(street), city: c255(a[3]), state: c255(a[4]), zip: c255(a[5]), country: c255(a[6]) },
      custom: [],
      note: clip(unescapeText(prop(card, 'NOTE')?.value ?? '').trim(), 4096),
    },
  };
}

// ---------- Reminders ----------

/** Reminders priority (0 none, 1 high .. 9 low) <-> Palm priority (1 high .. 5 low). */
export const toReminderPriority = (p) => ({ 1: 1, 2: 1, 3: 5, 4: 9, 5: 9 })[p] ?? 0;
export const fromReminderPriority = (r) => (r >= 1 && r <= 4 ? 1 : r >= 6 ? 5 : 3);

/** Normalized reminder ({title, note, due, completed, priority}) -> todo item. */
export function reminderToTodo(r) {
  return {
    id: null,
    uniqueId: 0,
    private: false,
    category: 'Unfiled',
    title: clip((r.title ?? '').trim(), 255) || '(untitled)',
    note: clip(r.note ?? '', 4096),
    due: r.due && r.due.y <= LIMIT_YEAR ? r.due : null,
    completed: !!r.completed,
    priority: fromReminderPriority(r.priority ?? 0),
  };
}

/** A CalDAV VTODO -> { uid, item } (or { uid, skip }). */
export function icsToTodo(text) {
  const root = parseComponents(text);
  const cal = root.children.find((c) => c.name === 'VCALENDAR') ?? root;
  const todo = cal.children.find((c) => c.name === 'VTODO');
  if (!todo) return { uid: null, skip: 'no to-do' };
  const uid = prop(todo, 'UID')?.value ?? null;
  const due = prop(todo, 'DUE') && parseDateProp(prop(todo, 'DUE'));
  return {
    uid,
    item: reminderToTodo({
      title: unescapeText(prop(todo, 'SUMMARY')?.value ?? ''),
      note: unescapeText(prop(todo, 'DESCRIPTION')?.value ?? ''),
      due: due?.date ?? null,
      completed: prop(todo, 'STATUS')?.value.toUpperCase() === 'COMPLETED' || !!prop(todo, 'COMPLETED'),
      priority: +(prop(todo, 'PRIORITY')?.value ?? 0),
    }),
  };
}
