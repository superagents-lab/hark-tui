// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "hark-capture",
    platforms: [.macOS("26.0")],
    targets: [
        .executableTarget(
            name: "hark-capture",
            path: "Sources/hark-capture",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
