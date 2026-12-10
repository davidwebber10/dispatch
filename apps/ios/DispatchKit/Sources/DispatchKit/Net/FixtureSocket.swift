import Foundation
import Synchronization

/// The socket of a scene (DEBUG `-scene <name>`, and tests). The first connection plays the lines of
/// `events.jsonl` in order; a line with `"_afterMs": n` waits n ms first. Each later connection is silent.
/// Each connection answers the text `ping` with `{"type":"pong"}`.
public final class FixtureSocket: SocketConnector {
    private let frames: [(afterMs: Int, data: Data)]
    private let unplayed = Mutex(true)

    public init(directory: URL) {
        let text = (try? String(contentsOf: directory.appendingPathComponent("events.jsonl"), encoding: .utf8)) ?? ""
        frames = text.split(separator: "\n").compactMap { line in
            let data = Data(line.utf8)
            guard !line.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
            let after = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["_afterMs"] as? Int ?? 0
            return (after, data)
        }
    }

    public func connect(_ request: URLRequest) async throws -> SocketConnection {
        let first = unplayed.withLock { v in defer { v = false }; return v }
        let connection = Connection()
        if first {
            let frames = self.frames
            let queue = connection.queue
            Task {
                for f in frames {
                    if f.afterMs > 0 { try? await Task.sleep(for: .milliseconds(f.afterMs)) }
                    await queue.push(f.data)
                }
            }
        }
        return connection
    }

    private final class Connection: SocketConnection {
        let queue = FrameQueue()
        func send(text: String) async throws { if text == "ping" { await queue.push(Data(#"{"type":"pong"}"#.utf8)) } }
        func receive() async throws -> Data { try await queue.next() }
        func cancel() { let q = queue; Task { await q.finish() } }
    }
}

