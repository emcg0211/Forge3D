import Foundation
import Observation

@MainActor
@Observable
final class AppModel {
    let python = PythonEnvironment()
    var projects: [URL] = []
    var session: ProjectSession?
    var errorMessage: String?
    var showPythonSetup = false

    func start() async {
        reloadProjects()
        await python.refresh()
        if python.state == .missing {
            // First launch: build the private venv right away and show progress.
            showPythonSetup = true
            await python.install()
        }
    }

    func reloadProjects() {
        projects = ProjectStore.listProjects()
    }

    func open(_ url: URL) {
        guard session?.url != url else { return }
        if session?.isBusy == true {
            errorMessage = "Wait for the current task in “\(session!.name)” to finish (or cancel it) before switching projects."
            return
        }
        do {
            session = try ProjectSession(url: url, python: python)
            errorMessage = nil
        } catch {
            errorMessage = "Couldn't open the project: \(error.localizedDescription)"
        }
    }

    func newProject(named name: String) {
        do {
            let url = try ProjectStore.createProject(named: name)
            let height = UserDefaults.standard.double(forKey: SettingsKeys.defaultHeight)
            if height > 0, let loaded = try? ProjectStore.load(url) {
                var data = loaded.0
                data.targetHeightMM = height
                try? ProjectStore.save(data, to: url)
            }
            reloadProjects()
            open(url)
        } catch {
            errorMessage = "Couldn't create the project: \(error.localizedDescription)"
        }
    }
}
