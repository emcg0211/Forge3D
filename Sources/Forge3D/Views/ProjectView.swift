import SwiftUI
import UniformTypeIdentifiers

struct ProjectView: View {
    @Bindable var session: ProjectSession

    var body: some View {
        HSplitView {
            ReferencesPanel(session: session)
                .frame(minWidth: 230, idealWidth: 250, maxWidth: 320)
            ViewerPanel(session: session)
                .frame(minWidth: 400)
            ChatPanel(session: session)
                .frame(minWidth: 300, idealWidth: 360, maxWidth: 520)
        }
        .navigationTitle(session.name)
        .toolbar {
            ToolbarItemGroup {
                Menu {
                    Button("STL (for slicers)…") { exportPanel(format: "stl") }
                    Button("GLB…") { exportPanel(format: "glb") }
                } label: {
                    Label("Export", systemImage: "square.and.arrow.up")
                }
                .disabled(session.currentVersion == nil || session.isBusy)

                Button {
                    NSWorkspace.shared.activateFileViewerSelecting([session.url])
                } label: {
                    Label("Show Project Folder", systemImage: "folder")
                }
            }
        }
    }

    private func exportPanel(format: String) {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [UTType(filenameExtension: format) ?? .data]
        let version = session.currentVersion.map { "-v\($0.id)" } ?? ""
        panel.nameFieldStringValue = "\(session.name)\(version).\(format)"
        panel.canCreateDirectories = true
        if panel.runModal() == .OK, let url = panel.url {
            session.export(format: format, to: url)
        }
    }
}

// MARK: - References + generate

struct ReferencesPanel: View {
    @Bindable var session: ProjectSession

    private let columns = [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Reference images").font(.headline)
                Text("Drop 1–4 views. Front is required.")
                    .font(.caption).foregroundStyle(.secondary)

                LazyVGrid(columns: columns, spacing: 10) {
                    ForEach(RefSlot.allCases) { slot in
                        ReferenceSlotView(session: session, slot: slot)
                    }
                }

                Divider()

                Text("Generate").font(.headline)
                Picker("Backend", selection: $session.data.backend) {
                    ForEach(GenerationBackend.allCases) { Text($0.displayName).tag($0) }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .disabled(session.isBusy)
                if session.data.backend == .trellis2, session.references.count > 1 {
                    Text("Trellis 2 uses the front image only.")
                        .font(.caption).foregroundStyle(.secondary)
                }

                HStack {
                    Text("Height")
                    TextField("mm", value: $session.data.targetHeightMM, format: .number.precision(.fractionLength(0...1)))
                        .frame(width: 70)
                        .multilineTextAlignment(.trailing)
                    Text("mm").foregroundStyle(.secondary)
                }
                .font(.callout)
                .disabled(session.isBusy)

                if session.isBusy {
                    VStack(alignment: .leading, spacing: 8) {
                        ProgressView().progressViewStyle(.linear)
                        Text(session.busyMessage ?? "").font(.caption).foregroundStyle(.secondary)
                            .lineLimit(3)
                        Button("Cancel", role: .cancel) { session.cancel() }
                    }
                } else {
                    Button {
                        session.generate()
                    } label: {
                        Label(session.currentVersion == nil ? "Generate 3D Model" : "Regenerate",
                              systemImage: "wand.and.stars")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.large)
                    .disabled(session.references[.front] == nil)
                }

                if let error = session.errorMessage {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .font(.callout)
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(14)
        }
    }
}

struct ReferenceSlotView: View {
    @Bindable var session: ProjectSession
    let slot: RefSlot
    @State private var targeted = false

    var body: some View {
        VStack(spacing: 4) {
            ZStack {
                RoundedRectangle(cornerRadius: 8)
                    .fill(Color.secondary.opacity(0.08))
                RoundedRectangle(cornerRadius: 8)
                    .strokeBorder(targeted ? Color.accentColor : Color.secondary.opacity(0.4),
                                  style: StrokeStyle(lineWidth: targeted ? 2 : 1, dash: session.references[slot] == nil ? [5] : []))
                if let image = session.referenceThumbnails[slot] {
                    Image(nsImage: image)
                        .resizable()
                        .scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: 6))
                        .padding(3)
                        .overlay(alignment: .topTrailing) {
                            Button { session.removeReference(slot) } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .symbolRenderingMode(.palette)
                                    .foregroundStyle(Color.white, Color.black.opacity(0.6))
                            }
                            .buttonStyle(.plain)
                            .padding(5)
                            .disabled(session.isBusy)
                        }
                } else {
                    VStack(spacing: 4) {
                        Image(systemName: "photo.badge.plus").font(.title2)
                        Text(slot == .front ? "Required" : "Optional").font(.caption2)
                    }
                    .foregroundStyle(.secondary)
                }
            }
            .aspectRatio(1, contentMode: .fit)
            .contentShape(Rectangle())
            .onTapGesture { if !session.isBusy { choose() } }
            .onDrop(of: [.fileURL, .image], isTargeted: $targeted) { providers in
                guard !session.isBusy else { return false }
                return handleDrop(providers)
            }

            Text(slot.title).font(.caption.weight(slot == .front ? .semibold : .regular))
        }
    }

    private func choose() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.allowsMultipleSelection = false
        if panel.runModal() == .OK, let url = panel.url {
            session.setReference(slot, fileURL: url)
        }
    }

    /// Several files dropped at once fill this slot and then the following empty ones.
    private func handleDrop(_ providers: [NSItemProvider]) -> Bool {
        let all = RefSlot.allCases
        let start = all.firstIndex(of: slot) ?? 0
        var targets = [slot] + all[(start + 1)...].filter { session.references[$0] == nil }
        targets = Array(targets.prefix(providers.count))
        var handled = false
        for (provider, target) in zip(providers, targets) {
            if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                // A file from Finder.
                handled = true
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    guard let url, url.isFileURL else { return }
                    Task { @MainActor in session.setReference(target, fileURL: url) }
                }
            } else if provider.canLoadObject(ofClass: NSImage.self) {
                // Image data, e.g. dragged from a browser (whose URL would be a web address).
                handled = true
                _ = provider.loadObject(ofClass: NSImage.self) { image, _ in
                    guard let image = image as? NSImage else { return }
                    Task { @MainActor in session.setReference(target, image: image) }
                }
            }
        }
        return handled
    }
}
