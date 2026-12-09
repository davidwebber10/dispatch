import Foundation

/// Answers from a scene folder (DEBUG `-scene <name>`, and tests). `routes.json` maps
/// `"<METHOD> <path>"` (or `"<METHOD> <path>?<query>"`, which wins) to a file of the folder, or to
/// `{"status": 401, "file": "x.json"}` / `{"status": 200, "body": {...}, "headers": {...}}`.
/// A key `"<METHOD> <path> <body>"` (the exact request body) wins over both: a scene can answer one
/// code with 401. A route that is not there answers `404 {"error":"not_found"}`.
public final class FixtureTransport: HTTPTransport {
    private struct Entry: Sendable { var status: Int; var body: Data; var headers: [String: String] }
    private let routes: [String: Entry]

    public init(directory: URL) {
        var routes: [String: Entry] = [:]
        if let data = try? Data(contentsOf: directory.appendingPathComponent("routes.json")),
           let map = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            for (key, value) in map {
                if let file = value as? String {
                    routes[key] = Entry(status: 200, body: (try? Data(contentsOf: directory.appendingPathComponent(file))) ?? Data(), headers: [:])
                } else if let o = value as? [String: Any] {
                    var body = Data()
                    if let file = o["file"] as? String { body = (try? Data(contentsOf: directory.appendingPathComponent(file))) ?? Data() }
                    else if let b = o["body"], let d = try? JSONSerialization.data(withJSONObject: b, options: [.fragmentsAllowed]) { body = d }
                    routes[key] = Entry(status: o["status"] as? Int ?? 200, body: body, headers: o["headers"] as? [String: String] ?? [:])
                }
            }
        }
        self.routes = routes
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let method = request.httpMethod ?? "GET"
        let url = request.url!
        let path = url.path
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedQuery
        let body = request.httpBody.map { String(decoding: $0, as: UTF8.self) }
        let entry = body.flatMap { routes["\(method) \(path) \($0)"] } ?? query.flatMap { routes["\(method) \(path)?\($0)"] } ?? routes["\(method) \(path)"]
            ?? Entry(status: 404, body: Data(#"{"error":"not_found"}"#.utf8), headers: [:])
        let headers = ["Content-Type": "application/json"].merging(entry.headers) { $1 }
        return (entry.body, HTTPURLResponse(url: url, statusCode: entry.status, httpVersion: "HTTP/1.1", headerFields: headers)!)
    }
}
