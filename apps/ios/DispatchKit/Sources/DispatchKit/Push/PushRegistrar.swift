import Foundation
import Synchronization
import os

/// The push routes of the daemon.
public protocol PushAPI: Sendable {
    /// `POST /api/push/apns/devices {token, environment}`: the `deviceId` of the answer.
    func registerDevice(token: String, environment: APSEnvironment) async throws -> String
    /// `DELETE /api/push/apns/devices`: the daemon forgets the token of this device.
    func unregisterDevice() async throws
    /// `POST /api/push/presence {deviceId, foreground, view?: "chat"}`.
    func presence(deviceId: String, foreground: Bool, chat: Bool) async throws
}

/// Small values that outlive a launch (UserDefaults in the app). Never a token or a credential.
public protocol KeyValueStore: Sendable {
    func string(_ key: String) -> String?
    func set(_ key: String, _ value: String?)
}

/// A `KeyValueStore` in memory: for tests and scenes.
public final class MemoryKeyValueStore: KeyValueStore {
    private let values = Mutex<[String: String]>([:])
    public init() {}
    public func string(_ key: String) -> String? { values.withLock { $0[key] } }
    public func set(_ key: String, _ value: String?) { values.withLock { $0[key] = value } }
    public var all: [String: String] { values.withLock { $0 } }
}

struct DeviceBody: Encodable, Sendable { var token: String; var environment: String }
struct DeviceAnswer: Decodable, Sendable { var deviceId: String }

/// The body of a presence report: `view` only while Chat is on screen.
struct PresenceBody: Encodable, Sendable {
    var deviceId: String
    var foreground: Bool
    var chat: Bool
    private enum CodingKeys: String, CodingKey { case deviceId, foreground, view }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(deviceId, forKey: .deviceId)
        try c.encode(foreground, forKey: .foreground)
        if chat { try c.encode("chat", forKey: .view) }
    }
    func json() throws -> Data { try JSONEncoder().encode(self) }
}

extension DaemonClient: PushAPI {
    public func registerDevice(token: String, environment: APSEnvironment) async throws -> String {
        let a: DeviceAnswer = try await send("POST", "/api/push/apns/devices", body: DeviceBody(token: token, environment: environment.rawValue))
        return a.deviceId
    }
    public func unregisterDevice() async throws { _ = try await call("DELETE", "/api/push/apns/devices") }
    public func presence(deviceId: String, foreground: Bool, chat: Bool) async throws {
        _ = try await call("POST", "/api/push/presence", body: try PresenceBody(deviceId: deviceId, foreground: foreground, chat: chat).json())
    }
}

/// The APNs token at the daemon. It sends the token one time for each launch (and for each new token, and
/// after a new pairing), and keeps the `deviceId` of the answer (key `push.deviceId`). The token itself is kept
/// in memory only, and no log line holds it.
public actor PushRegistrar {
    public static let deviceIdKey = "push.deviceId"

    public enum State: Sendable, Equatable {
        /// Nothing sent yet in this launch.
        case idle
        case registered
        /// The daemon has no `apns-v1`.
        case noCapability
        /// `403 device_required`: the cookie is not of a signed-in device. Not sent again until a new pairing.
        case deviceRequired
        /// `400 bad_token`.
        case badToken
        /// No answer, or another error: the next launch (or the next call) tries again.
        case failed
        /// The owner turned notifications off in the app (the token was deleted at the daemon).
        case off
    }

    public private(set) var state: State = .idle
    public var deviceId: String? { store.string(Self.deviceIdKey) }

    private let api: PushAPI
    private let store: KeyValueStore
    /// The token and environment that the daemon took in this launch.
    private var sent: (String, APSEnvironment)?
    private var refused: String?
    private static let log = Logger(subsystem: "dispatch.ios", category: "push")

    public init(api: PushAPI, store: KeyValueStore) {
        self.api = api
        self.store = store
    }

    public func register(token: Data, environment: APSEnvironment, hasCapability: Bool) async {
        guard hasCapability else { state = .noCapability; return }
        guard state != .deviceRequired else { return }
        let hex = hexToken(token)
        if let s = sent, s.0 == hex, s.1 == environment { return }
        if refused == hex { return }
        do {
            let id = try await api.registerDevice(token: hex, environment: environment)
            store.set(Self.deviceIdKey, id)
            sent = (hex, environment)
            state = .registered
        } catch DaemonError.http(status: 403, _, _) {
            Self.log.error("APNs device registration refused: 403 device_required")
            state = .deviceRequired
        } catch DaemonError.http(status: 400, let e, _) {
            Self.log.error("APNs device registration refused: 400 \(e, privacy: .public)")
            refused = hex
            state = .badToken
        } catch {
            Self.log.error("APNs device registration failed: \(Self.reason(error), privacy: .public)")
            state = .failed
        }
    }

    /// `DELETE /api/push/apns/devices` ("Disconnect this iPhone", notifications off in the app), then forgets.
    /// False when the Mac did not take it: nothing is forgotten (the Mac still has the token), so the caller can
    /// tell the owner and send it again.
    @discardableResult public func unregister() async -> Bool {
        do { try await api.unregisterDevice() }
        catch {
            Self.log.error("APNs device removal failed: \(Self.reason(error), privacy: .public)")
            // Review 2, N10: the answer may be lost after the daemon deleted the token: the next `register` sends it
            // again (the daemon takes the same token twice).
            sent = nil
            return false
        }
        forget()
        state = .off
        return true
    }

    /// A new pairing (or a revoke): the next `register` sends the token again.
    public func reset() {
        forget()
        state = .idle
    }

    private func forget() {
        store.set(Self.deviceIdKey, nil)
        sent = nil
        refused = nil
    }

    /// The reason of an error for a log line: a status or a URL error code, never a body or a token.
    private static func reason(_ error: Error) -> String {
        switch error {
        case DaemonError.http(let status, _, _): return "status \(status)"
        case DaemonError.unreachable(let code): return "unreachable \(code.rawValue)"
        case DaemonError.badAnswer: return "bad answer"
        default: return "other"
        }
    }
}
