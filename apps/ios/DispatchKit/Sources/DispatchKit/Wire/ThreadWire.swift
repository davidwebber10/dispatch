import Foundation

// GET /api/endless/projects (packages/core/src/endless/pane.ts, projects.ts).

/// The state of a thread in the pane. A state that a newer daemon sends decodes to `.idle`.
public enum PaneState: String, Sendable, Equatable, Codable {
    case working, needs_you, queued, error, done, idle
    public init(from decoder: Decoder) throws {
        self = PaneState(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .idle
    }
}

public struct PaneThread: Decodable, Sendable, Equatable, Identifiable {
    public var id: String
    public var project: String
    public var label: String
    public var harness: String
    public var state: PaneState
    /// "chat", "user", ...
    public var startedBy: String
    /// ISO 8601.
    public var startedAt: String
    public var lastActivityAt: String?
    public var question: String?
    public var structured: Bool
    /// The model the thread runs (the live one, else the saved choice, often an alias such as "opus"). Nil when the
    /// thread uses its CLI's default, and from a daemon that does not send the field.
    public var model: String?
    public init(id: String, project: String, label: String, harness: String, state: PaneState, startedBy: String, startedAt: String,
                lastActivityAt: String?, question: String?, structured: Bool, model: String? = nil) {
        self.id = id; self.project = project; self.label = label; self.harness = harness; self.state = state; self.startedBy = startedBy
        self.startedAt = startedAt; self.lastActivityAt = lastActivityAt; self.question = question; self.structured = structured
        self.model = model
    }
}

public struct ProjectStatus: Decodable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public init(id: String, name: String) { self.id = id; self.name = name }
}

public struct ProjectsPage: Decodable, Sendable, Equatable {
    public var projects: [ProjectStatus]
    public var threads: [PaneThread]
    public var truncated: Bool
    public init(projects: [ProjectStatus], threads: [PaneThread], truncated: Bool) { self.projects = projects; self.threads = threads; self.truncated = truncated }
}
