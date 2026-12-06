import { RemindersSink } from './reminders.js';
import { AppleCalendarSink, AppleContactsSink } from './apple.js';

// Every target uses this Mac's own Calendar, Contacts or Reminders.
const SINKS = { calendar: AppleCalendarSink, contacts: AppleContactsSink, reminders: RemindersSink };

/** Create the sink for a target. `categories` are the Palm's category labels. */
export function makeSink(target, cfg, log, { categories } = {}) {
  return new SINKS[target.kind](target, null, log, { categories });
}
