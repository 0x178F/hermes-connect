// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "HermesWatchCore",
    platforms: [
        .macOS(.v13),
        .watchOS(.v10),
        .iOS(.v16),
    ],
    products: [
        .library(
            name: "HermesWatchCore",
            targets: ["HermesWatchCore"]
        ),
        .executable(
            name: "HermesWatchCoreCheck",
            targets: ["HermesWatchCoreCheck"]
        ),
    ],
    targets: [
        .target(
            name: "HermesWatchCore",
            path: "Sources/HermesWatchCore"
        ),
        .executableTarget(
            name: "HermesWatchCoreCheck",
            dependencies: ["HermesWatchCore"],
            path: "Sources/HermesWatchCoreCheck"
        ),
    ]
)
