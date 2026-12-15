# Forge3D for the browser

The same flow as the Mac app, as a static web page that works on phones and desktops:
upload reference images → generate with fal.ai (Hunyuan3D v3 or Trellis 2) → preview → refine with Claude → export STL/GLB.

It runs entirely in your browser. There is no server: your keys go straight from the browser to fal.ai and Anthropic.

## Two editions

- **Website** (GitHub Pages, `npm run build`): generate from photos with your fal.ai key. Refining needs an Anthropic API key (optional).
- **Claude.ai edition** (`npx vite build --mode claude`, output in `dist-claude/`, published as a Claude.ai artifact): refine with Claude on your Claude plan, no API key. Pages inside Claude.ai cannot contact other sites, so it cannot call fal.ai: generate on the website, save the GLB, and import it (any GLB or STL works). STL export goes through Claude.ai's download prompt.

## Differences from the Mac app

| | Mac app | Browser |
|---|---|---|
| Keys | macOS Keychain | This browser's local storage for the site (cleared with "Clear keys" in Settings) |
| Claude's scripts | Python (trimesh, pymeshlab, manifold3d) in a sandboxed subprocess | JavaScript using [manifold-3d](https://github.com/elalish/manifold) (WebAssembly) in a locked-down Web Worker |
| Projects | Folders in `~/Documents/Forge3D Projects` | IndexedDB in this browser (export STL/GLB to keep copies) |
| Repair of broken meshes | pymeshlab | Built-in voxel rebuild (`helpers.voxelRepair`) and offsets (`helpers.voxelOffset`) |

### How Claude's scripts are kept safe
- Each script runs in a **new Web Worker** that is thrown away afterwards and **killed after 60 seconds**.
- The worker is created from a `blob:` URL, so it inherits the page's Content-Security-Policy, which only allows connections to Anthropic and fal.ai.
- Before the script runs, the worker **deletes every network API** (`fetch`, `XMLHttpRequest`, `WebSocket`, `importScripts`, …). The geometry engine's WebAssembly is passed in by the page, so the worker never needs the network.
- The worker never receives your API keys: only the mesh.
- The script is shown under **View code**, and Settings has "Let me review each script before it runs".
- If a script fails, the error goes back to Claude once and the fixed script is run automatically.

## Run it locally

```bash
cd web
npm install
npm run dev
```

Open the address Vite prints. To try it on your phone on the same Wi-Fi, use `npm run dev -- --host` and open the "Network" address.

## Tests

```bash
npm test        # geometry helpers in Node
npm run e2e     # builds both editions, then drives each in Chromium (desktop + iPhone size) with fake fal.ai/Claude replies
```

The end-to-end test checks: keys + Test key, uploading images, generating (fal payload with data URIs), scaling to the requested height, a Claude script that tries to use the network failing and being retried automatically, a hollowing script, STL export (Z-up, correct height), and the project coming back after a reload.

## Deploying

`.github/workflows/pages.yml` builds `web/` and publishes it to GitHub Pages on every push to `main` that touches `web/`.
One-time setup in the repository: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
GitHub Pages needs a public repository on the free plan (private repositories need a paid plan).

## Not verified yet
- Real fal.ai and Anthropic calls (tests use canned replies; this environment cannot reach fal.ai). fal.ai input field names follow the Mac app and are unconfirmed.
- If a generated model's download host is not in the page's allowed list (`*.fal.media`, `storage.googleapis.com`, …), the download is blocked and the error names the host; add it to the CSP in `index.html`.
- Very dense models (over ~1 million triangles) on older phones may be slow or run out of memory.
