// Builds Palm OS records from items (the reverse of sources.js).
import pdb from 'palm-pdb';

const {
  RawPdbRecord,
  DatebookRecord,
  AddressRecord,
  ToDoRecord,
  DatabaseDate,
  EventTime,
  AlarmSettings,
  AlarmTimeUnit,
  RecurrenceSettings,
  RecurrenceFrequency: R,
  AddressFieldType: F,
  PhoneNumberType: P,
} = pdb;

// palm-pdb months are 0-based at runtime.
function dbDate(d) {
  const x = new DatabaseDate();
  x.year = d.y;
  x.month = d.m - 1;
  x.dayOfMonth = d.d;
  return x;
}

function evTime(t) {
  return Object.assign(new EventTime(), { hour: t.h, minute: t.m });
}

const FREQ = {
  daily: R.DAILY,
  weekly: R.WEEKLY,
  monthlyByDay: R.MONTHLY_BY_DAY,
  monthlyByDate: R.MONTHLY_BY_DATE,
  yearly: R.YEARLY,
};
const UNIT = { M: AlarmTimeUnit.MINUTES, H: AlarmTimeUnit.HOURS, D: AlarmTimeUnit.DAYS };

function datebookRecord(ev) {
  const rec = new DatebookRecord();
  rec.date = dbDate(ev.date);
  rec.startTime = ev.start ? evTime(ev.start) : null;
  rec.endTime = ev.start ? evTime(ev.end ?? ev.start) : null;
  rec.description = ev.summary || '';
  rec.note = ev.note || '';
  if (ev.alarm) rec.alarmSettings = Object.assign(new AlarmSettings(), { value: ev.alarm.value, unit: UNIT[ev.alarm.unit] });
  if (ev.recurrence) {
    const r = ev.recurrence;
    const rs = new RecurrenceSettings();
    rs.frequency = FREQ[r.freq];
    rs.interval = r.interval || 1;
    rs.endDate = r.until ? dbDate(r.until) : null;
    if (r.freq === 'weekly') rs.weekly = { days: [...r.weekdays], firstDayOfWeek: r.wkst === 1 ? 1 : 0 };
    if (r.freq === 'monthlyByDay') rs.monthlyByDay = { weekOfMonth: r.monthWeek, day: r.monthDay };
    rec.recurrenceSettings = rs;
  }
  rec.exceptionDates = (ev.exdates ?? []).map(dbDate);
  return rec;
}

const PHONE = {
  work: P.WORK,
  home: P.HOME,
  fax: P.FAX,
  other: P.OTHER,
  email: P.EMAIL,
  main: P.MAIN,
  pager: P.PAGER,
  mobile: P.MOBILE,
};
const PHONE_FIELDS = [F.PHONE_1, F.PHONE_2, F.PHONE_3, F.PHONE_4, F.PHONE_5];
const DEFAULT_MAPPING = [P.WORK, P.HOME, P.FAX, P.OTHER, P.EMAIL];

function addressRecord(c, appInfo) {
  const rec = new AddressRecord();
  const set = (f, v) => v && rec.set(f, v);
  set(F.LAST_NAME, c.lastName);
  set(F.FIRST_NAME, c.firstName);
  set(F.COMPANY, c.company);
  set(F.TITLE, c.title);
  set(F.ADDRESS, c.address.street);
  set(F.CITY, c.address.city);
  set(F.STATE, c.address.state);
  set(F.ZIP_CODE, c.address.zip);
  set(F.COUNTRY, c.address.country);

  const entries = [...c.phones.map((p) => ({ type: p.type, value: p.value })), ...c.emails.map((e) => ({ type: 'email', value: e }))].slice(0, 5);
  const mapping = {};
  PHONE_FIELDS.forEach((f, i) => {
    const e = entries[i];
    mapping[f] = e ? PHONE[e.type] ?? P.OTHER : DEFAULT_MAPPING[i];
    if (e) rec.cells.push({ fieldType: f, phoneNumberType: mapping[f], value: e.value });
  });
  rec.phoneNumberTypeMapping = mapping;
  const main = c.mainPhone ?? entries.find((e) => e.type !== 'email')?.type ?? 'work';
  rec.mainPhoneNumberType = PHONE[main] ?? P.WORK;

  // Custom fields travel to the Mac as "Label: value" note lines; restore them.
  const labels = new Map(
    [F.CUSTOM_1, F.CUSTOM_2, F.CUSTOM_3, F.CUSTOM_4].map((f) => [appInfo?.fields?.find((x) => x.type === f)?.label, f])
  );
  const custom = [...c.custom];
  const noteLines = [];
  for (const line of (c.note || '').split('\n')) {
    const m = /^([^:]{1,15}): (.*)$/.exec(line);
    if (m && labels.has(m[1]) && !custom.some((x) => x.label === m[1])) custom.push({ label: m[1], value: m[2] });
    else noteLines.push(line);
  }
  for (const x of custom) if (labels.has(x.label)) rec.set(labels.get(x.label), x.value);
  set(F.NOTE, noteLines.join('\n').trim());
  return rec;
}

function todoRecord(t) {
  const rec = new ToDoRecord();
  rec.description = t.title || '';
  rec.note = t.note || '';
  rec.dueDate = t.due ? dbDate(t.due) : null;
  rec.isCompleted = !!t.completed;
  rec.priority = Math.min(5, Math.max(1, t.priority || 1));
  return rec;
}

const BUILDERS = { datebook: datebookRecord, address: addressRecord, todo: todoRecord };

/**
 * item -> RawPdbRecord ready for DLP WriteRecord. uniqueId 0 asks the Palm to
 * assign a new ID.
 */
export function buildRawRecord(formatName, item, { appInfo, encoding, uniqueId = 0 }) {
  const typed = BUILDERS[formatName](item, appInfo);
  const raw = RawPdbRecord.from(typed.serialize({ encoding }));
  raw.entry.uniqueId = uniqueId;
  const attrs = raw.entry.attributes;
  attrs.secret = !!item.private;
  const catIdx = (appInfo?.categories ?? []).findIndex((c, i) => i > 0 && c?.label && c.label === item.category);
  attrs.category = catIdx > 0 ? catIdx : 0;
  return raw;
}
