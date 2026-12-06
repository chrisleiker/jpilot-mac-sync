// Runs the native helper (native/jpilot-mac-sync-helper), which reads the Mac's own Calendar, Reminders
// and Contacts through Apple's EventKit and Contacts frameworks. One short-lived process per job:
// a job file in, one JSON document out, the same shape as the old Reminders script.
//
// The privacy permission belongs to whatever started this process (the login agent, or Terminal),
// because the helper is its child. JPILOT_MAC_SYNC_HELPER substitutes another program, as tests do.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export const helperPath = () => process.env.JPILOT_MAC_SYNC_HELPER || path.join(ROOT, 'native', 'bin', 'jpilot-mac-sync-helper');
export const helperAvailable = () => fs.existsSync(helperPath());

/** An error the helper reported: `code` is "access", "ambiguous", "usage" or "contacts". */
export class HelperError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'HelperError';
    this.code = code;
    Object.assign(this, details);
  }
}

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export async function runHelper(job, { timeoutMs = 5 * 60 * 1000 } = {}) {
  const bin = helperPath();
  if (!fs.existsSync(bin)) {
    throw new HelperError('missing', `The Mac helper isn't built (${bin}). Run ./setup.sh; it needs the Xcode Command Line Tools (xcode-select --install).`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jpilot-mac-sync-helper-'));
  const file = path.join(dir, 'job.json');
  fs.writeFileSync(file, JSON.stringify(job));
  try {
    let stdout;
    try {
      ({ stdout } = await run(bin, [file], { maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs }));
    } catch (err) {
      const reported = parse(err.stdout ?? '')?.error;
      if (reported) throw new HelperError(reported.code, reported.message, reported);
      throw new HelperError('failed', `The Mac helper failed: ${err.stderr?.toString().trim() || err.message}`);
    }
    const res = parse(stdout);
    if (!res) throw new HelperError('failed', 'The Mac helper returned something that is not JSON.');
    if (res.error) throw new HelperError(res.error.code, res.error.message, res.error);
    return res;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** { events, reminders, contacts }: "fullAccess" / "authorized" when granted. */
export const helperStatus = () => runHelper({ mode: 'status' });
/** Ask for what is missing (a prompt appears for whichever program started us). */
export const helperAuthorize = () => runHelper({ mode: 'authorize' }, { timeoutMs: 10 * 60 * 1000 });
