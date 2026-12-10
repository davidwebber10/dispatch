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
                }
                // A start that found the Keychain locked goes on at the unlock.
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                    guard started else { return }
                    Task { await shelf.active.protectedDataBecameAvailable() }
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
                    PairingView(model: model, keptAddress: address)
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
