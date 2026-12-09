import Foundation

// The Inbox wire types: GET /api/inbox, /api/inbox/unread, /api/inbox/drops/:id
// (packages/core/src/plugins/previews, kinds in packages/plugins/previews/mcp/kinds.mjs).

/// The kind of a drop. A kind that a newer daemon sends decodes to `.unknown`.
public enum InboxKind: String, Sendable, Equatable, Codable {
    case command, link, code, secret, steps, diff, table, doc, text, images, files, card, unknown
    public init(from decoder: Decoder) throws {
        self = InboxKind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

public struct InboxFile: Decodable, Sendable, Equatable {
    public var id: String
    public var name: String
    public var size: Int
    public var type: String
    /// A path of the daemon: `/api/inbox/drops/<drop>/files/<file>`.
    public var url: String
    public init(id: String, name: String, size: Int, type: String, url: String) { self.id = id; self.name = name; self.size = size; self.type = type; self.url = url }
}

public struct InboxStep: Decodable, Sendable, Equatable {
    public var text: String
    public var command: String?
    public init(text: String, command: String?) { self.text = text; self.command = command }
}

/// Whether a secret drop still holds its value. The list never carries the value.
public struct SecretFacts: Decodable, Sendable, Equatable {
    public var present: Bool
    public var expired: Bool
    public init(present: Bool, expired: Bool) { self.present = present; self.expired = expired }
}

/// One drop. A `card` has no `fields` in this answer (G10): its view shows the title, note, text and URL.
public struct InboxDrop: Decodable, Sendable, Equatable, Identifiable {
    public var id: String
    public var threadId: String?
    public var threadTitle: String?
    public var projectId: String?
    public var projectName: String?
    public var title: String
    public var note: String?
    public var kind: InboxKind
    /// ISO 8601.
    public var createdAt: String
    public var read: Bool
    public var files: [InboxFile]
    public var text: String?
    public var url: String?
    public var commands: [String]?
    public var cwd: String?
    public var language: String?
    public var steps: [InboxStep]?
    public var secret: SecretFacts?

    public init(id: String, threadId: String?, threadTitle: String?, projectId: String?, projectName: String?, title: String, note: String?,
                kind: InboxKind, createdAt: String, read: Bool, files: [InboxFile], text: String?, url: String?, commands: [String]?,
                cwd: String?, language: String?, steps: [InboxStep]?, secret: SecretFacts?) {
        self.id = id; self.threadId = threadId; self.threadTitle = threadTitle; self.projectId = projectId; self.projectName = projectName
        self.title = title; self.note = note; self.kind = kind; self.createdAt = createdAt; self.read = read; self.files = files
        self.text = text; self.url = url; self.commands = commands; self.cwd = cwd; self.language = language; self.steps = steps; self.secret = secret
    }
}

/// `GET /api/inbox`.
/// A drop that does not decode is left out; the drops beside it stay.
public struct InboxPage: Decodable, Sendable, Equatable {
    public var drops: [InboxDrop]
    public var hasMore: Bool
    public var unread: Int
    public init(drops: [InboxDrop], hasMore: Bool, unread: Int) { self.drops = drops; self.hasMore = hasMore; self.unread = unread }

    private enum CodingKeys: String, CodingKey { case drops, hasMore, unread }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        drops = try c.decode(Lossy<InboxDrop>.self, forKey: .drops).values
        hasMore = try c.decode(Bool.self, forKey: .hasMore)
        unread = try c.decode(Int.self, forKey: .unread)
    }
}

/// `GET /api/inbox/unread` (the answer also has `byThread` and `byProject`).
public struct InboxUnread: Decodable, Sendable, Equatable {
    public var total: Int
    public init(total: Int) { self.total = total }
}
