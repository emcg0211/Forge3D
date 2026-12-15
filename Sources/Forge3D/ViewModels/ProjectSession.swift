import AppKit
import Foundation
import Observation

enum SettingsKeys {
    static let claudeModel = "claudeModel"
    static let reviewScripts = "reviewScriptsBeforeRunning"
    static let defaultHeight = "defaultTargetHeightMM"
}

/// One open project: its folder, references, mesh versions and chat.
@MainActor
@Observable
final class ProjectSession {
    let url: URL
    let python: PythonEnvironment
    var data: ProjectData
    var chat: [ChatMessage]
    var references: [RefSlot: URL] = [:]
    /// Small decoded thumbnails for the slots (so views don't re-decode JPEGs on every redraw).
    var referenceThumbnails: [RefSlot: NSImage] = [:]

    /// Non-nil while generating/refining/exporting; shown as progress text.
    var busyMessage: String?
    var errorMessage: String?
    /// Changes whenever the displayed mesh changes, so the viewer reloads.
    var previewToken = UUID()

    @ObservationIgnored private var task: Task<Void, Never>?
    private static let pollInterval: UInt64 = 2_000_000_000
    private static let generationTimeout: TimeInterval = 15 * 60

    init(url: URL, python: PythonEnvironment) throws {
        self.url = url
        self.python = python
        let loaded = try ProjectStore.load(url)
        data = loaded.0
        chat = loaded.1
        // Anything left "running" by a crash or quit is no longer running.
        for i in chat.indices where chat[i].status == .running { chat[i].status = .failed("Interrupted") }
        for slot in RefSlot.allCases {
            let f = referenceURL(slot)
            if FileManager.default.fileExists(atPath: f.path) {
                references[slot] = f
                referenceThumbnails[slot] = Self.thumbnail(f)
            }
        }
    }

    var isBusy: Bool { busyMessage != nil }
    var name: String { data.name }

    var currentVersion: MeshVersion? {
        guard let id = data.currentVersion else { return nil }
        return data.versions.first { $0.id == id }
    }

    func versionDir(_ v: MeshVersion) -> URL {
        url.appendingPathComponent("versions", isDirectory: true).appendingPathComponent(v.folderName, isDirectory: true)
    }
    func modelURL(_ v: MeshVersion) -> URL { versionDir(v).appendingPathComponent("model.glb") }
    func previewURL(_ v: MeshVersion) -> URL { versionDir(v).appendingPathComponent("preview/preview.obj") }
    func referenceURL(_ slot: RefSlot) -> URL {
        url.appendingPathComponent("references", isDirectory: true).appendingPathComponent("\(slot.rawValue).jpg")
    }

    private func save() {
        do {
            try ProjectStore.save(data, to: url)
            try ProjectStore.saveChat(chat, to: url)
        } catch {
            errorMessage = "Couldn't save the project: \(error.localizedDescription)"
        }
    }

    // MARK: - References

    func setReference(_ slot: RefSlot, fileURL: URL) {
        guard let jpeg = ImageUtil.jpegData(from: fileURL, maxSide: 2048, quality: 0.92) else {
            errorMessage = "“\(fileURL.lastPathComponent)” isn't an image Forge3D can read."
            return
        }
        storeReference(slot, jpeg: jpeg)
    }

    func setReference(_ slot: RefSlot, image: NSImage) {
        guard let jpeg = ImageUtil.jpegData(from: image, maxSide: 2048, quality: 0.92) else {
            errorMessage = "That image couldn't be read."
            return
        }
        storeReference(slot, jpeg: jpeg)
    }

    private func storeReference(_ slot: RefSlot, jpeg: Data) {
        let dest = referenceURL(slot)
        do {
            try FileManager.default.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            try jpeg.write(to: dest, options: .atomic)
            references[slot] = dest
            referenceThumbnails[slot] = Self.thumbnail(dest)
            errorMessage = nil
        } catch {
            errorMessage = "Couldn't save the reference image: \(error.localizedDescription)"
        }
    }

    func removeReference(_ slot: RefSlot) {
        try? FileManager.default.removeItem(at: referenceURL(slot))
        references[slot] = nil
        referenceThumbnails[slot] = nil
    }

    private static func thumbnail(_ url: URL) -> NSImage? {
        guard let jpeg = ImageUtil.jpegData(from: url, maxSide: 360, quality: 0.85) else { return nil }
        return NSImage(data: jpeg)
    }

    // MARK: - Generate

    func generate() {
        guard !isBusy else { return }
        errorMessage = nil
        guard let front = references[.front] else { errorMessage = "Add a front reference image first."; return }
        guard let key = KeychainStore.read(.fal) else { errorMessage = AppError.missingKey(.fal).friendlyMessage; return }
        guard python.state == .ready else { errorMessage = AppError.pythonNotReady.friendlyMessage; return }
        guard data.targetHeightMM >= 1, data.targetHeightMM <= 2000 else {
            errorMessage = "Set a height between 1 and 2000 mm."
            return
        }
        save()

        busyMessage = "Preparing images…"  // set now, so a second click can't start another run
        let backend = data.backend
        let extra = backend.usesExtraViews ? references : [:]
        task = Task { [weak self] in
            guard let self else { return }
            // The fal job, once submitted, so any cancel or failure path can cancel it remotely.
            var submitted: (client: FalClient, handle: FalQueueHandle)?
            do {
                func uri(_ u: URL?) -> String? {
                    guard let u, let jpeg = ImageUtil.jpegData(from: u, maxSide: 1024) else { return nil }
                    return ImageUtil.dataURI(jpeg: jpeg)
                }
                guard let frontURI = uri(front) else { throw AppError.io("The front image couldn't be read.") }
                let payload = backend.payload(front: frontURI, back: uri(extra[.back]),
                                              left: uri(extra[.left]), right: uri(extra[.right]))

                let fal = FalClient(apiKey: key)
                self.busyMessage = "Submitting to \(backend.displayName)…"
                let handle = try await fal.submit(backend, payload: payload)
                submitted = (fal, handle)
                let started = Date()

                pollLoop: while true {
                    if Task.isCancelled { throw CancellationError() }
                    let elapsed = Int(Date().timeIntervalSince(started))
                    if Double(elapsed) > Self.generationTimeout { throw AppError.generationTimedOut }
                    switch try await fal.status(handle) {
                    case .inQueue(let pos):
                        self.busyMessage = "In queue\(pos.map { " (position \($0))" } ?? "")… \(elapsed)s"
                    case .inProgress(let log):
                        let detail = log.map { " – \($0.prefix(60))" } ?? ""
                        self.busyMessage = "Generating with \(backend.displayName)… \(elapsed)s\(detail)"
                    case .completed:
                        break pollLoop
                    }
                    // Not `try`: a cancel during the wait is picked up by the check at the top.
                    try? await Task.sleep(nanoseconds: Self.pollInterval)
                }

                self.busyMessage = "Downloading model…"
                let result = try await fal.result(handle)
                submitted = nil  // finished on fal's side; nothing left to cancel
                guard let glbURL = FalClient.glbURL(in: result) else { throw AppError.noModelInResult }
                let (tmp, response) = try await URLSession.shared.download(from: glbURL)
                if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                    throw AppError.generationFailed("Downloading the GLB failed (HTTP \(http.statusCode)).")
                }
                let raw = FileManager.default.temporaryDirectory.appendingPathComponent("forge3d-raw-\(UUID().uuidString).glb")
                try FileManager.default.moveItem(at: tmp, to: raw)
                defer { try? FileManager.default.removeItem(at: raw) }

                self.busyMessage = "Scaling to \(Int(self.data.targetHeightMM)) mm and analysing…"
                let norm = try await self.python.runScript(
                    source: PythonScripts.normalize, expectedOutput: "output.glb",
                    inputs: ["input.glb": raw], arguments: [String(self.data.targetHeightMM)], timeout: 180)
                defer { norm.cleanup() }
                guard norm.succeeded else { throw AppError.python("Processing the generated model failed:\n\(norm.failureSummary)") }

                let v = try await self.addVersion(from: norm.file("output.glb"),
                                                  source: .generated(backend: backend),
                                                  parent: nil, extras: ["raw.glb": raw])
                self.chat.append(ChatMessage(role: .note, text: "Generated v\(v.id) with \(backend.displayName): \(v.stats?.dimensionText ?? "")"))
                self.save()
            } catch {
                if let job = submitted, error.isCancellation || error is AppError {
                    // Detached: a request made from this cancelled task would itself be cancelled.
                    Task.detached { await job.client.cancel(job.handle) }
                }
                if !error.isCancellation { self.errorMessage = error.friendlyMessage }
            }
            self.busyMessage = nil
        }
    }

    func cancel() {
        task?.cancel()
    }

    /// Copies a GLB into a new version folder, computes stats + preview, makes it current.
    @discardableResult
    private func addVersion(from glb: URL, source: MeshVersion.Source, parent: Int?,
                            extras: [String: URL] = [:], script: String? = nil) async throws -> MeshVersion {
        let fm = FileManager.default
        var version = MeshVersion(id: (data.versions.map(\.id).max() ?? 0) + 1,
                                  createdAt: Date(), source: source, parent: parent)
        let dir = versionDir(version)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        try fm.copyItem(at: glb, to: modelURL(version))
        for (name, src) in extras { try? fm.copyItem(at: src, to: dir.appendingPathComponent(name)) }
        if let script { try script.write(to: dir.appendingPathComponent("script.py"), atomically: true, encoding: .utf8) }

        let post = try await python.runScript(source: PythonScripts.postprocess, expectedOutput: "-",
                                              inputs: ["input.glb": modelURL(version)], timeout: 180)
        defer { post.cleanup() }
        guard post.succeeded else {
            try? fm.removeItem(at: dir)
            throw AppError.python("Analysing the mesh failed:\n\(post.failureSummary)")
        }
        try? fm.copyItem(at: post.file("stats.json"), to: dir.appendingPathComponent("stats.json"))
        try? fm.copyItem(at: post.file("preview"), to: dir.appendingPathComponent("preview"))
        if let d = try? Data(contentsOf: dir.appendingPathComponent("stats.json")) {
            version.stats = try? JSONDecoder().decode(MeshStats.self, from: d)
        }
        data.versions.append(version)
        data.currentVersion = version.id
        previewToken = UUID()
        save()
        return version
    }

    // MARK: - Refine with Claude

    private var claudeModel: String {
        let m = UserDefaults.standard.string(forKey: SettingsKeys.claudeModel)?.trimmingCharacters(in: .whitespaces) ?? ""
        return m.isEmpty ? AnthropicClient.defaultModel : m
    }
    private var reviewBeforeRunning: Bool { UserDefaults.standard.bool(forKey: SettingsKeys.reviewScripts) }

    func sendRefine(_ text: String) {
        let request = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !request.isEmpty, !isBusy else { return }
        errorMessage = nil
        guard currentVersion != nil else { errorMessage = "Generate a model first."; return }
        guard KeychainStore.hasKey(.anthropic) else { errorMessage = AppError.missingKey(.anthropic).friendlyMessage; return }
        guard python.state == .ready else { errorMessage = AppError.pythonNotReady.friendlyMessage; return }

        let msg = ChatMessage(role: .user, text: request)
        // History is everything before this request.
        let history = chat
        chat.append(msg)
        save()
        busyMessage = "Asking Claude…"
        task = Task { [weak self] in
            await self?.requestScript(requestID: msg.id, request: request, history: history, failed: nil)
            self?.busyMessage = nil
        }
    }

    /// Asks Claude for a script. `failed` is the earlier reply and its error, for the one automatic retry.
    private func requestScript(requestID: UUID, request: String, history: [ChatMessage],
                               failed: (reply: ChatMessage, error: String)?) async {
        guard let key = KeychainStore.read(.anthropic) else {
            errorMessage = AppError.missingKey(.anthropic).friendlyMessage; return
        }
        busyMessage = failed == nil ? "Asking Claude…" : "Script failed – asking Claude to fix it…"
        var messages = Self.historyMessages(history)
        messages.append(["role": "user", "content": RefinePrompt.userTurn(request: request, stats: currentVersion?.stats)])
        if let failed {
            let prior: [String: Any] = ["reply": failed.reply.text, "script": failed.reply.script ?? ""]
            let priorJSON = (try? JSONSerialization.data(withJSONObject: prior)).map { String(decoding: $0, as: UTF8.self) } ?? ""
            messages.append(["role": "assistant", "content": priorJSON])
            messages.append(["role": "user", "content": RefinePrompt.retryTurn(error: failed.error)])
        }

        let client = AnthropicClient(apiKey: key, model: claudeModel)
        do {
            let reply = try await client.send(
                system: RefinePrompt.system(libraryVersions: python.versionsJSON),
                messages: messages, schema: RefinePrompt.schema, effort: "high",
                onProgress: { text in Task { @MainActor [weak self] in
                    if self?.busyMessage != nil { self?.busyMessage = text }
                } })
            guard let obj = AnthropicClient.parseJSONObject(reply.text),
                  let replyText = obj["reply"] as? String else {
                throw AppError.claudeBadReply("expected JSON with “reply” and “script”.")
            }
            let script = (obj["script"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            var answer = ChatMessage(role: .assistant, text: replyText,
                                     script: script.isEmpty ? nil : script,
                                     attempt: failed == nil ? 0 : 1, requestID: requestID, model: reply.model)
            answer.status = script.isEmpty ? .noChange : (reviewBeforeRunning ? .awaitingApproval : .running)
            chat.append(answer)
            save()
            if answer.status == .running {
                await runScript(messageID: answer.id)
            }
        } catch {
            if error.isCancellation {
                chat.append(ChatMessage(role: .note, text: "Cancelled."))
                save()
            } else {
                chat.append(ChatMessage(role: .note, text: error.friendlyMessage))
                errorMessage = error.friendlyMessage
                save()
            }
        }
    }

    /// Runs (or, in review mode, approves and runs) the script attached to a reply.
    func approve(messageID: UUID) {
        guard !isBusy, let i = chat.firstIndex(where: { $0.id == messageID }), chat[i].status == .awaitingApproval else { return }
        chat[i].status = .running
        busyMessage = "Running Claude's script…"
        task = Task { [weak self] in
            await self?.runScript(messageID: messageID)
            self?.busyMessage = nil
        }
    }

    func discard(messageID: UUID) {
        guard let i = chat.firstIndex(where: { $0.id == messageID }) else { return }
        chat[i].status = .failed("Not run")
        save()
    }

    private func runScript(messageID: UUID) async {
        guard let i = chat.firstIndex(where: { $0.id == messageID }),
              let script = chat[i].script,
              let base = currentVersion else { return }
        chat[i].status = .running
        busyMessage = chat[i].attempt == 0 ? "Running Claude's script…" : "Running the fixed script…"

        let request = chat.first { $0.id == chat[i].requestID }?.text ?? "Refinement"
        do {
            let run = try await python.runScript(source: script, expectedOutput: "output.glb",
                                                 inputs: ["input.glb": modelURL(base)])
            defer { run.cleanup() }
            guard let j = chat.firstIndex(where: { $0.id == messageID }) else { return }
            if Task.isCancelled {
                // Stopped by the user: not a script error, so no retry.
                chat[j].status = .failed("Cancelled")
                save()
                return
            }
            if run.succeeded {
                busyMessage = "Analysing the new mesh…"
                let v = try await addVersion(from: run.file("output.glb"), source: .refined(prompt: request),
                                             parent: base.id, script: script)
                chat[j].status = .applied(version: v.id)
                chat[j].scriptOutput = run.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
                save()
                return
            }
            let summary = run.failureSummary
            chat[j].status = .failed(summary)
            chat[j].scriptOutput = summary
            save()

            if chat[j].attempt == 0, let reqID = chat[j].requestID {
                // One automatic retry: send the error back to Claude.
                let failedReply = chat[j]
                let history = Array(chat.prefix { $0.id != reqID })
                await requestScript(requestID: reqID, request: request, history: history,
                                    failed: (failedReply, summary))
            } else {
                chat.append(ChatMessage(role: .note, text: "The script still failed after one automatic retry. Try rephrasing, or ask for a simpler step."))
                save()
            }
        } catch {
            if let j = chat.firstIndex(where: { $0.id == messageID }) {
                chat[j].status = .failed(error.isCancellation ? "Cancelled" : error.friendlyMessage)
            }
            if !error.isCancellation { errorMessage = error.friendlyMessage }
            save()
        }
    }

    /// Earlier conversation as alternating user/assistant text (last ~12 turns, no scripts).
    private static func historyMessages(_ history: [ChatMessage]) -> [[String: Any]] {
        var out: [[String: Any]] = []
        for m in history.suffix(24) {
            let role: String
            var text: String
            switch m.role {
            case .note: continue
            case .user: role = "user"; text = m.text
            case .assistant:
                role = "assistant"; text = m.text
                switch m.status {
                case .applied(let v): text += "\n[My script ran successfully and produced version \(v).]"
                case .failed(let e): text += "\n[My script failed: \(e.prefix(300))]"
                default: break
                }
            }
            if let last = out.last, last["role"] as? String == role {
                out[out.count - 1]["content"] = (last["content"] as? String ?? "") + "\n\n" + text
            } else {
                out.append(["role": role, "content": text])
            }
        }
        while out.first?["role"] as? String == "assistant" { out.removeFirst() }
        // Must end on an assistant turn, since the new user turn follows.
        if out.last?["role"] as? String == "user" { out.removeLast() }
        return out
    }

    // MARK: - Export

    func export(format: String, to destination: URL) {
        guard let v = currentVersion, !isBusy else { return }
        busyMessage = "Exporting \(format.uppercased())…"
        task = Task { [weak self] in
            guard let self else { return }
            do {
                let fm = FileManager.default
                if fm.fileExists(atPath: destination.path) { try fm.removeItem(at: destination) }
                if format == "glb" {
                    try fm.copyItem(at: self.modelURL(v), to: destination)
                } else {
                    let run = try await self.python.runScript(source: PythonScripts.export, expectedOutput: "output.stl",
                                                              inputs: ["input.glb": self.modelURL(v)], arguments: ["stl"], timeout: 120)
                    defer { run.cleanup() }
                    guard run.succeeded else { throw AppError.python("Export failed:\n\(run.failureSummary)") }
                    try fm.copyItem(at: run.file("output.stl"), to: destination)
                }
            } catch {
                self.errorMessage = error.friendlyMessage
            }
            self.busyMessage = nil
        }
    }
}
