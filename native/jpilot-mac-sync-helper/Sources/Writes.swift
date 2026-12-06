import Foundation
import EventKit

/// Apply put/delete operations to one Reminders list: [{ op, id, ref, item: { title, note, due, completed, priority } }].
/// The list is created if it does not exist yet. Each operation is saved on its own, so one failure
/// never stops the rest; the result has one entry per operation: { id, ok, ref | error }.
func applyReminders(_ job: [String: Any]) async -> [String: Any] {
    requireReminders()
    let store = EKEventStore()
    guard let name = job["name"] as? String ?? job["listName"] as? String else { fail("usage", "apply needs \"name\"") }
    let existing = store.calendars(for: .reminder).filter { $0.title == name }
    if existing.count > 1 {
        fail("ambiguous", "More than one Reminders list is called \"\(name)\". Rename one of them.", extra: ["sources": existing.map { $0.source?.title ?? "" }])
    }
    var list = existing.first
    if list == nil {
        guard let source = store.defaultCalendarForNewReminders()?.source else { fail("reminders", "No account to create the list \"\(name)\" in.") }
        let c = EKCalendar(for: .reminder, eventStore: store)
        c.title = name
        c.source = source
        do { try store.saveCalendar(c, commit: true) } catch { fail("reminders", "Couldn't create the list \"\(name)\": \(error.localizedDescription)") }
        list = c
    }
    let target = list!

    var results: [[String: Any]] = []
    for op in job["ops"] as? [[String: Any]] ?? [] {
        let id = op["id"] ?? NSNull()
        do {
            // Only reminders in this list count as "the same one", as the old Reminders.app script did.
            var found: EKReminder?
            if let ref = op["ref"] as? String, let r = store.calendarItem(withIdentifier: ref) as? EKReminder,
               r.calendar.calendarIdentifier == target.calendarIdentifier { found = r }

            if (op["op"] as? String) == "delete" {
                if let r = found { try store.remove(r, commit: true) }
                results.append(["id": id, "ok": true])
                continue
            }
            guard let item = op["item"] as? [String: Any] else { throw NSError(domain: "jpilot-mac-sync", code: 1, userInfo: [NSLocalizedDescriptionKey: "missing item"]) }
            let r = found ?? EKReminder(eventStore: store)
            if found == nil { r.calendar = target }
            r.title = item["title"] as? String ?? ""
            r.notes = item["note"] as? String ?? ""
            r.priority = item["priority"] as? Int ?? 0
            if let due = item["due"] as? [String: Int], let y = due["y"], let m = due["m"], let d = due["d"] {
                r.dueDateComponents = DateComponents(year: y, month: m, day: d)  // a date with no time of day
            } else {
                r.dueDateComponents = nil
            }
            r.isCompleted = item["completed"] as? Bool ?? false
            try store.save(r, commit: true)
            results.append(["id": id, "ok": true, "ref": r.calendarItemIdentifier])
        } catch {
            results.append(["id": id, "ok": false, "error": error.localizedDescription])
        }
    }
    return ["results": results]
}
