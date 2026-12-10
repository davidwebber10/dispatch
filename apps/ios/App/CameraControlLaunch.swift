import Foundation
import LockedCameraCapture

/// The Camera Control opened the app (docs/ios-app.md, "Open Dispatch with the Camera Control").
///
/// - Unlocked iPhone: the system runs `OpenDispatchIntent` (Shared/) in the app. That brings the app to the front
///   and does nothing more; the app shows what a normal launch shows.
/// - Locked iPhone: the capture extension (CaptureExtension/) asks the system to open the app after Face ID, with a
///   user activity of the type `NSUserActivityTypeLockedCameraCapture`. The activity carries no data. The app then
///   shows Chat: it closes a cover (a thread page, the Inbox) as a tap on a Chat notification does. A pairing
///   screen stays as it is. No camera opens, nothing is sent, and no photo is read.
enum CameraControlLaunch {
    /// The activity type that the capture extension sends.
    static let activityType = NSUserActivityTypeLockedCameraCapture

    @MainActor static func opened(ready: Bool, places: PushPlaces) {
        guard ready else { return }
        places.present(.chat)
    }

    /// More than one server (multi-server): Chat of the server on screen. It never switches the server. The add
    /// screen, the pairing screen and the "is not paired" state of a server stay as they are.
    @MainActor static func opened(shelf: ServerShelf) {
        guard shelf.adding == nil else { return }
        opened(ready: shelf.active.phase == .ready, places: shelf.active)
    }
}
