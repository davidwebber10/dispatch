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

    /// The entry of a Claude account: `provider == "claude-code"` and the same `accountId` (`cli` for the CLI login,
    /// and for an entry with no `accountId`, of an older daemon).
    public static func entry(in summary: UsageSummary?, accountId: String, provider: String = "claude-code") -> UsageProvider? {
        summary?.providers.first { $0.provider == provider && ($0.accountId ?? "cli") == accountId }
    }

    /// The names of the windows of a model family (the web's `TYPE_LABEL`).
    static let familyLabels = ["seven_day_opus": "Opus", "seven_day_sonnet": "Sonnet", "seven_day_fable": "Fable"]

    /// The windows that count for the tone: 5h, the week, and the week of the picked model's family (the web's `ringTypes`).
    static func countedWindows(model: String?) -> [String] {
        let m = (model ?? "").lowercased()
        let family = ["opus", "sonnet", "fable"].first { m.contains($0) }
        return ["five_hour", "seven_day"] + (family.map { ["seven_day_\($0)"] } ?? [])
    }

    /// "83,273 credits", or "Unlimited credits".
    static func creditText(_ c: CreditBalance) -> String {
        if c.unlimited { return "Unlimited credits" }
        let f = NumberFormatter()
        f.locale = Locale(identifier: "en_US")
        f.numberStyle = .decimal
        f.maximumFractionDigits = 0
        return "\(f.string(from: NSNumber(value: c.balance)) ?? String(Int(c.balance))) credits"
    }

    /// "16 min ago" below 60 minutes, "2 h ago" below 48 hours, then "3 d ago". Rounded.
    public static func age(_ seconds: TimeInterval) -> String {
        let minutes = seconds / 60
        if minutes < 60 { return "\(Int(minutes.rounded())) min ago" }
        if minutes < 48 * 60 { return "\(Int((minutes / 60).rounded())) h ago" }
        return "\(Int((minutes / 1440).rounded())) d ago"
    }
}

/// The web's `accountUsageMeta`. "sign in" for an account that is signed out. Else `5h N%` and `wk N%` (a window past
/// its reset is dropped; with neither, the credit balance or `credits N%`), and the age when the figure is older than
/// 15 minutes, joined with " · ". Each figure is rounded first. The tone comes from the highest rounded window that
/// counts (5h, the week, and the week of the picked model's family): `danger` at 95 or more, `warn` at `warnPercent`
/// or more; a model window that sets a warn or danger tone is named ("Fable 96%"). Nil when there is nothing to show.
public func accountUsage(_ provider: UsageProvider?, signedOut: Bool, warnPercent: Double, now: Date, model: String? = nil) -> UsageText? {
    if signedOut { return UsageText(text: "sign in", tone: .normal) }
    guard let provider else { return nil }
    let nowMs = Int64(now.timeIntervalSince1970 * 1000)
    func live(_ key: String) -> Int? {
        guard let w = provider.windows[key], let used = w.usedPercent else { return nil }
        if let r = w.resetsAt, r <= nowMs { return nil }
        return Int(used.rounded())
    }
    func peak(_ keys: [String]) -> (key: String, value: Int)? {
        var best: (key: String, value: Int)?
        for k in keys { if let v = live(k), v > (best?.value ?? -1) { best = (k, v) } }
        return best
    }
    var parts: [String] = []
    for (key, short) in [("five_hour", "5h"), ("seven_day", "wk")] {
        if let v = live(key) { parts.append("\(short) \(v)%") }
    }
    if parts.isEmpty {
        if let c = provider.creditBalance { parts.append(UsageText.creditText(c)) } else if let v = live("credits") { parts.append("credits \(v)%") }
    }
    guard !parts.isEmpty else { return nil }
    let top = peak(UsageText.countedWindows(model: model)) ?? peak(["credits"])
    let tone: UsageTone = top.map { Double($0.value) >= UsageText.dangerPercent ? .danger : Double($0.value) >= warnPercent ? .warn : .normal } ?? .normal
    if let top, tone != .normal, let name = UsageText.familyLabels[top.key] { parts.append("\(name) \(top.value)%") }
    // A phone clock behind the Mac's gives a negative age: no suffix then.
    if let asOf = provider.asOf {
        let ageSeconds = Double(nowMs - asOf) / 1000
        if ageSeconds > UsageText.staleAfter { parts.append(UsageText.age(ageSeconds)) }
    }
    return UsageText(text: parts.joined(separator: " · "), tone: tone)
}
