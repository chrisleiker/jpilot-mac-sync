import Foundation
import Contacts

func containerInfo() -> [[String: Any]] {
    let types = [0: "unassigned", 1: "local", 2: "exchange", 3: "cardDAV"]
    let store = CNContactStore()
    return ((try? store.containers(matching: nil)) ?? []).map {
        ["id": $0.identifier, "name": $0.name, "type": types[$0.type.rawValue] ?? "other"]
    }
}

// The fields the helper reads and may change. The Notes field is left out on purpose: it needs an
// entitlement Apple must approve. A contact fetched with these keys can be saved without touching the rest.
private let contactKeys: [CNKeyDescriptor] = [
    CNContactIdentifierKey as CNKeyDescriptor, CNContactGivenNameKey as CNKeyDescriptor,
    CNContactFamilyNameKey as CNKeyDescriptor, CNContactOrganizationNameKey as CNKeyDescriptor,
    CNContactJobTitleKey as CNKeyDescriptor, CNContactPhoneNumbersKey as CNKeyDescriptor,
    CNContactEmailAddressesKey as CNKeyDescriptor, CNContactPostalAddressesKey as CNKeyDescriptor,
]

private func findContainer(_ store: CNContactStore, _ job: [String: Any]) -> (wanted: Bool, container: CNContainer?) {
    guard let want = job["container"] as? String, !want.isEmpty else { return (false, nil) }
    return (true, ((try? store.containers(matching: nil)) ?? []).first { $0.identifier == want || $0.name == want })
}

/// Contacts, optionally from one container (an account's address book), matched by id or name.
func readContacts(_ job: [String: Any]) -> [String: Any] {
    requireContacts()
    let store = CNContactStore()
    let req = CNContactFetchRequest(keysToFetch: contactKeys)
    let (wanted, container) = findContainer(store, job)
    if wanted {
        guard let c = container else { return ["exists": false, "contacts": []] }
        req.predicate = CNContact.predicateForContactsInContainer(withIdentifier: c.identifier)
    }
    var out: [[String: Any]] = []
    do {
        try store.enumerateContacts(with: req) { c, _ in
            out.append([
                "ref": c.identifier,
                "uid": c.identifier,
                "givenName": c.givenName,
                "familyName": c.familyName,
                "org": c.organizationName,
                "jobTitle": c.jobTitle,
                "phones": c.phoneNumbers.map { ["label": $0.label ?? "", "value": $0.value.stringValue] },
                "emails": c.emailAddresses.map { ["label": $0.label ?? "", "value": $0.value as String] },
                "addresses": c.postalAddresses.map {
                    ["label": $0.label ?? "", "street": $0.value.street, "city": $0.value.city, "state": $0.value.state,
                     "zip": $0.value.postalCode, "country": $0.value.country]
                },
            ])
        }
    } catch {
        fail("contacts", "Reading contacts failed: \(error.localizedDescription)")
    }
    return ["exists": true, "noteAvailable": false, "contacts": out]
}

/// Apply put/delete operations to contacts:
/// [{ op, id, ref, item: { full, givenName, familyName, org, jobTitle, phones, emails, address } }].
/// A key that is absent is left alone. "phones" and "emails" are the complete new lists ({ label, value });
/// "address" replaces the first address's street/city/state/zip/country (null removes it), keeping its
/// label and any other parts. Notes, photos, birthdays and everything else are never touched.
func applyContacts(_ job: [String: Any]) -> [String: Any] {
    requireContacts()
    let store = CNContactStore()
    let (wanted, container) = findContainer(store, job)
    if wanted && container == nil { fail("missing", "The address book \"\(job["container"] as? String ?? "")\" was not found on this Mac.") }

    var results: [[String: Any]] = []
    for op in job["ops"] as? [[String: Any]] ?? [] {
        let id = op["id"] ?? NSNull()
        do {
            var found: CNMutableContact?
            if let ref = op["ref"] as? String, let c = try? store.unifiedContact(withIdentifier: ref, keysToFetch: contactKeys) {
                found = c.mutableCopy() as? CNMutableContact
            }
            let req = CNSaveRequest()
            if (op["op"] as? String) == "delete" {
                if let c = found {
                    req.delete(c)
                    try store.execute(req)
                }
                results.append(["id": id, "ok": true])
                continue
            }
            guard let item = op["item"] as? [String: Any] else {
                throw NSError(domain: "jpilot-mac-sync", code: 1, userInfo: [NSLocalizedDescriptionKey: "missing item"])
            }
            if found == nil && item["full"] as? Bool != true {
                throw NSError(domain: "jpilot-mac-sync", code: 1, userInfo: [NSLocalizedDescriptionKey: "the contact is no longer on this Mac"])
            }
            let c = found ?? CNMutableContact()
            if let v = item["givenName"] as? String { c.givenName = v }
            if let v = item["familyName"] as? String { c.familyName = v }
            if let v = item["org"] as? String { c.organizationName = v }
            if let v = item["jobTitle"] as? String { c.jobTitle = v }
            let label = { (s: String?) -> String? in (s ?? "").isEmpty ? nil : s }
            if let list = item["phones"] as? [[String: String]] {
                c.phoneNumbers = list.map { CNLabeledValue(label: label($0["label"]), value: CNPhoneNumber(stringValue: $0["value"] ?? "")) }
            }
            if let list = item["emails"] as? [[String: String]] {
                c.emailAddresses = list.map { CNLabeledValue(label: label($0["label"]), value: ($0["value"] ?? "") as NSString) }
            }
            if item.keys.contains("address") {
                var list = c.postalAddresses
                if let a = item["address"] as? [String: String] {
                    let m = (list.first?.value.mutableCopy() as? CNMutablePostalAddress) ?? CNMutablePostalAddress()
                    m.street = a["street"] ?? ""
                    m.city = a["city"] ?? ""
                    m.state = a["state"] ?? ""
                    m.postalCode = a["zip"] ?? ""
                    m.country = a["country"] ?? ""
                    if list.isEmpty {
                        list.append(CNLabeledValue(label: label(a["label"]) ?? CNLabelHome, value: m))
                    } else {
                        list[0] = list[0].settingValue(m)
                    }
                } else if !list.isEmpty {
                    list.removeFirst()
                }
                c.postalAddresses = list
            }
            if found == nil { req.add(c, toContainerWithIdentifier: container?.identifier) } else { req.update(c) }
            try store.execute(req)
            results.append(["id": id, "ok": true, "ref": c.identifier])
        } catch {
            results.append(["id": id, "ok": false, "error": error.localizedDescription])
        }
    }
    return ["results": results]
}
