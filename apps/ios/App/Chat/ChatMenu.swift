import SwiftUI
import DispatchKit

/// The Chat menu (`dotsThree`, the first round button of the top bar; G16): "Search", "Tool calls" (Hidden or Shown)
/// and "Settings". The choice of Tool calls has one source of truth, `AppModel.toolCalls` (review D9): Settings shows
/// and sets the same value, the model keeps it in the defaults, and the transcript follows the model.
struct ChatMenu: View {
    let model: AppModel
    let onSearch: () -> Void

    /// The menu's picker reads and writes the model's value; no copy of it is kept here.
    var toolCalls: Binding<ToolCallsMode> {
        Binding(get: { model.toolCalls }, set: { model.toolCalls = $0 })
    }

    func openSettings() { model.showSettings = true }

    var body: some View {
        Menu {
            Button(action: onSearch) { Label { Text("Search") } icon: { Image(uiImage: IconName.magnifyingGlass.menuImage) } }
            Picker(selection: toolCalls) {
                Text("Hidden").tag(ToolCallsMode.hidden)
                Text("Shown").tag(ToolCallsMode.shown)
            } label: {
                Label { Text("Tool calls") } icon: { Image(uiImage: IconName.terminalWindow.menuImage) }
            }
            .pickerStyle(.menu)
            Button(action: openSettings) { Label { Text("Settings") } icon: { Image(uiImage: IconName.gear.menuImage) } }
                .accessibilityIdentifier("chat-menu-settings")
        } label: {
            RoundIcon(icon: .dotsThree)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Chat menu")
        .accessibilityHint("Search, tool calls and Settings.")
        .accessibilityIdentifier("chat-menu")
    }
}
