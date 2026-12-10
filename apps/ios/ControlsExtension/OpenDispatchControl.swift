import AppIntents
import SwiftUI
import WidgetKit

/// The controls of Dispatch: one button, "Open Dispatch". The Camera Control runs it (Settings › Camera ›
/// Camera Control › Dispatch), and a person can also add it to Control Center, to the Lock Screen and to the Action
/// button. The button runs `OpenDispatchIntent` (Shared/): the app when the iPhone is unlocked, the capture extension
/// when it is locked.
@main
struct DispatchControls: WidgetBundle {
    var body: some Widget {
        OpenDispatchControl()
    }
}

struct OpenDispatchControl: ControlWidget {
    /// The kind sits under the bundle id of this extension (the app's bundle id plus `.controls`), so a fork with
    /// another bundle id has its own kind. No literal bundle id in git.
    static let kind = (Bundle.main.bundleIdentifier ?? "dispatch.controls") + ".open-dispatch"

    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: Self.kind) {
            // A system control takes an SF Symbol for its glyph (the app's own screens use Phosphor).
            ControlWidgetButton(action: OpenDispatchIntent()) {
                Label("Open Dispatch", systemImage: "text.bubble.fill")
            }
        }
        .displayName("Open Dispatch")
        .description("Open Dispatch on Chat. When the iPhone is locked, unlock it first.")
    }
}
