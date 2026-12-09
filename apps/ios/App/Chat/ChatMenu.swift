import SwiftUI
import DispatchKit

/// The Chat menu (`dotsThree`, the first round button of the top bar; G16): "Search" and "Tool calls"
/// (Hidden or Shown). The choice is kept in the defaults under `chat.toolCalls`; the transcript reads it
/// when the defaults change.
struct ChatMenu: View {
    static let toolCallsKey = "chat.toolCalls"

    let defaults: UserDefaults
    let onSearch: () -> Void
    @State private var mode: ToolCallsMode = .hidden

    static func mode(in defaults: UserDefaults) -> ToolCallsMode {
        defaults.string(forKey: toolCallsKey).flatMap(ToolCallsMode.init(rawValue:)) ?? .hidden
    }

    var body: some View {
        Menu {
            Button(action: onSearch) { Label { Text("Search") } icon: { Image(uiImage: IconName.magnifyingGlass.image) } }
            Picker(selection: Binding(get: { mode }, set: { m in
                mode = m
                defaults.set(m.rawValue, forKey: Self.toolCallsKey)
            })) {
                Text("Hidden").tag(ToolCallsMode.hidden)
                Text("Shown").tag(ToolCallsMode.shown)
            } label: {
                Label { Text("Tool calls") } icon: { Image(uiImage: IconName.terminalWindow.image) }
            }
            .pickerStyle(.menu)
        } label: {
            RoundIcon(icon: .dotsThree)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Chat menu")
        .accessibilityIdentifier("chat-menu")
        .onAppear { mode = Self.mode(in: defaults) }
    }
}
