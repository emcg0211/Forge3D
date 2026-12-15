import Foundation

/// Reference image slots. Front is required.
enum RefSlot: String, Codable, CaseIterable, Identifiable {
    case front, back, left, right
    var id: String { rawValue }
    var title: String { rawValue.capitalized }
}

/// Mesh facts computed by postprocess.py. Units: millimetres, Y up.
struct MeshStats: Codable, Equatable {
    var vertices: Int
    var triangles: Int
    var boundsMin: [Double]
    var boundsMax: [Double]
    var extents: [Double]
    var watertight: Bool
    var windingConsistent: Bool
    var bodies: Int?
    var brokenFaces: Int?
    var volumeMM3: Double?
    var textured: Bool

    enum CodingKeys: String, CodingKey {
        case vertices, triangles, extents, watertight, bodies, textured
        case boundsMin = "bounds_min", boundsMax = "bounds_max"
        case windingConsistent = "winding_consistent"
        case brokenFaces = "broken_faces"
        case volumeMM3 = "volume_mm3"
    }

    /// Width (X) × height (Y) × depth (Z).
    var dimensionText: String {
        guard extents.count == 3 else { return "–" }
        return String(format: "%.1f × %.1f × %.1f mm", extents[0], extents[1], extents[2])
    }

    /// The summary Claude receives with every request.
    var promptSummary: String {
        func v(_ a: [Double]) -> String { "[" + a.map { String(format: "%.2f", $0) }.joined(separator: ", ") + "]" }
        var lines = [
            "Bounding box min (mm): \(v(boundsMin))",
            "Bounding box max (mm): \(v(boundsMax))",
            String(format: "Size: width X %.2f mm, height Y %.2f mm, depth Z %.2f mm", extents[safe: 0] ?? 0, extents[safe: 1] ?? 0, extents[safe: 2] ?? 0),
            "Triangles: \(triangles), vertices: \(vertices)",
            "Watertight: \(watertight ? "yes" : "no"); winding consistent: \(windingConsistent ? "yes" : "no")",
        ]
        if let bodies { lines.append("Separate bodies: \(bodies)") }
        if let brokenFaces { lines.append("Faces on open/non-manifold edges: \(brokenFaces)") }
        if let volumeMM3 { lines.append(String(format: "Volume: %.0f mm³", volumeMM3)) }
        lines.append("Has texture: \(textured ? "yes" : "no")")
        return lines.joined(separator: "\n")
    }
}

extension Array {
    subscript(safe i: Int) -> Element? { indices.contains(i) ? self[i] : nil }
}

struct MeshVersion: Codable, Identifiable, Equatable {
    enum Source: Codable, Equatable {
        case generated(backend: GenerationBackend)
        case refined(prompt: String)
        case imported
    }

    var id: Int  // 1, 2, 3… → folder versions/v001
    var createdAt: Date
    var source: Source
    var parent: Int?
    var stats: MeshStats?

    var folderName: String { String(format: "v%03d", id) }

    var label: String {
        switch source {
        case .generated(let b): return "Generated (\(b.displayName))"
        case .refined(let p): return p
        case .imported: return "Imported"
        }
    }
}

struct ChatMessage: Codable, Identifiable, Equatable {
    enum Role: String, Codable { case user, assistant, note }

    enum Status: Codable, Equatable {
        case none
        case awaitingApproval
        case running
        case applied(version: Int)
        case failed(String)
        case noChange
    }

    var id = UUID()
    var role: Role
    var text: String
    var script: String?
    var scriptOutput: String?
    var status: Status = .none
    /// 0 for Claude's first script, 1 for the automatic retry.
    var attempt: Int = 0
    /// The user request this reply answers (for retries).
    var requestID: UUID?
    var model: String?
    var createdAt = Date()
}

/// project.json
struct ProjectData: Codable {
    var name: String
    var createdAt = Date()
    var backend: GenerationBackend = .hunyuan3D
    var targetHeightMM: Double = 80
    var currentVersion: Int?
    var versions: [MeshVersion] = []
}

/// Folder layout:
///   <Name>/project.json, chat.json
///   <Name>/references/front.jpg …
///   <Name>/versions/v001/model.glb, stats.json, preview/preview.obj, script.py, raw.glb
enum ProjectStore {
    static var root: URL {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let url = docs.appendingPathComponent("Forge3D Projects", isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.prettyPrinted, .sortedKeys]
        e.dateEncodingStrategy = .iso8601
        return e
    }()
    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }()

    static func listProjects() -> [URL] {
        let fm = FileManager.default
        let items = (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey],
                                                  options: [.skipsHiddenFiles])) ?? []
        return items
            .filter { fm.fileExists(atPath: $0.appendingPathComponent("project.json").path) }
            .sorted {
                let a = (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                let b = (try? $1.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                return a > b
            }
    }

    static func createProject(named rawName: String) throws -> URL {
        let fm = FileManager.default
        var name = rawName.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { name = "Untitled" }
        var url = root.appendingPathComponent(name, isDirectory: true)
        var n = 2
        while fm.fileExists(atPath: url.path) {
            url = root.appendingPathComponent("\(name) \(n)", isDirectory: true); n += 1
        }
        try fm.createDirectory(at: url.appendingPathComponent("references"), withIntermediateDirectories: true)
        try fm.createDirectory(at: url.appendingPathComponent("versions"), withIntermediateDirectories: true)
        try save(ProjectData(name: url.lastPathComponent), to: url)
        try saveChat([], to: url)
        return url
    }

    static func load(_ url: URL) throws -> (ProjectData, [ChatMessage]) {
        let data = try decoder.decode(ProjectData.self, from: Data(contentsOf: url.appendingPathComponent("project.json")))
        let chatURL = url.appendingPathComponent("chat.json")
        let chat = (try? decoder.decode([ChatMessage].self, from: Data(contentsOf: chatURL))) ?? []
        return (data, chat)
    }

    static func save(_ data: ProjectData, to url: URL) throws {
        try encoder.encode(data).write(to: url.appendingPathComponent("project.json"), options: .atomic)
    }

    static func saveChat(_ chat: [ChatMessage], to url: URL) throws {
        try encoder.encode(chat).write(to: url.appendingPathComponent("chat.json"), options: .atomic)
    }
}
