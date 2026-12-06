// Update check for a git checkout: is origin ahead, and fast-forward to it. Nothing here
// runs by itself; the daemon checks now and then and the settings page shows a button.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE_DIR = path.dirname(process.execPath);
// launchd gives a bare PATH; make sure node, npm and git are on it.
const ENV = { ...process.env, PATH: [NODE_DIR, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', process.env.PATH].filter(Boolean).join(':') };

const run = (cmd, args, { cwd = ROOT, timeout = 10 * 60 * 1000 } = {}) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd, env: ENV, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || stdout || err.message).toString().trim().split('\n').slice(-6).join('\n'))) : resolve(stdout.toString())
    )
  );
const git = (...args) => run('/usr/bin/git', args, { timeout: 60 * 1000 });

/**
 * What origin has that this checkout doesn't. `canApply` is false (with `reason`) when the
 * checkout has local edits or its own commits, so an update never overwrites them.
 */
export async function checkForUpdate({ fetch = true } = {}) {
  if (!fs.existsSync(path.join(ROOT, '.git'))) return { supported: false, reason: 'This copy of jpilot-mac-sync isn\'t a git checkout, so it can\'t update itself.' };
  try {
    if (fetch) await git('fetch', '--quiet');
    const out = (...a) => git(...a).then((s) => s.trim());
    const [branch, current, latest, behind, ahead, status] = await Promise.all([
      out('rev-parse', '--abbrev-ref', 'HEAD'),
      out('rev-parse', '--short', 'HEAD'),
      out('rev-parse', '--short', '@{u}'),
      out('rev-list', '--count', 'HEAD..@{u}').then(Number),
      out('rev-list', '--count', '@{u}..HEAD').then(Number),
      out('status', '--porcelain', '--untracked-files=no'),
    ]);
    const commits = behind
      ? (await out('log', '--format=%h\t%s', '-n', '20', 'HEAD..@{u}')).split('\n').map((l) => ({ hash: l.split('\t')[0], subject: l.split('\t')[1] }))
      : [];
    const dirty = status !== '';
    const reason = !behind ? null : dirty ? 'This copy has local edits; commit or discard them first.' : ahead ? 'This copy has commits that aren\'t on GitHub, so it can\'t fast-forward.' : null;
    return { supported: true, branch, current, latest, behind, ahead, dirty, commits, canApply: behind > 0 && !reason, reason, checkedAt: new Date() };
  } catch (err) {
    return { supported: true, error: err.message, checkedAt: new Date() };
  }
}

/**
 * Fast-forward to origin, then reinstall dependencies if they changed. If that fails the
 * checkout is put back where it was. The caller restarts the daemon afterwards.
 */
export async function applyUpdate(log) {
  const info = await checkForUpdate();
  if (info.error) throw new Error(`Couldn't check for updates: ${info.error}`);
  if (!info.canApply) throw new Error(info.reason ?? 'Already up to date.');

  const before = (await git('rev-parse', 'HEAD')).trim();
  const changed = (await git('diff', '--name-only', 'HEAD', '@{u}')).split('\n').filter(Boolean);
  await git('merge', '--ff-only', '@{u}');
  log.info(`Updated ${info.current} -> ${info.latest} (${changed.length} files).`);
  try {
    const npm = path.join(NODE_DIR, 'npm');
    if (changed.some((f) => f === 'package.json' || f === 'package-lock.json')) {
      log.info('Installing dependencies…');
      await run(npm, ['install', '--no-audit', '--no-fund']);
    }
    if (changed.some((f) => f.startsWith('vendor/palm-sync/'))) {
      log.info('Rebuilding palm-sync…');
      const cwd = path.join(ROOT, 'vendor', 'palm-sync');
      await run(npm, ['install', '--no-audit', '--no-fund'], { cwd });
      await run(path.join(NODE_DIR, 'npx'), ['tsc'], { cwd });
    }
  } catch (err) {
    await git('reset', '--hard', before);
    throw new Error(`The update failed and was rolled back to ${info.current}. Run ./setup.sh to repair if it doesn't start.\n${err.message}`);
  }
  return { from: info.current, to: info.latest, files: changed.length };
}
