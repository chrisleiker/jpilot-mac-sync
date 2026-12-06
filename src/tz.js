// Time zone helpers. Palm OS has no time zones, so everything coming from the
// Mac is converted to this Mac's local wall-clock time.

function offsetMs(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
}

export function isKnownZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Wall time in zone `tz` -> Date (an instant). */
export function zonedToDate(y, mo, d, h, mi, s, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let t = guess - offsetMs(guess, tz);
  const second = offsetMs(t, tz);
  if (guess - second !== t) t = guess - second; // DST edge
  return new Date(t);
}

/** Instant -> this Mac's local date/time pieces. */
export function toLocal(date) {
  return {
    date: { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() },
    time: { h: date.getHours(), m: date.getMinutes() },
  };
}
