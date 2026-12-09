import Foundation

// The Chat wire types: packages/core/src/endless/store.ts (EndlessMessage), service.ts (WireMessage,
// ChatSettingsWire, state()), routes/endless.ts. Checked against the recorded fixtures.

/// The kind of a Chat row. The daemon has these six (store.ts EndlessKind).
public enum RowKind: String, Codable, Sendable, Equatable { case user, unii, tool, echo, work, note }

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
}

/// `GET /api/endless/messages?limit&before&around`.
public struct MessagesPage: Decodable, Sendable, Equatable {
    public var messages: [ChatRow]
    public var hasMore: Bool
    public var hasMoreAfter: Bool
    public init(messages: [ChatRow], hasMore: Bool, hasMoreAfter: Bool) { self.messages = messages; self.hasMore = hasMore; self.hasMoreAfter = hasMoreAfter }
}

public enum TurnStatus: String, Codable, Sendable, Equatable { case idle, waiting, running, failed, interrupted }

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
}

/// `GET /api/endless/state` (the fields the app reads).
public struct ChatState: Decodable, Sendable, Equatable {
    public var turn: TurnState
    public var total: Int
    public init(turn: TurnState, total: Int) { self.turn = turn; self.total = total }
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
}

/// `GET /api/endless/search?q&limit` answers `{results}`.
public struct SearchPage: Decodable, Sendable, Equatable {
    public var results: [SearchHit]
    public init(results: [SearchHit]) { self.results = results }
}
