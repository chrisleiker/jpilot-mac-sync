#!/usr/bin/env node
// jpilot-mac-sync: keeps J-Pilot's Date Book, Address Book and To Do List in step with the Mac's
// Calendar, Contacts and Reminders. J-Pilot runs the HotSync; its Mac Sync plugin calls this daemon.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { loadConfig, reloadConfig, DEFAULT_CONFIG } from './config.js';
import { checkForUpdate, applyUpdate } from './update.js';
import { serveControl, askDaemon } from './control.js';
import { createWatchdog } from './watchdog.js';
import { latestBackup, loadBackup, pruneBackups } from './backups.js';
import { readDryRun, writeDryRun, appendEvent } from './debug.js';
import { runTargets, selectTargets } from './engine.js';
import { stageMac } from './twoway.js';
import { parseItems } from './sources.js';
import { eventToICS, contactToVCard } from './formats.js';
import { loadState, saveState } from './state.js';
import { serveWeb } from './web.js';
import { webRoutes } from './settings.js';
import { helperAvailable, helperStatus, helperAuthorize } from './helper.js';
import { JPILOT_PROTOCOL, defaultJPilotDir, jpilotStage, jpilotStaged, jpilotCommit, backupJPilot } from './jpilot.js';

const USAGE = `Usage: jpilot-mac-sync <command> [options]

Commands:
  watch                Stay running; answer the J-Pilot plugin's Sync with Mac
  status | restage | reload | pause | resume | off | on
                       Talk to the running "watch" daemon
  permissions          Ask macOS for Calendar, Reminders and Contacts access (Mac helper)
  jpilot-check         Ask the daemon what a J-Pilot stage
                       and commit would change, without changing anything
  jpilot-allow-deletes Let the next J-Pilot sync make
                       deletions the mass-delete safety net would block (once only)
  ui                   Open the settings page of the running "watch" daemon
  replay [backupDir]   Push a saved backup to the Mac again (Clie -> Mac only)
  export <outDir> [backupDir]
                       Write .ics/.vcf/.json files from a backup for inspection
  forget <targetId>    Forget sync state for a target (does not touch the Mac)

Options:
  --config <file>      Config file (default: ${DEFAULT_CONFIG})
  --only <id,id>       Only run these targets
  --dry-run            Show what would change on both sides without writing
  --allow-mass-delete  Allow deleting more than half of a target's items
  --print              With ui: print the page's address instead of opening it
  --verbose            More logging`;

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') opts.config = argv[++i];
    else if (a === '--only') opts.only = argv[++i].split(',');
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--allow-mass-delete') opts.allowMassDelete = true;
    else if (a === '--verbose') opts.verbose = true;
    else if (a === '--print') opts.print = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else opts._.push(a);
  }
  return opts;
}

function makeLog(verbose) {
  const ts = () => new Date().toLocaleTimeString();
  const recent = []; // the last lines, for the settings page
  const keep = (level, m) => {
    recent.push({ at: new Date(), level, text: m });
    if (recent.length > 300) recent.shift();
    appendEvent(level, m);
  };
  return {
    recent,
    debug: (m) => (appendEvent('debug', m), verbose && console.log(`${ts()}  ${m}`)),
    info: (m) => (keep('info', m), console.log(`${ts()}  ${m}`)),
    warn: (m) => (keep('warn', m), console.warn(`${ts()}  WARN ${m}`)),
    error: (m) => (keep('error', m), console.error(`${ts()}  ERROR ${m}`)),
  };
}

const pendingCount = (staged) => [...staged.values()].reduce((n, s) => n + s.ops.length, 0);

/** Serializes work that touches the shared state (staging, HotSync, pushing). */
function makeLock() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const [cmd, ...args] = opts._;
  if (!cmd || opts.help) return console.log(USAGE);
  const log = makeLog(opts.verbose);
  const cfg = loadConfig(opts.config);
  const { only, allowMassDelete } = opts;
  // The Debug tab's switch makes one-shot syncs dry runs too, so a forgotten switch can't surprise anyone.
  const dryRun = opts.dryRun || (cmd === 'replay' && readDryRun());
  if (dryRun && !opts.dryRun) log.warn('Dry run is switched on (Debug tab): nothing will be written. Switch it off there to sync for real.');
  process.on('uncaughtException', (err) => (log.error(`Uncaught error: ${err.stack ?? err.message}`), process.exit(1)));
  process.on('unhandledRejection', (err) => log.error(`Unhandled error: ${err?.stack ?? err}`));

  switch (cmd) {
    case 'watch': {
      const configFile = opts.config ?? DEFAULT_CONFIG;
      const state = loadState();
      const lock = makeLock();
      const daemon = { startedAt: new Date(), paused: false, off: false, dryRun: readDryRun(), lastRestage: null, update: null };
      const workState = () => (daemon.dryRun ? structuredClone(state) : state);
      if (daemon.dryRun) log.warn('Dry run is on (Debug tab): syncs will log what they would change and write nothing.');
      let staged = new Map();
      let closeControl = () => {};
      let web = null;
      let loadedText = fs.readFileSync(configFile, 'utf8'); // to skip reloading our own saves twice

      // A stuck daemon exits so launchd (KeepAlive) starts a fresh one.
      const dog = createWatchdog({ limits: () => ({ hotsyncMinutes: cfg.palm.hotsyncTimeoutMinutes, macMinutes: cfg.palm.macTimeoutMinutes }) });
      const locked = (kind, fn) =>
        lock(async () => {
          dog.begin(kind);
          try {
            return await fn();
          } finally {
            dog.end();
          }
        });
      setInterval(() => {
        const why = dog.check();
        if (!why) return;
        log.error(`Watchdog: ${why}. Exiting so the daemon restarts.`);
        closeControl();
        process.exit(1);
      }, 30000);

      // A preview of what the next Sync with Mac would bring into J-Pilot: at startup, after a
      // config change, and on request (the settings page's "Re-read now"). The sync itself reads
      // the Mac afresh (jpilotStage), so nothing here goes stale.
      const restage = (why) =>
        locked('mac', async () => {
          try {
            staged = await stageMac({ cfg, state: workState(), only, log, allowMassDelete, dryRun: daemon.dryRun });
            if (!daemon.dryRun) saveState(state);
            const failed = [...staged].filter(([, v]) => v.failed).map(([id]) => id);
            daemon.lastRestage = { at: new Date(), ok: !failed.length, why, error: failed.length ? `couldn't read ${failed.join(', ')} (see the log)` : undefined };
          } catch (err) {
            daemon.lastRestage = { at: new Date(), ok: false, why, error: err.message };
            log.error(err.message);
          }
          return pendingCount(staged);
        });
      // Unlocked; callers hold the lock.
      const applyConfigNow = () => {
        const text = fs.readFileSync(configFile, 'utf8');
        const restart = reloadConfig(cfg, configFile);
        loadedText = text;
        log.info(`Reloaded ${configFile} (${cfg.targets.length} targets).`);
        if (restart.length) log.warn(`Changed ${restart.join(', ')}: restart the daemon for that to take effect.`);
        staged = new Map(); // targets may have changed; restage below
        return { targets: cfg.targets.map((t) => t.id), restartNeeded: restart };
      };
      const applyConfig = () => locked('mac', async () => applyConfigNow());
      const reload = () => applyConfig().then(async (r) => ({ ...r, pending: await restage('reload') }));

      // Looks for a newer version on GitHub now and then; installing it is always the user's click.
      const checkUpdate = async () => {
        daemon.update = await checkForUpdate();
        if (daemon.update.error) log.warn(`Update check failed: ${daemon.update.error}`);
        else if (daemon.update.behind) log.info(`An update is available (${daemon.update.behind} new commits).`);
        return daemon.update;
      };
      // The version this copy runs, known at once without asking GitHub (checkedAt stays null).
      checkForUpdate({ fetch: false }).then((u) => (daemon.update ??= { ...u, checkedAt: null }));
      setTimeout(checkUpdate, 60 * 1000);
      setInterval(checkUpdate, 6 * 60 * 60 * 1000);

      // What the Mac helper may read, asked for on behalf of whatever started this daemon (the login agent,
      // or the Terminal it runs in). Cached briefly because the settings page polls the status.
      let accessAt = 0;
      let accessValue = null;
      const access = async () => {
        if (!helperAvailable()) return null;
        if (Date.now() - accessAt > 30 * 1000) {
          accessValue = await helperStatus().catch((err) => ({ error: err.message }));
          accessAt = Date.now();
        }
        return accessValue;
      };
      const status = async () => ({
        jpilot: { dir: cfg.palm.jpilotDir ?? defaultJPilotDir(), last: daemon.lastJPilot ?? null, ...(state.jpilot ? { lastStage: state.jpilot.lastStage, lastCommit: state.jpilot.lastCommit, unanswered: state.jpilot.stage?.changes.length ?? 0 } : {}) },
        access: await access(),
        update: daemon.update,
        pid: process.pid,
        startedAt: daemon.startedAt,
        paused: daemon.paused,
        off: daemon.off,
        dryRun: daemon.dryRun,
        targets: cfg.targets.filter((t) => t.enabled).map((t) => t.id),
        pendingMacChanges: pendingCount(staged),
        lastRestage: daemon.lastRestage,
        watchdog: dog.snapshot(),
      });
      const control = {
        status,
        // The prompts name the program that started the daemon, so they are asked here, not in the CLI process.
        permissions: async () => {
          const r = await helperAuthorize();
          accessAt = 0;
          return r;
        },
        restage: () => restage('requested').then((pending) => ({ pending })),
        reload: async () => reload(),
        // For the settings page: answer once the config is in effect, re-read the Mac side after.
        applyConfig: async ({ text } = {}) => {
          if (text) loadedText = text; // the file watcher needn't reload it again
          const r = await applyConfig();
          restage('reload').catch((err) => log.error(err.message));
          return r;
        },
        checkUpdate,
        // Waits for any HotSync or Mac read to finish, installs, then exits so the login agent starts the new version.
        applyUpdate: async () => {
          const r = await lock(() => applyUpdate(log));
          const restarting = process.env.XPC_SERVICE_NAME === 'local.jpilot-mac-sync'; // started by launchd
          daemon.update = null;
          if (restarting) {
            log.info('Restarting on the new version.');
            setTimeout(() => (closeControl(), process.exit(0)), 500);
          }
          return { ...r, restarting };
        },
        setDryRun: async ({ enabled }) => {
          daemon.dryRun = writeDryRun(!!enabled);
          log.warn(daemon.dryRun ? 'Dry run switched ON: HotSyncs will log what they would change and write nothing.' : 'Dry run switched OFF: HotSyncs write for real again.');
          restage('dry run changed').catch((err) => log.error(err.message));
          return { dryRun: daemon.dryRun };
        },
        pause: async () => ((daemon.paused = true), log.info('Paused: HotSyncs will be ignored.'), { paused: true }),
        resume: async () => {
          if (daemon.off) throw new Error('jpilot-mac-sync is turned off. Turn it on first.');
          daemon.paused = false;
          log.info('Resumed.');
          return { paused: false };
        },
        // Temporary, and held in memory only: a restart or reboot starts the daemon listening again.
        // The process stays up so the settings page can turn it back on.
        off: async () => {
          if (daemon.off) return { off: true };
          daemon.off = true;
          daemon.paused = true; // no timed reads and no HotSync handling from here on
          log.info('Off. Nothing will sync until it is turned back on (or the daemon restarts).');
          return { off: true };
        },
        on: async () => {
          if (!daemon.off) return { off: false };
          daemon.off = false;
          daemon.paused = false;
          log.info('Turned back on.');
          restage('turned on').catch((err) => log.error(err.message));
          return { off: false };
        },
        ui: async () => {
          if (!web) throw new Error('The settings page is off ("palm.uiPort" is 0, or its port was busy; see the log).');
          return { url: web.url };
        },
      };
      // J-Pilot runs the HotSync; its plugin calls these
      // before and after each HotSync. Wire format: jpilot-plugin/README.md. See src/jpilot.js.
      const jpilotRequest = (fn) => async (req = {}) => {
        if (req.protocol !== JPILOT_PROTOCOL) throw new Error(`The J-Pilot plugin speaks protocol ${req.protocol}; this jpilot-mac-sync speaks ${JPILOT_PROTOCOL}. Update one of them.`);
        const dir = path.resolve(cfg.palm.jpilotDir ?? defaultJPilotDir());
        if (req.dir && path.resolve(req.dir) !== dir) throw new Error(`J-Pilot uses ${req.dir}, but jpilot-mac-sync is set up for ${dir} (palm.jpilotDir).`);
        if (daemon.paused) throw new Error(daemon.off ? 'jpilot-mac-sync is turned off.' : 'jpilot-mac-sync is paused.');
        return locked('hotsync', () => fn(req, dir));
      };
      const jpilotBackup = (dir, userName) => backupJPilot(dir, { userName, keep: cfg.palm.keepBackups, log, pruneBackups });
      control['jpilot-stage'] = jpilotRequest(async (req, dir) => {
        const dry = daemon.dryRun || !!req.dryRun;
        const r = await jpilotStage({ cfg, state, dir, log, dryRun: dry, allowMassDelete: allowMassDelete || !!daemon.massDeleteOnce, backup: jpilotBackup });
        if (!dry) saveState(state);
        // The one-off permission lasts for one whole sync: commit, then this stage.
        if (!dry && daemon.massDeleteOnce) { daemon.massDeleteOnce = false; log.info('J-Pilot: one-off permission for mass deletions used up.'); }
        daemon.lastJPilot = { at: new Date(), step: 'stage', reason: req.reason ?? null, summary: r.summary };
        log.info(`J-Pilot stage (${req.reason ?? 'request'}): ${r.summary}`);
        return r;
      });
      control['jpilot-staged'] = jpilotRequest(async (req) => {
        if (daemon.dryRun) return { recorded: 0, failed: 0, unanswered: 0, dryRun: true };
        const r = jpilotStaged({ state, applied: req.applied, log });
        saveState(state);
        log.info(`J-Pilot applied ${r.recorded} change(s)${r.failed ? `, ${r.failed} failed` : ''}${r.unanswered ? `, ${r.unanswered} unanswered` : ''}.`);
        return r;
      });
      control['jpilot-allow-deletes'] = jpilotRequest(async () => {
        daemon.massDeleteOnce = true;
        log.info('J-Pilot: the next sync may make deletions the mass-delete safety net would block.');
        return { armed: true };
      });
      control['jpilot-commit'] = jpilotRequest(async (req, dir) => {
        const dry = daemon.dryRun || !!req.dryRun;
        const r = await jpilotCommit({ cfg, state, dir, log, dryRun: dry, allowMassDelete: allowMassDelete || !!daemon.massDeleteOnce });
        if (!dry) saveState(state);
        daemon.lastJPilot = { at: new Date(), step: 'commit', reason: req.reason ?? null, summary: r.summary };
        log.info(`J-Pilot commit: ${r.summary}`);
        return r;
      });

      closeControl = await serveControl(control, log);
      for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, () => {
          closeControl();
          process.exit(0);
        });
      }

      // Edits to the config take effect without a restart. A bad edit is reported and ignored.
      let debounce;
      fs.watchFile(configFile, { interval: 2000 }, () => {
        clearTimeout(debounce);
        if (fs.existsSync(configFile) && fs.readFileSync(configFile, 'utf8') === loadedText) return;
        debounce = setTimeout(() => reload().catch((err) => log.error(`Config not reloaded, keeping the old one: ${err.message}`)), 500);
      });

      if (cfg.palm.uiPort) {
        try {
          web = await serveWeb({ port: cfg.palm.uiPort, routes: webRoutes({ cfg, configFile, control, log }), log });
        } catch (err) {
          log.error(`Settings page not started: ${err.message}`);
        }
      }

      await restage('startup');

      log.info('Waiting for the J-Pilot plugin (J-Pilot runs the HotSync).');
      await new Promise(() => {}); // run until killed
    }

    case 'ui': {
      const { url } = await askDaemon('ui');
      if (opts.print || process.platform !== 'darwin') console.log(url);
      else {
        execFile('/usr/bin/open', [url]);
        console.log('Opened the settings page in your browser.');
      }
      return 0;
    }

    case 'permissions': {
      let r;
      let viaDaemon = true;
      try {
        r = await askDaemon('permissions');
      } catch (err) {
        if (!/not running/.test(err.message)) throw err;
        viaDaemon = false;
        r = await helperAuthorize();
      }
      console.log(`Calendar: ${r.events}\nReminders: ${r.reminders}\nContacts: ${r.contacts}`);
      if (!viaDaemon) {
        console.log('\nThe daemon is not running, so this asked on behalf of this Terminal. A login agent has its own permission:\nstart it (./setup.sh --install-agent, or "jpilot-mac-sync watch") and run this command again.');
      } else if (r.events !== 'fullAccess' || r.reminders !== 'fullAccess' || r.contacts !== 'authorized') {
        console.log('\nSome access is still missing. Allow it under System Settings > Privacy & Security (Calendars, Reminders, Contacts).');
      }
      return 0;
    }

    case 'jpilot-check': {
      const dir = path.resolve(cfg.palm.jpilotDir ?? defaultJPilotDir());
      const stage = await askDaemon('jpilot-stage', { protocol: JPILOT_PROTOCOL, dir, dryRun: true, reason: 'jpilot-check' });
      const commit = await askDaemon('jpilot-commit', { protocol: JPILOT_PROTOCOL, dir, dryRun: true, reason: 'jpilot-check' });
      console.log(`Mac -> J-Pilot: ${stage.summary}`);
      console.log(`J-Pilot -> Mac: ${commit.summary}`);
      console.log('Details are in the daemon log (~/Library/Logs/jpilot-mac-sync.log, or the Debug tab).');
      return 0;
    }

    case 'jpilot-allow-deletes': {
      await askDaemon('jpilot-allow-deletes', { protocol: JPILOT_PROTOCOL, dir: path.resolve(cfg.palm.jpilotDir ?? defaultJPilotDir()) });
      console.log('Armed: the next "Sync with Mac" (or J-Pilot start) may make the deletions the safety net blocked. Preview with "jpilot-mac-sync jpilot-check".');
      return 0;
    }

    case 'status':
    case 'restage':
    case 'reload':
    case 'pause':
    case 'resume':
    case 'off':
    case 'on': {
      const r = await askDaemon(cmd);
      if (cmd === 'status') {
        console.log(`Daemon pid ${r.pid}, up since ${new Date(r.startedAt).toLocaleString()}${r.off ? '  [OFF]' : r.paused ? '  [PAUSED]' : ''}`);
        console.log(`Targets: ${r.targets.join(', ') || '(none)'}`);
        console.log(`Mac changes waiting for the next HotSync: ${r.pendingMacChanges}`);
        const lr = r.lastRestage;
        console.log(`Last Mac read: ${lr ? `${new Date(lr.at).toLocaleTimeString()} (${lr.why}) ${lr.ok ? 'ok' : `FAILED: ${lr.error}`}` : 'none yet'}`);
        console.log(`J-Pilot folder: ${r.jpilot.dir}`);
        const last = r.jpilot.last;
        console.log(`Last J-Pilot request: ${last ? `${last.step} at ${new Date(last.at).toLocaleString()}: ${last.summary}` : 'none since start'}`);
        if (r.jpilot.unanswered) console.log(`J-Pilot has not reported ${r.jpilot.unanswered} staged change(s) yet`);
        const { busy } = r.watchdog;
        if (busy) console.log(`Busy: ${busy.kind === 'hotsync' ? 'syncing with the Clie' : 'reading the Mac side'} for ${busy.seconds}s`);
        if (r.access) console.log(r.access.error ? `Mac access: could not check (${r.access.error})` : `Mac access: calendar ${r.access.events}, reminders ${r.access.reminders}, contacts ${r.access.contacts}${r.access.events === 'fullAccess' && r.access.reminders === 'fullAccess' && r.access.contacts === 'authorized' ? '' : '  (run "jpilot-mac-sync permissions")'}`);
      } else if (cmd === 'restage') {
        console.log(`Mac side re-read. ${r.pending} change(s) waiting for the next HotSync.`);
      } else if (cmd === 'reload') {
        console.log(`Config reloaded: ${r.targets.join(', ')}. ${r.pending} change(s) waiting.`);
        if (r.restartNeeded.length) console.log(`Restart needed for: ${r.restartNeeded.join(', ')}`);
      } else if (cmd === 'off' || cmd === 'on') {
        console.log(r.off ? 'Off. J-Pilot\'s requests are refused. Run "jpilot-mac-sync on" (or use the settings page) to turn it back on; a restart also does.' : 'On. Answering J-Pilot again.');
      } else {
        console.log(r.paused ? 'Paused. J-Pilot\'s requests are refused until "jpilot-mac-sync resume".' : 'Resumed.');
      }
      return 0;
    }

    case 'replay': {
      const dir = args[0] ?? latestBackup();
      if (!dir) throw new Error('No backups yet. Run "jpilot-mac-sync sync" first.');
      log.info(`Replaying ${dir}`);
      const state = loadState();
      const work = dryRun ? structuredClone(state) : state;
      // Read the Mac side so updates merge correctly; its changes wait for a real HotSync.
      const staged = await stageMac({ cfg, state: work, only, log, allowMassDelete, dryRun });
      const pendingKeys = new Set();
      let pending = 0;
      for (const { ops } of staged.values()) {
        for (const o of ops) {
          pending++;
          if (o.key) pendingKeys.add(o.key);
        }
      }
      if (pending) log.info(`${pending} Mac change(s) will go to the Clie on the next HotSync.`);
      const failures = await runTargets({ cfg, state: work, fetched: loadBackup(dir), staged, pendingKeys, only, dryRun, allowMassDelete, log });
      if (!dryRun) saveState(work);
      return failures ? 1 : 0;
    }

    case 'export': {
      const [out, dirArg] = args;
      if (!out) throw new Error('Usage: jpilot-mac-sync export <outDir> [backupDir]');
      const dir = dirArg ?? latestBackup();
      if (!dir) throw new Error('No backups yet. Run "jpilot-mac-sync sync" first.');
      const fetched = loadBackup(dir);
      fs.mkdirSync(out, { recursive: true });
      for (const t of selectTargets(cfg, only)) {
        const buf = fetched.dbs[t.source];
        if (!buf) continue;
        const items = parseItems(buf, t, { encoding: cfg.palm.encoding });
        const uid = (i) => `export-${t.id}-${i.uniqueId}`;
        let body;
        let ext;
        if (t.kind === 'calendar') {
          const head = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//jpilot-mac-sync//EN', 'CALSCALE:GREGORIAN'];
          const inner = items.flatMap((i) => {
            const l = eventToICS(i, uid(i)).split('\r\n');
            return l.slice(l.indexOf('BEGIN:VEVENT'), l.lastIndexOf('END:VEVENT') + 1);
          });
          body = [...head, ...inner, 'END:VCALENDAR', ''].join('\r\n');
          ext = 'ics';
        } else if (t.kind === 'contacts') {
          body = items.map((i) => contactToVCard(i, uid(i), { addressLabel: t.addressLabel })).join('');
          ext = 'vcf';
        } else {
          body = JSON.stringify(items, null, 2);
          ext = 'json';
        }
        const file = path.join(out, `${t.id}.${ext}`);
        fs.writeFileSync(file, body);
        log.info(`Wrote ${items.length} items to ${file}`);
      }
      return 0;
    }

    case 'forget': {
      const id = args[0];
      const state = loadState();
      if (!state.targets[id]) throw new Error(`No state for target "${id}".`);
      delete state.targets[id];
      saveState(state);
      // A feed's records stay marked as its own; the next HotSync takes them off the Clie
      // before the feed copies its events again, so nothing is duplicated.
      log.info(`Forgot state for "${id}". The next sync relinks or re-pushes its items.`);
      return 0;
    }

    default:
      console.log(USAGE);
      return 2;
  }
}

main().then(
  (code) => process.exit(code ?? 0),
  (err) => {
    console.error(`ERROR ${err.message}`);
    process.exit(1);
  }
);
