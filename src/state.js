// Remembers what we pushed to each target so later runs can update or delete it.
// Shape: { targets: { [targetId]: { items: { [sourceId]: { hash, ref } } } } }
import fs from 'node:fs';
import path from 'node:path';
import { STATE_FILE } from './config.js';

export function loadState(file = STATE_FILE) {
  if (!fs.existsSync(file)) return { version: 1, targets: {} };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function saveState(state, file = STATE_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file); // atomic replace
}
