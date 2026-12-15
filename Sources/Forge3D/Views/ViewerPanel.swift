import ModelIO
import SceneKit
import SceneKit.ModelIO
import SwiftUI

struct ViewerPanel: View {
    @Bindable var session: ProjectSession
    @State private var wireframe = false

    var body: some View {
        ZStack {
            if let v = session.currentVersion {
                ModelViewer(objURL: session.previewURL(v), token: session.previewToken,
                            textured: v.stats?.textured ?? false, wireframe: wireframe)
                    .overlay(alignment: .topLeading) { infoCard(v) }
                    .overlay(alignment: .topTrailing) {
                        Toggle(isOn: $wireframe) { Label("Wireframe", systemImage: "squareshape.split.3x3") }
                            .toggleStyle(.button)
                            .padding(10)
                    }
                    .overlay(alignment: .bottom) {
                        Text("Drag to orbit · scroll or pinch to zoom · ⌥-drag to pan")
                            .font(.caption2).foregroundStyle(.secondary)
                            .padding(6)
                    }
            } else {
                ContentUnavailableView {
                    Label("No model yet", systemImage: "cube.transparent")
                } description: {
                    Text("Add a front reference image and click Generate.")
                }
            }
        }
        .background(Color(nsColor: .underPageBackgroundColor))
    }

    private func infoCard(_ v: MeshVersion) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("v\(v.id) · \(v.label)").font(.caption.weight(.semibold)).lineLimit(1)
            if let s = v.stats {
                Text(s.dimensionText).font(.system(.title3, design: .rounded).weight(.semibold))
                Text("W × H × D").font(.caption2).foregroundStyle(.secondary)
                HStack(spacing: 10) {
                    Text("\(s.triangles.formatted()) triangles")
                    if s.watertight {
                        Label("Watertight", systemImage: "checkmark.seal.fill").foregroundStyle(.green)
                    } else {
                        Label("Not watertight", systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    }
                }
                .font(.caption)
                if let vol = s.volumeMM3 {
                    Text(String(format: "Volume %.1f cm³", vol / 1000)).font(.caption).foregroundStyle(.secondary)
                }
            }
        }
        .padding(10)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8))
        .padding(10)
        .frame(maxWidth: 320, alignment: .leading)
    }
}

/// SceneKit view of a version's preview.obj with orbit/zoom and a print-bed floor.
struct ModelViewer: NSViewRepresentable {
    let objURL: URL
    let token: UUID
    let textured: Bool
    let wireframe: Bool

    final class Coordinator { var loaded: (URL, UUID)? }
    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> SCNView {
        let view = SCNView()
        view.allowsCameraControl = true
        view.antialiasingMode = .multisampling4X
        view.backgroundColor = .clear
        view.defaultCameraController.interactionMode = .orbitTurntable
        view.defaultCameraController.inertiaEnabled = true
        return view
    }

    func updateNSView(_ view: SCNView, context: Context) {
        view.debugOptions = wireframe ? [.renderAsWireframe] : []
        if let loaded = context.coordinator.loaded, loaded.0 == objURL, loaded.1 == token { return }
        let coordinator = context.coordinator
        coordinator.loaded = (objURL, token)
        let url = objURL, token = token, textured = textured
        DispatchQueue.global(qos: .userInitiated).async {
            let scene = Self.buildScene(url: url, textured: textured)
            Task { @MainActor in
                guard let loaded = coordinator.loaded, loaded.0 == url, loaded.1 == token else { return }
                view.scene = scene.scene
                view.pointOfView = scene.camera
                view.defaultCameraController.target = scene.target
            }
        }
    }

    private static func buildScene(url: URL, textured: Bool) -> (scene: SCNScene, camera: SCNNode, target: SCNVector3) {
        let scene: SCNScene
        if FileManager.default.fileExists(atPath: url.path) {
            let asset = MDLAsset(url: url)
            asset.loadTextures()
            scene = SCNScene(mdlAsset: asset)
        } else {
            scene = SCNScene()
        }

        // Untextured meshes get a neutral printable-plastic look.
        scene.rootNode.enumerateHierarchy { node, _ in
            guard let geo = node.geometry else { return }
            for m in geo.materials {
                if !textured { m.diffuse.contents = NSColor(calibratedWhite: 0.78, alpha: 1) }
                m.isDoubleSided = true
            }
        }

        let (minB, maxB) = scene.rootNode.boundingBox
        let center = SCNVector3((minB.x + maxB.x) / 2, (minB.y + maxB.y) / 2, (minB.z + maxB.z) / 2)
        let size = max(maxB.x - minB.x, maxB.y - minB.y, maxB.z - minB.z, 1)

        // Print bed: a matte floor at y = 0.
        let floor = SCNFloor()
        floor.reflectivity = 0
        floor.firstMaterial?.diffuse.contents = NSColor(calibratedWhite: 0.5, alpha: 0.15)
        let floorNode = SCNNode(geometry: floor)
        floorNode.position = SCNVector3(0, min(minB.y, 0) - 0.01, 0)
        scene.rootNode.addChildNode(floorNode)

        let camera = SCNCamera()
        camera.zNear = Double(size) * 0.01
        camera.zFar = Double(size) * 50
        camera.fieldOfView = 35
        let cameraNode = SCNNode()
        cameraNode.camera = camera
        cameraNode.position = SCNVector3(center.x + size * 0.9, center.y + size * 0.6, center.z + size * 1.9)
        cameraNode.look(at: center)
        scene.rootNode.addChildNode(cameraNode)

        // Adding any light switches off SCNView's default lighting, so add our own:
        // a headlight that moves with the camera, a fill from above, and soft ambient.
        let head = SCNLight()
        head.type = .directional
        head.intensity = 800
        let headNode = SCNNode()
        headNode.light = head
        cameraNode.addChildNode(headNode)  // directional lights shine along -Z of their node: the view direction

        let top = SCNLight()
        top.type = .directional
        top.intensity = 350
        let topNode = SCNNode()
        topNode.light = top
        topNode.eulerAngles = SCNVector3(-CGFloat.pi / 2.5, CGFloat.pi / 6, 0)
        scene.rootNode.addChildNode(topNode)

        let ambient = SCNLight()
        ambient.type = .ambient
        ambient.intensity = 300
        let ambientNode = SCNNode()
        ambientNode.light = ambient
        scene.rootNode.addChildNode(ambientNode)

        return (scene, cameraNode, center)
    }
}
