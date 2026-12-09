import Foundation

public struct SendImage: Codable, Sendable, Equatable {
    public var media_type: String
    public var data: String
    public init(media_type: String, data: String) { self.media_type = media_type; self.data = data }
}

public struct SendFile: Codable, Sendable, Equatable {
    public var name: String
    public var media_type: String
    public var data: String
    public init(name: String, media_type: String, data: String) { self.name = name; self.media_type = media_type; self.data = data }
}

/// `POST /api/endless/send`. `project` is sent as null when nil; `clientId` is left out when nil
/// (a daemon with no `chat-client-id`).
public struct SendBody: Codable, Sendable, Equatable {
    public var text: String
    public var project: String?
    public var images: [SendImage]
    public var files: [SendFile]
    public var clientId: String?

    public init(text: String, project: String?, images: [SendImage], files: [SendFile], clientId: String?) {
        self.text = text; self.project = project; self.images = images; self.files = files; self.clientId = clientId
    }

    private enum CodingKeys: String, CodingKey { case text, project, images, files, clientId }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(text, forKey: .text)
        try c.encode(project, forKey: .project)
        try c.encode(images, forKey: .images)
        try c.encode(files, forKey: .files)
        try c.encodeIfPresent(clientId, forKey: .clientId)
    }
}

/// `202 {ok:true}` is a new message; `200 {ok:true, duplicate:true}` is a message the daemon has (same `clientId`).
public enum SendAnswer: Sendable, Equatable { case accepted, duplicate }

/// `PUT /api/endless/settings`. A field that is nil is left out. A field that is `.some(nil)` is sent as null
/// (the default model, the default account).
public struct SettingsPatch: Encodable, Sendable, Equatable {
    public var harness: String?
    public var model: String??
    public var effort: String??
    public var accountId: String??
    public var fast: Bool?

    public init(harness: String? = nil, model: String?? = nil, effort: String?? = nil, accountId: String?? = nil, fast: Bool? = nil) {
        self.harness = harness; self.model = model; self.effort = effort; self.accountId = accountId; self.fast = fast
    }

    private enum CodingKeys: String, CodingKey { case harness, model, effort, accountId, fast }
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(harness, forKey: .harness)
        if let model { try c.encode(model, forKey: .model) }
        if let effort { try c.encode(effort, forKey: .effort) }
        if let accountId { try c.encode(accountId, forKey: .accountId) }
        try c.encodeIfPresent(fast, forKey: .fast)
    }
}

/// The Chat routes (`/api/endless/*`). Each throws `DaemonError`; a `503` is Chat that is starting or failed to start.
public protocol ChatAPI: Sendable {
    func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage
    /// The rows after row `after`, oldest first: the newer page of a window (4.22.0, capability `chat-after-page`).
    /// A daemon that does not know the parameter answers the tail (the store checks that each row is after `after`).
    func messages(after: Int, limit: Int) async throws -> MessagesPage
    func state() async throws -> ChatState
    func settings() async throws -> ChatSettings
    func putSettings(_ patch: SettingsPatch) async throws
    func send(_ body: SendBody) async throws -> SendAnswer
    func retry() async throws
    func stop() async throws
    func search(_ q: String, limit: Int) async throws -> [SearchHit]
    func projects() async throws -> ProjectsPage
}

extension ChatAPI {
    /// An API with no newer page (a stand-in of a test): the route is not there.
    public func messages(after: Int, limit: Int) async throws -> MessagesPage {
        throw DaemonError.http(status: 404, error: "not_found")
    }
}

extension DaemonClient: ChatAPI {
    public func messages(limit: Int, before: Int?, around: Int?) async throws -> MessagesPage {
        var q = ["limit": String(limit)]
        if let before { q["before"] = String(before) }
        if let around { q["around"] = String(around) }
        return try await get("/api/endless/messages", query: q)
    }

    public func messages(after: Int, limit: Int) async throws -> MessagesPage {
        try await get("/api/endless/messages", query: ["after": String(after), "limit": String(limit)])
    }

    public func state() async throws -> ChatState { try await get("/api/endless/state") }
    public func settings() async throws -> ChatSettings { try await get("/api/endless/settings") }

    /// The answer has no body that the app reads: the store asks `settings()` after it.
    public func putSettings(_ patch: SettingsPatch) async throws {
        _ = try await call("PUT", "/api/endless/settings", body: try JSONEncoder().encode(patch))
    }

    public func send(_ body: SendBody) async throws -> SendAnswer {
        let (data, response) = try await call("POST", "/api/endless/send", body: try JSONEncoder().encode(body))
        struct Answer: Decodable { var duplicate: Bool? }
        if response.statusCode == 200, (try? JSONDecoder().decode(Answer.self, from: data))?.duplicate == true { return .duplicate }
        return .accepted
    }

    /// A `409` (nothing to retry) throws `.http(409, …)`.
    public func retry() async throws { _ = try await call("POST", "/api/endless/retry") }
    /// A `409` (no turn is running) throws `.http(409, …)`; the caller decides that it is not an error.
    public func stop() async throws { _ = try await call("POST", "/api/endless/stop") }

    public func search(_ q: String, limit: Int) async throws -> [SearchHit] {
        let page: SearchPage = try await get("/api/endless/search", query: ["q": q, "limit": String(limit)])
        return page.results
    }

    public func projects() async throws -> ProjectsPage { try await get("/api/endless/projects") }
}
