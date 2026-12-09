import SwiftUI
import DispatchKit

/// The glass of a menu over the composer (`.menu`): width 236, radius 20, padding 6.
struct ComposerMenuGlass<Content: View>: View {
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(spacing: 0, content: content)
            .padding(Theme.Metric.attachMenuPadding)
            .frame(width: Theme.Metric.attachMenuWidth)
            .background {
                RoundedRectangle(cornerRadius: Theme.Metric.attachMenuRadius, style: .continuous)
                    .fill(.ultraThinMaterial)
                    .overlay(RoundedRectangle(cornerRadius: Theme.Metric.attachMenuRadius, style: .continuous).fill(Theme.Color.menu.swiftUI))
                    .overlay(RoundedRectangle(cornerRadius: Theme.Metric.attachMenuRadius, style: .continuous).strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
                    .shadow(color: Theme.Color.menuShadow.swiftUI, radius: Theme.Metric.attachMenuShadowRadius, y: Theme.Metric.attachMenuShadowY)
            }
            .environment(\.colorScheme, .dark)
    }
}

/// One row of a composer menu (`.menu div`): the words at the left, the icon at the right; a line over each row but the first.
struct ComposerMenuRow: View {
    let title: String
    var icon: IconName?
    var detail: String?
    var checked = false
    var first = false
    var dim = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: Theme.Metric.listRowGap) {
                Text(title)
                    .themeText(Theme.Text.menuRowTracked)
                    .foregroundStyle((dim ? Theme.Color.sec : Theme.Color.text).swiftUI)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if let detail {
                    Text(detail)
                        .themeText(Theme.Text.listSub)
                        .foregroundStyle(Theme.Color.sec.swiftUI)
                        .lineLimit(1)
                }
                if checked {
                    IconView(.check, size: Theme.Metric.checkIcon).foregroundStyle(Theme.Color.accent.swiftUI)
                } else if let icon {
                    IconView(icon, size: Theme.Metric.attachMenuIcon).foregroundStyle(Theme.Color.sec.swiftUI)
                }
            }
            .padding(.vertical, Theme.Metric.attachMenuRowV)
            .padding(.horizontal, Theme.Metric.attachMenuRowH)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .top) { if !first { Theme.Color.hair.swiftUI.frame(height: 1) } }
        .accessibilityLabel(title)
        .accessibilityAddTraits(checked ? .isSelected : [])
    }
}

/// The project pick (G17): "No project" and the names of `GET /api/endless/projects`. A pick sets the
/// project of the next message and closes the menu.
struct ProjectMenu: View {
    let composer: ComposerModel
    let close: () -> Void

    var body: some View {
        ComposerMenuGlass {
            ScrollView {
                VStack(spacing: 0) {
                    ComposerMenuRow(title: "No project", checked: composer.project == nil, first: true, dim: true) { pick(nil) }
                        .accessibilityIdentifier("project-none")
                    ForEach(composer.projects) { p in
                        ComposerMenuRow(title: p.name, checked: composer.project?.id == p.id) { pick(p) }
                            .accessibilityIdentifier("project-\(p.name)")
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: Theme.Metric.projectListMax)
            .fixedSize(horizontal: false, vertical: true)
        }
        .task { await composer.loadProjects() }
    }

    private func pick(_ p: ProjectStatus?) {
        composer.project = p
        close()
    }
}
