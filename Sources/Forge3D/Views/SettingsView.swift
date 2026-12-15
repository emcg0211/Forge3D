import SwiftUI

struct SettingsView: View {
    var body: some View {
        TabView {
            KeysSettings().tabItem { Label("API Keys", systemImage: "key") }
            ClaudeSettings().tabItem { Label("Claude", systemImage: "sparkles") }
            PythonEnvironmentPanel().padding(20).tabItem { Label("Python", systemImage: "terminal") }
        }
        .frame(width: 600, height: 420)
    }
}

struct KeysSettings: View {
    var body: some View {
        Form {
            KeyRow(kind: .anthropic, hint: "sk-ant-…  ·  console.anthropic.com → API Keys")
            KeyRow(kind: .fal, hint: "fal.ai → Dashboard → Keys")
            Text("Keys are stored only in your macOS Keychain. Forge3D never logs them or writes them to disk.")
                .font(.caption).foregroundStyle(.secondary)
        }
        .formStyle(.grouped)
    }
}

struct KeyRow: View {
    let kind: APIKeyKind
    let hint: String
    @State private var entry = ""
    @State private var saved = false
    @State private var testing = false
    @State private var result: (ok: Bool, text: String)?

    var body: some View {
        Section(kind.displayName) {
            HStack {
                SecureField(saved ? "•••••••• (saved)" : "Paste key", text: $entry)
                    .textFieldStyle(.roundedBorder)
                Button("Save") {
                    if KeychainStore.save(entry, for: kind) {
                        entry = ""; saved = true; result = (true, "Saved to Keychain.")
                    } else {
                        result = (false, "Couldn't save to the Keychain.")
                    }
                }
                .disabled(entry.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            Text(hint).font(.caption).foregroundStyle(.secondary)
            HStack {
                Button(testing ? "Testing…" : "Test key") { Task { await test() } }
                    .disabled(testing || (!saved && entry.isEmpty))
                if saved {
                    Button("Remove", role: .destructive) {
                        KeychainStore.delete(kind); saved = false; result = nil
                    }
                }
                Spacer()
                if let result {
                    Label(result.text, systemImage: result.ok ? "checkmark.circle.fill" : "xmark.octagon.fill")
                        .foregroundStyle(result.ok ? Color.green : Color.red)
                        .font(.caption)
                        .lineLimit(3)
                }
            }
        }
        .onAppear { saved = KeychainStore.hasKey(kind) }
    }

    private func test() async {
        // Test what's typed if anything, otherwise the saved key.
        let typed = entry.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let key = typed.isEmpty ? KeychainStore.read(kind) : typed else { return }
        testing = true
        defer { testing = false }
        do {
            let text: String
            switch kind {
            case .anthropic: text = try await AnthropicClient(apiKey: key, model: AnthropicClient.defaultModel).testKey()
            case .fal: text = try await FalClient(apiKey: key).testKey()
            }
            result = (true, text + (typed.isEmpty ? "" : " Click Save to keep it."))
        } catch {
            result = (false, error.friendlyMessage)
        }
    }
}

struct ClaudeSettings: View {
    @AppStorage(SettingsKeys.claudeModel) private var model = AnthropicClient.defaultModel
    @AppStorage(SettingsKeys.reviewScripts) private var review = false
    @AppStorage(SettingsKeys.defaultHeight) private var height = 80.0

    var body: some View {
        Form {
            Section("Model") {
                TextField("Model ID", text: $model)
                Text("Default: \(AnthropicClient.defaultModel)").font(.caption).foregroundStyle(.secondary)
            }
            Section("Scripts") {
                Toggle("Show each script and ask before running it", isOn: $review)
                Text("Scripts always run offline, in a sandboxed temp folder, with a 60-second limit. You can open “View code” on any reply.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section("New projects") {
                HStack {
                    Text("Scale generated models to a height of")
                    TextField("", value: $height, format: .number).frame(width: 60)
                    Text("mm")
                }
            }
        }
        .formStyle(.grouped)
    }
}
