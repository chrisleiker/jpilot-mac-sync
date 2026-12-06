// The settings page's API, served by web.js inside the "watch" daemon.
// Each route is "METHOD /api/path" -> async ({ body, query, headers }) => JSON.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConfigFile, writeConfigFile } from './config.js';
import { listReminderLists } from './sinks/reminders.js';
import { listLocalCalendars, listLocalAddressBooks } from './sinks/apple.js';
import { readEvents, exportText, clearEvents } from './debug.js';
import { execFileSync } from 'node:child_process';

/**
 * `control` is the daemon's control-socket handlers (status, restage, reload,
 * pause, resume). `cfg` is the live config object, kept current by reload.
 */
export function webRoutes({ cfg, configFile, control, log }) {
  // What a bug report needs: versions, the sync targets (no usernames or passwords) and the daemon's state.
  const exportHeader = async () => {
    const st = await control.status().catch(() => ({}));
    let commit = 'unknown';
    try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: path.dirname(new URL(import.meta.url).pathname), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch {}
    return [
      '# jpilot-mac-sync debug log',
      `# exported ${new Date().toISOString()}`,
      `# version ${commit}, node ${process.version}, ${process.platform} ${os.release()}`,
      `# dry run: ${st.dryRun ? 'ON' : 'off'}, paused: ${!!st.paused}, off: ${!!st.off}, running since ${st.startedAt ?? '?'}`,
      `# last J-Pilot request: ${st.jpilot?.last?.at ?? 'none'}; last server read: ${st.lastRestage ? `${st.lastRestage.at} ${st.lastRestage.ok ? 'ok' : `FAILED: ${st.lastRestage.error}`}` : 'none'}`,
      `# palm: J-Pilot folder ${cfg.palm.jpilotDir ?? '~/.jpilot'}, encoding ${cfg.palm.encoding}`,
      ...cfg.targets.map((t) => `# target ${t.id}: ${t.kind} ${t.source} ${t.direction}${t.enabled ? '' : ' (off)'}`),
      '# Log lines can contain item titles and contact names (e.g. "would create: ..."). Check before sharing.',
    ].join('\n');
  };

  return {
    'GET /api/debug': async ({ query }) => ({ dryRun: (await control.status()).dryRun, ...readEvents({ level: query.level ?? 'debug', limit: 500 }) }),
    'POST /api/debug/dryrun': async ({ body }) => control.setDryRun({ enabled: !!body?.enabled }),
    'GET /api/debug/export': async () => ({ filename: `jpilot-mac-sync-debug-${new Date().toISOString().replace(/[:.]/g, '-')}.log`, text: exportText(await exportHeader()) }),
    'POST /api/debug/clear': async () => (clearEvents(), log.info('Event log cleared from the Debug tab.'), { cleared: true }),

    'GET /api/status': async () => ({ ...(await control.status()), log: log.recent.slice(-120) }),
    'POST /api/pause': () => control.pause(),
    'POST /api/resume': () => control.resume(),
    'POST /api/off': () => control.off(),
    'POST /api/on': () => control.on(),
    'POST /api/restage': () => control.restage(),

    // The file as written, plus the effective "palm" settings so the page can show defaults.
    'GET /api/config': async () => ({
      config: readConfigFile(configFile),
      palm: cfg.palm,
      platform: process.platform,
    }),
    // Validated before it replaces the file; a bad config is refused and nothing changes.
    'PUT /api/config': async ({ body }) => {
      if (!body?.config || typeof body.config !== 'object') throw new Error('Expected { config }.');
      const text = writeConfigFile(body.config, configFile);
      log.info('Config saved from the settings page.');
      return control.applyConfig({ text });
    },

    // The file's text, for the raw editor.
    'GET /api/config/file': async () => ({ text: fs.readFileSync(configFile, 'utf8') }),

    'POST /api/update/check': async () => control.checkUpdate(),
    'POST /api/update/apply': async () => control.applyUpdate(),

    // This Mac's own Calendar, Contacts and Reminders (each calendar name once).
    'GET /api/lookup/calendars': async () => ({
      calendars: (await listLocalCalendars()).filter((c, i, all) => all.findIndex((x) => x.name === c.name) === i).map(({ name, subscribed, source }) => ({ name, source, ...(subscribed ? { subscribed: true } : {}) })),
    }),
    'GET /api/lookup/addressbooks': async () => ({ addressBooks: (await listLocalAddressBooks()).map(({ name }) => ({ name })) }),
    'GET /api/lookup/reminderlists': async () => ({ lists: await listReminderLists() }),
  };
}
