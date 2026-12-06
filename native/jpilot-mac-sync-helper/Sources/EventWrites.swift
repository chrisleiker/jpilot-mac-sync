import Foundation
import EventKit

// Writes to one calendar. Each put carries only the fields that changed (see eventToHelper in
// src/applemap.js), so everything else on the event (location, attendees, time zone, URL,
// edited single occurrences) is left exactly as it is.

private func dateFrom(_ d: [String: Int], endOfDay: Bool = false) -> Date? {
    var c = DateComponents(year: d["y"], month: d["m"], day: d["d"], hour: d["h"] ?? 0, minute: d["mi"] ?? 0)
    if endOfDay { c.hour = 23; c.minute = 59; c.second = 59 }
    return Calendar.current.date(from: c)
}

private func makeRule(_ r: [String: Any]) -> EKRecurrenceRule? {
    let freqs: [String: EKRecurrenceFrequency] = ["daily": .daily, "weekly": .weekly, "monthly": .monthly, "yearly": .yearly]
    guard let f = freqs[r["freq"] as? String ?? ""] else { return nil }
    let days = (r["daysOfWeek"] as? [[String: Int]] ?? []).compactMap { d -> EKRecurrenceDayOfWeek? in
        guard let wd = EKWeekday(rawValue: d["day"] ?? 0) else { return nil }
        let week = d["week"] ?? 0
        return week == 0 ? EKRecurrenceDayOfWeek(wd) : EKRecurrenceDayOfWeek(wd, weekNumber: week)
    }
    let dom = (r["daysOfMonth"] as? [Int] ?? []).map { NSNumber(value: $0) }
    var end: EKRecurrenceEnd?
    if let u = r["until"] as? [String: Int], let d = dateFrom(u, endOfDay: true) { end = EKRecurrenceEnd(end: d) }
    return EKRecurrenceRule(
        recurrenceWith: f, interval: max(1, r["interval"] as? Int ?? 1),
        daysOfTheWeek: days.isEmpty ? nil : days, daysOfTheMonth: dom.isEmpty ? nil : dom,
        monthsOfTheYear: nil, weeksOfTheYear: nil, daysOfTheYear: nil, setPositions: nil, end: end)
}

private func problem(_ text: String) -> NSError {
    NSError(domain: "jpilot-mac-sync", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
}

/// Apply put/delete operations to one calendar:
/// [{ op, id, ref, item: { full, title, notes, when: { allDay, start, end }, alarm, rule, removeDates } }].
/// A key that is absent is left alone. "alarm" and "rule" may be null, meaning "none".
/// With "create": true the calendar is made if it does not exist. One result per operation: { id, ok, ref | error }.
func applyCalendar(_ job: [String: Any]) async -> [String: Any] {
    requireEvents()
    let store = EKEventStore()
    var cal = findCalendar(store, .event, job)
    if cal == nil {
        let name = job["name"] as? String ?? ""
        guard job["create"] as? Bool == true, !name.isEmpty else { fail("missing", "The calendar \"\(name)\" was not found on this Mac.") }
        guard let source = store.defaultCalendarForNewEvents?.source else { fail("calendar", "No account to create the calendar \"\(name)\" in.") }
        let c = EKCalendar(for: .event, eventStore: store)
        c.title = name
        c.source = source
        do { try store.saveCalendar(c, commit: true) } catch { fail("calendar", "Couldn't create the calendar \"\(name)\": \(error.localizedDescription)") }
        cal = c
    }
    let target = cal!
    guard target.allowsContentModifications else {
        fail("readonly", "The calendar \"\(target.title)\" is read-only on this Mac, so it can only be copied to the Clie.")
    }

    var results: [[String: Any]] = []
    for op in job["ops"] as? [[String: Any]] ?? [] {
        let id = op["id"] ?? NSNull()
        do {
            // Only events in this calendar count as "the same one". For a repeating event this is its first occurrence.
            var found: EKEvent?
            if let ref = op["ref"] as? String, let e = store.event(withIdentifier: ref),
               e.calendar.calendarIdentifier == target.calendarIdentifier { found = e }

            if (op["op"] as? String) == "delete" {
                if let e = found { try store.remove(e, span: .futureEvents, commit: true) }
                results.append(["id": id, "ok": true])
                continue
            }
            guard let item = op["item"] as? [String: Any] else { throw problem("missing item") }
            if found == nil && item["full"] as? Bool != true { throw problem("the event is no longer in this calendar") }
            let e = found ?? EKEvent(eventStore: store)
            if found == nil { e.calendar = target }

            if let t = item["title"] as? String { e.title = t }
            if let n = item["notes"] as? String { e.notes = n.isEmpty ? nil : n }
            if let w = item["when"] as? [String: Any] {
                guard let s = (w["start"] as? [String: Int]).flatMap({ dateFrom($0) }),
                      let en = (w["end"] as? [String: Int]).flatMap({ dateFrom($0) }) else { throw problem("bad date") }
                e.isAllDay = w["allDay"] as? Bool ?? false
                e.startDate = s
                e.endDate = max(en, s)
            }
            if item.keys.contains("alarm") {
                // The Palm has one alarm, a time before the start. Alarms at a fixed time or after the start are not its to change.
                for a in e.alarms ?? [] where a.absoluteDate == nil && a.relativeOffset <= 0 { e.removeAlarm(a) }
                if let m = item["alarm"] as? Int { e.addAlarm(EKAlarm(relativeOffset: TimeInterval(-m * 60))) }
            }
            if item.keys.contains("rule") {
                for r in e.recurrenceRules ?? [] { e.removeRecurrenceRule(r) }
                if let r = item["rule"] as? [String: Any] {
                    guard let rule = makeRule(r) else { throw problem("bad repeat rule") }
                    e.addRecurrenceRule(rule)
                }
            }
            try store.save(e, span: .futureEvents, commit: true)
            let ref = e.eventIdentifier ?? e.calendarItemIdentifier

            // Occurrences deleted on the Clie: remove just that day's occurrence. One that is already gone is fine.
            for n in item["removeDates"] as? [Int] ?? [] {
                guard let dayStart = dateFrom(["y": n / 10000, "m": (n / 100) % 100, "d": n % 100]),
                      let dayEnd = Calendar.current.date(byAdding: .day, value: 1, to: dayStart) else { continue }
                let pred = store.predicateForEvents(withStart: dayStart, end: dayEnd, calendars: [target])
                if let occ = store.events(matching: pred).first(where: { $0.eventIdentifier == ref && !$0.isDetached && dayInt($0.startDate) == n }) {
                    try store.remove(occ, span: .thisEvent, commit: true)
                }
            }
            results.append(["id": id, "ok": true, "ref": ref])
        } catch {
            results.append(["id": id, "ok": false, "error": error.localizedDescription])
        }
    }
    return ["results": results]
}
