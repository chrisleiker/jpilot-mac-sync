// jpilot-mac-sync-helper: reads Calendar, Reminders and Contacts through Apple's EventKit and Contacts
// frameworks for the jpilot-mac-sync daemon. Usage: jpilot-mac-sync-helper <job.json>. Prints one JSON document.
//
// Job modes: status | authorize | lists | read | apply, the last two with kind: calendar | reminders | contacts.
// Errors are printed as {"error":{"code","message"}} with exit status 2.
// Only `apply` changes anything.
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func emit(_ obj: Any) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else {
        FileHandle.standardError.write("could not encode the result\n".data(using: .utf8)!)
        exit(2)
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
}

func fail(_ code: String, _ message: String, extra: [String: Any] = [:]) -> Never {
    var e: [String: Any] = ["code": code, "message": message]
    for (k, v) in extra { e[k] = v }
    emit(["error": e])
    exit(2)
}

guard CommandLine.arguments.count > 1,
      let raw = FileManager.default.contents(atPath: CommandLine.arguments[1]),
      let job = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
      let mode = job["mode"] as? String
else { fail("usage", "usage: jpilot-mac-sync-helper <job.json>") }

switch mode {
case "status": emit(statusReport())
case "authorize":
    await requestAccess()
    emit(statusReport())
case "lists": emit(listAll())
case "read":
    switch job["kind"] as? String ?? "" {
    case "calendar": emit(await readCalendar(job))
    case "reminders": emit(await readReminders(job))
    case "contacts": emit(readContacts(job))
    default: fail("usage", "read needs kind: calendar, reminders or contacts")
    }
case "apply":
    switch job["kind"] as? String ?? "" {
    case "calendar": emit(await applyCalendar(job))
    case "reminders": emit(await applyReminders(job))
    case "contacts": emit(applyContacts(job))
    default: fail("usage", "apply needs kind: calendar, reminders or contacts")
    }
default: fail("usage", "unknown mode \(mode)")
}
