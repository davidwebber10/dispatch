import SwiftUI
import UIKit

@main
struct DispatchApp: App {
    @State private var model = AppModel(environment: .fromLaunchArguments())
    @State private var started = false
    @Environment(\.scenePhase) private var scenePhase
    // MARK: Notifications
    /// The notification center's delegate and the Reply category, set before launch ends (Task 31; `Push/AppDelegate.swift`).
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            RootView(model: model)
                .preferredColorScheme(.dark)
                .task {
                    await model.start()
                    started = true
                }
                // `.background` discards the thread pages and drops the proof; `.active` proves again (security
                // check 3, T2); `.inactive` changes nothing.
                // The gate's state follows `.active` also before the first start ended (a launch in the background).
                .onChange(of: scenePhase) { _, phase in
                    model.scenePhaseChanged(phase, started: started)
                }
                // A start that found the Keychain locked goes on at the unlock.
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
                    guard started else { return }
                    Task { await model.protectedDataBecameAvailable() }
                }
                // The capture extension opened the app after Face ID (the Camera Control on a locked iPhone): Chat.
                .onContinueUserActivity(CameraControlLaunch.activityType) { _ in
                    CameraControlLaunch.opened(ready: model.phase == .ready, places: model)
                }
        }
    }
}

/// The root of the app: the pairing screen, or Chat.
struct RootView: View {
    let model: AppModel

    var body: some View {
        ZStack {
            // The root marker (LaunchUITests). Not a container: a container with an identifier takes in the
            // identifier and label of the screen inside it.
            Theme.Color.bg.swiftUI.ignoresSafeArea()
                .accessibilityElement()
                .accessibilityLabel("Dispatch")
                .accessibilityIdentifier("root")
            switch model.phase {
            case .pairing(let address):
                PairingView(model: model, keptAddress: address)
            case .ready:
                ChatScreen(model: model)
            }
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-theme-check") { ThemeCheckView() }
            #endif
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
