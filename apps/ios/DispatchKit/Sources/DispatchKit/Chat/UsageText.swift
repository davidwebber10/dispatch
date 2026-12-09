import Foundation

public enum UsageTone: Sendable { case normal, warn, danger }

/// The short usage text of one account in the model sheet ("5h 41% · wk 59%"), with its tone.
/// The rule of `accountUsageMeta` (plan 2026-12-08-grok-antigravity-accounts-and-menu-usage.md, Task 2), for Claude and Codex.
public struct UsageText: Sendable, Equatable {
    public var text: String
    public var tone: UsageTone
    public init(text: String, tone: UsageTone) { self.text = text; self.tone = tone }

    /// A figure older than this gets its age.
    public static let staleAfter: TimeInterval = 15 * 60
    public static let dangerPercent: Double = 95

    /// The entry of a Claude account: `provider == "claude-code"` and the same `accountId` (`cli` for the CLI login).
    public static func entry(in summary: UsageSummary?, accountId: String, provider: String = "claude-code") -> UsageProvider? {
        summary?.providers.first { $0.provider == provider && $0.accountId == accountId }
    }

    /// "16 min ago" below 60 minutes, "2 h ago" below 48 hours, then "3 d ago". Rounded.
    public static func age(_ seconds: TimeInterval) -> String {
        let minutes = seconds / 60
        if minutes < 60 { return "\(Int(minutes.rounded())) min ago" }
        if minutes < 48 * 60 { return "\(Int((minutes / 60).rounded())) h ago" }
        return "\(Int((minutes / 1440).rounded())) d ago"
    }
}

/// "sign in" for an account that is signed out. Else `5h N%` and `wk N%` (a window past its reset is dropped), and the
/// age when the figure is older than 15 minutes, joined with " · ". The tone is `danger` at 95 or more, `warn` at
/// `warnPercent` or more. Nil when there is nothing to show.
public func accountUsage(_ provider: UsageProvider?, signedOut: Bool, warnPercent: Double, now: Date) -> UsageText? {
    if signedOut { return UsageText(text: "sign in", tone: .normal) }
    guard let provider else { return nil }
    let nowMs = Int64(now.timeIntervalSince1970 * 1000)
    func live(_ key: String) -> Double? {
        guard let w = provider.windows[key], let used = w.usedPercent else { return nil }
        if let r = w.resetsAt, r <= nowMs { return nil }
        return used
    }
    var parts: [String] = []
    var peak: Double = -1
    for (key, short) in [("five_hour", "5h"), ("seven_day", "wk")] {
        if let v = live(key) { parts.append("\(short) \(Int(v.rounded()))%"); peak = max(peak, v) }
    }
    guard !parts.isEmpty else { return nil }
    if let asOf = provider.asOf {
        let ageSeconds = Double(nowMs - asOf) / 1000
        if ageSeconds > UsageText.staleAfter { parts.append(UsageText.age(ageSeconds)) }
    }
    let tone: UsageTone = peak >= UsageText.dangerPercent ? .danger : peak >= warnPercent ? .warn : .normal
    return UsageText(text: parts.joined(separator: " · "), tone: tone)
}
