import Foundation

/// The two image-to-3D backends. Endpoint ids and input field names are kept
/// here so they're easy to adjust if fal.ai changes a schema.
enum GenerationBackend: String, Codable, CaseIterable, Identifiable {
    case hunyuan3D = "fal-ai/hunyuan3d-v3/image-to-3d"
    case trellis2 = "fal-ai/trellis-2"

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .hunyuan3D: return "Hunyuan3D v3"
        case .trellis2: return "Trellis 2"
        }
    }

    var usesExtraViews: Bool { self == .hunyuan3D }

    /// Request body. Images are passed as data URIs (fal accepts them for file inputs).
    func payload(front: String, back: String?, left: String?, right: String?) -> [String: Any] {
        switch self {
        case .hunyuan3D:
            var body: [String: Any] = ["input_image_url": front]
            if let back { body["back_image_url"] = back }
            if let left { body["left_image_url"] = left }
            if let right { body["right_image_url"] = right }
            return body
        case .trellis2:
            return ["image_url": front]
        }
    }
}

struct FalQueueHandle {
    var requestID: String
    var statusURL: URL
    var responseURL: URL
    var cancelURL: URL?
}

enum FalStatus {
    case inQueue(position: Int?)
    case inProgress(lastLog: String?)
    case completed
}

struct FalClient {
    let apiKey: String
    private static let queueBase = URL(string: "https://queue.fal.run/")!

    private func request(_ url: URL, method: String = "GET", body: Data? = nil) -> URLRequest {
        var r = URLRequest(url: url)
        r.httpMethod = method
        r.setValue("Key \(apiKey)", forHTTPHeaderField: "Authorization")
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            r.httpBody = body
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        r.timeoutInterval = 120
        return r
    }

    func submit(_ backend: GenerationBackend, payload: [String: Any]) async throws -> FalQueueHandle {
        let url = Self.queueBase.appendingPathComponent(backend.rawValue)
        let body = try JSONSerialization.data(withJSONObject: payload)
        let (data, response) = try await URLSession.shared.data(for: request(url, method: "POST", body: body))
        try check(response, data)
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = json["request_id"] as? String else {
            throw AppError.generationFailed("fal.ai returned an unexpected reply when submitting.")
        }
        // Prefer the URLs fal returns (nested endpoint ids use the app root in these paths).
        let root = Self.queueBase.appendingPathComponent(backend.rawValue)
        let status = (json["status_url"] as? String).flatMap(URL.init(string:))
            ?? root.appendingPathComponent("requests/\(id)/status")
        let resp = (json["response_url"] as? String).flatMap(URL.init(string:))
            ?? root.appendingPathComponent("requests/\(id)")
        let cancel = (json["cancel_url"] as? String).flatMap(URL.init(string:))
        return FalQueueHandle(requestID: id, statusURL: status, responseURL: resp, cancelURL: cancel)
    }

    func status(_ handle: FalQueueHandle) async throws -> FalStatus {
        var comps = URLComponents(url: handle.statusURL, resolvingAgainstBaseURL: false)!
        comps.queryItems = [URLQueryItem(name: "logs", value: "1")]
        let (data, response) = try await URLSession.shared.data(for: request(comps.url!))
        try check(response, data)
        let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        let errorPresent = !(json["error"] == nil || json["error"] is NSNull)
        switch json["status"] as? String {
        case "IN_QUEUE":
            return .inQueue(position: json["queue_position"] as? Int)
        case "COMPLETED", "FAILED", "ERROR":
            return .completed
        case _ where errorPresent:
            return .completed
        default:
            let logs = json["logs"] as? [[String: Any]]
            return .inProgress(lastLog: logs?.last?["message"] as? String)
        }
    }

    func result(_ handle: FalQueueHandle) async throws -> [String: Any] {
        let (data, response) = try await URLSession.shared.data(for: request(handle.responseURL))
        try check(response, data, isResult: true)
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw AppError.generationFailed("fal.ai returned a result that isn't JSON.")
        }
        return json
    }

    func cancel(_ handle: FalQueueHandle) async {
        guard let url = handle.cancelURL else { return }
        _ = try? await URLSession.shared.data(for: request(url, method: "PUT"))
    }

    /// Cheap key check: ask for the status of a request id that can't exist.
    /// A rejected key gives 401/403; an accepted one gives 404 (or similar).
    func testKey() async throws -> String {
        let url = Self.queueBase.appendingPathComponent("fal-ai/trellis-2/requests/00000000-0000-0000-0000-000000000000/status")
        let (data, response) = try await URLSession.shared.data(for: request(url))
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 { throw AppError.badKey(.fal) }
        if code == 403 {
            let detail = Self.detail(from: data)
            if detail.lowercased().contains("balance") || detail.lowercased().contains("locked") {
                throw AppError.outOfCredits(.fal, detail)
            }
            throw AppError.badKey(.fal)
        }
        return "fal.ai accepted the key."
    }

    /// Finds the GLB URL in a result, whichever shape the backend used.
    static func glbURL(in result: [String: Any]) -> URL? {
        let preferredKeys = ["model_glb", "model_mesh", "glb", "mesh", "model"]
        for key in preferredKeys {
            if let obj = result[key] as? [String: Any], let s = obj["url"] as? String, let u = URL(string: s) { return u }
            if let s = result[key] as? String, s.hasPrefix("http"), let u = URL(string: s) { return u }
        }
        if let urls = result["model_urls"] as? [String: Any],
           let glb = urls["glb"] as? [String: Any], let s = glb["url"] as? String { return URL(string: s) }
        // Last resort: any URL anywhere that ends in .glb
        func walk(_ v: Any) -> URL? {
            if let s = v as? String, s.hasPrefix("http"), s.lowercased().contains(".glb") { return URL(string: s) }
            if let d = v as? [String: Any] { for (_, x) in d { if let u = walk(x) { return u } } }
            if let a = v as? [Any] { for x in a { if let u = walk(x) { return u } } }
            return nil
        }
        return walk(result)
    }

    // MARK: - Errors

    static func detail(from data: Data) -> String {
        guard let json = try? JSONSerialization.jsonObject(with: data) else {
            return String(decoding: data.prefix(300), as: UTF8.self)
        }
        if let d = json as? [String: Any] {
            if let s = d["detail"] as? String { return s }
            if let arr = d["detail"] as? [[String: Any]] {
                return arr.compactMap { item -> String? in
                    let loc = (item["loc"] as? [Any])?.map { "\($0)" }.joined(separator: ".") ?? ""
                    let msg = item["msg"] as? String ?? ""
                    return loc.isEmpty ? msg : "\(loc): \(msg)"
                }.joined(separator: "; ")
            }
            if let s = d["error"] as? String { return s }
            if let s = d["message"] as? String { return s }
        }
        return String(decoding: data.prefix(300), as: UTF8.self)
    }

    private func check(_ response: URLResponse, _ data: Data, isResult: Bool = false) throws {
        guard let http = response as? HTTPURLResponse else { return }
        let code = http.statusCode
        guard !(200..<300).contains(code) else { return }
        let detail = Self.detail(from: data)
        let lower = detail.lowercased()
        switch code {
        case 401: throw AppError.badKey(.fal)
        case 402: throw AppError.outOfCredits(.fal, detail)
        case 403:
            if lower.contains("balance") || lower.contains("locked") || lower.contains("credit") || lower.contains("billing") {
                throw AppError.outOfCredits(.fal, detail)
            }
            throw AppError.badKey(.fal)
        case 429: throw AppError.rateLimited(.fal)
        case 422, 400:
            throw AppError.generationFailed(detail.isEmpty ? "fal.ai rejected the input (\(code))." : detail)
        default:
            if isResult { throw AppError.generationFailed(detail.isEmpty ? "server error \(code)" : detail) }
            throw AppError.api(.fal, code, detail)
        }
    }
}
