// J-Pilot runs the HotSync, jpilot-mac-sync connects it to the Mac (src/jpilot.js, src/merge.js).
// The Mac side is the stand-in helper (test/fixtures/fake-helper.mjs); J-Pilot's data folder is
// built from J-Pilot's own empty Date Book (test/fixtures/jpilot/DatebookDB.pdb).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep backups and sync memory away from the real app folder; config.js reads this on import.
process.env.JPILOT_MAC_SYNC_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'jpilot-mac-sync-jpilot-home-'));
const pdb = (await import('palm-pdb')).default;
const { readPc3, pc3Record, jpilotView, JPilotDevice, wireChanges, jpilotStage, jpilotStaged, jpilotCommit, RT } = await import('../src/jpilot.js');
const { mergeItems } = await import('../src/merge.js');
const { parseDb } = await import('../src/sources.js');
const { buildRawRecord } = await import('../src/palmwrite.js');

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-helper.mjs', import.meta.url));
const TEMPLATE = fs.readFileSync(fileURLToPath(new URL('./fixtures/jpilot/DatebookDB.pdb', import.meta.url)));
const APPINFO = parseDb(TEMPLATE, 'DatebookDB', 'datebook', { encoding: 'cp1252' }).db.appInfo;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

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

const GRANTED = { events: 'fullAccess', reminders: 'fullAccess', contacts: 'authorized' };
const day = (y, m, d, h = 0, mi = 0) => ({ y, m, d, h, mi });
const rawEvent = (over = {}) => ({
  uid: 'U1', ref: 'E1', title: 'Lunch', notes: 'bring cash', location: 'Cafe', allDay: false,
  start: day(2026, 11, 21, 12, 0), end: day(2026, 11, 21, 13, 30), lastDay: day(2026, 11, 21, 13, 30),
  alarms: [-15], ruleCount: 0, ...over,
});
const mac = (events, apply = null) =>
  withAnswers({
    lists: { status: GRANTED, calendars: [{ id: 'id-Palm', title: 'Palm', source: 'iCloud', sourceType: 'calDAV', writable: true, subscribed: false, immutable: false }] },
    'read:calendar': { exists: true, window: { fromYear: 1970, toYear: 2031 }, events },
    ...(apply ? { 'apply:calendar': { results: apply } } : {}),
  });

const target = { id: 'palm-calendar', kind: 'calendar', source: 'DatebookDB', direction: 'two-way', conflict: 'duplicate', calendarName: 'Palm', enabled: true, deleteMissing: true, filter: { includePrivate: true } };
const cfg = { palm: { encoding: 'cp1252', purgeDeleted: true }, accounts: {}, targets: [target, { id: 'memos', kind: 'notes', source: 'MemoDB', direction: 'two-way', enabled: true, account: 'nc' }] };

const palmEvent = (over = {}) => ({
  private: false, category: 'Unfiled', summary: 'Lunch', note: 'bring cash',
  date: { y: 2026, m: 11, d: 21 }, start: { h: 12, m: 0 }, end: { h: 13, m: 30 }, alarm: { value: 15, unit: 'M' }, recurrence: null, exdates: [], ...over,
});
const record = (item, uniqueId) => buildRawRecord('datebook', item, { appInfo: APPINFO, encoding: 'cp1252', uniqueId });

/** Writes J-Pilot's Date Book: `records` as the Clie last sent them, `pc3` as desktop edits. */
function writeJPilot(dir, records = [], pc3 = []) {
  const db = pdb.RawPdbDatabase.from(TEMPLATE);
  db.records.push(...records);
  fs.writeFileSync(path.join(dir, 'DatebookDB.pdb'), db.serialize());
  fs.writeFileSync(path.join(dir, 'DatebookDB.pc3'), Buffer.concat(pc3));
}
const decode = (change, uniqueId = 1) => {
  const r = new pdb.RawPdbRecord();
  r.entry.uniqueId = uniqueId;
  r.data = Buffer.from(change.data, 'base64');
  const db = pdb.RawPdbDatabase.from(TEMPLATE);
  db.records.push(r);
  return [...parseDb(db.serialize(), 'DatebookDB', 'datebook', { encoding: 'cp1252' }).items.values()][0];
};
const jpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jpilot-'));
const entry = (state) => Object.entries(state.targets[target.id].items);

// ---------- .pc3 files and what J-Pilot shows ----------

test('pc3: records read back as written', () => {
  const buf = Buffer.concat([pc3Record({ rt: RT.NEW_PC_REC, uniqueId: 3, attrib: 0x12, data: Buffer.from('abc') }), pc3Record({ rt: RT.DELETED_PALM_REC, uniqueId: 9, data: Buffer.from('x') })]);
  assert.deepEqual(readPc3(buf).map(({ rt, uniqueId, attrib, data }) => [rt, uniqueId, attrib, data.toString()]), [[103, 3, 0x12, 'abc'], [102, 9, 0, 'x']]);
  assert.throws(() => readPc3(buf.subarray(0, 22)), /truncated/);
  assert.throws(() => readPc3(buf.subarray(0, 30)), /bad .pc3 header/);
});

test('view: desktop edits are applied over the Clie copy, the way J-Pilot shows them', () => {
  const db = pdb.RawPdbDatabase.from(TEMPLATE);
  db.records.push(record(palmEvent({ summary: 'Keep' }), 100), record(palmEvent({ summary: 'Edit me' }), 200), record(palmEvent({ summary: 'Delete me' }), 300));
  const data = (s) => record(palmEvent({ summary: s }), 0).data;
  const pc3 = Buffer.concat([
    pc3Record({ rt: RT.MODIFIED_PALM_REC, uniqueId: 200, data: data('Edit me') }),
    pc3Record({ rt: RT.REPLACEMENT_PALM_REC, uniqueId: 200, attrib: 0x10, data: data('Edited') }),
    pc3Record({ rt: RT.DELETED_PALM_REC, uniqueId: 300, data: data('Delete me') }),
    pc3Record({ rt: RT.NEW_PC_REC, uniqueId: 5, data: data('Typed in J-Pilot') }),
    pc3Record({ rt: RT.DELETED_PC_REC, uniqueId: 6, data: data('Cancelled') }),
    pc3Record({ rt: RT.NEW_PC_REC, uniqueId: 100, data: data('Clashing ID') }),
  ]);
  const { raw, desktopNew, skipped } = jpilotView(db.serialize(), pc3);
  const items = [...parseDb(raw.serialize(), 'DatebookDB', 'datebook', { encoding: 'cp1252' }).items.values()];
  assert.deepEqual(items.map((i) => [i.uniqueId, i.summary, i.private]), [[100, 'Keep', false], [200, 'Edited', true], [5, 'Typed in J-Pilot', false]]);
  assert.deepEqual([...desktopNew], [5]);
  assert.deepEqual(skipped, [100]);
});

test('device: writes are recorded, never made; a new record gets a placeholder ID', async () => {
  const dir = jpDir();
  writeJPilot(dir, [record(palmEvent(), 42)]);
  const before = fs.readFileSync(path.join(dir, 'DatebookDB.pdb'));
  const device = new JPilotDevice(dir);
  const w = await device.openWritable('DatebookDB');
  const id = await w.write(record(palmEvent({ summary: 'New' }), 0));
  await w.write(record(palmEvent({ summary: 'Changed' }), 42));
  await w.close();
  assert.ok(device.isPlaceholder(id));
  assert.deepEqual(fs.readFileSync(path.join(dir, 'DatebookDB.pdb')), before);
  const wire = wireChanges(device.changes);
  assert.deepEqual(wire.map((c) => [c.key, c.op, c.uniqueId]), [['c1', 'new', undefined], ['c2', 'modify', 42]]);
  assert.equal(decode(wire[1]).summary, 'Changed');
});

// ---------- field merge ----------

test('merge: different fields changed on each side are combined', () => {
  const base = palmEvent();
  const r = mergeItems('calendar', base, palmEvent({ summary: 'Late lunch' }), palmEvent({ note: 'bring card' }));
  assert.equal(r.clash, undefined);
  assert.deepEqual([r.item.summary, r.item.note], ['Late lunch', 'bring card']);
});

test('merge: the same field changed differently is a clash; changed the same way is not', () => {
  assert.deepEqual(mergeItems('calendar', palmEvent(), palmEvent({ summary: 'A' }), palmEvent({ summary: 'B' })).clash, ['summary']);
  assert.equal(mergeItems('calendar', palmEvent(), palmEvent({ summary: 'A' }), palmEvent({ summary: 'A' })).item.summary, 'A');
  assert.deepEqual(mergeItems('calendar', palmEvent(), palmEvent({ start: { h: 9, m: 0 } }), palmEvent({ date: { y: 2026, m: 11, d: 22 } })).clash, ['date+start+end']);
  assert.deepEqual(mergeItems('calendar', null, palmEvent(), palmEvent()).clash, ['(no base)']);
});

test('merge: contacts merge phones and e-mails one by one, within the Palm\'s five slots', () => {
  const c = (over = {}) => ({ firstName: 'Ada', lastName: 'L', company: '', title: '', phones: [{ type: 'mobile', value: '555-0100' }], emails: ['ada@example.com'], mainPhone: 'mobile', address: {}, custom: [], note: '', category: 'Unfiled', private: false, ...over });
  const r = mergeItems('contacts', c(), c({ phones: [{ type: 'mobile', value: '555-0100' }, { type: 'work', value: '555-0200' }] }), c({ emails: ['ada@example.com', 'ada@work.example'] }));
  assert.deepEqual(r.item.phones.map((p) => p.value), ['555-0100', '555-0200']);
  assert.deepEqual(r.item.emails, ['ada@example.com', 'ada@work.example']);
  // Removed on the Clie, retyped on the Mac: a clash.
  assert.deepEqual(mergeItems('contacts', c(), c({ phones: [] }), c({ phones: [{ type: 'home', value: '555-0100' }] })).clash, ['phones']);
  const many = (n) => Array.from({ length: n }, (_, i) => ({ type: 'other', value: `555-01${i}0` }));
  assert.deepEqual(mergeItems('contacts', c(), c({ phones: many(3) }), c({ emails: ['a@x', 'b@x', 'c@x'] })).clash, ['phones+emails (more than the Palm holds)']);
});

// ---------- stage -> staged -> HotSync -> commit ----------

/** A Mac event staged, applied by J-Pilot as ID 7, then given ID 0x4a3b2c by the Clie. */
async function firstSync() {
  const dir = jpDir();
  writeJPilot(dir);
  const state = { version: 1, targets: {} };
  mac([rawEvent()]);
  const stage = await jpilotStage({ cfg, state, dir, log: quiet });
  assert.deepEqual(stage.changes.map((c) => [c.op, c.db]), [['new', 'DatebookDB']]);
  const ack = jpilotStaged({ state, applied: [{ key: 'c1', ok: true, uniqueId: 7 }], log: quiet });
  assert.deepEqual(ack, { recorded: 1, failed: 0, unanswered: 0 });
  assert.deepEqual(entry(state).map(([k, e]) => [k, e.pending, e.ref]), [['DatebookDB:7', true, 'E1']]);
  return { dir, state, data: stage.changes[0].data };
}

/** The HotSync: J-Pilot's copy now matches the Clie, which holds `records`; no desktop edits left. */
const hotsync = (dir, records) => writeJPilot(dir, records);
const REAL = 0x4a3b2c;

test('flow: a Mac event reaches J-Pilot once, and keeps its link when the Clie gives it a new ID', async () => {
  const { dir, state, data } = await firstSync();
  assert.equal(decode({ data }).summary, 'Lunch');

  // "Sync with Mac now" again before the HotSync: J-Pilot shows the record as a desktop edit, nothing new to stage.
  const r = record(palmEvent(), 0);
  writeJPilot(dir, [], [pc3Record({ rt: RT.NEW_PC_REC, uniqueId: 7, data: r.data })]);
  mac([rawEvent()]);
  assert.equal((await jpilotStage({ cfg, state, dir, log: quiet })).changes.length, 0);

  hotsync(dir, [record(palmEvent(), REAL)]);
  const jobs = mac([rawEvent()]);
  const commit = await jpilotCommit({ cfg, state, dir, log: quiet });
  assert.equal(commit.failures, 0);
  assert.equal(commit.pending, 0);
  assert.deepEqual(entry(state).map(([k, e]) => [k, e.pending, e.ref]), [[`DatebookDB:${REAL}`, undefined, 'E1']]);
  assert.ok(!jobs().some((j) => j.mode === 'apply'), 'nothing goes back to the Mac');
});

test('flow: a record still waiting for its HotSync is not deleted on the Mac', async () => {
  const { dir, state } = await firstSync();
  hotsync(dir, []); // the HotSync never carried it
  mac([rawEvent()]);
  const commit = await jpilotCommit({ cfg, state, dir, log: quiet });
  assert.equal(commit.pending, 1);
  assert.equal(entry(state).length, 1);
  // A second commit without it: it never reached the Clie, so the link is dropped and the Mac's event is staged again.
  mac([rawEvent()]);
  await jpilotCommit({ cfg, state, dir, log: quiet });
  assert.equal(entry(state).length, 0);
  mac([rawEvent()]);
  assert.deepEqual((await jpilotStage({ cfg, state, dir, log: quiet })).changes.map((c) => c.op), ['new']);
});

test('flow: edits to different fields on the Clie and the Mac are merged, and the merge reaches both', async () => {
  const { dir, state } = await firstSync();
  hotsync(dir, [record(palmEvent(), REAL)]);
  mac([rawEvent()]);
  await jpilotCommit({ cfg, state, dir, log: quiet });

  // Clie: new title. Mac: new note.
  hotsync(dir, [record(palmEvent({ summary: 'Late lunch' }), REAL)]);
  const jobs = mac([rawEvent({ notes: 'bring card' })], [{ id: `DatebookDB:${REAL}`, ok: true, ref: 'E1' }]);
  const commit = await jpilotCommit({ cfg, state, dir, log: quiet });
  assert.equal(commit.failures, 0);
  const sent = jobs().find((j) => j.mode === 'apply').ops[0];
  assert.equal(sent.ref, 'E1');
  assert.equal(sent.item.title, 'Late lunch'); // the Clie's change goes to the Mac...
  assert.equal(sent.item.notes, undefined); // ...and the Mac's note is left as it is

  // The next stage brings the merged version (now on the Mac) to the Clie.
  mac([rawEvent({ title: 'Late lunch', notes: 'bring card' })]);
  const stage = await jpilotStage({ cfg, state, dir, log: quiet });
  assert.deepEqual(stage.changes.map((c) => [c.op, c.uniqueId]), [['modify', REAL]]);
  assert.deepEqual([decode(stage.changes[0]).summary, decode(stage.changes[0]).note], ['Late lunch', 'bring card']);
});

test('flow: the same field changed on both sides keeps both versions', async () => {
  const { dir, state } = await firstSync();
  hotsync(dir, [record(palmEvent(), REAL)]);
  mac([rawEvent()]);
  await jpilotCommit({ cfg, state, dir, log: quiet });

  hotsync(dir, [record(palmEvent({ summary: 'Clie title' }), REAL)]);
  // The stand-in answers every read the same way, so it already shows E9, the event the write creates.
  const jobs = mac([rawEvent({ title: 'Mac title' }), rawEvent({ ref: 'E9', uid: 'U9', title: 'Clie title' })], [{ id: `DatebookDB:${REAL}`, ok: true, ref: 'E9' }]);
  await jpilotCommit({ cfg, state, dir, log: quiet });
  const sent = jobs().find((j) => j.mode === 'apply').ops[0];
  assert.equal(sent.ref, null, "the Clie's version is a new Mac event");
  assert.equal(entry(state)[0][1].ref, 'E9');

  // E1 (the Mac's version) is no longer linked, so the next stage copies it to the Clie as a new record.
  mac([rawEvent({ title: 'Mac title' }), rawEvent({ ref: 'E9', uid: 'U9', title: 'Clie title' })]);
  const stage = await jpilotStage({ cfg, state, dir, log: quiet });
  assert.deepEqual(stage.changes.map((c) => [c.op, decode(c).summary]), [['new', 'Mac title']]);
});

test('flow: a change J-Pilot could not make is planned again; an unanswered stage is re-checked', async () => {
  const { dir, state } = await firstSync();
  hotsync(dir, [record(palmEvent(), REAL)]);
  mac([rawEvent()]);
  await jpilotCommit({ cfg, state, dir, log: quiet });

  mac([rawEvent({ title: 'Moved' })]);
  const stage = await jpilotStage({ cfg, state, dir, log: quiet });
  assert.deepEqual(stage.changes.map((c) => c.op), ['modify']);
  jpilotStaged({ state, applied: [{ key: 'c1', ok: false, error: 'J-Pilot could not write the record' }], log: quiet });
  mac([rawEvent({ title: 'Moved' })]);
  assert.deepEqual((await jpilotStage({ cfg, state, dir, log: quiet })).changes.map((c) => c.op), ['modify'], 'planned again');

  // No answer at all this time: the next request undoes the change in the sync memory and plans it again.
  mac([rawEvent({ title: 'Moved' })]);
  assert.deepEqual((await jpilotStage({ cfg, state, dir, log: quiet })).changes.map((c) => c.op), ['modify']);
});

test('flow: a dry run reports what it would stage and changes nothing', async () => {
  const dir = jpDir();
  writeJPilot(dir);
  const state = { version: 1, targets: {} };
  mac([rawEvent(), rawEvent({ ref: 'E2', uid: 'U2', title: 'Dentist' })]);
  const r = await jpilotStage({ cfg, state, dir, log: quiet, dryRun: true });
  assert.deepEqual([r.changes.length, r.wouldStage], [0, 2]);
  assert.match(r.summary, /2 Mac change\(s\) would be staged/);
  assert.deepEqual(state, { version: 1, targets: {} });
});

test('flow: the Memo Pad is never staged', async () => {
  const dir = jpDir();
  writeJPilot(dir);
  mac([]);
  const r = await jpilotStage({ cfg, state: { version: 1, targets: {} }, dir, log: quiet });
  assert.ok(r.changes.every((c) => c.db !== 'MemoDB'));
});

test('first sync: the Clie\'s old records are replaced by the Mac\'s, once', async () => {
  const dir = jpDir();
  writeJPilot(dir, [record(palmEvent(), 501), record(palmEvent({ summary: 'Old copy' }), 502)]);
  const state = { version: 1, targets: {} };
  mac([rawEvent()]);
  const stage = await jpilotStage({ cfg, state, dir, log: quiet });
  assert.deepEqual(stage.replaced, { DatebookDB: 2 });
  assert.deepEqual(stage.changes.map((c) => [c.op, c.uniqueId]), [['delete', 501], ['delete', 502], ['new', undefined]]);
  jpilotStaged({ state, applied: stage.changes.map((c, i) => ({ key: c.key, ok: true, uniqueId: c.uniqueId ?? 7 + i })), log: quiet });

  // Not a first sync any more: nothing else is removed.
  writeJPilot(dir, [record(palmEvent({ summary: 'Typed on the Clie' }), 503)]);
  mac([rawEvent()]);
  assert.deepEqual((await jpilotStage({ cfg, state, dir, log: quiet })).changes.filter((c) => c.op === 'delete'), []);
});

test('first sync: palm.replaceClieOnFirstSync false adds the two together; an unreadable Mac replaces nothing', async () => {
  const dir = jpDir();
  writeJPilot(dir, [record(palmEvent({ summary: 'Old copy' }), 502)]);
  mac([rawEvent()]);
  const off = { ...cfg, palm: { ...cfg.palm, replaceClieOnFirstSync: false } };
  assert.deepEqual((await jpilotStage({ cfg: off, state: { version: 1, targets: {} }, dir, log: quiet })).changes.map((c) => c.op), ['new']);

  withAnswers({
    lists: { status: GRANTED, calendars: [{ id: 'id-Palm', title: 'Palm', source: 'iCloud', sourceType: 'calDAV', writable: true, subscribed: false, immutable: false }] },
    'read:calendar': { error: { code: 'access', message: 'Calendar access has not been granted', status: 'denied' } },
  });
  const r = await jpilotStage({ cfg, state: { version: 1, targets: {} }, dir, log: quiet });
  assert.deepEqual([r.changes.length, r.replaced], [0, {}]);
});

test('manual sync: an event typed in J-Pilot reaches the Mac before any HotSync and is not deleted when the Clie renumbers it', async () => {
  const { dir, state } = await firstSync();
  hotsync(dir, [record(palmEvent(), REAL)]);
  mac([rawEvent()]);
  await jpilotCommit({ cfg, state, dir, log: quiet });

  // Typed in J-Pilot: a desktop record with J-Pilot's temporary ID 3, no HotSync yet.
  const typed = record(palmEvent({ summary: 'Typed in J-Pilot', date: { y: 2026, m: 12, d: 24 } }), 0);
  writeJPilot(dir, [record(palmEvent(), REAL)], [pc3Record({ rt: RT.NEW_PC_REC, uniqueId: 3, data: typed.data })]);
  let jobs = mac([rawEvent(), rawEvent({ ref: 'E3', uid: 'U3', title: 'Typed in J-Pilot', start: day(2026, 12, 24, 12, 0), end: day(2026, 12, 24, 13, 30), lastDay: day(2026, 12, 24, 13, 30) })], [{ id: 'DatebookDB:3', ok: true, ref: 'E3' }]);
  await jpilotCommit({ cfg, state, dir, log: quiet });
  assert.equal(jobs().find((j) => j.mode === 'apply').ops[0].ref, null, 'created on the Mac');
  assert.equal(state.targets[target.id].items['DatebookDB:3'].pending, true);

  // The HotSync gives it a real ID; the next manual sync re-matches it and deletes nothing.
  hotsync(dir, [record(palmEvent(), REAL), record(palmEvent({ summary: 'Typed in J-Pilot', date: { y: 2026, m: 12, d: 24 } }), 0x4a3b2d)]);
  jobs = mac([rawEvent(), rawEvent({ ref: 'E3', uid: 'U3', title: 'Typed in J-Pilot', start: day(2026, 12, 24, 12, 0), end: day(2026, 12, 24, 13, 30), lastDay: day(2026, 12, 24, 13, 30) })]);
  const commit = await jpilotCommit({ cfg, state, dir, log: quiet });
  assert.equal(commit.pending, 0);
  assert.ok(!jobs().some((j) => j.mode === 'apply'), 'nothing deleted or re-created on the Mac');
  assert.equal(state.targets[target.id].items[`DatebookDB:${0x4a3b2d}`].ref, 'E3');
});
