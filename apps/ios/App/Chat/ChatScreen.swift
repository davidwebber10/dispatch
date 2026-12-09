import SwiftUI
import DispatchKit

/// Chat (the frame). Task 12 puts the status line in the top bar; Task 17 the transcript; Task 23 the composer.
struct ChatScreen: View {
    let model: AppModel

    var body: some View {
        ZStack {
            Theme.Color.bg.swiftUI.ignoresSafeArea()
            content
                // A container with the same frame as the root merges into it: this one has the safe-area frame and a label.
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Chat")
                .accessibilityIdentifier("chat-root")
        }
    }

    private var content: some View {
        VStack(spacing: 0) {
            HStack(spacing: Theme.Metric.statusDotGap) {
                Text(model.macName)
                    .themeText(Theme.Text.status)
                    .foregroundStyle(Theme.Color.body.swiftUI)
                Spacer(minLength: 0)
            }
            .padding(.leading, Theme.Metric.topBarLeading)
            .padding(.trailing, Theme.Metric.topBarTrailing)
            .frame(height: Theme.Metric.topBarHeight)
            Spacer(minLength: 0)
        }
    }
}
