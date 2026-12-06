// The native helper's protocol and the mappers that turn its answers into Palm-ready items.
// The real helper needs a Mac and a privacy grant, so these use a stand-in program.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHelper, helperStatus, HelperError } from '../src/helper.js';
import { rruleFromEventKit, eventKitToEvent, nativeContactToContact } from '../src/applemap.js';
import { icsToEvent, reminderToTodo } from '../src/macparse.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-helper.mjs', import.meta.url));
// A launcher in a temp folder, so the test needs no execute bit or chmod on the fixture (CI mounts test/ read-only-ish).
const withAnswers = (answers) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jpilot-mac-sync-fake-'));
  const launcher = path.join(dir, 'jpilot-mac-sync-helper');
  fs.writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'answers.json'), JSON.stringify(answers));
  process.env.JPILOT_MAC_SYNC_HELPER = launcher;
  process.env.CLIE_FAKE_HELPER = path.join(dir, 'answers.json');
};

const day = (y, m, d, h = 0, mi = 0) => ({ y, m, d, h, mi });
const timed = (over = {}) => ({
  uid: 'U1', ref: 'E1', title: 'Lunch', notes: '', allDay: false,
  start: day(2026, 11, 21, 12, 0), end: day(2026, 11, 21, 13, 30), lastDay: day(2026, 11, 21, 13, 30),
  alarms: [], ruleCount: 0, ...over,
});
const weekly = (extra = {}) => ({ freq: 'weekly', interval: 1, firstDay: 0, daysOfWeek: [], daysOfMonth: [], monthsOfYear: [], setPositions: [], ...extra });
const ints = (...d) => d.map(([y, m, dd]) => y * 10000 + m * 100 + dd);

test('helper: answers come back, and an error becomes a HelperError with its code', async () => {
  withAnswers({ status: { events: 'fullAccess', reminders: 'fullAccess', contacts: 'authorized' }, 'read:calendar': { error: { code: 'access', message: 'Calendar access has not been granted', status: 'denied' } } });
  assert.equal((await helperStatus()).events, 'fullAccess');
  await assert.rejects(runHelper({ mode: 'read', kind: 'calendar', name: 'x' }), (e) => e instanceof HelperError && e.code === 'access' && e.status === 'denied' && /not been granted/.test(e.message));
});

test('helper: a missing helper says how to build it', async () => {
  process.env.JPILOT_MAC_SYNC_HELPER = '/nonexistent/jpilot-mac-sync-helper';
  await assert.rejects(runHelper({ mode: 'status' }), (e) => e.code === 'missing' && /Command Line Tools/.test(e.message));
});

test('rrule: weekly with a count, an ordinal weekday, and a set position', () => {
  assert.equal(rruleFromEventKit(weekly({ count: 6 })), 'FREQ=WEEKLY;COUNT=6');
  assert.equal(rruleFromEventKit(weekly({ interval: 2, daysOfWeek: [{ day: 2, week: 0 }, { day: 4, week: 0 }], until: day(2027, 1, 31), firstDay: 2 })), 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=MO;UNTIL=20270131');
  assert.equal(rruleFromEventKit({ ...weekly(), freq: 'monthly', daysOfWeek: [{ day: 2, week: 1 }] }), 'FREQ=MONTHLY;BYDAY=1MO');
  assert.equal(rruleFromEventKit({ ...weekly(), freq: 'monthly', daysOfWeek: [{ day: 6, week: 0 }], setPositions: [-1] }), 'FREQ=MONTHLY;BYDAY=-1FR');
});

test('a timed event, an all-day event and a multi-day one', () => {
  const r = eventKitToEvent(timed());
  assert.deepEqual([r.item.date, r.item.start, r.item.end, r.item.summary], [{ y: 2026, m: 11, d: 21 }, { h: 12, m: 0 }, { h: 13, m: 30 }, 'Lunch']);
  const allDay = eventKitToEvent(timed({ allDay: true, start: day(2026, 12, 25), end: day(2026, 12, 25, 23, 59), lastDay: day(2026, 12, 25) }));
  assert.deepEqual([allDay.item.start, allDay.item.end, allDay.item.recurrence], [null, null, null]);
  const trip = eventKitToEvent(timed({ allDay: true, start: day(2026, 12, 1), end: day(2026, 12, 4, 23, 59), lastDay: day(2026, 12, 4) }));
  assert.equal(trip.item.recurrence.freq, 'daily');
  assert.deepEqual(trip.item.recurrence.until, { y: 2026, m: 12, d: 4 });
  const overnight = eventKitToEvent(timed({ end: day(2026, 11, 22, 1, 0) }));
  assert.deepEqual(overnight.item.end, { h: 23, m: 59 });
});

test('alarms: the alarm nearest the start becomes the Palm alarm, whatever order EventKit gives', () => {
  assert.deepEqual(eventKitToEvent(timed({ alarms: [-30] })).item.alarm, { value: 30, unit: 'M' });
  assert.deepEqual(eventKitToEvent(timed({ alarms: [-120] })).item.alarm, { value: 2, unit: 'H' });
  assert.equal(eventKitToEvent(timed({ alarms: [] })).item.alarm, null);
  assert.deepEqual(eventKitToEvent(timed({ alarms: [-1440, -15] })).item.alarm, { value: 15, unit: 'M' });
  assert.deepEqual(eventKitToEvent(timed({ alarms: [-15, -1440] })).item.alarm, { value: 15, unit: 'M' });
});

test('a deleted or edited occurrence of a weekly series becomes an exception date', () => {
  // Six weekly Saturdays from 21 Nov; the 5 Dec one was deleted and the 19 Dec one edited (edited ones are not "occurrences").
  const raw = timed({ rule: weekly({ count: 6 }), ruleCount: 1, occurrences: ints([2026, 11, 21], [2026, 11, 28], [2026, 12, 12], [2026, 12, 26]) });
  const r = eventKitToEvent(raw);
  assert.equal(r.readOnly, false);
  assert.deepEqual(r.item.recurrence, { freq: 'weekly', interval: 1, until: { y: 2026, m: 12, d: 26 }, weekdays: [false, false, false, false, false, false, true], wkst: 0, monthWeek: null, monthDay: null });
  assert.deepEqual(r.item.exdates, [{ y: 2026, m: 12, d: 5 }, { y: 2026, m: 12, d: 19 }]);
});

test('a repeat the Palm cannot hold is copied read-only, with a note', () => {
  const r = eventKitToEvent(timed({ rule: { ...weekly(), freq: 'monthly', setPositions: [2, 4], daysOfWeek: [{ day: 2, week: 0 }] }, ruleCount: 1, occurrences: [] }));
  assert.equal(r.readOnly, true);
  assert.match(r.item.note, /Repeats on the Mac/);
  assert.equal(r.item.recurrence, null);
  assert.equal(eventKitToEvent(timed({ rule: weekly(), ruleCount: 2, occurrences: [] })).readOnly, true); // two rules
});

test('occurrences the rule would not produce keep the event read-only', () => {
  const r = eventKitToEvent(timed({ rule: weekly({ count: 3 }), ruleCount: 1, occurrences: ints([2026, 11, 21], [2026, 11, 24], [2026, 11, 28], [2026, 12, 5]) }));
  assert.equal(r.readOnly, true);
});

test('dates outside the Palm range are skipped', () => {
  assert.match(eventKitToEvent(timed({ start: day(2040, 1, 1) })).skip, /outside Palm range/);
  assert.match(eventKitToEvent(timed({ start: day(1850, 1, 1) })).skip, /outside Palm range/);
});

test('parity: the same event read from CalDAV and from EventKit gives the same Palm item', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:U1', 'SUMMARY:Lunch',
    'DTSTART:20261121T120000', 'DTEND:20261121T133000', 'RRULE:FREQ=WEEKLY;COUNT=6',
    'EXDATE:20261205T120000', 'BEGIN:VALARM', 'TRIGGER:-PT30M', 'ACTION:DISPLAY', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
  const fromIcs = icsToEvent(ics);
  const fromNative = eventKitToEvent(timed({ alarms: [-30], rule: weekly({ count: 6 }), ruleCount: 1, occurrences: ints([2026, 11, 21], [2026, 11, 28], [2026, 12, 12], [2026, 12, 19], [2026, 12, 26]) }));
  assert.deepEqual(fromNative.item, fromIcs.item);
});

test('contacts: names, phones by label, e-mail and address; notes stay empty', () => {
  const { uid, item } = nativeContactToContact({
    ref: 'C1', uid: 'C1', givenName: 'Ada', familyName: 'Lovelace', org: 'Analytical Engines', jobTitle: 'Countess',
    phones: [{ label: '_$!<Mobile>!$_', value: '+1 555 0100' }, { label: '_$!<HomeFAX>!$_', value: '555 0101' }, { label: '_$!<Work>!$_', value: '555 0102' }, { label: '', value: '555 0103' }],
    emails: [{ label: '_$!<Home>!$_', value: 'ada@example.com' }],
    addresses: [{ street: '1 Main St', city: 'London', state: '', zip: 'N1', country: 'UK' }],
  });
  assert.equal(uid, 'C1');
  assert.deepEqual(item.phones.map((p) => p.type), ['mobile', 'fax', 'work', 'other']);
  assert.deepEqual([item.firstName, item.lastName, item.company, item.title, item.emails, item.note], ['Ada', 'Lovelace', 'Analytical Engines', 'Countess', ['ada@example.com'], '']);
  assert.deepEqual(item.address, { street: '1 Main St', city: 'London', state: '', zip: 'N1', country: 'UK' });
});

test('contacts: at most five phone and e-mail slots are used, with room kept for e-mail', () => {
  const phones = Array.from({ length: 6 }, (_, i) => ({ label: '', value: `555 010${i}` }));
  const emails = ['a@x.com', 'b@x.com', 'c@x.com'].map((value) => ({ label: '', value }));
  const { item } = nativeContactToContact({ uid: 'C2', givenName: 'X', phones, emails });
  assert.equal(item.phones.length + item.emails.length, 5);
  assert.ok(item.emails.length >= 2);
});

test('reminders from the helper map exactly as the old Reminders.app reader did', () => {
  const todo = reminderToTodo({ ref: 'R1', title: 'Pay rent', note: '', completed: false, priority: 1, due: { y: 2026, m: 12, d: 1 } });
  assert.deepEqual([todo.title, todo.due, todo.priority, todo.completed], ['Pay rent', { y: 2026, m: 12, d: 1 }, 1, false]);
});

// ---------- Reminders sink on the helper ----------
import { RemindersSink, listReminderLists } from '../src/sinks/reminders.js';

test('reminders: read maps to Palm to-dos, and a missing list is null (not "everything deleted")', async () => {
  withAnswers({ 'read:reminders': { exists: true, reminders: [{ ref: 'R1', title: 'Pay rent', note: 'n', completed: false, priority: 1, due: { y: 2026, m: 12, d: 1 } }] } });
  const sink = new RemindersSink({ listName: 'Palm' }, null, console);
  const [r] = await sink.fetchAll();
  assert.deepEqual([r.ref, r.uid, r.item.title, r.item.due, r.item.priority], ['R1', 'R1', 'Pay rent', { y: 2026, m: 12, d: 1 }, 1]);
  withAnswers({ 'read:reminders': { exists: false, reminders: [] } });
  assert.equal(await sink.fetchAll(), null);
});

test('reminders: apply sends the Mac priority and list name, and returns the item as the Mac will hold it', async () => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jpilot-mac-sync-log-')), 'jobs.log');
  withAnswers({ 'apply:reminders': { results: [{ id: 'a', ok: true, ref: 'R9' }, { id: 'b', ok: true }] } });
  process.env.CLIE_FAKE_HELPER_LOG = log;
  const sink = new RemindersSink({ listName: 'Palm' }, null, console);
  const out = await sink.apply([
    { id: 'a', op: 'put', item: { title: 'Buy milk', note: '', due: null, completed: false, priority: 3 } },
    { id: 'b', op: 'delete', ref: 'R2' },
  ]);
  delete process.env.CLIE_FAKE_HELPER_LOG;
  const job = JSON.parse(fs.readFileSync(log, 'utf8').trim());
  assert.deepEqual([job.mode, job.kind, job.name], ['apply', 'reminders', 'Palm']);
  assert.equal(job.ops[0].item.priority, 5); // Palm priority 3 (normal) is Reminders priority 5
  assert.equal(job.ops[1].ref, 'R2');
  assert.equal(out[0].macItem.title, 'Buy milk');
  assert.equal(out[1].macItem, undefined);
});

test('reminders: a list of names comes from the helper, one per name', async () => {
  withAnswers({ lists: { reminderLists: [{ title: 'Palm' }, { title: 'Home' }, { title: 'Palm' }] } });
  assert.deepEqual(await listReminderLists(), ['Palm', 'Home']);
});

test('reminders: denied access is an error, never an empty list', async () => {
  withAnswers({ 'read:reminders': { error: { code: 'access', message: 'Reminders access has not been granted', status: 'denied' } } });
  await assert.rejects(new RemindersSink({ listName: 'Palm' }, null, console).fetchAll(), (e) => e.code === 'access');
});
