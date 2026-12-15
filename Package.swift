// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "Forge3D",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "Forge3D",
            path: "Sources/Forge3D"
        )
    ]
)
