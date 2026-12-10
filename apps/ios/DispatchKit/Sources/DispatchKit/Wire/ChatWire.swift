import Foundation

// The Chat wire types: packages/core/src/endless/store.ts (EndlessMessage), service.ts (WireMessage,
// ChatSettingsWire, state()), routes/endless.ts. Checked against the recorded fixtures.

/// The kind of a Chat row. The daemon has these six (store.ts EndlessKind). A kind that a newer daemon
/// sends is `.unknown(<its text>)`: the row stays in its page and in the cache with its raw kind.
public enum RowKind: Sendable, Hashable, Codable {
    case user, unii, tool, echo, work, note
    case unknown(String)

    public init(_ raw: String) {
        switch raw {
        case "user": self = .user
        case "unii": self = .unii
        case "tool": self = .tool
        case "echo": self = .echo
        case "work": self = .work
        case "note": self = .note
        default: self = .unknown(raw)
        }
    }

    public var rawValue: String {
        switch self {
        case .user: "user"
        case .unii: "unii"
        case .tool: "tool"
        case .echo: "echo"
        case .work: "work"
        case .note: "note"
        case .unknown(let raw): raw
        }
    }

    public init(from decoder: Decoder) throws { self.init(try decoder.singleValueContainer().decode(String.self)) }
    public func encode(to encoder: Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
}

/// One row of the Chat log. A row of the daemon never changes: a known `i` is the same row.
public struct ChatRow: Codable, Sendable, Equatable, Identifiable {
    public var i: Int
    public var kind: RowKind
    public var text: String
    public var size: Int
    public var project: String?
    public var ref: String?
    /// Media file names (`<ms>-<k>-<8 hex>-<name>`, or `<ms>-<k>-<8 hex>.<ext>` for a pasted image). Only the first row of a split text has media.
    public var media: [String]
    /// Milliseconds since 1970.
    public var createdAt: Int64
    public var isError: Bool?
    public var projectName: String?
    public var clientId: String?
    public var id: Int { i }

    public init(i: Int, kind: RowKind, text: String, size: Int, project: String?, ref: String?, media: [String], createdAt: Int64,
                isError: Bool?, projectName: String?, clientId: String?) {
        self.i = i; self.kind = kind; self.text = text; self.size = size; self.project = project; self.ref = ref
        self.media = media; self.createdAt = createdAt; self.isError = isError; self.projectName = projectName; self.clientId = clientId
    }

    private enum CodingKeys: String, CodingKey { case i, kind, text, size, project, ref, media, createdAt, isError, projectName, clientId }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        i = try c.decode(Int.self, forKey: .i)
        kind = try c.decode(RowKind.self, forKey: .kind)
        text = try c.decode(String.self, forKey: .text)
        size = try c.decode(Int.self, forKey: .size)
        project = try c.decodeIfPresent(String.self, forKey: .project)
        ref = try c.decodeIfPresent(String.self, forKey: .ref)
        media = try c.decode([String].self, forKey: .media)
        createdAt = try c.decodeMillis(forKey: .createdAt)
        isError = try c.decodeIfPresent(Bool.self, forKey: .isError)
        projectName = try c.decodeIfPresent(String.self, forKey: .projectName)
        clientId = try c.decodeIfPresent(String.self, forKey: .clientId)
    }
}

/// `GET /api/endless/messages?limit&before&around`.
/// A row that does not decode (a field a newer daemon changed) is left out; the rows beside it stay.
public struct MessagesPage: Decodable, Sendable, Equatable {
    public var messages: [ChatRow]
    public var hasMore: Bool
    public var hasMoreAfter: Bool
    public init(messages: [ChatRow], hasMore: Bool, hasMoreAfter: Bool) { self.messages = messages; self.hasMore = hasMore; self.hasMoreAfter = hasMoreAfter }

    private enum CodingKeys: String, CodingKey { case messages, hasMore, hasMoreAfter }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        messages = try c.decode(Lossy<ChatRow>.self, forKey: .messages).values
        hasMore = try c.decode(Bool.self, forKey: .hasMore)
        hasMoreAfter = try c.decode(Bool.self, forKey: .hasMoreAfter)
    }
}

/// The status of Chat's turn. A status that a newer daemon sends is `.unknown(<its text>)`.
public enum TurnStatus: Sendable, Hashable, Codable {
    case idle, waiting, running, failed, interrupted
    case unknown(String)

    public init(_ raw: String) {
        switch raw {
        case "idle": self = .idle
        case "waiting": self = .waiting
        case "running": self = .running
        case "failed": self = .failed
        case "interrupted": self = .interrupted
        default: self = .unknown(raw)
        }
    }

    public var rawValue: String {
        switch self {
        case .idle: "idle"
        case .waiting: "waiting"
        case .running: "running"
        case .failed: "failed"
        case .interrupted: "interrupted"
        case .unknown(let raw): raw
        }
    }

    public init(from decoder: Decoder) throws { self.init(try decoder.singleValueContainer().decode(String.self)) }
    public func encode(to encoder: Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
}

public struct TurnState: Codable, Sendable, Equatable {
    public var status: TurnStatus
    public var error: String?
    public init(status: TurnStatus, error: String?) { self.status = status; self.error = error }
}

/// One entry of Chat's sign-in pill (endless/signed-out.ts SignedOutEntry).
public struct SignedOutEntry: Codable, Sendable, Equatable {
    public var provider: String
    public var accountId: String
    public var signedOut: Bool
    /// Milliseconds since 1970.
    public var at: Int64
    /// The short reason, for example "The login expired".
    public var reason: String?
    public init(provider: String, accountId: String, signedOut: Bool, at: Int64, reason: String? = nil) {
        self.provider = provider; self.accountId = accountId; self.signedOut = signedOut; self.at = at; self.reason = reason
    }

    private enum CodingKeys: String, CodingKey { case provider, accountId, signedOut, at, reason }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        provider = try c.decode(String.self, forKey: .provider)
        accountId = try c.decode(String.self, forKey: .accountId)
        signedOut = try c.decode(Bool.self, forKey: .signedOut)
        at = try c.decodeMillis(forKey: .at)
        reason = try c.decodeIfPresent(String.self, forKey: .reason)
    }
}

/// `GET /api/endless/state` (the fields the app reads).
public struct ChatState: Decodable, Sendable, Equatable {
    public var turn: TurnState
    public var total: Int
    /// The accounts signed out for Chat. An older daemon has no field (nil).
    public var signedOut: [SignedOutEntry]?
    public init(turn: TurnState, total: Int, signedOut: [SignedOutEntry]? = nil) { self.turn = turn; self.total = total; self.signedOut = signedOut }
}

/// `GET /api/endless/settings` and the `endless:settings` frame (service.ts ChatSettingsWire).
public struct ChatSettings: Codable, Sendable, Equatable {
    public var harness: String
    public var harnesses: [String]
    public var model: String?
    public var effort: String?
    public var defaultModel: String
    public var accountId: String?
    public var fast: Bool
    public var fastAvailable: Bool
    public var fastReason: String?
    public init(harness: String, harnesses: [String], model: String?, effort: String?, defaultModel: String, accountId: String?,
                fast: Bool, fastAvailable: Bool, fastReason: String?) {
        self.harness = harness; self.harnesses = harnesses; self.model = model; self.effort = effort; self.defaultModel = defaultModel
        self.accountId = accountId; self.fast = fast; self.fastAvailable = fastAvailable; self.fastReason = fastReason
    }
}

/// One hit of `GET /api/endless/search`. `snippet` marks the match with U+0002 and U+0003.
public struct SearchHit: Decodable, Sendable, Equatable {
    public var i: Int
    public var kind: RowKind
    public var project: String?
    public var createdAt: Int64
    public var snippet: String
    public var projectName: String?
    public init(i: Int, kind: RowKind, project: String?, createdAt: Int64, snippet: String, projectName: String?) {
        self.i = i; self.kind = kind; self.project = project; self.createdAt = createdAt; self.snippet = snippet; self.projectName = projectName
    }

    private enum CodingKeys: String, CodingKey { case i, kind, project, createdAt, snippet, projectName }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        i = try c.decode(Int.self, forKey: .i)
        kind = try c.decode(RowKind.self, forKey: .kind)
        project = try c.decodeIfPresent(String.self, forKey: .project)
        createdAt = try c.decodeMillis(forKey: .createdAt)
        snippet = try c.decode(String.self, forKey: .snippet)
        projectName = try c.decodeIfPresent(String.self, forKey: .projectName)
    }
}

/// `GET /api/endless/search?q&limit` answers `{results}`.
public struct SearchPage: Decodable, Sendable, Equatable {
    public var results: [SearchHit]
    public init(results: [SearchHit]) { self.results = results }
}

/// An array whose elements that do not decode are left out (a newer daemon must not blank a page).
struct Lossy<Element: Decodable>: Decodable {
    var values: [Element]
    init(from decoder: Decoder) throws {
        var c = try decoder.unkeyedContainer()
        var out: [Element] = []
        while !c.isAtEnd {
            // A failed decode does not move the container on: read the element as any JSON value to skip it.
            if let v = try? c.decode(Element.self) { out.append(v) } else if (try? c.decode(JSONValue.self)) == nil { break }
        }
        values = out
    }
}
