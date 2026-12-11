import SwiftUI
import DispatchKit

/// The "Servers" section: one row for each server (a tap on a row that is not active switches to it), a "more"
/// menu on each (Rename, Disconnect) where the section `manages` the servers, and "Add a server". Settings shows it
/// first, with the menus; the sheet of Chat's top line is a switcher and shows it with no menus; the pairing screen of
/// a server whose pairing is gone shows it in a sheet of its own.
struct ServersSection: View {
    let shelf: ServerShelf
    /// A switch or an add closes the sheet that holds the section.
    let close: () -> Void
    /// True: each row has its "more" menu (Rename, Disconnect, Remove). False: a switcher, the rows only switch.
    let manages: Bool
    /// True: the section is the first thing under a sheet's grabber (its label then needs no room above it).
    var first = false
    @State private var askDisconnect: ServerShelf.Row?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsSection("Servers", top: first ? 0 : Theme.Metric.sectionLabelTop)
            SettingsList {
                ForEach(shelf.rows) { row in
                    ServerRow(row: row, status: row.isActive ? shelf.active.status : nil, paired: row.isActive ? shelf.active.phase == .ready : !row.lostPairing,
                              manages: manages, protected: shelf.protectsMain(row.id),
                              open: { close(); shelf.switchTo(row.id) },
                              rename: { shelf.naming = row.id },
                              disconnect: { askDisconnect = row },
                              remove: { close(); shelf.remove(row.id) })
                }
                // Review 3, B1: a list that cannot be read is never silent; "Add a server" says why it cannot add.
                if shelf.showsListProblem { ListProblemRow(shelf: shelf) }
                AddServerRow {
                    if shelf.listTrusted { close(); shelf.beginAdding() }
                    else if shelf.needsRelaunch { shelf.showsRelaunchAlert = true }       // review 6, R6-1
                    else { shelf.notice = ServerShelf.addWhileListProblemText }
                }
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

/// The line of a list of servers that cannot be read (review 3, B1), and its one way out, "Restore the servers"
/// (review 4, F2), which removes nothing. The icon sits on the line's first line; the action is a row of its own in
/// the accent colour. `inList` false: the pairing screen's form (no row padding, review 4, F4).
struct ListProblemRow: View {
    static let restoreHint = "Reads the list again, or makes it again from the servers on this iPhone. Nothing is removed."
    let shelf: ServerShelf
    var inList = true
    @State private var restoring = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .body) private var iconScale: CGFloat = 1

    private var lineLift: CGFloat {
        Theme.Text.serverNote.font(compatibleWith: UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize))).capHeight / 2
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Metric.serverAddressTop) {
            HStack(alignment: .serverNameLine, spacing: Theme.Metric.serverRowGap) {
                IconView(.warningCircle, size: Theme.Metric.serverCheck * min(iconScale, 2))
                    .foregroundStyle(Theme.Color.amber.swiftUI)
                    .frame(width: Theme.Metric.statusDot + 2 * Theme.Metric.statusDotHalo)
                    .accessibilityHidden(true)
                Text(relaunch ? ServerShelf.relaunchLine : ServerShelf.listProblemText)
                    .themeText(Theme.Text.serverNote)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .fixedSize(horizontal: false, vertical: true)
                    .alignmentGuide(.serverNameLine) { d in d[.firstTextBaseline] - lineLift }
                    .accessibilityIdentifier("server-list-problem")
            }
            if relaunch {
                // Review 6, R6-1: the instruction itself (not a button): an action could only say "close the app".
                Text(ServerShelf.relaunchHow)
                    .themeText(Theme.Text.serverNote)
                    .foregroundStyle(Theme.Color.sec.swiftUI)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, textLeading)
            } else {
                Button {
                    guard !restoring else { return }
                    restoring = true
                    Task { await shelf.restoreTheServers(); restoring = false }
                } label: {
                    Text(ServerShelf.restoreText)
                        .themeText(Theme.Text.kvLabel)
                        .foregroundStyle(Theme.Color.accent.swiftUI)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.leading, textLeading)
                        .padding(.top, Theme.Metric.serverAddressTop)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(restoring)
                .accessibilityLabel(ServerShelf.restoreText)
                .accessibilityHint(Self.restoreHint)
                .accessibilityIdentifier("server-restore")
            }
        }
        .padding(.vertical, inList ? Theme.Metric.serverRowV : 0)
        .padding(.horizontal, inList ? Theme.Metric.listRowH : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .relaunchElement(relaunch)
    }

    private var relaunch: Bool { shelf.needsRelaunch }
    /// The text column: after the icon's column and its gap.
    private var textLeading: CGFloat { Theme.Metric.statusDot + 2 * Theme.Metric.statusDotHalo + Theme.Metric.serverRowGap }
}

/// Review 6, R6-1: the two lines of `needsRelaunch`, centred in the column of the pairing screen.
struct RelaunchLines: View {
    var body: some View {
        VStack(spacing: Theme.Metric.serverAddressTop) {
            Text(ServerShelf.relaunchLine)
            Text(ServerShelf.relaunchHow)
        }
        .themeText(Theme.Text.serverNote)
        .foregroundStyle(Theme.Color.sec.swiftUI)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .relaunchElement(true)
    }
}

extension View {
    /// VoiceOver reads the two lines of `needsRelaunch` as one element.
    @ViewBuilder func relaunchElement(_ on: Bool) -> some View {
        if on {
            accessibilityElement(children: .ignore)
                .accessibilityLabel(ServerShelf.relaunchMessage)
                .accessibilityIdentifier("server-relaunch")
        } else {
            self
        }
    }
}

/// One server: the dot (the live status for the active one, quiet for the others), the name, the address under it in
/// mono, a check on the active one, and the "more" button (only where the list `manages` the servers).
struct ServerRow: View {
    let row: ServerShelf.Row
    /// The live status of the active server; nil for the others.
    let status: ConnectionStatus?
    /// False for the active server when its pairing is gone (its menu offers Remove, not Disconnect).
    let paired: Bool
    /// False: a row of the switcher, with no "more" button and no room for one (the check sits at the row's edge).
    var manages = true
    /// Review 6, R6-1: no "more" menu at all (`ServerShelf.protectsMain`): no Rename, no Disconnect, no Remove.
    var protected = false
    let open: () -> Void
    let rename: () -> Void
    let disconnect: () -> Void
    let remove: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    /// The icons grow with the text, to twice their size at most (the largest sizes wrap the name and the address).
    @ScaledMetric(relativeTo: .body) private var iconScale: CGFloat = 1

    private var grow: CGFloat { min(iconScale, 2) }

    /// Review 2, design 2: a row of three lines, or any row at the largest sizes, puts the dot, the check and the "more"
    /// button on the NAME's line (the middle of its capitals). A row of two lines keeps them in its middle.
    private var onNameLine: Bool { typeSize.isAccessibilitySize || row.lostPairing || row.needsUpdateForPush }
    private var rowAlignment: VerticalAlignment { onNameLine ? .serverNameLine : .center }
    /// The middle of the name's capitals, above its first baseline.
    private var nameLineLift: CGFloat {
        Theme.Text.kvLabel.font(compatibleWith: UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize))).capHeight / 2
    }

    var body: some View {
        HStack(alignment: rowAlignment, spacing: 0) {
            Button(action: { if !row.isActive { open() } }) {
                HStack(alignment: rowAlignment, spacing: Theme.Metric.serverRowGap) {
                    dot
                    VStack(alignment: .leading, spacing: Theme.Metric.serverAddressTop) {
                        Text(row.name)
                            .themeText(Theme.Text.kvLabel)
                            .foregroundStyle(Theme.Color.text.swiftUI)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                            .fixedSize(horizontal: false, vertical: typeSize.isAccessibilitySize)
                            .alignmentGuide(.serverNameLine) { d in d[.firstTextBaseline] - nameLineLift }
                        if let address = row.address {
                            AddressText(address: address)
                        }
                        if row.lostPairing {
                            // Review A4: a server of the list whose pairing is gone has a mark. Review 2, design 1: the
                            // text font at the caption size (mono is for the address only).
                            Text(Self.notPairedText)
                                .themeText(Theme.Text.serverNote)
                                .foregroundStyle(Theme.Color.amber.swiftUI)
                                .accessibilityIdentifier("server-unpaired-\(row.id)")
                        } else if row.needsUpdateForPush {
                            // Deviation (a): a calm hint, from the server's own capability list.
                            Text(Self.updateForPushText)
                                .themeText(Theme.Text.serverNote)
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
                .padding(.trailing, manages ? 0 : Theme.Metric.listRowH)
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
            // A protected row has no menu: nothing there may write or remove what the app could not read.
            if !manages {
                // A row of the switcher: the button is the whole row, nothing after it.
            } else if !protected {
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
            } else {
                // The same trailing room, so the check mark stays where it is in every other row.
                Color.clear
                    .frame(width: Theme.Metric.serverMoreButton, height: Theme.Metric.serverMoreButton)
                    .padding(.trailing, Theme.Metric.serverMoreTrailing)
                    .accessibilityHidden(true)
            }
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
            // Review 2, design 3: the app's own bottom sheet (as the Connection sheet), as high as its content.
            .overlay {
                BottomSheet(isPresented: Binding(get: { shelf.unsentReply != nil && shelf.adding == nil },
                                                 set: { if !$0 { shelf.showsUnsent = false } })) {
                    if let reply = shelf.unsentReply { UnsentReplySheet(shelf: shelf, reply: reply) }
                }
            }
            .alert(shelf.notice ?? "", isPresented: Binding(get: { shelf.notice != nil }, set: { if !$0 { shelf.notice = nil } })) {
                Button("OK", role: .cancel) { shelf.notice = nil }
            }
            // Review 6, R6-1: "Add a server" while the settings may not be readable in this process.
            .alert(ServerShelf.relaunchTitle, isPresented: Binding(get: { shelf.showsRelaunchAlert }, set: { if !$0 { shelf.showsRelaunchAlert = false } })) {
                Button("OK", role: .cancel) { shelf.showsRelaunchAlert = false }
            } message: {
                Text(ServerShelf.relaunchMessage)
            }
    }
}

extension Theme.Metric {
    /// The Servers list: the gap after the dot, the address under the name, a row's vertical padding, the check.
    static let serverRowGap: CGFloat = 12
    static let serverAddressTop: CGFloat = 3
    static let serverRowV: CGFloat = 11
    static let serverCheck: CGFloat = 16
    /// The most lines of an address (and of a notification's title on the unsent-reply sheet) at the largest sizes: a
    /// tailnet name with a port is four short parts.
    static let addressMaxLines = 4
    /// The most lines of the notification's words on the unsent-reply sheet (review 3, A1). At the accessibility
    /// sizes two lines hold only the label and one word: `addressMaxLines` then.
    static let noteMaxLines = 2
    /// The quote style of a notification's title on the unsent-reply sheet (review 4, F6): the rule's width, its gap to
    /// the title, and the gap between the app's line and the quote.
    static let quoteRule: CGFloat = 2
    static let quoteRuleGap: CGFloat = 8
    static let quoteGap: CGFloat = 6
    /// The gap above the "could not read the list" line on the pairing screen (review 4, F4).
    static let listProblemOnPairingTop: CGFloat = 24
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
                        // Review 2, design 4: "Pair again", and the address under it (never broken inside the title).
                        // Review 5, R5-2: no "Pair again" and no "Remove" while `main` reads from defaults that the
                        // app could not read.
                        let protected = shelf.protectsMain(model.environment.serverId)
                        if !protected {
                            PairAgainRow(address: shownAddress) { shelf.pairingAgain = model.environment.serverId }
                        }
                        SettingsActionRow(title: "Switch server", color: Theme.Color.text, caret: true, id: "server-switch") { showServers = true }
                        if !protected {
                            SettingsActionRow(title: "Remove", color: Theme.Color.red, id: "server-remove") { askRemove = true }
                        }
                    }
                    .padding(.top, Theme.Metric.scanTop)
                }
                .padding(.horizontal, Theme.Metric.pairSide)
                .frame(maxWidth: .infinity)
            }
            .scrollIndicators(.hidden)
            BottomSheet(isPresented: $showServers) {
                ServersSection(shelf: shelf, close: { showServers = false }, manages: true)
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

/// "Pair again" of a server whose pairing is gone, and its address under it in the address style.
struct PairAgainRow: View {
    let address: String?
    let run: () -> Void

    var body: some View {
        Button(action: run) {
            VStack(alignment: .leading, spacing: Theme.Metric.serverAddressTop) {
                Text("Pair again").themeText(Theme.Text.kvLabel).foregroundStyle(Theme.Color.accent.swiftUI)
                if let address { AddressText(address: address) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, Theme.Metric.serverRowV)
            .padding(.horizontal, Theme.Metric.listRowH)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(address.map { "Pair again, \($0)" } ?? "Pair again")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("server-pair-again")
    }
}

/// A server's address in the address style (mono, secondary). One line, cut in the middle; at the largest sizes up to
/// three lines that break after a dot or a slash (review 2, design 5: only the shown string gets the break points).
struct AddressText: View {
    let address: String
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let big = typeSize.isAccessibilitySize
        Text(big ? Self.breakable(address) : address)
            .themeText(Theme.Text.meta)
            .foregroundStyle(Theme.Color.sec.swiftUI)
            .lineLimit(big ? Theme.Metric.addressMaxLines : 1)
            .truncationMode(.middle)
            .fixedSize(horizontal: false, vertical: big)
            .accessibilityLabel(address)
    }

    /// A zero-width space after each "." and "/" (not after the "//" of the scheme's first slash), and after the ":" of
    /// a port (not the ":" of "://"): the lines break there.
    static func breakable(_ address: String) -> String {
        var out = ""
        let chars = Array(address)
        for (i, c) in chars.enumerated() {
            out.append(c)
            let next = i + 1 < chars.count ? chars[i + 1] : nil
            if c == "." || (c == "/" && next != "/") || (c == ":" && next != "/") { out.append("\u{200B}") }
        }
        return out
    }
}

/// A Reply that the app could not give to one server (review A3): what the notification said, the text, "Send to"
/// each paired server (its name and address), and "Discard". `BottomSheet` draws it.
struct UnsentReplySheet: View {
    let shelf: ServerShelf
    let reply: ServerShelf.UnsentReply
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Capsule().fill(Theme.Color.grabber.swiftUI)
                .frame(width: Theme.Metric.grabberWidth, height: Theme.Metric.grabberHeight)
                .frame(maxWidth: .infinity)
                .padding(.bottom, Theme.Metric.sheetGrabberBottom)
            ViewThatFits(in: .vertical) {
                rows
                ScrollView { rows }.scrollIndicators(.hidden)
            }
        }
        .padding(EdgeInsets(top: Theme.Metric.sheetPaddingTop, leading: Theme.Metric.sheetPaddingH,
                            bottom: Theme.Metric.sheetPaddingBottom, trailing: Theme.Metric.sheetPaddingH))
        .frame(maxHeight: UIScreen.main.bounds.height * Theme.Metric.sheetMaxFraction, alignment: .top)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var rows: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("A reply was not sent")
                .themeText(Theme.Text.statTitle)
                .foregroundStyle(Theme.Color.text.swiftUI)
                .accessibilityAddTraits(.isHeader)
            Text("The app could not tell which server it was for.")
                .themeText(Theme.Text.statSub)
                .foregroundStyle(Theme.Color.sec.swiftUI)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, Theme.Metric.stateSubTop)
            if let words = Self.notificationWords(reply) {
                // Review 4, F6: the app's words and the notification's words are two views, so no character of the
                // title (a quotation mark, a right-to-left letter) can sit in the app's own line. The title is in a
                // quote style (a thin rule at its leading edge), isolated, with no quotation marks, cut at its end.
                VStack(alignment: .leading, spacing: Theme.Metric.quoteGap) {
                    Text(words.label)
                        .themeText(Theme.Text.serverNote)
                        .foregroundStyle(Theme.Color.sec.swiftUI)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("unsent-reply-said")
                    if let title = words.shownTitle {
                        HStack(alignment: .top, spacing: Theme.Metric.quoteRuleGap) {
                            RoundedRectangle(cornerRadius: Theme.Metric.quoteRule / 2)
                                .fill(Theme.Color.faint.swiftUI)
                                .frame(width: Theme.Metric.quoteRule)
                            Text(title)
                                .themeText(Theme.Text.serverNote)
                                .foregroundStyle(Theme.Color.body.swiftUI)
                                .lineLimit(typeSize.isAccessibilitySize ? Theme.Metric.addressMaxLines : Theme.Metric.noteMaxLines)
                                .truncationMode(.tail)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityIdentifier("unsent-reply-title")
                        }
                        .fixedSize(horizontal: false, vertical: true)
                        .clipped()                      // review 5, R5-9: marks cannot draw over the app's line
                    }
                }
                .padding(.top, Theme.Metric.paragraphGap)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(words.spoken)
                .accessibilityIdentifier("unsent-reply-to")
            }
            Text(reply.text)
                .themeText(Theme.Text.kvLabel)
                .foregroundStyle(Theme.Color.body.swiftUI)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, Theme.Metric.listRowV)
                .padding(.horizontal, Theme.Metric.listRowH)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.Color.listBg.swiftUI, in: RoundedRectangle(cornerRadius: Theme.Metric.listRadius, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: Theme.Metric.listRadius, style: .continuous).strokeBorder(Theme.Color.hair.swiftUI, lineWidth: 1))
                .padding(.top, Theme.Metric.paragraphGap)
                .accessibilityIdentifier("unsent-reply-text")
            SettingsSection("Send to")
            SettingsList {
                ForEach(shelf.unsentTargets) { row in
                    UnsentTargetRow(row: row, sending: shelf.sendingUnsent == row.id, off: shelf.sendingUnsent != nil) {
                        Task { await shelf.sendUnsent(reply, to: row.id) }
                    }
                }
            }
            Spacer().frame(height: Theme.Metric.sectionLabelTop)
            SettingsList {
                SettingsActionRow(title: "Discard", color: Theme.Color.red, id: "unsent-discard") { shelf.discardUnsent() }
            }
            .disabled(shelf.sendingUnsent != nil)
        }
    }

    /// `The notification said: “<title>” · <time>` (review 3, A1), when the app knows what the notification said. The
    /// title is cleaned again here (a Reply of an earlier build kept it raw); an empty one gives `Notification at <time>`.
    /// What the sheet says of the notification (review 4, F6): the app's line, the title alone (or nil), and the one
    /// sentence that VoiceOver reads.
    struct NotificationWords: Equatable {
        let label: String
        /// The clean title with no quotation marks; nil when nothing is left.
        let title: String?
        let spoken: String
        /// The title as it shows: in a first-strong isolate (U+2068 ... U+2069), so a right-to-left title cannot move
        /// the text around it.
        var shownTitle: String? { title.map { "\u{2068}\($0)\u{2069}" } }
    }

    /// Every quotation mark: the app adds none, and the title keeps none (a mark cannot end or open a quotation).
    static let quotationMarks: Set<Unicode.Scalar> = ["\u{22}", "\u{201C}", "\u{201D}", "\u{201E}", "\u{201F}", "\u{AB}", "\u{BB}", "\u{FF02}"]

    /// The most unicode scalars of a title (review 5, R5-9): one letter with many combining marks is one character.
    static let titleScalarLimit = 240

    /// The scalar is a letter, a digit, a symbol or an emoji base: a title with none of them shows nothing (R5-9).
    static func isBase(_ u: Unicode.Scalar) -> Bool {
        let p = u.properties
        if p.isAlphabetic || p.numericType != nil || p.isEmojiPresentation { return true }
        switch p.generalCategory {
        case .mathSymbol, .currencySymbol, .modifierSymbol, .otherSymbol: return true
        default: return false
        }
    }

    /// The first characters of `text` whose scalars are at most `limit`.
    static func cutScalars(_ text: String, limit: Int) -> String {
        var out = ""
        var count = 0
        for c in text {
            count += c.unicodeScalars.count
            if count > limit { break }
            out.append(c)
        }
        return out
    }

    static func notificationWords(_ reply: ServerShelf.UnsentReply, now: Date = Date()) -> NotificationWords? {
        let time = reply.at.map { at in
            Calendar.current.isDate(at, inSameDayAs: now) ? at.formatted(date: .omitted, time: .shortened)
                                                          : at.formatted(date: .abbreviated, time: .shortened)
        }
        let title = ServerName.cleanLine(reply.title, limit: ServerShelf.unsentTitleLimit).flatMap { line -> String? in
            let kept = String(String.UnicodeScalarView(line.unicodeScalars.filter { !quotationMarks.contains($0) }))
            let words = cutScalars(kept.split(whereSeparator: \.isWhitespace).joined(separator: " "), limit: titleScalarLimit)
                .trimmingCharacters(in: .whitespaces)
            return words.unicodeScalars.contains(where: isBase) ? words : nil
        }
        switch (title, time) {
        case let (title?, time?):
            // Review 5, R5-9: the app's facts first, so a title cannot sound like the app's words or give a false time.
            return NotificationWords(label: "The notification said \u{B7} \(time)", title: title, spoken: "Notification at \(time). It said: \(title)")
        case let (title?, nil):
            return NotificationWords(label: "The notification said", title: title, spoken: "The notification said: \(title).")
        case let (nil, time?):
            return NotificationWords(label: "Notification at \(time)", title: nil, spoken: "Notification at \(time).")
        case (nil, nil):
            return nil
        }
    }
}

/// A server that a Reply can go to: its name in the accent colour, its address under it; a quiet progress while the
/// Reply goes to it. The other rows wait (review 2, N4).
struct UnsentTargetRow: View {
    let row: ServerShelf.Row
    let sending: Bool
    let off: Bool
    let run: () -> Void

    var body: some View {
        Button(action: run) {
            HStack(spacing: Theme.Metric.serverRowGap) {
                VStack(alignment: .leading, spacing: Theme.Metric.serverAddressTop) {
                    Text(row.name).themeText(Theme.Text.kvLabel)
                        .foregroundStyle((off && !sending ? Theme.Color.dim : Theme.Color.accent).swiftUI)
                    if let address = row.address { AddressText(address: address) }
                }
                Spacer(minLength: 0)
                if sending { ProgressView().controlSize(.small).tint(Theme.Color.sec.swiftUI) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, Theme.Metric.serverRowV)
            .padding(.horizontal, Theme.Metric.listRowH)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(off)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([row.name, row.address, sending ? "sending" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityHint("Sends the reply to this server.")
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("unsent-send-\(row.id)")
    }
}

extension VerticalAlignment {
    /// The middle of the capitals of a server's name (the Servers rows).
    private enum ServerNameLine: AlignmentID {
        static func defaultValue(in d: ViewDimensions) -> CGFloat { d[VerticalAlignment.center] }
    }
    static let serverNameLine = VerticalAlignment(ServerNameLine.self)
}
