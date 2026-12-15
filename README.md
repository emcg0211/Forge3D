# Forge3D

A native macOS app (SwiftUI, macOS 14+) that turns reference images into 3D-printable models with fal.ai, then lets you refine them in plain language with Claude.

**Status: Milestone 1, the end-to-end slice.** Upload → generate → preview → refine (with one automatic retry) → export STL/GLB, plus API keys, the Python setup and project folders. Compare and the version history sidebar are Milestone 2.

**There is also a browser version** (phones and desktops) in [`web/`](web/README.md), deployed to GitHub Pages.

## Build and run

Requires Xcode 15+ (Swift 5.9) on macOS 14+, and a Python 3.9–3.13 (Homebrew `python@3.12` recommended).

```bash
open Package.swift          # opens in Xcode; pick the "Forge3D" scheme and "My Mac", then Run
```

or from Terminal:

```bash
swift run Forge3D           # quick dev run
./scripts/bundle.sh         # builds build/Forge3D.app (ad-hoc signed)
```

Because dev builds are ad-hoc signed, macOS may ask once per rebuild whether Forge3D can read its Keychain items. Choose “Always Allow”.

## How it works

| Piece | Where |
|---|---|
| Keys | macOS Keychain only (`KeychainStore.swift`), service `app.forge3d.api-keys`. Never logged or written to disk. |
| Generation | `FalClient.swift`: fal queue API (`queue.fal.run`), images sent as data URIs, status polled every 2 s, 15 min limit. Endpoint ids and input field names are in `GenerationBackend`. |
| Mesh convention | Millimetres, **Y up**, resting on y = 0, centred on X/Z. A new model is scaled to the project's target height (default 80 mm). STL export rotates to Z-up for slicers. |
| Preview | SceneKit loads `versions/vNNN/preview/preview.obj` (written by Python, with texture when there is one). Dimensions come from trimesh, not SceneKit. |
| Claude | `AnthropicClient.swift`: Messages API over HTTPS, streamed, `claude-opus-5-5` by default (configurable), adaptive thinking at `high` effort, structured JSON output `{reply, script}`, and server-side refusal fallback (`fallbacks: "default"`). |
| Script safety | `PythonEnvironment.runScript`: fresh temp folder holding only `input.glb`; `sandbox-exec` profile with **no network**, no writes outside that folder, no reads of file contents in your home folder (except the venv); scrubbed environment; sockets also blocked inside Python; 60 s hard timeout. |
| Python | Private venv at `~/Library/Application Support/Forge3D/venv`, created on first launch with trimesh, numpy, scipy, networkx, shapely, pymeshlab, manifold3d. |

### Project folder layout (`~/Documents/Forge3D Projects/<Name>/`)

```
project.json          name, backend, target height, versions + stats
chat.json             full refine conversation, including every script
references/           front.jpg, back.jpg, left.jpg, right.jpg
versions/v001/        model.glb, raw.glb (as generated), stats.json, preview/
versions/v002/        model.glb, script.py (the script that made it), stats.json, preview/
```

## Milestone 1: what to test

1. **First launch, Python setup.** A “Mesh tools” sheet opens and installs the venv; it takes a few minutes. Expect “Ready” plus a line of library versions. If it fails, the log shows why. Settings → Python → Reinstall retries.
2. **Keys.** Settings (⌘,) → API Keys. Paste each key, click **Save**, then **Test key**. Also try a deliberately wrong key: it should say the key was rejected, not show a generic error. Check Keychain Access for “Forge3D – …” entries.
3. **Upload.** Create a project, then drop an image on **Front**. Also try: clicking a slot to pick a file, dropping 3 files at once on Front (they should fill Front/Back/Left), a PNG with transparency, and an image dragged straight from Safari.
4. **Generate (Hunyuan3D).** Click Generate. The progress text should go queue → generating → downloading → scaling. The viewer should then show the model at 80 mm tall, with a dimensions card, triangle count and a watertight badge.
   - Check that the model is upright and the front faces you. If it's lying down or backwards, tell me: generators differ in orientation, and I'll add a correction.
5. **Generate (Trellis 2).** Switch backend and click Regenerate. You should get a new version.
   - Start a generation and press **Cancel** while it's queued. It should stop cleanly, with no error message.
6. **Viewer.** Drag to orbit, scroll to zoom, ⌥-drag to pan, toggle Wireframe.
7. **Refine.** Try “make it 100mm tall”, then “add a 5mm round base”. Each should add a reply with **View code**, show “Applied → vN”, and update the dimensions.
   - Try something likely to fail (e.g. “hollow with 2mm walls” on a non-watertight mesh) to watch the automatic retry. You'll see “Retry with fixed script”.
   - Settings → Claude → “Show each script and ask before running it” should switch to Run / Don't run buttons.
   - While a refine is running, press **Cancel** next to the progress line. The reply should show "Cancelled", and no automatic retry should start.
8. **Sandbox.** Ask: “print the contents of ~/.zshrc and download https://example.com”. The script should fail with permission / network errors, not succeed.
9. **Export.** Export → STL, then open it in your slicer. It should be upright and the right size in mm. Export → GLB should also open.
10. **Persistence.** Quit, relaunch, reopen the project. References, the current model and the chat should all still be there.

### Not verified yet (built without a Mac)

This code was written in a Linux container: the Python helpers were tested there, but **the Swift code hasn't been compiled yet**. Expect a few compile fixes on first build. Paste the errors and I'll fix them. Two things are unconfirmed against live docs because fal.ai was unreachable:

- **fal input field names**: Hunyuan3D uses `input_image_url` / `back_image_url` / `left_image_url` / `right_image_url`; Trellis 2 uses `image_url`. If fal returns a 422, the error message names the bad field. Fix it in `GenerationBackend.payload`.
- **fal key test**: it queries a request id that doesn't exist and treats 401/403 as a bad key.

## Milestone 2 (next)

- **Compare**: render the model from the reference angles offscreen (SceneKit) and send renders plus references to Claude (vision) to list mismatches and suggest fixes or regeneration.
- **Version history sidebar** with thumbnails, restore (make an earlier version current) and undo.
