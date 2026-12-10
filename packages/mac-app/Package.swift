// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "XiaoAgentMac",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "XiaoAgentMac",
            path: "Sources/XiaoAgentMac",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
