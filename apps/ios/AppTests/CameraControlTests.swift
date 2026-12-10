import XCTest
import AppIntents
import LockedCameraCapture
@testable import DispatchApp

/// The Camera Control (docs/ios-app.md, "Open Dispatch with the Camera Control").
@MainActor
final class CameraControlTests: XCTestCase {
    func testTheIntentIsACameraCaptureIntentNamedOpenDispatch() {
        let intent: any CameraCaptureIntent = OpenDispatchIntent()
        XCTAssertTrue(type(of: intent) == OpenDispatchIntent.self)
        XCTAssertEqual(String(localized: OpenDispatchIntent.title), "Open Dispatch")
    }

    func testThePerformInTheAppDoesNothingMore() async throws {
        // It returns at once: no camera, no send, no navigation of its own.
        _ = try await OpenDispatchIntent().perform()
    }

    func testTheAppDeclaresTheActivityTypeOfTheCaptureExtension() {
        let types = Bundle.main.object(forInfoDictionaryKey: "NSUserActivityTypes") as? [String]
        XCTAssertEqual(types, [NSUserActivityTypeLockedCameraCapture])
        XCTAssertEqual(CameraControlLaunch.activityType, NSUserActivityTypeLockedCameraCapture)
    }

    func testAReadyAppShowsChatAndDoesNothingElse() {
        let places = FakePlaces()
        CameraControlLaunch.opened(ready: true, places: places)
        XCTAssertEqual(places.presented, [.chat])
        XCTAssertEqual(places.chatAt, [])                      // no scroll, no load
    }

    func testThePairingScreenStaysAsItIs() {
        let places = FakePlaces()
        CameraControlLaunch.opened(ready: false, places: places)
        XCTAssertEqual(places.presented, [])
    }

    func testBothExtensionsAreEmbedded() throws {
        let app = Bundle.main.bundleURL
        let capture = app.appendingPathComponent("Extensions/CaptureExtension.appex")
        let controls = app.appendingPathComponent("PlugIns/ControlsExtension.appex")
        let c = try XCTUnwrap(Bundle(url: capture))
        let w = try XCTUnwrap(Bundle(url: controls))
        let id = try XCTUnwrap(Bundle.main.bundleIdentifier)
        XCTAssertEqual(c.bundleIdentifier, id + ".capture")
        XCTAssertEqual(w.bundleIdentifier, id + ".controls")
        let ex = c.object(forInfoDictionaryKey: "EXAppExtensionAttributes") as? [String: Any]
        XCTAssertEqual(ex?["EXExtensionPointIdentifier"] as? String, "com.apple.securecapture")
        let ns = w.object(forInfoDictionaryKey: "NSExtension") as? [String: Any]
        XCTAssertEqual(ns?["NSExtensionPointIdentifier"] as? String, "com.apple.widgetkit-extension")
    }
}
