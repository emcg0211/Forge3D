// Runs Claude's JavaScript (and mesh statistics) away from the page.
// The page creates this worker from a blob: URL, so it inherits the page's
// Content-Security-Policy. It also removes every network API before any
// script runs, receives the WebAssembly binary from the page (it never
// fetches anything) and is terminated after each job or at the time limit.
// The worker never sees API keys.
import Module from 'manifold-3d';
import { weld, toManifold, fromManifold, meshStats, voxelRepair, voxelOffset, voxelField, bounds } from './geometry.js';

const NETWORK_GLOBALS = ['fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'EventSource', 'importScripts',
  'Worker', 'SharedWorker', 'BroadcastChannel', 'WebTransport', 'RTCPeerConnection', 'indexedDB', 'caches', 'navigator'];

function lockDown() {
  for (const name of NETWORK_GLOBALS) {
    try { delete self[name]; } catch {}
    try { Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false }); } catch {}
  }
}

const AsyncFunction = (async () => {}).constructor;

self.onmessage = async (event) => {
  const { op, wasm, code, mesh } = event.data;
  const logs = [];
  const log = (...args) => {
    const line = args.map((a) => (typeof a === 'string' ? a : safeJSON(a))).join(' ');
    if (logs.length < 200) logs.push(line.slice(0, 2000));
  };
  try {
    const M = await Module({ wasmBinary: wasm, locateFile: () => 'about:blank' });
    M.setup();
    lockDown();

    if (op === 'stats') {
      self.postMessage({ ok: true, stats: meshStats(M, mesh), logs });
      return;
    }

    const welded = weld(mesh);
    const current = toManifold(M, welded);
    const input = current.manifold || null;
    const stats = meshStats(M, welded);
    const helpers = {
      weld, bounds,
      toManifold: (m) => { const r = toManifold(M, m); if (!r.manifold) throw new Error(`Mesh is not a closed solid (${r.error}).`); return r.manifold; },
      fromManifold,
      voxelRepair: (m, voxelMM) => voxelRepair(M, m, voxelMM),
      voxelOffset: (m, distanceMM, voxelMM) => voxelOffset(M, m, distanceMM, voxelMM),
      voxelField: (m, voxelMM, growMM) => voxelField(m, voxelMM, growMM),
    };
    const fn = new AsyncFunction('M', 'input', 'inputMesh', 'stats', 'helpers', 'log',
      'self', 'globalThis', 'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'Worker', 'postMessage', '"use strict";\n' + code);
    let out = await fn(M, input, welded, stats, helpers, log);

    if (Array.isArray(out)) {
      if (!out.length) throw new Error('The script returned an empty list.');
      out = out.length === 1 ? out[0] : M.Manifold.union(out);
    }
    let result;
    if (out instanceof M.Manifold) {
      const status = out.status();
      if (status !== 'NoError') throw new Error(`The result is not a valid solid (${status}).`);
      if (out.isEmpty()) throw new Error('The result is empty: every part of the model was removed.');
      result = fromManifold(out);
    } else if (out && out.positions && out.indices) {
      result = { positions: Float32Array.from(out.positions), indices: Uint32Array.from(out.indices) };
    } else {
      throw new Error('The script must return a Manifold, an array of Manifolds, or { positions, indices }. It returned ' + (out === undefined ? 'nothing' : typeof out) + '.');
    }
    if (result.indices.length < 3) throw new Error('The result has no triangles.');
    for (let i = 0; i < result.positions.length; i++) {
      if (!Number.isFinite(result.positions[i])) throw new Error('The result contains invalid (NaN or infinite) coordinates.');
    }
    const resultStats = meshStats(M, result);
    self.postMessage({ ok: true, mesh: result, stats: resultStats, logs }, [result.positions.buffer, result.indices.buffer]);
  } catch (e) {
    self.postMessage({ ok: false, error: describe(e), logs });
  }
};

function describe(e) {
  if (e instanceof Error) {
    const where = (e.stack || '').split('\n').find((l) => l.includes('<anonymous>'));
    const m = where && where.match(/<anonymous>:(\d+):(\d+)/);
    // Line numbers in the stack count the two header lines AsyncFunction adds plus "use strict".
    const line = m ? ` (script line ${Number(m[1]) - 3})` : '';
    return `${e.name}: ${e.message}${line}`;
  }
  return String(e);
}

function safeJSON(v) {
  try { return JSON.stringify(v); } catch { return String(v); }
}
