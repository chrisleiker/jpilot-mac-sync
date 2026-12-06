// Config loading: every target uses this Mac's own apps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const platform = (name, fn) => {
  const real = process.platform;
  Object.defineProperty(process, 'platform', { value: name });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', { value: real }); }
};
const write = (cfg) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jpilot-mac-sync-cfg-')), 'config.json');
  fs.writeFileSync(file, JSON.stringify(cfg));
  return file;
};
const todo = (extra = {}) => ({ id: 't', kind: 'reminders', source: 'ToDoDB', listName: 'L', ...extra });

test('a to-do target means Reminders on this Mac, and needs a Mac', () => {
  const file = write({ targets: [todo()] });
  assert.doesNotThrow(() => platform('darwin', () => loadConfig(file)));
  assert.throws(() => platform('linux', () => loadConfig(file)), /only exists on a Mac/);
});

test('a target with a server account is refused', () => {
  assert.throws(() => platform('darwin', () => loadConfig(write({ targets: [todo({ account: 'nc' })] }))), /"account" is not supported/);
});

test('an old "accounts" section is ignored', () => {
  const cfg = platform('darwin', () => loadConfig(write({ accounts: { icloud: { provider: 'icloud' } }, targets: [todo()] })));
  assert.equal(cfg.accounts, undefined);
});

test('the shipped example config loads', () => {
  const text = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.doesNotThrow(() => platform('darwin', () => loadConfig(write(text))));
});
