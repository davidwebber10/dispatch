#if canImport(TailscaleKit) && DISPATCH_TAILSCALE
import XCTest
import DispatchKit
@testable import DispatchApp

/// The real node, with no sign-in: it talks to Tailscale's control server, so it runs only when asked
/// (`TEST_RUNNER_DISPATCH_TS_LIVE=1 xcodebuild … test -only-testing:DispatchTests/TailscaleNodeLiveTests`).
final class TailscaleNodeLiveTests: XCTestCase {
    func testALoginURLComesAndStopEndsCleanly() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["DISPATCH_TS_LIVE"] == "1", "set DISPATCH_TS_LIVE=1 to start the real node")
        let home = URL(fileURLWithPath: NSHomeDirectory())
        let folder = TailscaleRoute.defaultStateFolder.deletingLastPathComponent().appendingPathComponent("tailscale-live-test", isDirectory: true)
        try? FileManager.default.removeItem(at: folder)
        // An old Cache.db of an earlier run goes first: a new one would be this run's.
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(Bundle.main.bundleIdentifier ?? "-", isDirectory: true)
        for f in ["Cache.db", "Cache.db-wal", "Cache.db-shm"] { try? FileManager.default.removeItem(at: caches.appendingPathComponent(f)) }
        let before = Self.files(under: home)
        let route = TailscaleRoute(stateFolder: folder)

        let started = ContinuousClock.now
        let events = try await route.start()
        var url: URL?
        let watch = Task { () -> URL? in
            for await e in events { if case .loginURL(let u) = e { return u } }
            return nil
        }
        let timeout = Task { try await Task.sleep(for: .seconds(30)); watch.cancel() }
        url = await watch.value
        timeout.cancel()
        let took = ContinuousClock.now - started
        print("TS-LIVE login URL after \(took) host=\(url?.host() ?? "none")")
        XCTAssertEqual(url?.host(), "login.tailscale.com")
        XCTAssertLessThan(took, .seconds(30))

        let prefs = try await route.prefs()
        print("TS-LIVE prefs ShieldsUp=\(prefs.ShieldsUp) AdvertiseRoutes=\(prefs.AdvertiseRoutes ?? []) ExitNodeID='\(prefs.ExitNodeID)' Hostname=\(prefs.Hostname) WantRunning=\(prefs.WantRunning)")
        XCTAssertTrue(prefs.ShieldsUp)
        XCTAssertTrue((prefs.AdvertiseRoutes ?? []).isEmpty)
        XCTAssertTrue(prefs.ExitNodeID.isEmpty)
        XCTAssertEqual(prefs.Hostname, "dispatch-iphone")
        // No route before the sign-in.
        do { _ = try await route.configuration(); XCTFail("a configuration before the sign-in") } catch {}

        let stopStart = ContinuousClock.now
        await route.stop()
        print("TS-LIVE stop took \(ContinuousClock.now - stopStart)")
        let inFolder = Self.files(under: folder)
        print("TS-LIVE state folder: \(inFolder.map { $0.replacingOccurrences(of: folder.path, with: "") }.sorted())")
        let protection = try FileManager.default.attributesOfItem(atPath: folder.path)[.protectionKey] as? FileProtectionType
        print("TS-LIVE folder protection \(String(describing: protection))")
        XCTAssertEqual(try folder.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup, true)

        let outside = Self.files(under: home).subtracting(before).filter { !$0.hasPrefix(folder.resolvingSymlinksInPath().path) }
        print("TS-LIVE new files outside the folder: \(outside.sorted())")
        XCTAssertTrue(outside.filter { $0.localizedCaseInsensitiveContains("tailscale") || $0.contains("tailscaled") || $0.hasSuffix("Cache.db") }.isEmpty)

        await route.signOut()
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
    }

    private static func files(under url: URL) -> Set<String> {
        var out = Set<String>()
        guard let e = FileManager.default.enumerator(at: url, includingPropertiesForKeys: nil) else { return out }
        for case let f as URL in e { out.insert(f.resolvingSymlinksInPath().path) }
        return out
    }
}
#endif
