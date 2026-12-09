import SwiftUI
import DispatchKit

/// Settings › Licences: the licences of the packages in this build, from the plain text files of the bundle
/// (`scripts/make-licenses.sh` writes them from the packages' LICENSE files). No network.
struct LicensesView: View {
    let onBack: () -> Void

    /// The text of the bundle; libtailscale's part only in a build with TailscaleKit.
    static func text(includeTailscale: Bool = TailscaleSetup.frameworkInBuild) -> String? {
        func read(_ name: String) -> String? {
            Bundle.main.url(forResource: name, withExtension: "txt").flatMap { try? String(contentsOf: $0, encoding: .utf8) }
        }
        guard var text = read("Licenses") else { return nil }
        if includeTailscale, let ts = read("Licenses-libtailscale") { text += ts }
        return text
    }

    var body: some View {
        ZStack {
            Theme.Color.sheet.swiftUI.ignoresSafeArea()
            VStack(spacing: 0) {
                SettingsTopBar(back: "Settings", onBack: onBack)
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        Text("Licences")
                            .themeText(Theme.Text.bigTitleTracked)
                            .foregroundStyle(Theme.Color.text.swiftUI)
                            .padding(.top, Theme.Metric.bigTitleTop)
                            .padding(.bottom, Theme.Metric.sectionLabelTop)
                            .accessibilityAddTraits(.isHeader)
                        Text(Self.text() ?? "The licence file is not in this build.")
                            .themeText(Theme.Text.cwd)
                            .foregroundStyle(Theme.Color.body.swiftUI)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("licences-text")
                    }
                    .padding(EdgeInsets(top: 0, leading: Theme.Metric.sheetPaddingH, bottom: Theme.Metric.sheetPaddingBottom, trailing: Theme.Metric.sheetPaddingH))
                }
            }
            .padding(.top, Theme.Metric.statusBarHeight)
            .ignoresSafeArea(edges: .top)
        }
        .accessibilityElement(children: .contain)
        .accessibilityAction(.escape) { onBack() }
    }
}
