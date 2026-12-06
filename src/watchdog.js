// Detects a stuck "watch" daemon so launchd can restart it.
//
// Work holding the shared lock (a J-Pilot sync, or a read of the Mac) can hang without
// crashing the process. check() returns a reason once it has gone on past its limit
// (null otherwise). A limit of 0 turns that check off.

export function createWatchdog({ limits, now = Date.now }) {
  let busy = null; // { kind, since }

  const minutes = (ms) => Math.round(ms / 60000);

  return {
    begin(kind) {
      busy = { kind, since: now() };
    },
    end() {
      busy = null;
    },

    check() {
      if (!busy) return null;
      const { hotsyncMinutes, macMinutes } = limits();
      const t = now();
      const limit = (busy.kind === 'hotsync' ? hotsyncMinutes : macMinutes) * 60000;
      if (!limit || t - busy.since <= limit) return null;
      return busy.kind === 'hotsync'
        ? `a J-Pilot sync has been running for ${minutes(t - busy.since)} minutes`
        : `reading the Mac has been running for ${minutes(t - busy.since)} minutes`;
    },

    snapshot() {
      const t = now();
      return { busy: busy && { kind: busy.kind, seconds: Math.round((t - busy.since) / 1000) } };
    },
  };
}
