import SwiftUI
import DispatchKit

/// The plus menu (screen 3): "Photos", "Camera", "Files" and "Project" (G17), each with its icon at the right.
struct AttachMenu: View {
    let project: String?
    let photos: () -> Void
    let camera: () -> Void
    let files: () -> Void
    let projects: () -> Void

    var body: some View {
        ComposerMenuGlass {
            ComposerMenuRow(title: "Photos", icon: .image, first: true, action: photos).accessibilityIdentifier("attach-photos")
            ComposerMenuRow(title: "Camera", icon: .camera, action: camera).accessibilityIdentifier("attach-camera")
            ComposerMenuRow(title: "Files", icon: .folder, action: files).accessibilityIdentifier("attach-files")
            ComposerMenuRow(title: "Project", icon: .tagSimple, detail: project, action: projects).accessibilityIdentifier("attach-project")
        }
    }
}
