// Starts a fresh, locked-down worker for each job and kills it at the time limit.
import ScriptWorker from './worker.js?worker&inline';
import wasmUrl from 'manifold-3d/manifold.wasm?url';

export const SCRIPT_TIMEOUT_MS = 60_000;
let wasmPromise = null;

function loadWasm() {
  wasmPromise ||= fetch(wasmUrl).then((r) => {
    if (!r.ok) throw new Error(`Could not load the geometry engine (HTTP ${r.status}). Reload the page.`);
    return r.arrayBuffer();
  }).catch((e) => { wasmPromise = null; throw e; });
  return wasmPromise;
}

/** Runs a job in a new worker. `signal` (AbortSignal) cancels it. */
async function runJob(message, { timeout = SCRIPT_TIMEOUT_MS, signal } = {}) {
  const wasm = (await loadWasm()).slice(0);
  const positions = message.mesh.positions.slice(0);
  const indices = message.mesh.indices.slice(0);
  return new Promise((resolve, reject) => {
    const worker = new ScriptWorker();
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      fn(value);
    };
    const timer = setTimeout(() => finish(resolve, { ok: false, error: `The script took longer than ${timeout / 1000} seconds and was stopped.`, logs: [], timedOut: true }), timeout);
    const onAbort = () => finish(reject, new DOMException('Cancelled', 'AbortError'));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort);
    worker.onmessage = (e) => finish(resolve, e.data);
    worker.onerror = (e) => { e.preventDefault?.(); finish(resolve, { ok: false, error: e.message || 'The script worker crashed (it may have run out of memory).', logs: [] }); };
    worker.postMessage({ ...message, wasm, mesh: { positions, indices } }, [wasm, positions.buffer, indices.buffer]);
  });
}

export function runScript(code, mesh, opts) { return runJob({ op: 'run', code, mesh }, opts); }

export async function computeStats(mesh, opts) {
  const r = await runJob({ op: 'stats', mesh }, { timeout: 120_000, ...opts });
  if (!r.ok) throw new Error('Could not measure the model: ' + r.error);
  return r.stats;
}
