import Foundation

/// Python source for the helper scripts Forge3D runs inside its private venv.
/// They are written into each run's temp folder; none of them touch the network.
enum PythonScripts {

    /// Wraps every script run (Claude's and our own). Blocks sockets at the
    /// Python level as a second layer behind the OS sandbox, runs the target
    /// script, then checks that the expected output file exists.
    static let harness = #"""
import os, sys, runpy, socket, traceback

def _blocked(*args, **kwargs):
    raise PermissionError("Network access is disabled for Forge3D scripts.")

class _NoSocket(socket.socket):
    def __init__(self, *args, **kwargs):
        _blocked()

socket.socket = _NoSocket
socket.create_connection = _blocked
socket.getaddrinfo = _blocked
socket.socketpair = _blocked

def main():
    if len(sys.argv) < 3:
        print("usage: harness.py <expected-output> <script.py> [args...]", file=sys.stderr)
        sys.exit(2)
    expected = sys.argv[1]
    script = sys.argv[2]
    sys.argv = [script] + sys.argv[3:]
    sys.path.insert(0, os.getcwd())
    try:
        runpy.run_path(script, run_name="__main__")
    except SystemExit as e:
        if e.code not in (None, 0):
            print(f"Script exited with status {e.code}", file=sys.stderr)
            sys.exit(1)
    except BaseException:
        traceback.print_exc()
        sys.exit(1)
    if expected != "-" and not os.path.exists(expected):
        print(f"Script finished but did not write {expected}.", file=sys.stderr)
        sys.exit(3)
    if expected.endswith(".glb"):
        import trimesh
        try:
            m = trimesh.load(expected, force="mesh")
        except Exception as e:
            print(f"{expected} could not be read back: {e}", file=sys.stderr)
            sys.exit(3)
        if m is None or len(getattr(m, "faces", [])) == 0:
            print(f"{expected} contains no triangles.", file=sys.stderr)
            sys.exit(3)

main()
"""#

    /// Turns a freshly generated GLB into Forge3D's working convention:
    /// one mesh, millimetres, Y up, sitting on y = 0, centred on X/Z,
    /// scaled so its height (Y extent) equals argv[1] millimetres.
    static let normalize = #"""
import sys
import numpy as np
import trimesh

target_height = float(sys.argv[1]) if len(sys.argv) > 1 else 80.0
mesh = trimesh.load("input.glb", force="mesh", process=False)
if not isinstance(mesh, trimesh.Trimesh) or len(mesh.faces) == 0:
    raise SystemExit("The generated file has no triangle mesh in it.")

ext = mesh.extents
height = ext[1] if ext[1] > 1e-9 else max(ext)
mesh.apply_scale(target_height / height)
b = mesh.bounds
mesh.apply_translation([-(b[0][0] + b[1][0]) / 2.0, -b[0][1], -(b[0][2] + b[1][2]) / 2.0])
mesh.merge_vertices()
mesh.export("output.glb")
print("normalized to %.1f x %.1f x %.1f mm" % tuple(mesh.extents))
"""#

    /// Reads model.glb, writes stats.json and a SceneKit-friendly preview
    /// (preview.obj + material + texture) into ./preview/.
    static let postprocess = #"""
import json, os
import numpy as np
import trimesh

mesh = trimesh.load("input.glb", force="mesh", process=False)
stats = {
    "vertices": int(len(mesh.vertices)),
    "triangles": int(len(mesh.faces)),
    "bounds_min": [float(v) for v in mesh.bounds[0]],
    "bounds_max": [float(v) for v in mesh.bounds[1]],
    "extents": [float(v) for v in mesh.extents],
    "watertight": bool(mesh.is_watertight),
    "winding_consistent": bool(mesh.is_winding_consistent),
}
try:
    stats["bodies"] = int(mesh.body_count)
except Exception:
    stats["bodies"] = None
try:
    stats["broken_faces"] = int(len(trimesh.repair.broken_faces(mesh)))
except Exception:
    stats["broken_faces"] = None
stats["volume_mm3"] = float(mesh.volume) if mesh.is_watertight else None
visual = getattr(mesh, "visual", None)
stats["textured"] = bool(visual is not None and visual.kind == "texture")

os.makedirs("preview", exist_ok=True)
from trimesh.exchange.obj import export_obj
try:
    text, files = export_obj(mesh, include_texture=True, return_texture=True,
                             mtl_name="preview.mtl")
except Exception:
    text, files = export_obj(mesh, include_texture=False, return_texture=True)
with open(os.path.join("preview", "preview.obj"), "w") as f:
    f.write(text)
for name, data in (files or {}).items():
    with open(os.path.join("preview", name), "wb") as f:
        f.write(data)

with open("stats.json", "w") as f:
    json.dump(stats, f, indent=2)
print(json.dumps(stats))
"""#

    /// Exports input.glb to argv[1] ("stl" or "glb") as output.<ext>.
    /// STL is rotated from Forge3D's Y-up to the Z-up that slicers expect.
    static let export = #"""
import sys
import numpy as np
import trimesh

fmt = sys.argv[1] if len(sys.argv) > 1 else "stl"
mesh = trimesh.load("input.glb", force="mesh", process=False)
if fmt == "stl":
    rot = trimesh.transformations.rotation_matrix(np.pi / 2, [1, 0, 0])
    mesh.apply_transform(rot)
    mesh.apply_translation([0, 0, -mesh.bounds[0][2]])
    mesh.export("output.stl")
else:
    mesh.export("output.glb")
print("exported", fmt)
"""#

    /// Prints installed library versions as JSON (used in Claude's system prompt).
    static let versions = #"""
import json, sys
from importlib import metadata
out = {"python": sys.version.split()[0]}
for pkg in ["trimesh", "numpy", "scipy", "networkx", "shapely", "pymeshlab", "manifold3d"]:
    try:
        out[pkg] = metadata.version(pkg)
    except Exception:
        out[pkg] = None
print(json.dumps(out))
"""#
}
