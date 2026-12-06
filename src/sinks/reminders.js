// Reminders on this Mac, through the native helper (Apple's EventKit). macOS keeps the list in
// step with iCloud or any other account by itself.
import { reminderToTodo, toReminderPriority } from '../macparse.js';
import { runHelper } from '../helper.js';

async function runJob(job) {
  if (job.mode === 'lists') {
    const res = await runHelper({ mode: 'lists' });
    return [...new Set((res.reminderLists ?? []).map((l) => l.title))];
  }
  if (job.mode === 'read') return runHelper({ mode: 'read', kind: 'reminders', name: job.listName });
  return (await runHelper({ mode: 'apply', kind: 'reminders', name: job.listName, ops: job.ops })).results;
}

/** Names of every list in Reminders. */
export const listReminderLists = () => runJob({ mode: 'lists' });

/** What we send to Reminders for a todo item. */
const payload = (t) => ({
  title: t.title || '(untitled)',
  note: t.note || '',
  due: t.due,
  completed: !!t.completed,
  priority: toReminderPriority(t.priority),
});

export class RemindersSink {
  constructor(target, _account, log) {
    Object.assign(this, { target, log });
  }

  async open() {}

  async fetchAll() {
    const res = await runJob({ mode: 'read', listName: this.target.listName });
    if (!res.exists) return null; // list missing: caller must not read this as "everything deleted"
    return res.reminders.map((r) => ({ ref: r.ref, data: null, uid: r.ref, item: reminderToTodo(r) }));
  }

  async apply(ops) {
    if (!ops.length) return [];
    const job = {
      mode: 'apply',
      listName: this.target.listName,
      ops: ops.map((op) => ({ op: op.op, id: op.id, ref: op.ref ?? null, item: op.item && payload(op.item) })),
    };
    const results = await runJob(job);
    const byId = new Map(ops.map((o) => [o.id, o]));
    return results.map((r) => {
      const op = byId.get(r.id);
      return r.ok && op.op === 'put' ? { ...r, macItem: reminderToTodo(payload(op.item)) } : r;
    });
  }

  async close() {}
}
