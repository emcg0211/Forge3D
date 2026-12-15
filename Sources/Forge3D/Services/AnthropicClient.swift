import Foundation

/// Minimal Messages API client over HTTPS (there is no official Swift SDK).
/// Requests stream (server-sent events) so long, high-effort replies don't time out.
struct AnthropicClient {
    let apiKey: String
    let model: String

    static let defaultModel = "claude-opus-5-5"
    private static let endpoint = URL(string: "https://api.anthropic.com/v1/messages")!
    private static let apiVersion = "2026-10-21"
    private static let fallbackBeta = "server-side-fallback-2026-07-01"

    struct Reply {
        var text: String
        var model: String
        var stopReason: String?
    }

    /// Models that accept the server-side refusal fallback (`fallbacks: "default"`).
    private var supportsFallbacks: Bool {
        ["claude-opus-5", "claude-fable-5", "claude-sonnet-5-5", "claude-mythos-5"].contains { model.hasPrefix($0) }
    }

    private func baseRequest(url: URL, method: String) -> URLRequest {
        var r = URLRequest(url: url)
        r.httpMethod = method
        r.setValue(apiKey, forHTTPHeaderField: "x-api-key")
        r.setValue(Self.apiVersion, forHTTPHeaderField: "anthropic-version")
        r.setValue("application/json", forHTTPHeaderField: "content-type")
        return r
    }

    /// Sends one request and returns the concatenated text of the reply.
    /// `schema` (JSON Schema) turns on structured output, so the text is JSON.
    func send(system: String,
              messages: [[String: Any]],
              schema: [String: Any]? = nil,
              effort: String = "high",
              maxTokens: Int = 64000,
              onProgress: (@Sendable (String) -> Void)? = nil) async throws -> Reply {
        var body: [String: Any] = [
            "model": model,
            "max_tokens": maxTokens,
            "stream": true,
            "system": system,
            "messages": messages,
            "thinking": ["type": "adaptive"],
        ]
        var outputConfig: [String: Any] = ["effort": effort]
        if let schema { outputConfig["format"] = ["type": "json_schema", "schema": schema] }
        body["output_config"] = outputConfig

        var req = baseRequest(url: Self.endpoint, method: "POST")
        if supportsFallbacks {
            // On a policy decline, the API re-runs the request on Anthropic's recommended fallback model.
            body["fallbacks"] = "default"
            req.setValue(Self.fallbackBeta, forHTTPHeaderField: "anthropic-beta")
        }
        req.setValue("text/event-stream", forHTTPHeaderField: "accept")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        req.timeoutInterval = 300  // idle timeout between streamed chunks

        let (bytes, response) = try await URLSession.shared.bytes(for: req)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            var data = Data()
            for try await b in bytes { data.append(b) }
            throw Self.mapError(status: http.statusCode, data: data)
        }

        var textByIndex: [Int: String] = [:]
        var textAfterFallback = ""
        var sawFallback = false
        var servedModel = model
        var stopReason: String?
        var refusalExplanation = ""
        var announcedText = false

        for try await line in bytes.lines {
            guard line.hasPrefix("data:") else { continue }
            let payload = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
            guard let data = payload.data(using: .utf8),
                  let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let type = event["type"] as? String else { continue }
            switch type {
            case "message_start":
                if let m = (event["message"] as? [String: Any])?["model"] as? String { servedModel = m }
                onProgress?("Claude is thinking…")
            case "content_block_start":
                let block = event["content_block"] as? [String: Any]
                if block?["type"] as? String == "fallback" {
                    sawFallback = true
                    textAfterFallback = ""
                    if let to = (block?["to"] as? [String: Any])?["model"] as? String { servedModel = to }
                }
            case "content_block_delta":
                guard let index = event["index"] as? Int,
                      let delta = event["delta"] as? [String: Any],
                      delta["type"] as? String == "text_delta",
                      let t = delta["text"] as? String else { continue }
                textByIndex[index, default: ""] += t
                if sawFallback { textAfterFallback += t }
                if !announcedText { announcedText = true; onProgress?("Claude is writing…") }
            case "message_delta":
                if let d = event["delta"] as? [String: Any] {
                    if let r = d["stop_reason"] as? String { stopReason = r }
                    if let details = d["stop_details"] as? [String: Any],
                       let e = details["explanation"] as? String { refusalExplanation = e }
                }
            case "error":
                let err = event["error"] as? [String: Any]
                let etype = err?["type"] as? String ?? ""
                let msg = err?["message"] as? String ?? "stream error"
                if etype == "overloaded_error" { throw AppError.overloaded(.anthropic) }
                if etype == "rate_limit_error" { throw AppError.rateLimited(.anthropic) }
                throw AppError.api(.anthropic, 0, msg)
            default:
                break
            }
        }

        if stopReason == "refusal" { throw AppError.claudeRefused(refusalExplanation) }
        if stopReason == "max_tokens" {
            throw AppError.claudeBadReply("the reply hit the output limit before finishing. Try a simpler request.")
        }
        let full = textByIndex.keys.sorted().map { textByIndex[$0]! }.joined()
        let text = (sawFallback && Self.isJSONObject(textAfterFallback)) ? textAfterFallback : full
        return Reply(text: text, model: servedModel, stopReason: stopReason)
    }

    /// Lists one model: free, and fails clearly on a bad key or locked billing.
    func testKey() async throws -> String {
        var comps = URLComponents(string: "https://api.anthropic.com/v1/models")!
        comps.queryItems = [URLQueryItem(name: "limit", value: "1")]
        var req = baseRequest(url: comps.url!, method: "GET")
        req.timeoutInterval = 30
        let (data, response) = try await URLSession.shared.data(for: req)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else { throw Self.mapError(status: code, data: data) }
        return "Anthropic accepted the key."
    }

    // MARK: - Helpers

    static func isJSONObject(_ s: String) -> Bool {
        guard let d = s.data(using: .utf8) else { return false }
        return (try? JSONSerialization.jsonObject(with: d)) is [String: Any]
    }

    /// Parses a structured-output reply, tolerating stray text around the JSON.
    static func parseJSONObject(_ text: String) -> [String: Any]? {
        if let d = text.data(using: .utf8), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { return o }
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}") else { return nil }
        let slice = String(text[start...end])
        guard let d = slice.data(using: .utf8) else { return nil }
        return try? JSONSerialization.jsonObject(with: d) as? [String: Any]
    }

    static func mapError(status: Int, data: Data) -> AppError {
        let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        let err = json?["error"] as? [String: Any]
        let type = err?["type"] as? String ?? ""
        let message = err?["message"] as? String ?? String(decoding: data.prefix(300), as: UTF8.self)
        let lower = message.lowercased()
        switch status {
        case 401: return .badKey(.anthropic)
        case 402: return .outOfCredits(.anthropic, message)
        case 403:
            if lower.contains("credit") || lower.contains("billing") { return .outOfCredits(.anthropic, message) }
            return .api(.anthropic, status, message)
        case 400 where lower.contains("credit balance") || lower.contains("billing"):
            return .outOfCredits(.anthropic, "")
        case 404 where type == "not_found_error":
            return .api(.anthropic, status, "\(message) — check the model name in Settings.")
        case 429: return .rateLimited(.anthropic)
        case 529: return .overloaded(.anthropic)
        default:
            if type == "overloaded_error" { return .overloaded(.anthropic) }
            return .api(.anthropic, status, message)
        }
    }
}
