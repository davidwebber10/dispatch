import SwiftUI
import DispatchKit

extension Theme.Metric {
    /// The height of a button of the permission sheet (as `.fab`, 52).
    static let pushButtonHeight: CGFloat = 52
    static let pushButtonGap: CGFloat = 10
    static let pushIconTile: CGFloat = 52
    static let pushIconTileRadius: CGFloat = 14
    static let pushIcon: CGFloat = 26
    static let pushBlockGap: CGFloat = 18
}

/// The question after the first pairing: one line that says why, "Turn on notifications" and "Not now".
struct PermissionSheet: View {
    let push: PushModel

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Capsule().fill(Theme.Color.grabber.swiftUI)
                .frame(width: Theme.Metric.grabberWidth, height: Theme.Metric.grabberHeight)
                .frame(maxWidth: .infinity)
                .padding(.bottom, Theme.Metric.sheetGrabberBottom)
            RoundedRectangle(cornerRadius: Theme.Metric.pushIconTileRadius, style: .continuous)
                .fill(Theme.Color.raised2.swiftUI)
                .frame(width: Theme.Metric.pushIconTile, height: Theme.Metric.pushIconTile)
                .overlay(IconView(.bell, size: Theme.Metric.pushIcon).foregroundStyle(Theme.Color.accent.swiftUI))
                .accessibilityHidden(true)
            Text("Notifications")
                .themeText(Theme.Text.sheetTitle)
                .foregroundStyle(Theme.Color.text.swiftUI)
                .padding(.top, Theme.Metric.pushBlockGap)
            Text(PushModel.permissionLine)
                .themeText(Theme.Text.pairText)
                .foregroundStyle(Theme.Color.sec.swiftUI)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, Theme.Metric.paragraphGap)
            VStack(spacing: Theme.Metric.pushButtonGap) {
                Button { Task { await push.turnOn() } } label: {
                    Text("Turn on notifications")
                        .themeText(Theme.Text.fab)
                        .foregroundStyle(Theme.Color.accentInk.swiftUI)
                        .frame(maxWidth: .infinity)
                        .frame(height: Theme.Metric.pushButtonHeight)
                        .background(Capsule().fill(Theme.Color.accent.swiftUI))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("push-turn-on")
                Button { push.notNow() } label: {
                    Text("Not now")
                        .themeText(Theme.Text.fab)
                        .foregroundStyle(Theme.Color.text.swiftUI)
                        .frame(maxWidth: .infinity)
                        .frame(height: Theme.Metric.pushButtonHeight)
                        .background(Capsule().fill(Theme.Color.raised2.swiftUI))
                        .overlay(Capsule().strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("push-not-now")
            }
            .padding(.top, Theme.Metric.pushBlockGap)
        }
        .padding(EdgeInsets(top: Theme.Metric.sheetPaddingTop, leading: Theme.Metric.sheetPaddingH,
                            bottom: Theme.Metric.sheetPaddingBottom, trailing: Theme.Metric.sheetPaddingH))
    }
}

/// The notification layer of Chat: the permission sheet, presence from the scene's phase and the covers, and
/// (DEBUG) `-openPush <kind>`, which gives the payload of `Fixtures/Push/<kind>.apns` to the same handler as a tap.
struct PushLayer: View {
    let model: AppModel
    @Environment(\.scenePhase) private var scenePhase

    private struct Screen: Equatable { var active: Bool; var voice: Bool; var inbox: Bool; var thread: String?; var covered: Bool }

    var body: some View {
        let push = model.push
        BottomSheet(isPresented: Binding(get: { push.showPermission }, set: { if !$0 { push.notNow() } })) {
            PermissionSheet(push: push)
        }
        .onChange(of: Screen(active: scenePhase == .active, voice: model.voice.showScreen, inbox: push.inboxShown, thread: push.threadShown,
                             covered: model.showSettings || push.threadsSheetShown), initial: true) { _, s in
            push.settingsShown = model.showSettings
            Task { await push.update(active: s.active, voice: s.voice) }
        }
        #if DEBUG
        .task {
            let args = ProcessInfo.processInfo.arguments
            guard let i = args.firstIndex(of: "-openPush"), let kind = args.dropFirst(i + 1).first,
                  let url = Bundle.main.url(forResource: "Push", withExtension: nil)?.appendingPathComponent("\(kind).apns"),
                  let data = try? Data(contentsOf: url),
                  let info = try? JSONSerialization.jsonObject(with: data) as? [AnyHashable: Any] else { return }
            // With `-sheet <name>`, the tap comes 5 s later, when a sheet is up, as a real tap does (final review R8a).
            if args.contains("-sheet") { try? await Task.sleep(for: .seconds(5)) }
            await PushRelay.shared.tapped(PushPayload(userInfo: info))
        }
        #endif
    }
}
