// swift-tools-version: 6.0
import PackageDescription

// Shared by the iPhone app now and the Watch app later: protocol models,
// the gateway client, the SSE parser, Keychain storage and certificate pinning.
// No third-party dependencies.
let package = Package(
    name: "CatCafeKit",
    platforms: [.iOS(.v17), .watchOS(.v10), .macOS(.v14)],
    products: [
        .library(name: "CatCafeKit", targets: ["CatCafeKit"]),
    ],
    targets: [
        .target(
            name: "CatCafeKit",
            resources: [.process("Resources")]
        ),
        .testTarget(
            name: "CatCafeKitTests",
            dependencies: ["CatCafeKit"],
            resources: [.copy("Fixtures")]
        ),
    ]
)
