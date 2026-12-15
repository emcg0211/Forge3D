import Foundation

/// User-facing errors. Messages are written for people, never contain keys,
/// and say what to do next where there is something to do.
enum AppError: LocalizedError {
    case missingKey(APIKeyKind)
    case badKey(APIKeyKind)
    case outOfCredits(APIKeyKind, String)
    case rateLimited(APIKeyKind)
    case overloaded(APIKeyKind)
    case generationFailed(String)
    case generationTimedOut
    case noModelInResult
    case claudeRefused(String)
    case claudeBadReply(String)
    case api(APIKeyKind, Int, String)
    case network(String)
    case python(String)
    case pythonNotReady
    case scriptFailed(String)
    case io(String)

    var errorDescription: String? {
        switch self {
        case .missingKey(let k):
            return "No \(k.displayName) saved. Add it in Settings (⌘,)."
        case .badKey(let k):
            return "The \(k.displayName) was rejected. Check it in Settings (⌘,) and use “Test key”."
        case .outOfCredits(let k, let detail):
            let service = k == .fal ? "fal.ai" : "Anthropic"
            let more = detail.isEmpty ? "" : " (\(detail))"
            return "Your \(service) account is out of credits or billing is locked\(more). Top up, then try again."
        case .rateLimited(let k):
            return "\(k == .fal ? "fal.ai" : "Anthropic") is rate-limiting this key. Wait a minute and try again."
        case .overloaded(let k):
            return "\(k == .fal ? "fal.ai" : "Anthropic") is overloaded right now. Try again shortly."
        case .generationFailed(let detail):
            return "3D generation failed: \(detail)"
        case .generationTimedOut:
            return "3D generation took longer than 15 minutes and was stopped. Try again, or switch backend."
        case .noModelInResult:
            return "Generation finished but the result had no GLB file in it."
        case .claudeRefused(let detail):
            return "Claude declined this request\(detail.isEmpty ? "" : ": \(detail)")."
        case .claudeBadReply(let detail):
            return "Claude's reply couldn't be read: \(detail)"
        case .api(let k, let code, let message):
            return "\(k == .fal ? "fal.ai" : "Anthropic") error \(code): \(message)"
        case .network(let detail):
            return "Network problem: \(detail)"
        case .python(let detail):
            return detail
        case .pythonNotReady:
            return "The Python mesh environment isn't installed yet. Open Settings → Python to set it up."
        case .scriptFailed(let detail):
            return "Mesh script failed: \(detail)"
        case .io(let detail):
            return "File error: \(detail)"
        }
    }
}

extension Error {
    /// True for task cancellation and for URL requests cancelled along with it.
    var isCancellation: Bool {
        if self is CancellationError { return true }
        if let url = self as? URLError, url.code == .cancelled { return true }
        return false
    }

    /// Friendly text for any error, mapping URLSession failures to plain language.
    var friendlyMessage: String {
        if let app = self as? AppError { return app.errorDescription ?? "\(app)" }
        if let url = self as? URLError {
            switch url.code {
            case .notConnectedToInternet: return "You appear to be offline."
            case .timedOut: return "The request timed out."
            case .cannotFindHost, .cannotConnectToHost: return "Couldn't reach the server."
            case .cancelled: return "Cancelled."
            default: return "Network problem: \(url.localizedDescription)"
            }
        }
        if self is CancellationError { return "Cancelled." }
        return localizedDescription
    }
}
