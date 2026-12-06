import Foundation
import EventKit
import Contacts

// Raw values are used so this builds against SDKs that do not have every case (.limited is newer).
private let evNames = [0: "notDetermined", 1: "restricted", 2: "denied", 3: "fullAccess", 4: "writeOnly"]
private let cnNames = [0: "notDetermined", 1: "restricted", 2: "denied", 3: "authorized", 4: "limited"]

func eventStatus(_ t: EKEntityType) -> String {
    let r = EKEventStore.authorizationStatus(for: t).rawValue
    return evNames[r] ?? "unknown(\(r))"
}

func contactStatus() -> String {
    let r = CNContactStore.authorizationStatus(for: .contacts).rawValue
    return cnNames[r] ?? "unknown(\(r))"
}

func statusReport() -> [String: Any] {
    [
        "macos": ProcessInfo.processInfo.operatingSystemVersionString,
        "events": eventStatus(.event),
        "reminders": eventStatus(.reminder),
        "contacts": contactStatus(),
    ]
}

/// Asks for whatever is not granted yet. Prompts name the program that started the helper.
func requestAccess() async {
    let store = EKEventStore()
    if eventStatus(.event) != "fullAccess" { _ = try? await store.requestFullAccessToEvents() }
    if eventStatus(.reminder) != "fullAccess" { _ = try? await store.requestFullAccessToReminders() }
    if contactStatus() != "authorized" { _ = try? await CNContactStore().requestAccess(for: .contacts) }
}

private func denied(_ what: String, _ status: String) -> Never {
    fail("access", "\(what) access has not been granted (status: \(status)). Run `jpilot-mac-sync permissions`, or allow it under System Settings > Privacy & Security.",
         extra: ["status": status, "what": what])
}

/// Refuses to read anything unless access is complete, so a partial or empty answer is never mistaken for "nothing there".
func requireEvents() { let s = eventStatus(.event); if s != "fullAccess" { denied("Calendar", s) } }
func requireReminders() { let s = eventStatus(.reminder); if s != "fullAccess" { denied("Reminders", s) } }
func requireContacts() { let s = contactStatus(); if s != "authorized" { denied("Contacts", s) } }
