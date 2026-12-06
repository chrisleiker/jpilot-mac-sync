import Foundation
import EventKit

// ---------- helpers ----------

func comps(_ d: Date) -> [String: Int] {
    let c = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: d)
    return ["y": c.year ?? 0, "m": c.month ?? 0, "d": c.day ?? 0, "h": c.hour ?? 0, "mi": c.minute ?? 0]
}

func dayInt(_ d: Date) -> Int {
    let c = comps(d)
    return c["y"]! * 10000 + c["m"]! * 100 + c["d"]!
}

private let sourceNames = [0: "local", 1: "exchange", 2: "calDAV", 3: "mobileMe", 4: "subscribed", 5: "birthdays"]

private func calendarInfo(_ c: EKCalendar) -> [String: Any] {
    [
        "id": c.calendarIdentifier,
        "title": c.title,
        "source": c.source?.title ?? "",
        "sourceType": sourceNames[c.source?.sourceType.rawValue ?? -1] ?? "other",
        "writable": c.allowsContentModifications,
        "subscribed": c.isSubscribed,
        "immutable": c.isImmutable,
    ]
}

/// Pick one calendar of the given kind by id, or by title (plus source when titles repeat across accounts).
func findCalendar(_ store: EKEventStore, _ type: EKEntityType, _ job: [String: Any]) -> EKCalendar? {
    let all = store.calendars(for: type)
    if let id = job["calendarId"] as? String, !id.isEmpty { return all.first { $0.calendarIdentifier == id } }
    guard let name = job["name"] as? String else { fail("usage", "read needs \"name\" or \"calendarId\"") }
    var hits = all.filter { $0.title == name }
    if let src = job["source"] as? String, !src.isEmpty { hits = hits.filter { $0.source?.title == src } }
    if hits.count > 1 {
        let where_ = hits.map { $0.source?.title ?? "?" }.joined(separator: ", ")
        fail("ambiguous", "More than one calendar is called \"\(name)\" (in: \(where_)). Choose one by its account.", extra: ["sources": hits.map { $0.source?.title ?? "" }])
    }
    return hits.first
}

// ---------- lists ----------

func listAll() -> [String: Any] {
    var out: [String: Any] = ["status": statusReport()]
    let store = EKEventStore()
    if eventStatus(.event) == "fullAccess" { out["calendars"] = store.calendars(for: .event).map(calendarInfo) }
    if eventStatus(.reminder) == "fullAccess" { out["reminderLists"] = store.calendars(for: .reminder).map(calendarInfo) }
    if contactStatus() == "authorized" { out["contactContainers"] = containerInfo() }
    return out
}

// ---------- events ----------

private func ruleDict(_ r: EKRecurrenceRule) -> [String: Any] {
    let freqs = ["daily", "weekly", "monthly", "yearly"]
    var d: [String: Any] = [
        "freq": freqs[min(max(r.frequency.rawValue, 0), 3)],
        "interval": r.interval,
        "firstDay": r.firstDayOfTheWeek,  // 0 = the system default; 1 = Sunday ... 7 = Saturday
        "daysOfWeek": (r.daysOfTheWeek ?? []).map { ["day": $0.dayOfTheWeek.rawValue, "week": $0.weekNumber] },
        "daysOfMonth": (r.daysOfTheMonth ?? []).map { $0.intValue },
        "monthsOfYear": (r.monthsOfTheYear ?? []).map { $0.intValue },
        "daysOfYear": (r.daysOfTheYear ?? []).map { $0.intValue },
        "weeksOfYear": (r.weeksOfTheYear ?? []).map { $0.intValue },
        "setPositions": (r.setPositions ?? []).map { $0.intValue },
    ]
    if let end = r.recurrenceEnd {
        if let until = end.endDate { d["until"] = comps(until) } else if end.occurrenceCount > 0 { d["count"] = end.occurrenceCount }
    }
    return d
}

private final class Series {
    let first: EKEvent
    var occurrences = Set<Int>()  // dates (yyyymmdd) of occurrences that follow the rule, i.e. not edited ones
    init(_ e: EKEvent) { first = e }
}

/// All events of one calendar, one entry per event (a repeating event is one entry with its dates).
/// EventKit only searches a date range, and a predicate spans at most about four years, so the
/// whole Palm range is searched in three-year slices. The range is fixed on purpose: an event
/// outside it must never look "deleted" to the sync.
func readCalendar(_ job: [String: Any]) async -> [String: Any] {
    requireEvents()
    let store = EKEventStore()
    guard let cal = findCalendar(store, .event, job) else { return ["exists": false, "events": []] }
    let fromYear = job["fromYear"] as? Int ?? 1970
    let toYear = job["toYear"] as? Int ?? 2031
    let c = Calendar.current
    let start = c.date(from: DateComponents(year: fromYear, month: 1, day: 1))!
    let end = c.date(from: DateComponents(year: toYear, month: 12, day: 31, hour: 23, minute: 59, second: 59))!

    var series: [String: Series] = [:]
    var order: [String] = []
    var from = start
    while from < end {
        let to = min(c.date(byAdding: .year, value: 3, to: from)!, end)
        let pred = store.predicateForEvents(withStart: from, end: to, calendars: [cal])
        for e in store.events(matching: pred) {
            let key = e.calendarItemExternalIdentifier ?? e.calendarItemIdentifier
            let s: Series
            if let known = series[key] {
                s = known
            } else {
                // A repeating event is reported once per occurrence; its first occurrence carries the real start date.
                let first = (e.hasRecurrenceRules || e.isDetached) ? (store.event(withIdentifier: e.eventIdentifier ?? "") ?? e) : e
                s = Series(first)
                series[key] = s
                order.append(key)
            }
            if !e.isDetached { s.occurrences.insert(dayInt(e.startDate)) }
        }
        from = to
    }

    var events: [[String: Any]] = []
    for key in order {
        let s = series[key]!
        let e = s.first
        let repeats = e.hasRecurrenceRules
        var item: [String: Any] = [
            "ref": e.eventIdentifier ?? e.calendarItemIdentifier,
            "uid": key,
            "title": e.title ?? "",
            "notes": e.notes ?? "",
            "location": e.location ?? "",
            "allDay": e.isAllDay,
            "start": comps(e.startDate),
            "end": comps(e.endDate),
            // An all-day event's end is the last day shown, not the day after; take a second off to land on it.
            "lastDay": comps(e.endDate > e.startDate ? e.endDate.addingTimeInterval(-1) : e.startDate),
            "alarms": (e.alarms ?? []).compactMap { $0.absoluteDate == nil ? Int($0.relativeOffset / 60) : nil },
            "ruleCount": e.recurrenceRules?.count ?? 0,
        ]
        if repeats, let rule = e.recurrenceRules?.first {
            item["rule"] = ruleDict(rule)
            item["occurrences"] = s.occurrences.sorted()
        }
        events.append(item)
    }
    return ["exists": true, "calendar": calendarInfo(cal), "window": ["fromYear": fromYear, "toYear": toYear], "events": events]
}

// ---------- reminders ----------

func readReminders(_ job: [String: Any]) async -> [String: Any] {
    requireReminders()
    let store = EKEventStore()
    guard let list = findCalendar(store, .reminder, job) else { return ["exists": false, "reminders": []] }
    let found: [EKReminder] = await withCheckedContinuation { cont in
        store.fetchReminders(matching: store.predicateForReminders(in: [list])) { cont.resume(returning: $0 ?? []) }
    }
    // Same shape the old Reminders.app reader produced, so the Node side is unchanged.
    let out: [[String: Any]] = found.map { r in
        var due: Any = NSNull()
        if let dc = r.dueDateComponents, let y = dc.year, let m = dc.month, let d = dc.day { due = ["y": y, "m": m, "d": d] }
        return [
            "ref": r.calendarItemIdentifier,
            "title": r.title ?? "",
            "note": r.notes ?? "",
            "completed": r.isCompleted,
            "priority": r.priority,
            "due": due,
        ]
    }
    return ["exists": true, "list": calendarInfo(list), "reminders": out]
}
