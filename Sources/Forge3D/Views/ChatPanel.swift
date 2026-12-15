import SwiftUI

struct ChatPanel: View {
    @Bindable var session: ProjectSession
    @State private var draft = ""

    private let suggestions = [
        "Make it 100mm tall",
        "Add a 5mm round base",
        "Hollow it with 2mm walls",
        "Split in half with alignment pegs",
        "Repair for printing",
    ]

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Refine with Claude").font(.headline)
                Spacer()
            }
            .padding(12)
            Divider()

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        if session.chat.isEmpty {
                            Text("Describe a change in plain words. Claude writes a Python script, Forge3D runs it on the current model offline, and the result becomes a new version.")
                                .font(.callout).foregroundStyle(.secondary)
                                .padding(.vertical, 6)
                        }
                        ForEach(session.chat) { message in
                            ChatBubble(message: message, session: session).id(message.id)
                        }
                        if session.isBusy, let status = session.busyMessage {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.small)
                                Text(status).font(.caption).foregroundStyle(.secondary)
                                Spacer()
                                Button("Cancel") { session.cancel() }.controlSize(.small)
                            }
                            .id("status")
                        }
                    }
                    .padding(12)
                }
                .onChange(of: session.chat.count) {
                    if let id = session.chat.last?.id { withAnimation { proxy.scrollTo(id, anchor: .bottom) } }
                }
                .onChange(of: session.busyMessage) {
                    if session.isBusy { proxy.scrollTo("status", anchor: .bottom) }
                }
            }

            Divider()
            VStack(alignment: .leading, spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(suggestions, id: \.self) { s in
                            Button(s) { draft = s }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                        }
                    }
                }
                HStack(alignment: .bottom) {
                    TextField("e.g. make it 100mm tall", text: $draft, axis: .vertical)
                        .textFieldStyle(.roundedBorder)
                        .lineLimit(1...5)
                        .onSubmit(send)
                    Button(action: send) {
                        Image(systemName: "arrow.up.circle.fill").font(.title2)
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(!canSend)
                }
                if session.currentVersion == nil {
                    Text("Generate a model first.").font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding(12)
        }
    }

    private var canSend: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !session.isBusy && session.currentVersion != nil
    }

    private func send() {
        guard canSend else { return }
        session.sendRefine(draft)
        draft = ""
    }
}

struct ChatBubble: View {
    let message: ChatMessage
    let session: ProjectSession
    @State private var showCode = false

    var body: some View {
        switch message.role {
        case .user:
            HStack {
                Spacer(minLength: 40)
                Text(message.text)
                    .textSelection(.enabled)
                    .padding(.horizontal, 10).padding(.vertical, 7)
                    .background(Color.accentColor.opacity(0.18), in: RoundedRectangle(cornerRadius: 10))
            }
        case .note:
            Label(message.text, systemImage: "info.circle")
                .font(.caption).foregroundStyle(.secondary)
                .textSelection(.enabled)
        case .assistant:
            VStack(alignment: .leading, spacing: 8) {
                if message.attempt > 0 {
                    Text("Retry with fixed script").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                }
                Text(message.text).textSelection(.enabled)
                statusView
                if let script = message.script {
                    DisclosureGroup(isExpanded: Binding(
                        get: { showCode || message.status == .awaitingApproval },
                        set: { showCode = $0 })) {
                        VStack(alignment: .trailing, spacing: 4) {
                            ScrollView([.horizontal, .vertical]) {
                                Text(script)
                                    .font(.system(.caption, design: .monospaced))
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(8)
                            }
                            .frame(maxHeight: 260)
                            .background(Color.black.opacity(0.06), in: RoundedRectangle(cornerRadius: 6))
                            Button("Copy") {
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(script, forType: .string)
                            }
                            .controlSize(.small)
                        }
                    } label: {
                        Text("View code").font(.caption)
                    }
                }
                if let output = message.scriptOutput, !output.isEmpty {
                    Text(output)
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(8)
                        .textSelection(.enabled)
                }
                if message.status == .awaitingApproval {
                    HStack {
                        Button("Run script") { session.approve(messageID: message.id) }
                            .buttonStyle(.borderedProminent)
                            .disabled(session.isBusy)
                        Button("Don't run") { session.discard(messageID: message.id) }
                    }
                    .controlSize(.small)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
        }
    }

    @ViewBuilder private var statusView: some View {
        switch message.status {
        case .applied(let v):
            Label("Applied → v\(v)", systemImage: "checkmark.circle.fill").font(.caption).foregroundStyle(.green)
        case .failed(let e):
            Label(["Not run", "Interrupted", "Cancelled"].contains(e) ? e : "Script failed", systemImage: "xmark.circle.fill")
                .font(.caption).foregroundStyle(.red)
        case .running:
            Label("Running…", systemImage: "gearshape.2").font(.caption).foregroundStyle(.secondary)
        case .awaitingApproval:
            Label("Review the script, then run it", systemImage: "eye").font(.caption).foregroundStyle(.orange)
        case .noChange, .none:
            EmptyView()
        }
    }
}
