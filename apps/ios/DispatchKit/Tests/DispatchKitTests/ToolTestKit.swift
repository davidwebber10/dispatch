import Foundation
@testable import DispatchKit

/// Builders for the tests of the conversation items, the timeline and the tool-call rules (Tasks 13 to 15).
/// A namespace, so that the names do not meet the helpers of other suites. Each test file makes short
/// fileprivate aliases (`m`, `call`, `fold`) of these.
enum ToolTestKit {
    /// A Chat row as the web tests make one (`m(i, kind, text, over)`).
    static func row(_ i: Int, _ kind: RowKind, _ text: String, ref: String? = nil, project: String? = nil, projectName: String? = nil,
                    media: [String] = [], createdAt: Int64 = 0, isError: Bool? = nil, clientId: String? = nil) -> ChatRow {
        ChatRow(i: i, kind: kind, text: text, size: text.utf8.count, project: project, ref: ref, media: media, createdAt: createdAt,
                isError: isError, projectName: projectName, clientId: clientId)
    }

    /// The JSON text of the arguments, in the order given (as `JSON.stringify` of a JS object literal).
    static func json(_ args: KeyValuePairs<String, Any>) -> String {
        let parts = args.map { key, value -> String in
            let k = String(decoding: try! JSONSerialization.data(withJSONObject: key, options: [.fragmentsAllowed]), as: UTF8.self)
            let v = String(decoding: try! JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]), as: UTF8.self)
            return "\(k):\(v)"
        }
        return "{" + parts.joined(separator: ",") + "}"
    }

    /// A tool call with JSON input and no result (`call(name, args)` of the web tests).
    static func call(_ name: String, _ args: KeyValuePairs<String, Any> = [:], i: Int = 1) -> ToolCall {
        ToolCall(id: "chat:t\(i)", i: i, name: name, input: json(args), result: nil, project: nil)
    }

    /// A fold of `n` Read calls, i 1 to n.
    static func fold(calls n: Int, isTail: Bool = false) -> Fold {
        let calls = (1...n).map { call("Read", ["file_path": "/r/f\($0).ts"], i: $0) }
        return Fold(id: "fold:\(calls[0].id)", calls: calls, isTail: isTail)
    }
}

extension ToolCall {
    /// The same call with a result (`res(toolId, text, isError)` of the web tests).
    func with(_ text: String, error: Bool) -> ToolCall {
        var c = self
        c.result = ToolResult(text: text, isError: error)
        return c
    }
}
