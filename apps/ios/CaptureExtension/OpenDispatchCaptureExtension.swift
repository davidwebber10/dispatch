import ExtensionKit
import Foundation
import LockedCameraCapture
import SwiftUI

/// The capture extension of Dispatch (extension point `com.apple.securecapture`). The system starts it when the
/// Camera Control (or the "Open Dispatch" control) runs `OpenDispatchIntent` while the iPhone is locked.
///
/// It does one thing: it asks the system to open Dispatch. The system asks for Face ID (or the passcode) first.
/// It takes no photo, shows nothing of the Mac, makes no network request and reads no credential. (On the Lock
/// Screen an extension cannot reach the network or the App Group's container; this one does not try.)
@main
struct OpenDispatchCaptureExtension: LockedCameraCaptureExtension {
    var body: some LockedCameraCaptureExtensionScene {
        LockedCameraCaptureUIScene { session in
            OpenDispatchScreen(session: session)
        }
    }
}

/// One calm screen in the app's look: the night background, the name, one line, and a button. On appear it asks
/// one time to open the app. If that fails (Face ID cancelled or failed), the screen stays, says so in one line,
/// and the button tries again.
struct OpenDispatchScreen: View {
    let session: LockedCameraCaptureSession
    @State private var asked = false
    @State private var busy = false
    @State private var failure: String?

    // The colours of the app's Theme (App/Theme/Theme.swift). The extension does not compile the app's code.
    private static let bg = Color(red: 0x09 / 255, green: 0x09 / 255, blue: 0x0B / 255)
    private static let text = Color(red: 0xEF / 255, green: 0xEF / 255, blue: 0xF2 / 255)
    private static let sec = Color(red: 0x8E / 255, green: 0x8E / 255, blue: 0x96 / 255)
    private static let accent = Color(red: 0x6F / 255, green: 0xB4 / 255, blue: 0xC0 / 255)
    private static let accentInk = Color(red: 0x06 / 255, green: 0x26 / 255, blue: 0x2B / 255)
    private static let red = Color(red: 0xF0 / 255, green: 0x61 / 255, blue: 0x6D / 255)

    var body: some View {
        ZStack {
            Self.bg.ignoresSafeArea()
            VStack(spacing: 14) {
                Spacer()
                Text("Dispatch")
                    .font(.system(size: 28, weight: .semibold))
                    .foregroundStyle(Self.text)
                Text("Unlock to open Dispatch")
                    .font(.system(size: 16))
                    .foregroundStyle(Self.sec)
                if let failure {
                    Text(failure)
                        .font(.system(size: 14))
                        .foregroundStyle(Self.red)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 32)
                }
                Spacer()
                Button {
                    open()
                } label: {
                    Text("Open Dispatch")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(Self.accentInk)
                        .frame(maxWidth: .infinity, minHeight: 50)
                        .background(Self.accent, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .disabled(busy)
                .padding(.horizontal, 24)
                .padding(.bottom, 24)
            }
        }
        .preferredColorScheme(.dark)
        .onAppear {
            guard !asked else { return }
            asked = true
            open()
        }
    }

    private func open() {
        guard !busy else { return }
        busy = true
        failure = nil
        let session = session
        Task { @MainActor in
            do {
                // The activity type tells the app that the capture extension opened it. It carries no data.
                try await session.openApplication(for: NSUserActivity(activityType: NSUserActivityTypeLockedCameraCapture))
            } catch {
                failure = Self.message(for: error)
            }
            busy = false
        }
    }

    private static func message(for error: Error) -> String {
        switch error as? LockedCameraCaptureSession.ApplicationLaunchError {
        case .authenticationFailed?: "The iPhone is still locked. Tap Open Dispatch to try again."
        case .applicationNotFound?: "Dispatch is not installed on this iPhone."
        default: "Dispatch did not open. Tap Open Dispatch to try again."
        }
    }
}
