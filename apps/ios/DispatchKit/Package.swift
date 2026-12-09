// swift-tools-version: 6.2
// DispatchKit: all of Dispatch for iPhone that has no UI. It imports no UIKit and no SwiftUI,
// so `swift test` runs it on the Mac.
import PackageDescription

let package = Package(
    name: "DispatchKit",
    platforms: [.iOS(.v26), .macOS(.v15)],
    products: [
        .library(name: "DispatchKit", targets: ["DispatchKit"]),
    ],
    targets: [
        .target(
            name: "DispatchKit",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "DispatchKitTests",
            dependencies: ["DispatchKit"],
            resources: [.copy("Fixtures")],
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
    ]
)
