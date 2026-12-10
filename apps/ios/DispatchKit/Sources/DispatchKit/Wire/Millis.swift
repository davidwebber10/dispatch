import Foundation

/// A time in milliseconds since 1970, as the daemon sends it: a whole number, a number with a fraction (some
/// times are `seconds * 1000`), or a string of digits. A fraction is rounded down. Each other value fails.
extension KeyedDecodingContainer {
    func decodeMillis(forKey key: Key) throws -> Int64 {
        if let v = try? decode(Int64.self, forKey: key) { return v }
        if let d = try? decode(Double.self, forKey: key), d.isFinite, let v = Int64(exactly: d.rounded(.down)) { return v }
        if let s = try? decode(String.self, forKey: key), !s.isEmpty, s.allSatisfy(\.isASCII), s.allSatisfy(\.isNumber), let v = Int64(s) { return v }
        throw DecodingError.dataCorruptedError(forKey: key, in: self, debugDescription: "not a time in milliseconds")
    }

    func decodeMillisIfPresent(forKey key: Key) throws -> Int64? {
        guard contains(key), try !decodeNil(forKey: key) else { return nil }
        return try decodeMillis(forKey: key)
    }
}
