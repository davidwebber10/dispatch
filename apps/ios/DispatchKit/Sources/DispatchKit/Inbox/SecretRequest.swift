import Foundation

// Inbox → Send a secret (packages/core/src/routes/inbox-secrets.ts, inbox/secret-store.ts; the web form is
// SendSecret in packages/plugins/previews/web.js). The owner hands a thread a secret by a 6-character ID: the
// daemon keeps the value for 24 hours or one use, and answers a record with no value in it.

/// The body of `POST /api/plugins/previews/secrets`: `{name, value, sessionId?, terminalId?, allowReveal}`.
/// The value lives in this struct only until the send; the app never writes it anywhere.
public struct SecretRequest: Encodable, Sendable, Equatable {
    public var name: String
    public var value: String
    /// The project. The web always sends it; the daemon takes a thread alone too.
    public var sessionId: String?
    /// The thread, when the secret is for one thread only.
    public var terminalId: String?
    /// "Let the thread read it" (off: the thread can only write it to a file or to Doppler).
    public var allowReveal: Bool

    public init(name: String, value: String, sessionId: String?, terminalId: String?, allowReveal: Bool = false) {
        self.name = name; self.value = value; self.sessionId = sessionId; self.terminalId = terminalId; self.allowReveal = allowReveal
    }

    /// `SECRET_NAME_MAX` and `SECRET_VALUE_MAX` of secret-store.ts, in UTF-16 units (JavaScript's `length`).
    public static let nameMax = 100, valueMax = 64 * 1024

    /// What the value field holds after a paste or a key: the value with no CR and no LF. The web's field is an
    /// `<input type="password">`, whose value sanitization (the HTML standard, "strip newlines") removes them, so the
    /// phone sends what the web sends for the same paste. Nothing else changes (the value is not trimmed).
    public static func fieldValue(_ s: String) -> String {
        guard s.unicodeScalars.contains(where: { $0 == "\n" || $0 == "\r" }) else { return s }
        var out = String.UnicodeScalarView()
        out.append(contentsOf: s.unicodeScalars.lazy.filter { $0 != "\n" && $0 != "\r" })
        return String(out)
    }

    /// The checks of the route, in its order. The name is trimmed; the value is not.
    public static func make(name: String, value: String, projectId: String?, threadId: String?, allowReveal: Bool = false) -> Result<SecretRequest, SecretRequestError> {
        let n = JS.trim(name)
        if n.isEmpty { return .failure(.nameMissing) }
        if n.utf16.count > nameMax { return .failure(.nameTooLong) }
        if value.isEmpty { return .failure(.valueMissing) }
        if value.utf16.count > valueMax { return .failure(.valueTooLarge) }
        let p = projectId.flatMap { $0.isEmpty ? nil : $0 }, t = threadId.flatMap { $0.isEmpty ? nil : $0 }
        if p == nil && t == nil { return .failure(.targetMissing) }
        return .success(SecretRequest(name: n, value: value, sessionId: p, terminalId: t, allowReveal: allowReveal))
    }

    private enum CodingKeys: String, CodingKey { case name, value, sessionId, terminalId, allowReveal }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        try c.encode(value, forKey: .value)
        try c.encodeIfPresent(sessionId, forKey: .sessionId)
        try c.encodeIfPresent(terminalId, forKey: .terminalId)
        try c.encode(allowReveal, forKey: .allowReveal)
    }
}

public enum SecretRequestError: Error, Equatable, Sendable {
    case nameMissing, nameTooLong, valueMissing, valueTooLarge, targetMissing

    /// The line under the form (the daemon's words, made plain).
    public var text: String {
        switch self {
        case .nameMissing: "Give the secret a name (for example \"Stripe key\")."
        case .nameTooLong: "The name is at most 100 characters."
        case .valueMissing: "Type or paste the value."
        case .valueTooLarge: "The value is at most 64 KB."
        case .targetMissing: "Choose a project."
        }
    }
}

/// The record of a sent secret (`InboxSecretRecord`). It never holds the value.
public struct SecretRecord: Decodable, Sendable, Equatable {
    public var id: String
    public var name: String
    public var sessionId: String?
    public var terminalId: String?
    public var terminalLabel: String?
    public var allowReveal: Bool?
    public var createdAt: String?
    public var expiresAt: String
    /// "waiting", "used" or "expired".
    public var state: String

    public init(id: String, name: String, expiresAt: String, state: String) { self.id = id; self.name = name; self.expiresAt = expiresAt; self.state = state }

    /// The line that "Copy line" gives (previews/web.js): `The secret "<name>" is in my Inbox: <id>`.
    public var line: String { "The secret \"\(name)\" is in my Inbox: \(id)" }
}

/// The route of Send a secret. `DaemonError.http` carries the daemon's error text, which never has the value in it.
public protocol SecretsAPI: Sendable {
    func sendSecret(_ request: SecretRequest) async throws -> SecretRecord
}

extension DaemonClient: SecretsAPI {
    /// `POST /api/plugins/previews/secrets`, owner-strict on the daemon: the cookie makes the request the owner's, so
    /// it needs no `Origin` (the app sends none).
    public func sendSecret(_ request: SecretRequest) async throws -> SecretRecord {
        try await send("POST", "/api/plugins/previews/secrets", body: request)
    }
}
