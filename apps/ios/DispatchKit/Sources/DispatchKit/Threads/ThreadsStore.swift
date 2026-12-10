import Foundation
import Observation

/// The routes of the Threads sheet.
public protocol ThreadsAPI: Sendable {
    /// `GET /api/endless/projects`.
    func projects() async throws -> ProjectsPage
    /// `GET /api/terminals/<id>`: `config.alertsEnabled`.
    func bell(_ id: String) async throws -> Bool
    /// `PATCH /api/terminals/<id>/alerts {enabled}`.
    func setBell(_ id: String, on: Bool) async throws
    /// `DELETE /api/terminals/<id>` (the thread goes to the archive).
    func archive(_ id: String) async throws
}

private struct TerminalAnswer: Decodable, Sendable {
    struct Config: Decodable, Sendable { var alertsEnabled: Bool? }
    var config: Config?
}
private struct BellBody: Encodable, Sendable { var enabled: Bool }

extension DaemonClient: ThreadsAPI {
    public func bell(_ id: String) async throws -> Bool {
        let t: TerminalAnswer = try await get("/api/terminals/\(Self.segment(id))")
        return t.config?.alertsEnabled == true
    }
    public func setBell(_ id: String, on: Bool) async throws {
        _ = try await call("PATCH", "/api/terminals/\(Self.segment(id))/alerts", body: try JSONEncoder().encode(BellBody(enabled: on)))
    }
    public func archive(_ id: String) async throws { _ = try await call("DELETE", "/api/terminals/\(Self.segment(id))") }
}

/// The Threads sheet (screen 8): the threads that Chat started and those with the bell on, in groups.
/// No poll: a `terminal:*` or `session:tabs-changed` event asks for a reload, 600 ms after the last one
/// and 3 s at most after the first.
@MainActor @Observable public final class ThreadsStore {
    public static let quiet: Duration = .milliseconds(600), longest: Duration = .seconds(3)
    /// The bells that the store reads for one answer (in parallel).
    public static let bellReads = 60

    public private(set) var groups: [ThreadGroup] = []
    public private(set) var bells: Set<String> = []
    public private(set) var needsYou = 0
    /// True after the first answer.
    public private(set) var loaded = false

    private let api: ThreadsAPI
    private let sleep: @Sendable (Duration) async -> Void
    @ObservationIgnored private var threads: [PaneThread] = []
    /// The bell of each thread, read one time and kept by id (a change from elsewhere clears it).
    @ObservationIgnored private var bellOf: [String: Bool] = [:]
    /// The threads whose bell the owner turned off in the sheet: they stay until the sheet closes.
    @ObservationIgnored private var kept: Set<String> = []
    @ObservationIgnored private var generation = 0
    @ObservationIgnored var reloadTask: Task<Void, Never>?

    public init(api: ThreadsAPI, sleep: @escaping @Sendable (Duration) async -> Void) {
        self.api = api
        self.sleep = sleep
    }

    public func load() async {
        guard let page = try? await api.projects() else { return }
        threads = page.threads
        let need = page.threads.prefix(Self.bellReads).map(\.id).filter { bellOf[$0] == nil }
        let api = api
        let read = await withTaskGroup(of: (String, Bool?).self, returning: [(String, Bool?)].self) { group in
            for id in need { group.addTask { (id, try? await api.bell(id)) } }
            var out: [(String, Bool?)] = []
            for await r in group { out.append(r) }
            return out
        }
        for (id, on) in read { if let on { bellOf[id] = on } }
        loaded = true
        regroup()
    }

    public func apply(_ event: ServerEvent) {
        guard case .terminal(let change) = event else { return }
        switch change {
        case .tabs(let sessionId):
            // A bell may have changed on the Mac (the alerts route broadcasts this event): read those again.
            for t in threads where t.project == sessionId { bellOf[t.id] = nil }
        case .removed(let id):
            bellOf[id] = nil
        default:
            break
        }
        generation += 1
        guard reloadTask == nil else { return }
        reloadTask = Task { [weak self] in await self?.waitThenLoad() }
    }

    public func setBell(_ id: String, on: Bool) async {
        let before = bellOf[id]
        bellOf[id] = on
        if !on { kept.insert(id) }
        regroup()
        do { try await api.setBell(id, on: on) }
        catch { bellOf[id] = before; regroup() }
    }

    public func archive(_ id: String) async {
        do { try await api.archive(id) } catch { return }
        threads.removeAll { $0.id == id }
        bellOf[id] = nil
        kept.remove(id)
        regroup()
    }

    /// The sheet closed: a thread whose bell went off there (and that Chat did not start) leaves the list.
    public func sheetClosed() {
        kept = []
        regroup()
    }

    /// The pairing ended: nothing of the old Mac stays.
    public func clear() {
        threads = []; bellOf = [:]; kept = []; loaded = false
        reloadTask?.cancel(); reloadTask = nil
        regroup()
    }

    private func waitThenLoad() async {
        var waited: Duration = .zero
        while !Task.isCancelled {
            let seen = generation
            await sleep(Self.quiet)
            waited += Self.quiet
            if seen == generation || waited >= Self.longest { break }
        }
        // Before the load: an event during it asks for one more.
        reloadTask = nil
        guard !Task.isCancelled else { return }
        await load()
    }

    private func regroup() {
        bells = Set(bellOf.filter(\.value).keys)
        groups = ThreadGroups.build(threads, bells: bells.union(kept))
        needsYou = groups.first { $0.title == "Needs you" }?.threads.count ?? 0
    }
}
