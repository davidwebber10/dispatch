import SwiftUI
import DispatchKit

/// The "Servers" section: one row for each server (a tap on a row that is not active switches to it), a "more"
/// menu on each (Rename, Disconnect), and "Add a server". The Connection sheet shows it first; the pairing screen of
/// a server whose pairing is gone shows it in a sheet of its own.
struct ServersSection: View {
    let shelf: ServerShelf
    /// A switch or an add closes the sheet that holds the section.
    let close: () -> Void
    @State private var askDisconnect: ServerShelf.Row?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsSection("Servers")
            SettingsList {
                ForEach(shelf.rows) { row in
                    ServerRow(row: row, status: row.isActive ? shelf.active.status : nil, paired: row.isActive ? shelf.active.phase == .ready : !row.lostPairing,
                              open: { close(); shelf.switchTo(row.id) },
                              rename: { shelf.naming = row.id },
                              disconnect: { askDisconnect = row },
                              remove: { close(); shelf.remove(row.id) })
                }
                AddServerRow { close(); shelf.beginAdding() }
            }
        }
        .confirmationDialog("Disconnect this iPhone from \(askDisconnect?.name ?? "")?",
                            isPresented: Binding(get: { askDisconnect != nil }, set: { if !$0 { askDisconnect = nil } }),
                            titleVisibility: .visible, presenting: askDisconnect) { row in
            Button("Disconnect", role: .destructive) {
                if row.isActive { close() }
                Task { await shelf.disconnect(row.id) }
            }
            Button("Cancel", role: .cancel) {}
        }
    }
}

/// One server: the dot (the live status for the active one, quiet for the others), the name, the address under it in
/// mono, a check on the active one, and the "more" button.
struct ServerRow: View {
    let row: ServerShelf.Row
    /// The live status of the active server; nil for the others.
    let status: ConnectionStatus?
    /// False for the active server when its pairing is gone (its menu offers Remove, not Disconnect).
    let paired: Bool
    let open: () -> Void
    let rename: () -> Void
    let disconnect: () -> Void
    let remove: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    /// The icons grow with the text, to twice their size at most (the largest sizes wrap the name and the address).
    @ScaledMetric(relativeTo: .body) private var iconScale: CGFloat = 1

    private var grow: CGFloat { min(iconScale, 2) }

    var body: some View {
        HStack(alignment: typeSize.isAccessibilitySize ? .firstTextBaseline : .center, spacing: 0) {
            Button(action: { if !row.isActive { open() } }) {
                // At the largest sizes the dot and the check stay on the name's line (the row grows downward).
                HStack(alignment: typeSize.isAccessibilitySize ? .firstTextBaseline : .center, spacing: Theme.Metric.serverRowGap) {
                    dot
                        .alignmentGuide(.firstTextBaseline) { d in d[.bottom] + Theme.Metric.serverDotLift * grow }
                    VStack(alignment: .leading, spacing: Theme.Metric.serverAddressTop) {
                        Text(row.name)
                            .themeText(Theme.Text.kvLabel)
                            .foregroundStyle(Theme.Color.text.swiftUI)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                            .fixedSize(horizontal: false, vertical: typeSize.isAccessibilitySize)
                        if let address = row.address {
                            Text(address)
                                .themeText(Theme.Text.meta)
                                .foregroundStyle(Theme.Color.sec.swiftUI)
                                .lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                                .truncationMode(.middle)
                                .fixedSize(horizontal: false, vertical: typeSize.isAccessibilitySize)
                        }
                        if row.lostPairing {
                            // Review A4: a server of the list whose pairing is gone has a mark.
                            Text(Self.notPairedText)
                                .themeText(Theme.Text.meta)
                                .foregroundStyle(Theme.Color.amber.swiftUI)
                                .accessibilityIdentifier("server-unpaired-\(row.id)")
                        } else if row.needsUpdateForPush {
                            // Deviation (a): a calm hint, from the server's own capability list.
                            Text(Self.updateForPushText)
                                .themeText(Theme.Text.meta)
                                .foregroundStyle(Theme.Color.sec.swiftUI)
                                .lineLimit(nil)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("server-update-\(row.id)")
                        }
                    }
                    Spacer(minLength: Theme.Metric.serverRowGap)
                    if row.isActive {
                        IconView(.check, size: Theme.Metric.serverCheck * grow)
                            .foregroundStyle(Theme.Color.accent.swiftUI)
                            .accessibilityHidden(true)
                    }
                }
                .padding(.vertical, Theme.Metric.serverRowV)
                .padding(.leading, Theme.Metric.listRowH)
                .frame(minHeight: Theme.Metric.listRowMinHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([row.name, row.address, row.isActive ? "active" : "not active",
                                 row.lostPairing ? Self.notPairedText : nil, row.needsUpdateForPush ? Self.updateForPushText : nil]
                .compactMap { $0 }.joined(separator: ", "))
            .accessibilityHint(row.isActive ? "" : "Switches to this server.")
            .accessibilityAddTraits(row.isActive ? [.isSelected] : [])
            .accessibilityIdentifier("server-row-\(row.id)")
            Menu {
                Button { rename() } label: { Label { Text("Rename") } icon: { Image(uiImage: IconName.pencilSimple.menuImage) } }
                if paired {
                    Button(role: .destructive) { disconnect() } label: { Label { Text("Disconnect") } icon: { Image(uiImage: IconName.x.menuImage) } }
                } else {
                    Button(role: .destructive) { remove() } label: { Label { Text("Remove this server") } icon: { Image(uiImage: IconName.trash.menuImage) } }
                }
            } label: {
                IconView(.dotsThree, size: Theme.Metric.serverMoreIcon * grow)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .frame(width: Theme.Metric.serverMoreButton, height: Theme.Metric.serverMoreButton)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("More for \(row.name)")
            .accessibilityIdentifier("server-more-\(row.id)")
            .padding(.trailing, Theme.Metric.serverMoreTrailing)
        }
    }

    static let notPairedText = "Not paired"
    static let updateForPushText = "Update Dispatch on this Mac to open its notifications here."

    private var dot: some View {
        Group {
            if let status {
                StatusDot(status: status)
            } else {
                Circle().fill(Theme.Color.dim.swiftUI)
                    .frame(width: Theme.Metric.statusDot, height: Theme.Metric.statusDot)
                    .accessibilityHidden(true)
            }
        }
        .frame(width: Theme.Metric.statusDot + 2 * Theme.Metric.statusDotHalo)
    }
}

/// The last row of the list: "Add a server", in the accent colour.
struct AddServerRow: View {
    let add: () -> Void
    @ScaledMetric(relativeTo: .body) private var iconScale: CGFloat = 1

    var body: some View {
        Button(action: add) {
            HStack(spacing: Theme.Metric.serverRowGap) {
                IconView(.plus, size: Theme.Metric.serverCheck * min(iconScale, 2))
                    .foregroundStyle(Theme.Color.accent.swiftUI)
                    .frame(width: Theme.Metric.statusDot + 2 * Theme.Metric.statusDotHalo)
                Text("Add a server").themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.accent.swiftUI)
                Spacer(minLength: 0)
            }
            .padding(.vertical, Theme.Metric.listRowV)
            .padding(.horizontal, Theme.Metric.listRowH)
            .frame(minHeight: Theme.Metric.listRowMinHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Add a server")
        .accessibilityIdentifier("server-add")
    }
}

/// The prompts of the list over the whole app: the add screen, "Name this server", and a line after a Disconnect.
struct ServerPrompts: ViewModifier {
    let shelf: ServerShelf
    @State private var nameDraft = ""
    /// The text that the prompt filled in by itself (a later name of the server replaces it while the owner did not type).
    @State private var autoName = ""
    @State private var askName = false
    /// The refusal of the last name (a name that another server has).
    @State private var nameProblem: String?

    func body(content: Content) -> some View {
        content
            .fullScreenCover(isPresented: Binding(get: { shelf.adding != nil }, set: { if !$0 { shelf.cancelAdding() } })) {
                if let m = shelf.adding {
                    PairingView(model: m, keptAddress: nil, onClose: { shelf.cancelAdding() })
                        .background(Theme.Color.bg.swiftUI.ignoresSafeArea())
                        .preferredColorScheme(.dark)
                }
            }
            // The prompt waits for the add screen to go (an alert over a cover that closes does not show).
            .task(id: shelf.naming) {
                guard let id = shelf.naming else { askName = false; return }
                try? await Task.sleep(for: .milliseconds(450))
                guard !Task.isCancelled, shelf.naming == id else { return }
                nameDraft = shelf.nameDraft(id)
                autoName = nameDraft
                askName = true
            }
            // After an add the server's own name comes with its first facts: it fills the field while the owner did not type.
            .onChange(of: shelf.active.facts?.macName) { _, name in
                guard let name, askName, let id = shelf.naming, id == shelf.active.environment.serverId, nameDraft == autoName,
                      let free = shelf.freeName(name, for: id) else { return }
                nameDraft = free
                autoName = free
            }
            .alert("Name this server", isPresented: $askName) {
                TextField("Name", text: $nameDraft)
                    .textInputAutocapitalization(.words)
                    .accessibilityIdentifier("server-name-field")
                Button("Done") {
                    guard let id = shelf.naming else { return }
                    if let problem = shelf.rename(id, to: nameDraft) {
                        nameProblem = problem
                        Task { try? await Task.sleep(for: .milliseconds(350)); askName = true }   // the prompt again, with the reason
                    } else {
                        nameProblem = nil
                        shelf.naming = nil
                    }
                }
                .accessibilityIdentifier("server-name-done")
            } message: {
                Text(nameProblem ?? "The name shows at the top of Chat.")
            }
            .alert("\(shelf.noAnswer?.name ?? "The server") did not answer",
                   isPresented: Binding(get: { shelf.noAnswer != nil }, set: { if !$0 { shelf.noAnswer = nil } }), presenting: shelf.noAnswer) { n in
                Button("Remove anyway", role: .destructive) { shelf.removeAnyway(n.id) }
                Button("Keep", role: .cancel) { shelf.keep(n.id) }
            } message: { n in
                Text("Its notifications can continue until you remove this iPhone on \(n.name): Settings › Devices & access.")
            }
            .sheet(isPresented: Binding(get: { shelf.unsentReply != nil && shelf.adding == nil }, set: { if !$0 { shelf.showsUnsent = false } })) {
                if let text = shelf.unsentReply {
                    ScrollView { UnsentReplySheet(shelf: shelf, text: text).padding(.horizontal, Theme.Metric.listRowH) }
                        .presentationDetents([.medium, .large])
                        .presentationBackground(Theme.Color.bg.swiftUI)
                        .preferredColorScheme(.dark)
                }
            }
            .alert(shelf.notice ?? "", isPresented: Binding(get: { shelf.notice != nil }, set: { if !$0 { shelf.notice = nil } })) {
                Button("OK", role: .cancel) { shelf.notice = nil }
            }
    }
}

extension Theme.Metric {
    /// The Servers list: the gap after the dot, the address under the name, a row's vertical padding, the check.
    static let serverRowGap: CGFloat = 12
    static let serverAddressTop: CGFloat = 3
    static let serverRowV: CGFloat = 11
    static let serverCheck: CGFloat = 16
    /// The dot's bottom above the name's baseline at the largest text sizes (times the icon growth).
    static let serverDotLift: CGFloat = 4
    /// The "more" button: 44 pt square (the touch target), its icon, and its gap to the list's edge.
    static let serverMoreButton: CGFloat = 44
    static let serverMoreIcon: CGFloat = 20
    static let serverMoreTrailing: CGFloat = 4
    /// The caret at the end of Chat's top line, and its gap.
    static let serverCaret: CGFloat = 10
    static let serverCaretGap: CGFloat = 4
}

/// A server of a list of two or more whose pairing is gone (a revoke): its name and address, and three ways on (review
/// A11). The pairing form never opens by itself: a server cannot bring up a form that would take a code of another one.
struct ServerNeedsPairingView: View {
    let shelf: ServerShelf
    let model: AppModel
    /// Nil: the record has no address (the pairing screen then asks for one).
    let address: String?
    @State private var showServers = false
    @State private var askRemove = false

    var body: some View {
        ZStack {
            ScrollView {
                VStack(spacing: 0) {
                    PairingMark()
                        .padding(.top, Theme.Metric.pairTop)
                    Text("\(model.macName) is not paired")
                        .themeText(Theme.Text.pairTitle)
                        .foregroundStyle(Theme.Color.text.swiftUI)
                        .multilineTextAlignment(.center)
                        .padding(.top, Theme.Metric.pairTitleTop)
                        .accessibilityIdentifier("server-unpaired-title")
                    Text("This iPhone is no longer paired with \(model.macName). Pair again, or use another server.")
                        .themeText(Theme.Text.pairText)
                        .foregroundStyle(Theme.Color.sec.swiftUI)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: Theme.Metric.pairTextMaxWidth)
                        .padding(.top, Theme.Metric.pairTextTop)
                    SettingsList {
                        SettingsActionRow(title: shownAddress.map { "Pair again with \($0)" } ?? "Pair again", color: Theme.Color.accent, id: "server-pair-again") {
                            shelf.pairingAgain = model.environment.serverId
                        }
                        SettingsActionRow(title: "Switch server", color: Theme.Color.text, caret: true, id: "server-switch") { showServers = true }
                        SettingsActionRow(title: "Remove", color: Theme.Color.red, id: "server-remove") { askRemove = true }
                    }
                    .padding(.top, Theme.Metric.scanTop)
                }
                .padding(.horizontal, Theme.Metric.pairSide)
                .frame(maxWidth: .infinity)
            }
            .scrollIndicators(.hidden)
            BottomSheet(isPresented: $showServers) {
                ServersSection(shelf: shelf, close: { showServers = false })
                    .padding(.bottom, Theme.Metric.listRowV)
            }
        }
        .confirmationDialog("Remove \(model.macName) from this iPhone?", isPresented: $askRemove, titleVisibility: .visible) {
            Button("Remove", role: .destructive) { shelf.remove(model.environment.serverId) }
            Button("Cancel", role: .cancel) {}
        }
    }

    private var shownAddress: String? { address.map { DaemonAddress($0).map(ServerShelf.shown) ?? $0 } }
}

/// A Reply that the app could not give to one server (review A3): its text, "Send to" each server, and "Discard".
struct UnsentReplySheet: View {
    let shelf: ServerShelf
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("A reply was not sent")
                .themeText(Theme.Text.statTitle)
                .foregroundStyle(Theme.Color.text.swiftUI)
                .padding(.horizontal, Theme.Metric.listRowH)
                .padding(.top, Theme.Metric.listRowV)
            Text("The app could not tell which server it was for.")
                .themeText(Theme.Text.statSub)
                .foregroundStyle(Theme.Color.sec.swiftUI)
                .padding(.horizontal, Theme.Metric.listRowH)
                .padding(.top, Theme.Metric.serverAddressTop)
            Text(text)
                .themeText(Theme.Text.kvLabel)
                .foregroundStyle(Theme.Color.body.swiftUI)
                .lineLimit(6)
                .padding(Theme.Metric.listRowH)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.Color.listBg.swiftUI, in: RoundedRectangle(cornerRadius: Theme.Metric.listRadius, style: .continuous))
                .padding(.top, Theme.Metric.listRowV)
                .accessibilityIdentifier("unsent-reply-text")
            SettingsSection("Send to")
            SettingsList {
                ForEach(shelf.rows) { row in
                    SettingsActionRow(title: row.name, color: Theme.Color.accent, id: "unsent-send-\(row.id)") {
                        Task { await shelf.sendUnsent(to: row.id) }
                    }
                }
            }
            SettingsList {
                SettingsActionRow(title: "Discard", color: Theme.Color.red, id: "unsent-discard") { shelf.discardUnsent() }
            }
            .padding(.top, Theme.Metric.listRowV)
        }
        .padding(.bottom, Theme.Metric.listRowV)
    }
}
