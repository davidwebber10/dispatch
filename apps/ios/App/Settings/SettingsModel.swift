import Foundation
import Observation
import DispatchKit

/// Settings (Task 33). Each setting takes effect at once and survives a restart. What the daemon owns ("Show
/// message text", the APNs key, a test notification) is read from the daemon and written to it, with no copy in
/// the app; a write that fails puts the control back and says why. What the app owns lives in `AppModel` (the
/// name of the Mac, the fallback address, tool calls), so the Connection sheet and the Chat menu show the same
/// values.
@MainActor @Observable final class SettingsModel {
    static let sameAddressText = "That is the address of the Mac already."
    static let noKeyText = "The Mac has no APNs key. Add it in Settings > Notifications on the Mac."
    static let testNoKeyText = "The Mac has no APNs key yet. Add one in Dispatch on the Mac: Settings › iPhone app."
    static let noAnswerText = "the Mac does not answer."
    static let fallbackPlainHTTPQuestion = "This address is not encrypted and is not on your tailnet or your Wi-Fi network. Your messages could be read on the way. Use it anyway?"
    static let twoNotificationsText = "If the web page of Dispatch is also installed on this iPhone with notifications on, each notification comes two times. Remove the row of the web page in Settings > Notifications on the Mac."

    let app: AppModel

    /// "Show message text" (`notificationText` of `/api/settings/usage-limits`); nil until the Mac answered.
    private(set) var showTextValue: Bool?
    private(set) var showTextError: String?
    private(set) var savingShowText = false
    /// `configured` of `GET /api/push/apns`; nil until the Mac answered.
    private(set) var apnsConfigured: Bool?
    /// The lines of the last "Send a test notification".
    private(set) var testResult: [String]?
    private(set) var testing = false
    /// Why the last fallback address was refused.
    private(set) var fallbackError: String?
    /// A plain HTTP fallback that is not private: it is kept only after the owner says yes.
    private(set) var plainHTTPPending: DaemonAddress?

    init(app: AppModel) { self.app = app }

    // MARK: - MAC

    /// Settings › Name. Empty: the name that the daemon gave.
    var macName: String {
        get { app.macNameOverride ?? "" }
        set { app.setMacNameOverride(newValue) }
    }

    /// The daemon's name (the placeholder of the field).
    var macNamePlaceholder: String { app.facts?.macName ?? app.address?.firstLabel ?? "Mac" }

    var address: String { app.address?.url.absoluteString ?? "" }

    /// Settings › Fallback address. "" removes it. Another text must pass `DaemonAddress` (no path, a good port);
    /// it is not the first address; plain HTTP to an address that is not private waits for `confirmPlainHTTP()`.
    /// A refused text keeps the old value and sets `fallbackError`.
    var fallbackAddress: String {
        get { app.fallbackAddress?.url.absoluteString ?? "" }
        set {
            plainHTTPPending = nil
            if newValue.isEmpty {
                fallbackError = nil
                app.setFallbackAddress(nil)
                return
            }
            switch DaemonAddress.parse(newValue) {
            case .failure(let problem):
                fallbackError = problem.text
            case .success(let a) where a == app.address:
                fallbackError = Self.sameAddressText
            case .success(let a) where a.needsPlainHTTPWarning:
                fallbackError = nil
                plainHTTPPending = a
            case .success(let a):
                fallbackError = nil
                app.setFallbackAddress(a)
            }
        }
    }

    func confirmPlainHTTP() {
        guard let a = plainHTTPPending else { return }
        plainHTTPPending = nil
        app.setFallbackAddress(a)
    }

    func cancelPlainHTTP() { plainHTTPPending = nil }

    // MARK: - NOTIFICATIONS

    var showText: Bool { showTextValue ?? true }

    /// Reads what the daemon owns: the text switch and the APNs key. A failed read leaves the value unknown.
    func load() async {
        guard let client = app.client else { return }
        async let limits: UsageLimitSettings? = try? await client.get("/api/settings/usage-limits")
        async let apns: APNsKeyInfo? = try? await client.get("/api/push/apns")
        let (l, k) = await (limits, apns)
        if let l, !savingShowText { showTextValue = l.notificationText ?? true }
        if let k { apnsConfigured = k.configured }
    }

    /// Writes `{"notificationText": on}`. The switch moves at once; the daemon's answer is the value; a failure puts
    /// it back and says why.
    func setShowText(_ on: Bool) async {
        let before = showTextValue
        showTextValue = on
        showTextError = nil
        guard let client = app.client else {
            showTextValue = before
            showTextError = "Not changed: \(Self.noAnswerText)"
            return
        }
        savingShowText = true
        defer { savingShowText = false }
        do {
            let answer: UsageLimitSettings = try await client.send("PUT", "/api/settings/usage-limits", body: ShowTextBody(notificationText: on))
            showTextValue = answer.notificationText ?? on
        } catch {
            showTextValue = before
            showTextError = "Not changed: \(Self.reason(error))"
        }
    }

    /// The state line of notifications.
    var notificationState: String {
        Self.notificationState(rowText: app.push.rowText, buildHasPush: app.push.buildHasPush, apnsConfigured: apnsConfigured)
    }

    static func notificationState(rowText: String, buildHasPush: Bool, apnsConfigured: Bool?) -> String {
        if !buildHasPush { return PushModel.noPushBuildText }
        if rowText == updateText { return updateText }
        if apnsConfigured == false { return noKeyText }
        return rowText
    }

    /// `POST /api/push/apns/test`: the answer for each device, in plain words.
    func sendTest() async {
        guard let client = app.client else { testResult = ["Not sent: \(Self.noAnswerText)"]; return }
        testing = true
        defer { testing = false }
        do {
            let answer: TestAnswer = try await client.send("POST", "/api/push/apns/test", body: EmptyBody())
            let names: [String: String] = ((try? await client.get("/api/access/devices") as DeviceList)?.devices ?? [])
                .reduce(into: [:]) { $0[$1.id] = $1.name }
            testResult = Self.testLines(answer, names: names, thisDevice: app.deviceId ?? app.facts?.deviceId)
        } catch DaemonError.http(status: 409, let e) where e == "apns_not_configured" {
            apnsConfigured = false
            testResult = [Self.testNoKeyText]
        } catch {
            testResult = ["Not sent: \(Self.reason(error))"]
        }
    }

    static func testLines(_ a: TestAnswer, names: [String: String], thisDevice: String?) -> [String] {
        var lines: [String] = []
        if a.sent == 0 && a.failed.isEmpty { return ["No device has notifications on. Turn them on in this app first."] }
        if a.sent > 0 { lines.append(a.sent == 1 ? "Sent to 1 device." : "Sent to \(a.sent) devices.") }
        for f in a.failed {
            let name = f.deviceId == thisDevice ? "This iPhone" : (names[f.deviceId].flatMap { $0.isEmpty ? nil : $0 } ?? "A device")
            lines.append("\(name): \(reasonText(f.reason))")
        }
        return lines
    }

    /// Apple's reason of a failed send, in plain words.
    static func reasonText(_ reason: String) -> String {
        switch reason {
        case "BadDeviceToken", "Unregistered", "ExpiredToken":
            "Apple does not know this device's token any more. Open the app on it again."
        case "BadJwtToken", "InvalidProviderToken", "ExpiredProviderToken", "MissingProviderToken":
            "Apple refused the APNs key. Check the key in Dispatch on the Mac."
        case "DeviceTokenNotForTopic", "TopicDisallowed", "BadTopic", "MissingTopic":
            "The bundle ID of the APNs key is not the bundle ID of this app."
        case "TooManyProviderTokenUpdates", "TooManyRequests":
            "Apple asks to wait. Try again later."
        case "error":
            "Apple's server did not answer."
        default:
            "Apple refused the send (\(reason))."
        }
    }

    // MARK: - CHAT

    var toolCalls: ToolCallsMode {
        get { app.toolCalls }
        set { app.toolCalls = newValue }
    }

    // MARK: - ABOUT

    var appVersion: String {
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        return build.map { "\(app.environment.appVersion) (\($0))" } ?? app.environment.appVersion
    }

    var macVersion: String {
        guard let v = app.facts?.version, !v.isEmpty else { return app.facts == nil ? "No answer yet" : "Unknown" }
        return v
    }

    /// `updateText` when the Mac lacks a capability of 4.22.0.
    var macUpdateText: String? { (app.facts?.missing.isEmpty ?? true) ? nil : updateText }

    /// The page of the Mac in Safari (the parts that the app does not have).
    var webURL: URL? { app.reachedAddress?.url }

    // MARK: - Wire

    struct UsageLimitSettings: Decodable, Sendable { var notificationText: Bool? }
    struct APNsKeyInfo: Decodable, Sendable { var configured: Bool }
    struct ShowTextBody: Encodable, Sendable { var notificationText: Bool }
    struct EmptyBody: Encodable, Sendable {}
    struct TestAnswer: Decodable, Sendable, Equatable {
        struct Failed: Decodable, Sendable, Equatable { var deviceId: String; var reason: String }
        var sent: Int
        var failed: [Failed]
    }
    struct DeviceList: Decodable, Sendable {
        struct Device: Decodable, Sendable { var id: String; var name: String }
        var devices: [Device]
    }

    static func reason(_ error: Error) -> String {
        switch error {
        case DaemonError.unreachable: noAnswerText
        case DaemonError.http(_, let e): e
        case DaemonError.redirected: DaemonError.redirectedText
        default: "the answer of the Mac was not understood."
        }
    }
}
