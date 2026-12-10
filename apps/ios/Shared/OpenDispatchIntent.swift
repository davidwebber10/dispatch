import AppIntents

/// The intent of the Camera Control (and of the "Open Dispatch" control in Control Center, on the Lock Screen and
/// on the Action button). It is a `CameraCaptureIntent`, because the system lists an app under
/// Settings › Camera › Camera Control only when its control runs a camera capture intent and the app has a capture
/// extension (LockedCameraCapture).
///
/// Three targets compile this file (Apple: "Include the CameraCaptureIntent in your app target, control widget
/// extension target, and camera capture extension target"): the app, ControlsExtension and CaptureExtension.
///
/// - The iPhone is unlocked: the system brings the app to the front and runs `perform()` there. It does nothing more:
///   the app opens on Chat as at a normal launch. No camera opens, and nothing is sent.
/// - The iPhone is locked: the system starts the capture extension (CaptureExtension), which asks the system to open
///   the app after Face ID.
///
/// No `AppContext` (it stays `Never`): the intent carries no data between the app and the extension.
struct OpenDispatchIntent: CameraCaptureIntent {
    static let title: LocalizedStringResource = "Open Dispatch"
    static let description = IntentDescription("Open Dispatch on Chat.")

    @MainActor
    func perform() async throws -> some IntentResult {
        .result()
    }
}
