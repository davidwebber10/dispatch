import SwiftUI

@main
struct DispatchApp: App {
    var body: some Scene {
        WindowGroup {
            RootView()
        }
    }
}

/// The root of the app. Later tasks put the pairing screen or Chat here.
struct RootView: View {
    var body: some View {
        ZStack {}
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("root")
    }
}
