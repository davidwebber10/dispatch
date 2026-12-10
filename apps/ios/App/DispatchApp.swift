import SwiftUI
import UIKit

@main
struct DispatchApp: App {
    /// The servers of the app and the model of the active one (`Servers/ServerShelf.swift`).
    @State private var shelf = ServerShelf(source: .fromLaunchArguments())
    @State private var started = false
    @Environment(\.scenePhase) private var scenePhase
    // MARK: Notifications
    /// The notification center's delegate and the Reply category, set before launch ends (Task 31; `Push/AppDelegate.swift`).
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            RootView(shelf: shelf)
                .preferredColorScheme(.dark)
                .task {
                    await shelf.start()
                    started = true
                }
                // `.background` discards the thread pages and drops the proof; `.active` proves again (security
                // check 3, T2); `.inactive` changes nothing. Only the active server's model hears it.
                // The gate's state follows `.active` also before the first start ended (a launch in the background).
                .onChange(of: scenePhase) { _, phase in
                    shelf.active.scenePhaseChanged(phase, started: started)
                    if phase == .active, started { Task { await shelf.cameToForeground() } }
                }
                // A start that found the Keychain locked goes on at the unlock.
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                    guard started else { return }
                    Task { await shelf.protectedDataBecameAvailable() }
                }
                // The capture extension opened the app after Face ID (the Camera Control on a locked iPhone): Chat.
                .onContinueUserActivity(CameraControlLaunch.activityType) { _ in
                    CameraControlLaunch.opened(shelf: shelf)     // the active server only; never a switch
                }
        }
    }
}

/// The root of the app: the pairing screen, or Chat, of the active server; the add screen over it; the name prompt.
struct RootView: View {
    let shelf: ServerShelf

    var body: some View {
        let model = shelf.active
        ZStack {
            // The root marker (LaunchUITests). Not a container: a container with an identifier takes in the
            // identifier and label of the screen inside it.
            Theme.Color.bg.swiftUI.ignoresSafeArea()
                .accessibilityElement()
                .accessibilityLabel("Dispatch")
                .accessibilityIdentifier("root")
            // A new identity for each model: a switch makes a new Chat (its composer, sheets and layers are the new
            // server's), never the old one's state with the new model.
            Group {
                switch model.phase {
                case .pairing(let address):
                    // Review A11: with other servers, a server whose pairing is gone shows its state first, never
                    // the pairing form by itself.
                    // Review 1, finding 8: also with no address (a record that lost it), so "Switch server" and
                    // "Remove" stay in reach.
                    if shelf.showsStateScreen(for: model) {
                        ServerNeedsPairingView(shelf: shelf, model: model, address: address)
                    } else {
                        PairingView(model: model, keptAddress: address, serverName: shelf.list.ids.count > 1 ? model.macName : nil,
                                    onBack: shelf.list.ids.count > 1 ? { shelf.pairingAgain = nil } : nil,
                                    listProblem: shelf)
                    }
                case .ready:
                    ChatScreen(model: model)
                }
            }
            .id(ObjectIdentifier(model))
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-theme-check") { ThemeCheckView() }
            #endif
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .environment(shelf)
        .modifier(ServerPrompts(shelf: shelf))
    }
}
