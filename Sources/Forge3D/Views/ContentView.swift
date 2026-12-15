import SwiftUI

struct ContentView: View {
    @Environment(AppModel.self) private var model
    @State private var showNewProject = false
    @State private var newName = ""

    var body: some View {
        @Bindable var model = model
        NavigationSplitView {
            List(selection: Binding(
                get: { model.session?.url },
                set: { if let url = $0 { model.open(url) } })) {
                Section("Projects") {
                    ForEach(model.projects, id: \.self) { url in
                        Label(url.lastPathComponent, systemImage: "cube")
                            .tag(url)
                            .contextMenu {
                                Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([url]) }
                            }
                    }
                }
            }
            .navigationSplitViewColumnWidth(min: 180, ideal: 210)
            .safeAreaInset(edge: .bottom) {
                VStack(alignment: .leading, spacing: 8) {
                    PythonStatusRow()
                    Button { newName = ""; showNewProject = true } label: {
                        Label("New Project", systemImage: "plus")
                    }
                    .buttonStyle(.borderless)
                }
                .padding(10)
            }
        } detail: {
            if let session = model.session {
                ProjectView(session: session)
                    .id(session.url)
            } else {
                ContentUnavailableView {
                    Label("No project open", systemImage: "cube.transparent")
                } description: {
                    Text("Create a project, drop in reference images, and generate a printable model.")
                } actions: {
                    Button("New Project") { newName = ""; showNewProject = true }
                        .buttonStyle(.borderedProminent)
                }
            }
        }
        .alert("New Project", isPresented: $showNewProject) {
            TextField("Name", text: $newName)
            Button("Create") { model.newProject(named: newName) }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Forge3D", isPresented: Binding(get: { model.errorMessage != nil },
                                              set: { if !$0 { model.errorMessage = nil } })) {
            Button("OK") { model.errorMessage = nil }
        } message: {
            Text(model.errorMessage ?? "")
        }
        .sheet(isPresented: $model.showPythonSetup) {
            PythonSetupSheet()
        }
    }
}

struct PythonStatusRow: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        switch model.python.state {
        case .ready:
            EmptyView()
        case .installing:
            Button { model.showPythonSetup = true } label: {
                HStack(spacing: 6) { ProgressView().controlSize(.small); Text("Installing mesh tools…").font(.caption) }
            }.buttonStyle(.plain)
        case .failed:
            Button { model.showPythonSetup = true } label: {
                Label("Mesh tools failed to install", systemImage: "exclamationmark.triangle.fill")
                    .font(.caption).foregroundStyle(.orange)
            }.buttonStyle(.plain)
        case .missing, .unknown:
            Button { model.showPythonSetup = true } label: {
                Label("Set up mesh tools", systemImage: "wrench.and.screwdriver").font(.caption)
            }.buttonStyle(.plain)
        }
    }
}

struct PythonSetupSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Mesh tools").font(.title2.bold())
            Text("Forge3D keeps a private Python environment in Application Support with trimesh, pymeshlab, numpy and manifold3d. Claude's scripts run there, offline and in a sandbox.")
                .font(.callout).foregroundStyle(.secondary)
            PythonEnvironmentPanel()
            HStack {
                Spacer()
                Button(model.python.state == .installing ? "Hide" : "Done") { dismiss() }
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 620, height: 440)
    }
}

/// Shared by the setup sheet and Settings → Python.
struct PythonEnvironmentPanel: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        let py = model.python
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                switch py.state {
                case .ready: Label("Ready", systemImage: "checkmark.circle.fill").foregroundStyle(.green)
                case .installing: ProgressView().controlSize(.small); Text("Installing… this can take a few minutes.")
                case .failed: Label("Setup failed", systemImage: "xmark.octagon.fill").foregroundStyle(.red)
                case .missing, .unknown: Label("Not installed", systemImage: "circle.dashed")
                }
                Spacer()
                Button(py.state == .ready ? "Reinstall" : "Install") { Task { await py.install() } }
                    .disabled(py.state == .installing)
            }
            if case .failed(let message) = py.state {
                Text(message).font(.callout).foregroundStyle(.red).textSelection(.enabled)
            }
            ScrollViewReader { proxy in
                ScrollView {
                    Text(py.installLog.isEmpty ? "No install log yet." : py.installLog)
                        .font(.system(.caption, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .id("log")
                }
                .onChange(of: py.installLog) { proxy.scrollTo("log", anchor: .bottom) }
            }
            .padding(8)
            .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
            Text(py.venvDir.path).font(.caption2).foregroundStyle(.secondary).textSelection(.enabled)
        }
    }
}
