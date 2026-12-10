import Foundation
@testable import DispatchKit

/// The recorded fixtures (Fixtures/, made by scripts/record-fixtures.sh; MANIFEST.json says how).
enum Fixture {
    struct Missing: Error, CustomStringConvertible { let name: String; var description: String { "no fixture \(name)" } }

    static var directory: URL {
        get throws {
            guard let url = Bundle.module.url(forResource: "Fixtures", withExtension: nil) else { throw Missing(name: "Fixtures") }
            return url
        }
    }

    static func data(_ name: String) throws -> Data {
        let url = try directory.appendingPathComponent(name)
        guard FileManager.default.fileExists(atPath: url.path) else { throw Missing(name: name) }
        return try Data(contentsOf: url)
    }

    static func decode<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        try JSONDecoder().decode(T.self, from: data(name))
    }

    /// Each line of a .jsonl file.
    static func lines(_ name: String) throws -> [Data] {
        try String(decoding: data(name), as: UTF8.self).split(separator: "\n").filter { !$0.isEmpty }.map { Data($0.utf8) }
    }

    /// The first drop of an Inbox page, with its `kind` changed: to test a kind that a newer daemon may send.
    static func patched(_ name: String, firstDropKind kind: String) throws -> Data {
        var page = try JSONSerialization.jsonObject(with: data(name)) as? [String: Any] ?? [:]
        var drops = page["drops"] as? [[String: Any]] ?? []
        guard !drops.isEmpty else { throw Missing(name: "\(name) has no drops") }
        drops[0]["kind"] = kind
        return try JSONSerialization.data(withJSONObject: drops[0])
    }
}
