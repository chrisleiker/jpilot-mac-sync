import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// APP_DIR comes from JPILOT_MAC_SYNC_HOME, so point it at a scratch folder before the modules load.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jpilot-mac-sync-debug-'));
process.env.JPILOT_MAC_SYNC_HOME = home;
const { readDryRun, writeDryRun, appendEvent, readEvents, exportText, clearEvents } = await import('../src/debug.js');

test('the dry-run switch persists and defaults to off', () => {
  assert.equal(readDryRun(), false);
  writeDryRun(true);
  assert.equal(readDryRun(), true);
  writeDryRun(false);
  assert.equal(readDryRun(), false);
});

test('events are kept with their level, filtered and exported', () => {
  clearEvents();
  appendEvent('debug', 'detail');
  appendEvent('info', 'hello');
  appendEvent('warn', 'careful');
  appendEvent('error', 'boom\nsecond line');
  assert.equal(readEvents().total, 4);
  assert.deepEqual(readEvents({ level: 'warn' }).entries.map((e) => e.text), ['careful', 'boom\nsecond line']);
  assert.equal(readEvents({ level: 'error' }).entries.length, 1);
  const text = exportText('# header');
  assert.match(text, /^# header/);
  assert.match(text, /ERROR boom\n {6}second line/);
  clearEvents();
  assert.equal(readEvents().total, 0);
});

test('a damaged last line is skipped, not fatal', () => {
  clearEvents();
  appendEvent('info', 'ok');
  fs.appendFileSync(path.join(home, 'events.jsonl'), '{"at":"2026-');
  assert.equal(readEvents().entries.length, 1);
});
