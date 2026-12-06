// Debug aids kept in the app folder:
//   debug.json    { dryRun }: the "dry run" switch on the Debug tab. While on, every sync reads
//                 everything and logs what it would change, but writes nothing (J-Pilot, the
//                 Mac, sync memory). It survives restarts.
//   events.jsonl  every log line (debug, info, warnings, errors), one JSON object per line,
//                 rotated at 2 MB (events.jsonl.1 is the previous file).
import fs from 'node:fs';
import path from 'node:path';
import { APP_DIR } from './config.js';

const FLAGS = path.join(APP_DIR, 'debug.json');
const EVENTS = path.join(APP_DIR, 'events.jsonl');
const OLD = `${EVENTS}.1`;
const MAX_BYTES = 2 * 1024 * 1024;
const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };

export function readDryRun() {
  try {
    return JSON.parse(fs.readFileSync(FLAGS, 'utf8')).dryRun === true;
  } catch {
    return false;
  }
}

export function writeDryRun(on) {
  fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${FLAGS}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ dryRun: !!on }));
  fs.renameSync(tmp, FLAGS);
  return !!on;
}

/** Append one event. Never throws: a full disk mustn't stop a sync. */
export function appendEvent(level, text, at = new Date()) {
  try {
    fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
    if (fs.existsSync(EVENTS) && fs.statSync(EVENTS).size > MAX_BYTES) fs.renameSync(EVENTS, OLD);
    fs.appendFileSync(EVENTS, `${JSON.stringify({ at: at.toISOString(), level, text: String(text) })}\n`);
  } catch {}
}

const parse = (file) => {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return []; // a half-written last line
        }
      });
  } catch {
    return [];
  }
};

/** Oldest first. `level` is the lowest level to include. */
export function readEvents({ level = 'debug', limit = 500 } = {}) {
  const min = LEVELS[level] ?? 0;
  const all = [...parse(OLD), ...parse(EVENTS)].filter((e) => (LEVELS[e.level] ?? 1) >= min);
  return { total: all.length, entries: limit ? all.slice(-limit) : all };
}

/** The whole log as text, newest last, behind a header describing the setup. */
export function exportText(header) {
  const { entries } = readEvents({ limit: 0 });
  const lines = entries.map((e) => `${e.at} ${e.level.toUpperCase().padEnd(5)} ${e.text.replace(/\n/g, '\n      ')}`);
  return `${header}\n\n${lines.join('\n')}\n`;
}

export function clearEvents() {
  for (const f of [EVENTS, OLD]) fs.rmSync(f, { force: true });
}
