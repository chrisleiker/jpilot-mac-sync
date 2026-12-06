// Parses raw Palm databases into plain, JSON-stable objects.
// Keeping these plain (no class instances) lets us hash them to detect changes.
import pdb from 'palm-pdb';

const {
  DatebookDatabase,
  AddressDatabase,
  ToDoDatabase,
  AddressFieldType: F,
  PhoneNumberType: P,
  RecurrenceFrequency: R,
  AlarmTimeUnit,
} = pdb;

/** Which parser handles which database. A target can override with "format". */
export const DEFAULT_FORMATS = { DatebookDB: 'datebook', AddressDB: 'address', ToDoDB: 'todo' };

const FORMATS = {
  datebook: { cls: DatebookDatabase, kinds: ['calendar'], toItem: eventItem },
  address: { cls: AddressDatabase, kinds: ['contacts'], toItem: contactItem },
  todo: { cls: ToDoDatabase, kinds: ['reminders'], toItem: todoItem },
};

export function formatName(target) {
  const name = target.format ?? DEFAULT_FORMATS[target.source];
  const fmt = FORMATS[name];
  if (!fmt) throw new Error(`Target "${target.id}": no parser for ${target.source}; set "format".`);
  if (!fmt.kinds.includes(target.kind)) {
    throw new Error(`Target "${target.id}": format "${name}" can't feed a "${target.kind}" target.`);
  }
  return name;
}

/** Parse a whole database: returns the typed db (for its AppInfo) and items by key. */
export function parseDb(buffer, name, format, { encoding }) {
  const fmt = FORMATS[format];
  const db = new fmt.cls();
  db.deserialize(buffer, { encoding });
  const items = new Map();
  for (const rec of db.records) {
    const { uniqueId, attributes } = rec.entry;
    if (!uniqueId || attributes.delete) continue;
    // attributes.category is an index into the 16 category slots (not a uniqId).
    const category = db.appInfo?.categories?.[attributes.category]?.label || 'Unfiled';
    const base = { id: `${name}:${uniqueId}`, uniqueId, private: !!attributes.secret, category };
    items.set(base.id, fmt.toItem(rec, base, db));
  }
  return { db, items };
}

export function parseItems(buffer, target, { encoding }) {
  return [...parseDb(buffer, target.source, formatName(target), { encoding }).items.values()];
}

/** Category labels in use (index 0 is always "Unfiled"). */
export const categoryLabels = (db) => (db.appInfo?.categories ?? []).map((c) => c?.label ?? '');

// palm-pdb months are 0-based at runtime (Jan = 0); normalize to 1-based.
const date = (d) => (d ? { y: d.year, m: d.month + 1, d: d.dayOfMonth } : null);
const time = (t) => (t ? { h: t.hour, m: t.minute } : null);

const FREQ = {
  [R.DAILY]: 'daily',
  [R.WEEKLY]: 'weekly',
  [R.MONTHLY_BY_DAY]: 'monthlyByDay',
  [R.MONTHLY_BY_DATE]: 'monthlyByDate',
  [R.YEARLY]: 'yearly',
};
const ALARM_UNIT = { [AlarmTimeUnit.MINUTES]: 'M', [AlarmTimeUnit.HOURS]: 'H', [AlarmTimeUnit.DAYS]: 'D' };

function eventItem(rec, base) {
  const r = rec.recurrenceSettings;
  const freq = r ? FREQ[r.frequency] : undefined;
  return {
    ...base,
    summary: rec.description ?? '',
    note: rec.note ?? '',
    date: date(rec.date),
    start: time(rec.startTime),
    end: time(rec.endTime),
    alarm: rec.alarmSettings
      ? { value: rec.alarmSettings.value, unit: ALARM_UNIT[rec.alarmSettings.unit] ?? 'M' }
      : null,
    recurrence: freq
      ? {
          freq,
          interval: r.interval || 1,
          until: date(r.endDate),
          weekdays: r.weekly ? [...r.weekly.days] : null,
          wkst: r.weekly ? r.weekly.firstDayOfWeek : null,
          monthWeek: r.monthlyByDay ? r.monthlyByDay.weekOfMonth : null,
          monthDay: r.monthlyByDay ? r.monthlyByDay.day : null,
        }
      : null,
    exdates: (rec.exceptionDates ?? []).map(date),
  };
}

const PHONE_TYPE = {
  [P.WORK]: 'work',
  [P.HOME]: 'home',
  [P.FAX]: 'fax',
  [P.OTHER]: 'other',
  [P.EMAIL]: 'email',
  [P.MAIN]: 'main',
  [P.PAGER]: 'pager',
  [P.MOBILE]: 'mobile',
};
const PHONE_FIELDS = [F.PHONE_1, F.PHONE_2, F.PHONE_3, F.PHONE_4, F.PHONE_5];
const CUSTOM_FIELDS = [F.CUSTOM_1, F.CUSTOM_2, F.CUSTOM_3, F.CUSTOM_4];

function contactItem(rec, base, db) {
  const get = (f) => (rec.get(f) ?? '').trim();
  const phones = [];
  const emails = [];
  for (const f of PHONE_FIELDS) {
    const cell = rec.cells.find((c) => c.fieldType === f);
    if (!cell?.value?.trim()) continue;
    const type = PHONE_TYPE[cell.phoneNumberType ?? rec.phoneNumberTypeMapping?.[f]] ?? 'other';
    if (type === 'email') emails.push(cell.value.trim());
    else phones.push({ type, value: cell.value.trim() });
  }
  const labels = db.appInfo?.fields ?? [];
  const custom = CUSTOM_FIELDS.map((f, i) => ({
    label: labels.find((x) => x.type === f)?.label || `Custom ${i + 1}`,
    value: get(f),
  })).filter((c) => c.value);
  return {
    ...base,
    firstName: get(F.FIRST_NAME),
    lastName: get(F.LAST_NAME),
    company: get(F.COMPANY),
    title: get(F.TITLE),
    phones,
    emails,
    mainPhone: PHONE_TYPE[rec.mainPhoneNumberType] ?? null,
    address: {
      street: get(F.ADDRESS),
      city: get(F.CITY),
      state: get(F.STATE),
      zip: get(F.ZIP_CODE),
      country: get(F.COUNTRY),
    },
    custom,
    note: get(F.NOTE),
  };
}

function todoItem(rec, base) {
  return {
    ...base,
    title: rec.description ?? '',
    note: rec.note ?? '',
    due: date(rec.dueDate),
    completed: !!rec.isCompleted,
    priority: rec.priority,
  };
}
