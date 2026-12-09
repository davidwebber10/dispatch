import Foundation

/// `GET /api/settings/dictation`: the provider, the model and the name of the secret that the Mac uses for dictation.
/// `saved` is false until the owner saves the setup once on the Mac.
public struct DictationSetup: Codable, Sendable, Equatable {
    public var provider: String?
    public var model: String?
    public var secretName: String?
    public var saved: Bool?

    public init(provider: String?, model: String?, secretName: String?, saved: Bool?) {
        self.provider = provider; self.model = model; self.secretName = secretName; self.saved = saved
    }

    /// The Mac can transcribe: the setup is saved and names a provider.
    public var isReady: Bool { saved == true && !(provider ?? "").trimmingCharacters(in: .whitespaces).isEmpty }
}

/// The dictation routes of the Mac. The app's one is `DaemonClient` (it proves the address first on plain http);
/// tests and scenes give their own.
public protocol DictationAPI: Sendable {
    func dictationSetup() async throws -> DictationSetup
    /// `POST /api/transcribe` with the audio as a multipart form. `sent` gets the part of the upload that is sent.
    func transcribe(audio: Data, setup: DictationSetup, mimeType: String, sent: @escaping @Sendable (Double) -> Void) async throws -> String
}

/// The multipart body of `POST /api/transcribe` (the web's `FormData`): the text fields first, in a fixed order,
/// then the audio as the part `file`. The bytes of the audio go in as they are.
public enum Multipart {
    public static let audioName = "audio.m4a"

    public static func boundary() -> String { "DispatchBoundary-\(UUID().uuidString)" }

    public static func contentType(boundary: String) -> String { "multipart/form-data; boundary=\(boundary)" }

    /// The fields in their order: provider, model, secretName, mimeType, then language when there is one.
    public static func transcribeFields(_ setup: DictationSetup, mimeType: String, language: String? = nil) -> [(String, String)] {
        var fields = [("provider", setup.provider ?? ""), ("model", setup.model ?? ""), ("secretName", setup.secretName ?? ""), ("mimeType", mimeType)]
        if let language, !language.isEmpty { fields.append(("language", language)) }
        return fields
    }

    /// The body: each field as a part, then the file part (`name`, `filename`, `contentType`), then the end line.
    public static func body(fields: [(String, String)], fileField: String, filename: String, contentType: String, file: Data, boundary: String) -> Data {
        var d = Data()
        func line(_ s: String) { d.append(Data((s + "\r\n").utf8)) }
        for (name, value) in fields {
            line("--\(boundary)")
            line("Content-Disposition: form-data; name=\"\(escape(name))\"")
            line("")
            line(value)
        }
        line("--\(boundary)")
        line("Content-Disposition: form-data; name=\"\(escape(fileField))\"; filename=\"\(escape(filename))\"")
        line("Content-Type: \(contentType)")
        line("")
        d.append(file)
        line("")
        line("--\(boundary)--")
        return d
    }

    /// A quote or a line end in a name would end the header early.
    static func escape(_ s: String) -> String {
        s.replacingOccurrences(of: "\"", with: "%22").replacingOccurrences(of: "\r", with: "%0D").replacingOccurrences(of: "\n", with: "%0A")
    }
}

extension DaemonClient: DictationAPI {
    /// The most seconds with no data on an upload: the Mac waits for the provider before it answers (the web's limit).
    public static let transcribeTimeout: TimeInterval = 5 * 60

    public func dictationSetup() async throws -> DictationSetup { try await get("/api/settings/dictation") }

    public func transcribe(audio: Data, setup: DictationSetup, mimeType: String, sent: @escaping @Sendable (Double) -> Void) async throws -> String {
        let boundary = Multipart.boundary()
        let body = Multipart.body(fields: Multipart.transcribeFields(setup, mimeType: mimeType), fileField: "file", filename: Multipart.audioName,
                                  contentType: mimeType, file: audio, boundary: boundary)
        let (data, _) = try await call("POST", "/api/transcribe", body: body, contentType: Multipart.contentType(boundary: boundary),
                                       timeout: Self.transcribeTimeout, sent: sent)
        struct Answer: Decodable { var text: String? }
        do { return try JSONDecoder().decode(Answer.self, from: data).text ?? "" }
        catch { throw DaemonError.badAnswer("/api/transcribe: \(error)") }
    }
}

/// The dictation routes on the client of the moment (the app's client changes with the route). No client: each call
/// fails as with no network.
public struct ClientDictationAPI: DictationAPI {
    private let client: @Sendable () async -> DaemonClient?
    public init(client: @escaping @Sendable () async -> DaemonClient?) { self.client = client }

    private func current() async throws -> DaemonClient {
        guard let c = await client() else { throw DaemonError.unreachable(.notConnectedToInternet) }
        return c
    }

    public func dictationSetup() async throws -> DictationSetup { try await current().dictationSetup() }

    public func transcribe(audio: Data, setup: DictationSetup, mimeType: String, sent: @escaping @Sendable (Double) -> Void) async throws -> String {
        try await current().transcribe(audio: audio, setup: setup, mimeType: mimeType, sent: sent)
    }
}
