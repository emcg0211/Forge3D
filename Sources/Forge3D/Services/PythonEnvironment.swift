import Foundation
import Observation

/// Owns the private venv in ~/Library/Application Support/Forge3D/venv and
/// runs every mesh script (ours and Claude's) in a locked-down subprocess.
@MainActor
@Observable
final class PythonEnvironment {
    enum State: Equatable {
        case unknown
        case missing
        case installing
        case ready
        case failed(String)
    }

    nonisolated static let packages = ["trimesh", "numpy", "scipy", "networkx", "shapely", "pymeshlab", "manifold3d"]
    nonisolated static let scriptTimeout: TimeInterval = 60

    var state: State = .unknown
    var installLog: String = ""
    /// Library versions, passed to Claude so its scripts match the installed APIs.
    var versionsJSON: String = ""

    let supportDir: URL
    var venvDir: URL { supportDir.appendingPathComponent("venv", isDirectory: true) }
    var venvPython: URL { venvDir.appendingPathComponent("bin/python3") }
    private var markerFile: URL { venvDir.appendingPathComponent(".forge3d-ready") }

    init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        supportDir = base.appendingPathComponent("Forge3D", isDirectory: true)
        try? FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true)
    }

    func refresh() async {
        let fm = FileManager.default
        if fm.fileExists(atPath: markerFile.path), fm.isExecutableFile(atPath: venvPython.path) {
            state = .ready
            if versionsJSON.isEmpty {
                versionsJSON = (try? String(contentsOf: markerFile, encoding: .utf8)) ?? ""
            }
        } else if state != .installing {
            state = .missing
        }
    }

    // MARK: - Setup

    /// Candidate base interpreters, best first. Homebrew/python.org builds come
    /// before Apple's /usr/bin/python3 (which may prompt to install the CLT).
    private static let candidatePythons = [
        "/opt/homebrew/bin/python3.12", "/opt/homebrew/bin/python3.11", "/opt/homebrew/bin/python3.13",
        "/opt/homebrew/bin/python3",
        "/usr/local/bin/python3.12", "/usr/local/bin/python3.11", "/usr/local/bin/python3.13",
        "/usr/local/bin/python3",
        "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3",
        "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3",
        "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3",
        "/usr/bin/python3",
    ]

    private func findBasePython() async -> (URL, String)? {
        for path in Self.candidatePythons where FileManager.default.isExecutableFile(atPath: path) {
            let url = URL(fileURLWithPath: path)
            guard let r = try? await ProcessRunner.run(
                executable: url,
                arguments: ["-c", "import sys; print('%d.%d' % sys.version_info[:2])"],
                environment: ["PATH": "/usr/bin:/bin"], timeout: 20),
                  r.succeeded else { continue }
            let version = r.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            let parts = version.split(separator: ".").compactMap { Int($0) }
            if parts.count == 2, parts[0] == 3, (9...13).contains(parts[1]) {
                return (url, version)
            }
        }
        return nil
    }

    func install() async {
        guard state != .installing else { return }
        state = .installing
        installLog = ""
        func log(_ s: String) { installLog += s }

        guard let found = await findBasePython() else {
            state = .failed("No suitable Python 3.9–3.13 found. Install one with Homebrew (`brew install python@3.12`) or from python.org, then try again.")
            return
        }
        let (base, version) = found
        log("Using Python \(version) at \(base.path)\n")

        try? FileManager.default.removeItem(at: venvDir)
        let env = ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": NSHomeDirectory(), "PIP_DISABLE_PIP_VERSION_CHECK": "1"]
        let append: @Sendable (String) -> Void = { text in
            Task { @MainActor [weak self] in self?.installLog += text }
        }

        do {
            log("Creating virtual environment…\n")
            var r = try await ProcessRunner.run(executable: base, arguments: ["-m", "venv", venvDir.path],
                                                environment: env, timeout: 120, onOutput: append)
            guard r.succeeded else { throw AppError.python("Creating the venv failed:\n\(r.stderr)") }

            log("Upgrading pip…\n")
            r = try await ProcessRunner.run(executable: venvPython, arguments: ["-m", "pip", "install", "--upgrade", "pip"],
                                            environment: env, timeout: 300, onOutput: append)
            guard r.succeeded else { throw AppError.python("Upgrading pip failed:\n\(r.stderr.suffix(2000))") }

            log("Installing \(Self.packages.joined(separator: ", "))… (a few minutes)\n")
            r = try await ProcessRunner.run(executable: venvPython,
                                            arguments: ["-m", "pip", "install", "--prefer-binary"] + Self.packages,
                                            environment: env, timeout: 1200, onOutput: append)
            guard r.succeeded else { throw AppError.python("Installing packages failed:\n\(r.stderr.suffix(2000))") }

            log("Checking libraries…\n")
            let check = try await runScript(source: PythonScripts.versions, expectedOutput: "-", inputs: [:])
            guard check.succeeded else { throw AppError.python("Libraries installed but failed to import:\n\(check.stderr.suffix(2000))") }
            versionsJSON = check.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            try versionsJSON.write(to: markerFile, atomically: true, encoding: .utf8)
            log("Ready: \(versionsJSON)\n")
            state = .ready
        } catch {
            state = .failed(error.friendlyMessage)
        }
    }

    // MARK: - Running scripts

    struct RunOutput {
        var result: ProcessResult
        /// Temp folder the script ran in; caller copies outputs out, then calls cleanup().
        var workDir: URL
        var succeeded: Bool { result.succeeded }
        var stdout: String { result.stdout }
        var stderr: String { result.stderr }
        func file(_ name: String) -> URL { workDir.appendingPathComponent(name) }
        func cleanup() { try? FileManager.default.removeItem(at: workDir) }

        /// The tail of stderr (or a timeout note) — what Claude and the user see on failure.
        var failureSummary: String {
            if result.timedOut { return "The script was stopped after \(Int(PythonEnvironment.scriptTimeout)) seconds (timeout)." }
            let text = result.stderr.isEmpty ? result.stdout : result.stderr
            return String(text.suffix(3000)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    /// Runs `source` in a fresh temp folder that holds copies of `inputs`
    /// (name → file), with no network, no writes outside that folder, no reads
    /// of the home folder outside the venv, a scrubbed environment and a timeout.
    func runScript(source: String,
                   expectedOutput: String,
                   inputs: [String: URL],
                   arguments: [String] = [],
                   timeout: TimeInterval = PythonEnvironment.scriptTimeout) async throws -> RunOutput {
        let fm = FileManager.default
        let created = fm.temporaryDirectory
            .appendingPathComponent("Forge3D-run-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: created, withIntermediateDirectories: true)
        // The sandbox matches real paths (/private/var/…, not the /var symlink).
        let work = URL(fileURLWithPath: Self.realPath(created.path), isDirectory: true)
        for (name, src) in inputs {
            try fm.copyItem(at: src, to: work.appendingPathComponent(name))
        }
        try source.write(to: work.appendingPathComponent("script.py"), atomically: true, encoding: .utf8)
        try PythonScripts.harness.write(to: work.appendingPathComponent("harness.py"), atomically: true, encoding: .utf8)

        let env: [String: String] = [
            "PATH": "\(venvDir.path)/bin:/usr/bin:/bin",
            "HOME": work.path,
            "TMPDIR": work.path + "/",
            "MPLBACKEND": "Agg",
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONNOUSERSITE": "1",
            "LANG": "en_US.UTF-8",
        ]
        let pyArgs = ["-I", "-B", "harness.py", expectedOutput, "script.py"] + arguments

        let sandboxExec = URL(fileURLWithPath: "/usr/bin/sandbox-exec")
        let result: ProcessResult
        if fm.isExecutableFile(atPath: sandboxExec.path) {
            result = try await ProcessRunner.run(
                executable: sandboxExec,
                arguments: ["-p", sandboxProfile(workDir: work), venvPython.path] + pyArgs,
                environment: env, currentDirectory: work, timeout: timeout)
        } else {
            // Fallback: the harness still blocks sockets in-process.
            result = try await ProcessRunner.run(
                executable: venvPython, arguments: pyArgs,
                environment: env, currentDirectory: work, timeout: timeout)
        }
        return RunOutput(result: result, workDir: work)
    }

    /// The canonical path with every symlink resolved (realpath(3)). Unlike
    /// URL.resolvingSymlinksInPath it keeps the /private prefix the sandbox needs.
    nonisolated static func realPath(_ path: String) -> String {
        guard let resolved = realpath(path, nil) else { return path }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    /// Seatbelt profile. Later rules override earlier ones. File *contents* under
    /// the home folder are unreadable (metadata stays readable so paths resolve).
    private func sandboxProfile(workDir: URL) -> String {
        func q(_ s: String) -> String { "\"" + s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\"" }
        let home = Self.realPath(NSHomeDirectory())
        let venv = Self.realPath(venvDir.path)
        let work = workDir.path
        // The venv's base interpreter (pyvenv.cfg "home"), in case it lives under ~ (pyenv etc).
        var baseHome = ""
        if let cfg = try? String(contentsOf: venvDir.appendingPathComponent("pyvenv.cfg"), encoding: .utf8),
           let line = cfg.split(separator: "\n").first(where: { $0.hasPrefix("home") }),
           let value = line.split(separator: "=", maxSplits: 1).last {
            let bin = Self.realPath(value.trimmingCharacters(in: .whitespaces))
            baseHome = URL(fileURLWithPath: bin).deletingLastPathComponent().path
        }
        var rules = """
        (version 1)
        (allow default)
        (deny network*)
        (deny file-write*)
        (allow file-write* (subpath \(q(work))) (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr"))
        (deny file-read-data (subpath \(q(home))))
        (allow file-read-data (subpath \(q(venv))) (subpath \(q(work))))
        """
        if !baseHome.isEmpty { rules += "\n(allow file-read-data (subpath \(q(baseHome))))" }
        return rules
    }
}
