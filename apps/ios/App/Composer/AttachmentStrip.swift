import SwiftUI
import UIKit
import DispatchKit

/// The attachments over the text (`.atts`): an image as a tile (58 by 58, radius 13), a file as a chip
/// (`fileText`, the name, the size in `meta`), each with a remove badge (20, `x`).
struct AttachmentStrip: View {
    let attachments: [Attachment]
    let remove: (UUID) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Theme.Metric.attachmentGap) {
                ForEach(attachments) { a in
                    Group {
                        if a.isImage { ImageTile(attachment: a) } else { FileChip(attachment: a) }
                    }
                    .overlay(alignment: .topTrailing) { RemoveBadge(name: a.name) { remove(a.id) } }
                }
            }
            // Room for the badges, which stand out of the items by 6.
            .padding(.top, Theme.Metric.removeOffset)
            .padding(.trailing, Theme.Metric.removeOffset)
        }
        .scrollClipDisabled()
        .padding(.top, -Theme.Metric.removeOffset)
        .padding(.bottom, Theme.Metric.attachmentsBottom)
    }
}

private struct ImageTile: View {
    let attachment: Attachment
    @State private var thumb: UIImage?
    @Environment(\.displayScale) private var scale

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Metric.attachmentRadius, style: .continuous)
        ZStack {
            Theme.Color.raised2.swiftUI
            if let thumb { Image(uiImage: thumb).resizable().scaledToFill() }
        }
        .frame(width: Theme.Metric.attachmentHeight, height: Theme.Metric.attachmentHeight)
        .clipShape(shape)
        .overlay(shape.strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
        .accessibilityElement()
        .accessibilityLabel("Image \(attachment.name)")
        .accessibilityIdentifier("attachment-image")
        .task(id: attachment.id) {
            let data = attachment.data, px = Int(Theme.Metric.attachmentHeight * scale)
            let cg = await Task.detached(priority: .userInitiated) { ImageConverter.thumbnail(from: data, maxPixels: px) }.value
            thumb = cg.map { UIImage(cgImage: $0) }
        }
    }
}

private struct FileChip: View {
    let attachment: Attachment

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Theme.Metric.attachmentRadius, style: .continuous)
        HStack(spacing: Theme.Metric.fileChipGap) {
            IconView(.fileText, size: Theme.Metric.composerFileChipIcon).foregroundStyle(Theme.Color.accent.swiftUI)
            VStack(alignment: .leading, spacing: Theme.Metric.fileSizeTop) {
                Text(attachment.name).themeText(Theme.Text.fileName).foregroundStyle(Theme.Color.body.swiftUI).lineLimit(1).truncationMode(.middle)
                Text(AttachmentRules.sizeText(attachment.data.count)).themeText(Theme.Text.meta).foregroundStyle(Theme.Color.sec.swiftUI)   // on the chip over the glass: sec (final review R8d)
            }
        }
        .padding(.leading, Theme.Metric.fileChipLeading)
        .padding(.trailing, Theme.Metric.fileChipTrailing)
        .frame(height: Theme.Metric.attachmentHeight)
        .frame(maxWidth: Theme.Metric.composerFileChipMaxWidth)
        .background(shape.fill(Theme.Color.fileChip.swiftUI))
        .overlay(shape.strokeBorder(Theme.Color.hair2.swiftUI, lineWidth: 1))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("File \(attachment.name), \(AttachmentRules.sizeText(attachment.data.count))")
        .accessibilityIdentifier("attachment-file")
    }
}

private struct RemoveBadge: View {
    let name: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            IconView(.x, size: Theme.Metric.removeIcon)
                .foregroundStyle(Theme.Color.knob.swiftUI)
                .frame(width: Theme.Metric.attachmentRemove, height: Theme.Metric.attachmentRemove)
                .background(Circle().fill(Theme.Color.removeBadge.swiftUI))
                .padding(Theme.Metric.removeRing)
                .background(Circle().fill(Theme.Color.removeRing.swiftUI))
                .contentShape(Circle().inset(by: -Theme.Metric.removeHitSlop))
        }
        .buttonStyle(.plain)
        .offset(x: Theme.Metric.removeOffset + Theme.Metric.removeRing, y: -(Theme.Metric.removeOffset + Theme.Metric.removeRing))
        .accessibilityLabel("Remove \(name)")
        .accessibilityIdentifier("attachment-remove")
    }
}
