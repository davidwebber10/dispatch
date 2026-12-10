import SwiftUI
import Observation
import DispatchKit

/// `GET /api/accounts` as the sheet reads it: the Claude accounts and the default account (`defaults.claude`).
struct ChatAccounts: Decodable, Sendable, Equatable {
    var claude: [PublicAccount]
    var defaults: [String: String]?
}

/// `GET /api/codex/model-efforts`: the efforts of each Codex model, or null.
struct CodexEfforts: Decodable, Sendable { var live: [String: [String]]? }

/// `GET /api/settings/harnesses`, the part that the sheet reads: the models of the installed Codex, in its own order.
struct HarnessLists: Decodable, Sendable {
    struct Named: Decodable, Sendable { var label: String; var model: String }
    var codexModels: [Named]?
}

/// What the model sheet loads when it opens: the accounts, their usage, and the Codex models and efforts.
/// A call that fails leaves its part as it was (the sheet still works with the settings alone).
@MainActor @Observable final class ModelSheetData {
    private(set) var accounts: ChatAccounts?
    private(set) var usage: UsageSummary?
    private(set) var codexEfforts: [String: [String]]?
    /// The installed Codex's models (nil: the daemon sent none, so the built-in list shows).
    private(set) var codexModels: [ModelOption]?

    func load(_ client: DaemonClient?) async {
        guard let client else { return }
        async let a: ChatAccounts? = try? client.get("/api/accounts")
        async let u: UsageSummary? = try? client.get("/api/usage-limits/summary")
        async let e: CodexEfforts? = try? client.get("/api/codex/model-efforts")
        async let h: HarnessLists? = try? client.get("/api/settings/harnesses")
        let (accounts, usage, efforts, lists) = await (a, u, e, h)
        if let named = lists?.codexModels, !named.isEmpty { codexModels = named.map { ModelOption(id: $0.model, label: $0.label) } }
        if let accounts { self.accounts = accounts }
        if let usage { self.usage = usage }
        if let efforts { codexEfforts = efforts.live }
    }
}

/// The model and account sheet (screen 4): the harness (only with more than one), MODEL, ACCOUNT (Claude only, with the
/// usage text of each account), EFFORT, and Fast mode. Each change calls `PUT /api/endless/settings` at once.
struct ModelSheet: View {
    let chat: ChatStore
    let data: ModelSheetData
    let close: () -> Void
    @State private var error: String?
    /// At the accessibility text sizes the efforts are a list (one row each) and an account's usage goes under its name.
    @Environment(\.dynamicTypeSize) private var typeSize
    private var large: Bool { typeSize.isAccessibilitySize }

    private var settings: ChatSettings? { chat.settings }
    private var harness: String { settings?.harness ?? "claude" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: close) {
                Capsule().fill(Theme.Color.grabber.swiftUI)
                    .frame(width: Theme.Metric.grabberWidth, height: Theme.Metric.grabberHeight)
                    .frame(maxWidth: .infinity)
                    .padding(.bottom, Theme.Metric.sheetGrabberBottom)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close")
            .accessibilityIdentifier("sheet-close")
            ViewThatFits(in: .vertical) {
                content
                ScrollView { content }.scrollBounceBehavior(.basedOnSize)
            }
        }
        .padding(.top, Theme.Metric.sheetPaddingTop)
        .padding(.horizontal, Theme.Metric.sheetPaddingH)
        .padding(.bottom, Theme.Metric.sheetPaddingBottom)
        .frame(maxHeight: UIScreen.main.bounds.height * Theme.Metric.sheetMaxFraction, alignment: .top)
        .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var content: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let s = settings {
                if s.harnesses.count > 1 {
                    Segmented(items: s.harnesses.map { ($0, Self.harnessLabel($0)) }, selected: s.harness, idPrefix: "harness") { h in
                        save(SettingsPatch(harness: h))
                    }
                }
                label("MODEL", first: s.harnesses.count <= 1)
                modelList(s)
                if harness == "claude", let accounts = data.accounts?.claude, !accounts.isEmpty {
                    label("ACCOUNT")
                    accountList(s, accounts)
                }
                let efforts = ChatModelCatalog.efforts(harness: harness, model: s.model, live: data.codexEfforts)
                label("EFFORT")
                if large {
                    effortList(efforts, selected: s.effort)
                } else {
                    Segmented(items: efforts.map { ($0, Self.effortLabel($0)) }, selected: s.effort, idPrefix: "effort") { e in
                        save(SettingsPatch(effort: .some(e)))
                    }
                }
                fastRow(s).padding(.top, Theme.Metric.fastRowTop)
            } else {
                Text(chat.unavailable ?? "Loading the settings of Chat")
                    .themeText(Theme.Text.statSub)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .padding(.vertical, Theme.Metric.listRowV)
            }
            if let error {
                Text(error)
                    .themeText(Theme.Text.composerNotice)
                    .foregroundStyle(Theme.Color.red.swiftUI)
                    .padding(.top, Theme.Metric.composerNoticeBottom)
                    .accessibilityIdentifier("model-sheet-error")
            }
        }
    }

    // MARK: - Sections

    private func label(_ text: String, first: Bool = false) -> some View {
        Text(text)
            .themeText(Theme.Text.sectionLabelTracked)
            .foregroundStyle(Theme.Color.dim.swiftUI)
            .padding(.top, first ? 0 : Theme.Metric.sectionLabelTop)
            .padding(.bottom, Theme.Metric.sectionLabelBottom)
            .padding(.horizontal, Theme.Metric.sectionLabelH)
    }

    private func modelList(_ s: ChatSettings) -> some View {
        SheetList {
            ForEach(Array(ChatModelCatalog.models(harness: s.harness, defaultModel: s.defaultModel, codexLive: data.codexModels).enumerated()), id: \.offset) { n, m in
                SheetRow(first: n == 0, checked: m.id == s.model, id: "model-\(m.id ?? "default")") {
                    save(SettingsPatch(model: .some(m.id)))
                } label: {
                    Text(m.label).themeText(Theme.Text.listNameTracked).foregroundStyle(Theme.Color.text.swiftUI).themeLineLimit(1)
                    Spacer(minLength: 0)
                }
            }
        }
    }

    /// The efforts at the accessibility sizes: one row each with the full word, the picked one checked.
    private func effortList(_ efforts: [String], selected: String?) -> some View {
        SheetList {
            ForEach(Array(efforts.enumerated()), id: \.element) { n, e in
                SheetRow(first: n == 0, checked: e == selected, id: "effort-\(e)") {
                    if e != selected { save(SettingsPatch(effort: .some(e))) }
                } label: {
                    Text(Self.effortLabel(e)).themeText(Theme.Text.listNameTracked).foregroundStyle(Theme.Color.text.swiftUI)
                    Spacer(minLength: 0)
                }
                .accessibilityLabel(Self.effortLabel(e))
            }
        }
    }

    private func accountList(_ s: ChatSettings, _ accounts: [PublicAccount]) -> some View {
        let current = s.accountId ?? data.accounts?.defaults?["claude"] ?? "cli"
        let now = SceneClock.now
        return SheetList {
            ForEach(Array(accounts.enumerated()), id: \.element.id) { n, a in
                let out = a.signedIn == false || chat.signedOut.contains { $0.provider == "claude" && $0.accountId == a.id && $0.signedOut }
                let usage = accountUsage(UsageText.entry(in: data.usage, accountId: a.id), signedOut: out, warnPercent: data.usage?.warnPercent ?? 80,
                                         now: now, model: s.model)
                SheetRow(first: n == 0, checked: a.id == current, id: "account-\(a.id)") {
                    save(SettingsPatch(accountId: .some(a.id)))
                } label: {
                    if large {
                        // The usage under the name: the name never gives way to the figures.
                        VStack(alignment: .leading, spacing: Theme.Metric.fileSizeTop) {
                            Text(a.label).themeText(Theme.Text.listNameTracked).foregroundStyle(Theme.Color.text.swiftUI)
                            if let usage { UsageLabel(usage: usage, wraps: true).accessibilityIdentifier("usage-\(a.id)") }
                        }
                        Spacer(minLength: 0)
                    } else {
                        Text(a.label).themeText(Theme.Text.listNameTracked).foregroundStyle(Theme.Color.text.swiftUI).lineLimit(1)
                        Spacer(minLength: 0)
                        if let usage { UsageLabel(usage: usage).accessibilityIdentifier("usage-\(a.id)") }
                    }
                }
            }
        }
    }

    private func fastRow(_ s: ChatSettings) -> some View {
        let on = Binding(get: { s.fast && s.fastAvailable }, set: { save(SettingsPatch(fast: $0)) })
        return SheetList {
            HStack(spacing: Theme.Metric.listRowGap) {
                IconView(.lightningFill, size: Theme.Metric.fastIcon).foregroundStyle(Theme.Color.accent.swiftUI)
                VStack(alignment: .leading, spacing: Theme.Metric.fileSizeTop) {
                    Text("Fast mode").themeText(Theme.Text.listNameTracked).foregroundStyle(Theme.Color.text.swiftUI)
                    if !s.fastAvailable, let reason = s.fastReason {
                        Text(reason).themeText(Theme.Text.listSub).foregroundStyle(Theme.Color.sec.swiftUI)
                    }
                }
                Spacer(minLength: 0)
                Toggle("Fast mode", isOn: on)
                    .labelsHidden()
                    .tint(Theme.Color.accent.swiftUI)
                    .disabled(!s.fastAvailable)
                    .accessibilityIdentifier("fast-mode")
            }
            .padding(.vertical, Theme.Metric.listRowV)
            .padding(.horizontal, Theme.Metric.listRowH)
            .frame(minHeight: Theme.Metric.listRowMinHeight)
        }
    }

    private func save(_ patch: SettingsPatch) {
        error = nil
        Task {
            do { try await chat.saveSettings(patch) } catch { self.error = "Model change refused: \(ComposerModel.errorText(error))" }
        }
    }

    static func harnessLabel(_ h: String) -> String { h == "codex" ? "Codex" : h == "claude" ? "Claude" : h.capitalized }
    static func effortLabel(_ e: String) -> String { e == "xhigh" ? "XHigh" : e.prefix(1).uppercased() + e.dropFirst() }
}

/// `.list`: the rows of a section on `listBg`, radius 16, a hairline at the edge.
private struct SheetList<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Metric.listRadius, style: .continuous)
        VStack(spacing: 0, content: content)
            .background(shape.fill(Theme.Color.listBg.swiftUI))
            .overlay(shape.strokeBorder(Theme.Color.hair.swiftUI, lineWidth: 1))
            .clipShape(shape)
    }
}

/// `.li`: a row with a hairline over it (but the first), and the check (`check` in `accent`) at the right.
private struct SheetRow<Label: View>: View {
    let first: Bool
    let checked: Bool
    let id: String
    let action: () -> Void
    @ViewBuilder let label: () -> Label

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Metric.listRowGap) {
                label()
                // The column of the check is there in each row, so the usage texts end at one line.
                IconView(.check, size: Theme.Metric.checkIcon)
                    .foregroundStyle(Theme.Color.accent.swiftUI)
                    .opacity(checked ? 1 : 0)
                    .frame(width: Theme.Metric.checkColumn, alignment: .trailing)
            }
            .padding(.vertical, Theme.Metric.listRowV)
            .padding(.horizontal, Theme.Metric.listRowH)
            .frame(minHeight: Theme.Metric.listRowMinHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .top) { if !first { Theme.Color.hair.swiftUI.frame(height: 1) } }
        .accessibilityAddTraits(checked ? .isSelected : [])
        .accessibilityIdentifier(id)
    }
}

/// The usage text of an account: `sec`, `amber` for warn, `red` for danger; the dots between the parts in `faint`.
private struct UsageLabel: View {
    let usage: UsageText
    /// At the accessibility sizes the text wraps (one text, the dots in `faint`), under the account's name.
    var wraps = false

    var body: some View {
        let ink: UIColor = switch usage.tone {
        case .normal: Theme.Color.sec
        case .warn: Theme.Color.amber
        case .danger: Theme.Color.red
        }
        let parts = usage.text.components(separatedBy: " · ")
        if wraps {
            return AnyView(parts.enumerated().reduce(Text(verbatim: "")) { t, e in
                let part = Text(verbatim: e.element).foregroundStyle(ink.swiftUI)
                return e.offset == 0 ? Text("\(t)\(part)") : Text("\(t)\(Text(verbatim: " · ").foregroundStyle(Theme.Color.faint.swiftUI))\(part)")
            }
            .themeText(Theme.Text.usageTracked)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(usage.text))
        }
        return AnyView(HStack(spacing: 0) {
            ForEach(Array(parts.enumerated()), id: \.offset) { n, p in
                if n > 0 {
                    Text("·").foregroundStyle(Theme.Color.faint.swiftUI).padding(.horizontal, Theme.Metric.usageDotPadding)
                }
                Text(p).foregroundStyle(ink.swiftUI)
            }
        }
        .themeText(Theme.Text.usageTracked)
        .lineLimit(1)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(usage.text))
    }
}

/// `.seg`: a segmented control of the theme (`segmentedBg`, the picked one on `segOn` with a hairline and a shadow).
private struct Segmented: View {
    let items: [(id: String, label: String)]
    let selected: String?
    let idPrefix: String
    let pick: (String) -> Void

    var body: some View {
        HStack(spacing: 0) {
            ForEach(items, id: \.id) { item in
                let on = item.id == selected
                Button { if !on { pick(item.id) } } label: {
                    Text(item.label)
                        .themeText(Theme.Text.segment)
                        .foregroundStyle((on ? Theme.Color.text : Theme.Color.sec).swiftUI)
                        .themeLineLimit(1)
                        .minimumScaleFactor(0.8)
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: Theme.Metric.segmentHeight)
                        .background {
                            if on {
                                RoundedRectangle(cornerRadius: Theme.Metric.segmentRadius, style: .continuous)
                                    .fill(Theme.Color.segOn.swiftUI)
                                    .overlay(RoundedRectangle(cornerRadius: Theme.Metric.segmentRadius, style: .continuous).strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
                                    .shadow(color: Theme.Color.segOnShadow.swiftUI, radius: Theme.Metric.segOnShadowRadius, y: Theme.Metric.segOnShadowY)
                            }
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.label)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityIdentifier("\(idPrefix)-\(item.id)")
            }
        }
        .padding(Theme.Metric.segmentedPadding)
        .background(RoundedRectangle(cornerRadius: Theme.Metric.segmentedRadius, style: .continuous).fill(Theme.Color.segmentedBg.swiftUI))
    }
}
