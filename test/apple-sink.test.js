// Calendar and Contacts on this Mac (targets without an account): what is sent to the native
// helper, the sinks around it, and the rules that keep a Mac-only install safe.
// The real helper needs a Mac and a privacy grant, so these use a stand-in program.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventKitToEvent, nativeContactToContact, eventToHelper, contactToHelper } from '../src/applemap.js';
import { AppleCalendarSink, AppleContactsSink } from '../src/sinks/apple.js';
import { RemindersSink } from '../src/sinks/reminders.js';
import { makeSink } from '../src/sinks/index.js';
import { loadConfig, usesLocalStore } from '../src/config.js';
import { keepPalmOnly } from '../src/twoway.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-helper.mjs', import.meta.url));
/** Answer helper jobs from `answers`; returns a function giving the jobs the helper was sent. */
const withAnswers = (answers) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jpilot-mac-sync-fake-'));
  const launcher = path.join(dir, 'jpilot-mac-sync-helper');
  fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(answers));
  process.env.JPILOT_MAC_SYNC_HELPER = launcher;
  process.env.CLIE_FAKE_HELPER = path.join(dir, 'answers.json');
  process.env.CLIE_FAKE_HELPER_LOG = path.join(dir, 'jobs.log');
  return () => (fs.existsSync(process.env.CLIE_FAKE_HELPER_LOG) ? fs.readFileSync(process.env.CLIE_FAKE_HELPER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
};
const platform = (name, fn) => {
  const real = process.platform;
  Object.defineProperty(process, 'platform', { value: name });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', { value: real }); }
};

const GRANTED = { events: 'fullAccess', reminders: 'fullAccess', contacts: 'authorized' };
const cal = (title, over = {}) => ({ id: `id-${title}`, title, source: 'iCloud', sourceType: 'calDAV', writable: true, subscribed: false, immutable: false, ...over });
const day = (y, m, d, h = 0, mi = 0) => ({ y, m, d, h, mi });
const rawEvent = (over = {}) => ({
  uid: 'U1', ref: 'E1', title: 'Lunch', notes: 'bring cash', location: 'Cafe', allDay: false,
  start: day(2026, 11, 21, 12, 0), end: day(2026, 11, 21, 13, 30), lastDay: day(2026, 11, 21, 13, 30),
  alarms: [-15], ruleCount: 0, ...over,
});
const palmEvent = (over = {}) => ({
  id: 'DatebookDB:7', uniqueId: 7, private: false, category: 'Unfiled', summary: 'Lunch', note: 'bring cash',
  date: { y: 2026, m: 11, d: 21 }, start: { h: 12, m: 0 }, end: { h: 13, m: 30 }, alarm: { value: 15, unit: 'M' }, recurrence: null, exdates: [], ...over,
});
const rec = (over = {}) => ({ freq: 'weekly', interval: 1, until: null, weekdays: null, wkst: null, monthWeek: null, monthDay: null, ...over });

// ---------- events: what the helper is told to change ----------

test('event: a new event is sent whole, an untouched one sends nothing', () => {
  const p = eventToHelper(palmEvent());
  assert.equal(p.full, true);
  assert.deepEqual([p.title, p.notes, p.alarm], ['Lunch', 'bring cash', 15]);
  assert.deepEqual(p.when, { allDay: false, start: day(2026, 11, 21, 12, 0), end: day(2026, 11, 21, 13, 30) });
  assert.equal('rule' in p, false);

  const current = eventKitToEvent(rawEvent()).item;
  assert.deepEqual(eventToHelper(palmEvent(), current), {});
});

test('event: only what changed on the Clie is sent, so the rest of the Mac event is kept', () => {
  const current = eventKitToEvent(rawEvent()).item;
  assert.deepEqual(eventToHelper(palmEvent({ summary: 'Late lunch' }), current), { title: 'Late lunch' });
  assert.deepEqual(eventToHelper(palmEvent({ alarm: null }), current), { alarm: null });
  assert.deepEqual(eventToHelper(palmEvent({ alarm: { value: 2, unit: 'H' } }), current), { alarm: 120 });
  const moved = eventToHelper(palmEvent({ start: { h: 13, m: 0 }, end: { h: 14, m: 0 } }), current);
  assert.deepEqual(Object.keys(moved), ['when']);
  assert.deepEqual(moved.when.start, day(2026, 11, 21, 13, 0));
});

test('event: an all-day event, and one that ends past midnight on the Mac, keep their length', () => {
  assert.deepEqual(eventToHelper(palmEvent({ start: null, end: null, alarm: null })).when, { allDay: true, start: day(2026, 11, 21), end: day(2026, 11, 21, 23, 59) });
  // Ends the next day on the Mac: the Palm shows 23:59. A title edit on the Clie must not shorten it.
  const overnight = eventKitToEvent(rawEvent({ start: day(2026, 11, 21, 22, 0), end: day(2026, 11, 22, 1, 0), lastDay: day(2026, 11, 22, 1, 0) })).item;
  assert.deepEqual(eventToHelper({ ...overnight, summary: 'Night shift' }, overnight), { title: 'Night shift' });
  // Several all-day days on the Mac reach the Palm as a daily repeat; renaming it must not turn it into a real repeat.
  const trip = eventKitToEvent(rawEvent({ allDay: true, alarms: [], start: day(2026, 11, 21), end: day(2026, 11, 23, 23, 59), lastDay: day(2026, 11, 23, 23, 59) })).item;
  assert.equal(trip.recurrence.freq, 'daily');
  assert.deepEqual(eventToHelper({ ...trip, summary: 'Trip!' }, trip), { title: 'Trip!' });
});

test('event: Palm repeats become EventKit rules', () => {
  const weekly = eventToHelper(palmEvent({ recurrence: rec({ freq: 'weekly', interval: 2, weekdays: [false, true, false, true, false, false, false], wkst: 0, until: { y: 2027, m: 1, d: 31 } }) }));
  assert.deepEqual(weekly.rule, { freq: 'weekly', interval: 2, until: { y: 2027, m: 1, d: 31 }, daysOfWeek: [{ day: 2, week: 0 }, { day: 4, week: 0 }] });
  const lastFriday = eventToHelper(palmEvent({ recurrence: rec({ freq: 'monthlyByDay', monthWeek: 4, monthDay: 5 }) }));
  assert.deepEqual(lastFriday.rule.daysOfWeek, [{ day: 6, week: -1 }]);
  const second = eventToHelper(palmEvent({ recurrence: rec({ freq: 'monthlyByDay', monthWeek: 1, monthDay: 2 }) }));
  assert.deepEqual(second.rule.daysOfWeek, [{ day: 3, week: 2 }]);
  const byDate = eventToHelper(palmEvent({ recurrence: rec({ freq: 'monthlyByDate' }) }));
  assert.deepEqual([byDate.rule.freq, byDate.rule.daysOfMonth], ['monthly', [21]]);
  assert.equal(eventToHelper(palmEvent({ recurrence: rec({ freq: 'yearly' }) })).rule.freq, 'yearly');
});

test('event: a repeat is only rewritten when it changed, and only newly deleted days are removed', () => {
  const rule = { freq: 'weekly', interval: 1, firstDay: 0, daysOfWeek: [{ day: 7, week: 0 }], daysOfMonth: [], monthsOfYear: [], setPositions: [] };
  // Saturdays from 21 Nov 2026; the 28th is already deleted on the Mac.
  const raw = rawEvent({ rule, ruleCount: 1, occurrences: [20261121, 20261205, 20261212] });
  const current = eventKitToEvent(raw, { fromYear: 2026, toYear: 2026 }).item;
  assert.equal(current.recurrence.freq, 'weekly');
  const palm = { ...current, id: 'DatebookDB:7', uniqueId: 7 };
  assert.deepEqual(eventToHelper(palm, current), {});
  // The Clie parses the same repeat with its fields in another order: still "unchanged".
  const reordered = { ...palm, recurrence: { wkst: 1, monthDay: null, monthWeek: null, weekdays: [...current.recurrence.weekdays], until: null, interval: 1, freq: 'weekly' } };
  assert.deepEqual(eventToHelper(reordered, current), {});
  // One more day deleted on the Clie.
  const more = { ...palm, exdates: [...current.exdates, { y: 2026, m: 12, d: 5 }] };
  assert.deepEqual(eventToHelper(more, current), { removeDates: [20261205] });
  // The repeat itself changed: the rule is sent, with every deleted day again.
  const everyOther = { ...more, recurrence: { ...current.recurrence, interval: 2 } };
  const p = eventToHelper(everyOther, current);
  assert.equal(p.rule.interval, 2);
  assert.ok(p.removeDates.includes(20261205) && p.removeDates.length === more.exdates.length);
  // The repeat was removed on the Clie.
  assert.deepEqual(eventToHelper({ ...palm, recurrence: null, exdates: [] }, current), { rule: null });
});

// ---------- contacts: what the helper is told to change ----------

const rawContact = (over = {}) => ({
  ref: 'C1', uid: 'C1', givenName: 'Ada', familyName: 'Lovelace', org: 'Analytical', jobTitle: '',
  phones: [
    { label: '_$!<Mobile>!$_', value: '(555) 010-0001' }, { label: '_$!<Home>!$_', value: '555-010-0002' }, { label: '_$!<Work>!$_', value: '555-010-0003' },
    { label: 'iPhone', value: '555-010-0004' }, { label: '_$!<Other>!$_', value: '555-010-0005' }, { label: 'School', value: '555-010-0006' },
  ],
  emails: [{ label: '_$!<Work>!$_', value: 'ada@example.org' }, { label: '_$!<Home>!$_', value: 'ada@home.example' }, { label: 'Old', value: 'ada@old.example' }],
  addresses: [{ label: '_$!<Work>!$_', street: '1 Engine St', city: 'London', state: '', zip: 'N1', country: 'UK' }],
  ...over,
});

test('contact: a new contact is sent whole, an untouched one sends nothing', () => {
  const item = nativeContactToContact(rawContact()).item;
  const p = contactToHelper({ ...item, phones: [{ type: 'mobile', value: '555 1' }], emails: ['a@b.example'] });
  assert.equal(p.full, true);
  assert.deepEqual([p.givenName, p.familyName, p.org], ['Ada', 'Lovelace', 'Analytical']);
  assert.deepEqual(p.phones, [{ label: '_$!<Mobile>!$_', value: '555 1' }]);
  assert.equal(p.address.label, '_$!<Home>!$_');
  assert.equal('note' in p, false);

  assert.deepEqual(contactToHelper(item, rawContact(), { prev: item }), {});
  assert.deepEqual(contactToHelper({ ...item, note: 'only on the Clie' }, rawContact(), { prev: item }), {}); // notes never go to the Mac
});

test('contact: phones and e-mails the Clie has no room for stay on the Mac, with their labels', () => {
  const raw = rawContact();
  const item = nativeContactToContact(raw).item;
  assert.equal(item.phones.length + item.emails.length, 5); // the Palm's five slots
  // The Clie changes its second phone and drops its first e-mail.
  const edited = { ...item, phones: item.phones.map((p, i) => (i === 1 ? { ...p, value: '555-999-0000' } : p)), emails: item.emails.slice(1) };
  const p = contactToHelper(edited, raw, { prev: item });
  assert.deepEqual(Object.keys(p).sort(), ['emails', 'phones']);
  assert.deepEqual(p.phones.map((x) => x.value), ['(555) 010-0001', '555-999-0000', '555-010-0003', '555-010-0004', '555-010-0005', '555-010-0006']);
  assert.equal(p.phones[0].label, '_$!<Mobile>!$_'); // untouched entry keeps the Mac's own label and formatting
  assert.equal(p.phones[5].label, 'School'); // never on the Clie, kept
  assert.deepEqual(p.emails.map((x) => x.value), ['ada@home.example', 'ada@old.example']);
});

test('contact: text the Clie could not show exactly is not written back over the Mac version', () => {
  const raw = rawContact({ givenName: 'Ada 🚀' });
  const palm = { ...nativeContactToContact(raw).item, firstName: 'Ada ?' }; // as the Clie stores it
  assert.deepEqual(contactToHelper({ ...palm, company: 'Engines Ltd' }, raw, { prev: palm }), { org: 'Engines Ltd' });
});

test('contact: an address edit keeps the Mac label; clearing it removes the address', () => {
  const raw = rawContact();
  const item = nativeContactToContact(raw).item;
  const moved = contactToHelper({ ...item, address: { ...item.address, city: 'Paris' } }, raw, { prev: item });
  assert.equal(moved.address.city, 'Paris');
  const cleared = contactToHelper({ ...item, address: { street: '', city: '', state: '', zip: '', country: '' } }, raw, { prev: item });
  assert.deepEqual(cleared, { address: null });
});

// ---------- sinks ----------

test('calendar sink: finds the calendar by name, and by account when the name repeats', async () => {
  withAnswers({ lists: { status: GRANTED, calendars: [cal('Palm'), cal('Work'), cal('Work', { source: 'Google' })] } });
  await new AppleCalendarSink({ calendarName: 'Palm', direction: 'two-way' }, null, console).open();
  await assert.rejects(new AppleCalendarSink({ calendarName: 'Work', direction: 'two-way' }, null, console).open(), /More than one calendar.*iCloud, Google.*calendarSource/);
  await new AppleCalendarSink({ calendarName: 'Work', calendarSource: 'Google', direction: 'two-way' }, null, console).open();
  await assert.rejects(new AppleCalendarSink({ calendarName: 'Nope', direction: 'two-way' }, null, console).open(), /not found on this Mac/);
  await assert.rejects(new AppleCalendarSink({ calendarName: 'Nope', direction: 'two-way', createIfMissing: true }, null, console).open({ create: false }), /will be created on a real run/);
});

test('calendar sink: a read-only calendar can only be copied to the Clie', async () => {
  withAnswers({ lists: { status: GRANTED, calendars: [cal('School', { writable: false, subscribed: true }), cal('Birthdays', { writable: false, immutable: true })] } });
  await assert.rejects(new AppleCalendarSink({ calendarName: 'School', direction: 'two-way' }, null, console).open(), /read-only on this Mac/);
  await new AppleCalendarSink({ calendarName: 'School', direction: 'mac-to-palm' }, null, console).open();
  await new AppleCalendarSink({ calendarName: 'Birthdays', direction: 'mac-to-palm' }, null, console).open();
});

test('calendar and contacts sinks: no permission is an error, never an empty answer', async () => {
  withAnswers({ lists: { status: { events: 'denied', reminders: 'fullAccess', contacts: 'limited' } } });
  await assert.rejects(new AppleCalendarSink({ calendarName: 'Palm', direction: 'two-way' }, null, console).open(), /Calendar access has not been granted.*denied/);
  await assert.rejects(new AppleContactsSink({}, null, console).open(), /Contacts access has not been granted.*limited/); // "limited" would look like most contacts were deleted
  withAnswers({ lists: { status: GRANTED, calendars: [cal('Palm')] }, 'read:calendar': { error: { code: 'access', message: 'Calendar access has not been granted', status: 'denied' } } });
  const sink = new AppleCalendarSink({ calendarName: 'Palm', direction: 'two-way' }, null, console);
  await sink.open();
  await assert.rejects(sink.fetchAll(), (e) => e.code === 'access');
});

test('calendar sink: read gives Palm items; a write sends only the change and remembers what the Mac then holds', async () => {
  const jobs = withAnswers({
    lists: { status: GRANTED, calendars: [cal('Palm')] },
    'read:calendar': { exists: true, window: { fromYear: 1970, toYear: 2031 }, events: [rawEvent({ title: 'Late lunch' }), rawEvent({ ref: 'E2', uid: 'U2', title: 'New on Clie' })] },
    'apply:calendar': { results: [{ id: 'a', ok: true, ref: 'E1' }, { id: 'b', ok: true, ref: 'E2' }, { id: 'c', ok: true }, { id: 'd', ok: false, error: 'nope' }] },
  });
  const sink = new AppleCalendarSink({ calendarName: 'Palm', direction: 'two-way', createIfMissing: true }, null, console);
  await sink.open();
  const all = await sink.fetchAll();
  assert.deepEqual([all[0].ref, all[0].uid, all[0].item.summary, all[0].data.location], ['E1', 'U1', 'Late lunch', 'Cafe']);

  const out = await sink.apply([
    { id: 'a', op: 'put', ref: 'E1', item: palmEvent({ summary: 'Late lunch' }), existing: rawEvent() },
    { id: 'b', op: 'put', item: palmEvent({ summary: 'New on Clie' }) },
    { id: 'c', op: 'delete', ref: 'E3' },
    { id: 'd', op: 'put', ref: 'E4', item: palmEvent(), existing: rawEvent({ ref: 'E4' }) },
  ]);
  const job = jobs().find((j) => j.mode === 'apply');
  assert.deepEqual([job.kind, job.name, job.create], ['calendar', 'Palm', true]);
  assert.deepEqual(job.ops[0], { op: 'put', id: 'a', ref: 'E1', item: { title: 'Late lunch' } });
  assert.equal(job.ops[1].item.full, true);
  assert.deepEqual(job.ops[2], { op: 'delete', id: 'c', ref: 'E3' });
  assert.equal(out[0].macItem.summary, 'Late lunch'); // from reading the Mac again
  assert.equal(out[1].macItem.summary, 'New on Clie');
  assert.equal(out[2].macItem, undefined);
  assert.deepEqual([out[3].ok, out[3].error], [false, 'nope']);
});

test('contacts sink: read gives Palm items without a note; a write sends only the change', async () => {
  const raw = rawContact();
  const jobs = withAnswers({
    lists: { status: GRANTED, contactContainers: [{ id: 'K1', name: 'iCloud', type: 'cardDAV' }] },
    'read:contacts': { exists: true, noteAvailable: false, contacts: [rawContact({ org: 'Engines Ltd' })] },
    'apply:contacts': { results: [{ id: 'a', ok: true, ref: 'C1' }] },
  });
  const sink = new AppleContactsSink({ addressLabel: 'WORK' }, null, console);
  await sink.open();
  const [c] = await sink.fetchAll();
  assert.deepEqual([c.ref, c.item.company, c.item.note], ['C1', 'Engines Ltd', '']);
  await assert.rejects(new AppleContactsSink({ addressBookName: 'Exchange' }, null, console).open(), /Address book "Exchange" not found/);

  const item = nativeContactToContact(raw).item;
  const out = await sink.apply([{ id: 'a', op: 'put', ref: 'C1', item: { ...item, company: 'Engines Ltd', note: 'Clie only' }, existing: raw, prevItem: item }]);
  const job = jobs().find((j) => j.mode === 'apply');
  assert.deepEqual(job.ops[0], { op: 'put', id: 'a', ref: 'C1', item: { org: 'Engines Ltd' } });
  assert.equal(out[0].macItem.company, 'Engines Ltd');
});

// ---------- config and the rules around it ----------

test('every target means this Mac, and needs a Mac', () => {
  const write = (cfg) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jpilot-mac-sync-cfg-')), 'config.json');
    fs.writeFileSync(file, JSON.stringify(cfg));
    return file;
  };
  const targets = [
    { id: 'c', kind: 'calendar', source: 'DatebookDB', calendarName: 'Palm' },
    { id: 'a', kind: 'contacts', source: 'AddressDB' },
    { id: 't', kind: 'reminders', source: 'ToDoDB', listName: 'L' },
  ];
  const file = write({ targets });
  const cfg = platform('darwin', () => loadConfig(file));
  assert.ok(cfg.targets.every((t) => usesLocalStore(t)));
  assert.deepEqual(cfg.targets.map((t) => makeSink(t, cfg, console).constructor), [AppleCalendarSink, AppleContactsSink, RemindersSink]);
  assert.throws(() => platform('linux', () => loadConfig(file)), /only exists on a Mac/);
  // Server accounts and the Memo Pad are not supported.
  assert.throws(() => platform('darwin', () => loadConfig(write({ targets: [{ ...targets[0], account: 'x' }] }))), /"account" is not supported/);
  assert.throws(() => platform('darwin', () => loadConfig(write({ targets: [{ id: 'n', kind: 'notes', source: 'MemoDB' }] }))), /unknown kind "notes"/);
});

test('a Mac edit copied to the Clie keeps what only the Clie knows', () => {
  const palm = { note: 'gate code 1234', category: 'Business', private: true, custom: [{ label: 'Custom 1', value: 'x' }], mainPhone: 'mobile', phones: [{ type: 'mobile', value: '1' }] };
  const mac = { ...nativeContactToContact(rawContact()).item };
  const kept = keepPalmOnly({ kind: 'contacts' }, mac, palm);
  assert.deepEqual([kept.note, kept.category, kept.private, kept.custom.length, kept.mainPhone], ['gate code 1234', 'Business', true, 1, 'mobile']);
  assert.equal(kept.company, 'Analytical'); // the Mac's edit itself still arrives
  assert.equal(keepPalmOnly({ kind: 'contacts' }, { ...mac, phones: [] }, palm).mainPhone, null);
  const ev = keepPalmOnly({ kind: 'calendar' }, eventKitToEvent(rawEvent()).item, { private: true, category: 'Unfiled' });
  assert.equal(ev.private, true);
});
