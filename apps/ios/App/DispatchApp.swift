import SwiftUI

@main
struct DispatchApp: App {
    var body: some Scene {
        WindowGroup {
            RootView()
                .preferredColorScheme(.dark)
        }
    }
}

/// The root of the app. Later tasks put the pairing screen or Chat here.
struct RootView: View {
    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-theme-check") { ThemeCheckView() }
            #endif
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("root")
    }
}
