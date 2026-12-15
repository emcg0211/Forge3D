// fal.ai queue API (image -> 3D). Field names mirror the Mac app's FalClient.
export const BACKENDS = {
  hunyuan: { id: 'fal-ai/hunyuan3d-v3/image-to-3d', name: 'Hunyuan3D v3', extraViews: true },
  trellis: { id: 'fal-ai/trellis-2', name: 'Trellis 2', extraViews: false },
};
const QUEUE = 'https://queue.fal.run/';

export class FalError extends Error {
  constructor(message, kind = 'api') { super(message); this.kind = kind; }
}

function payload(backend, refs) {
  if (backend === 'trellis') return { image_url: refs.front };
  const body = { input_image_url: refs.front };
  if (refs.back) body.back_image_url = refs.back;
  if (refs.left) body.left_image_url = refs.left;
  if (refs.right) body.right_image_url = refs.right;
  return body;
}

async function call(key, url, { method = 'GET', body, signal, isResult = false } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method, signal,
      headers: { Authorization: `Key ${key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new FalError('Could not reach fal.ai. Check your internet connection (or an ad blocker / network filter blocking queue.fal.run).', 'network');
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (res.ok) return json;
  const detail = detailOf(json, text);
  const lower = detail.toLowerCase();
  const code = res.status;
  if (code === 401) throw new FalError('fal.ai rejected the API key. Check it in Settings.', 'badKey');
  if (code === 402 || (code === 403 && /balance|locked|credit|billing/.test(lower))) throw new FalError(`Your fal.ai account is out of credits or locked. Add credit at fal.ai/dashboard/billing. (${detail})`, 'credits');
  if (code === 403) throw new FalError('fal.ai refused the API key (403). Check it in Settings.', 'badKey');
  if (code === 429) throw new FalError('fal.ai is rate-limiting requests. Wait a minute and try again.', 'rate');
  if (code === 400 || code === 422) throw new FalError('fal.ai rejected the input: ' + (detail || `HTTP ${code}`), 'generation');
  if (isResult) throw new FalError('Generation failed on fal.ai: ' + (detail || `server error ${code}`), 'generation');
  throw new FalError(`fal.ai returned an error (HTTP ${code})${detail ? ': ' + detail : ''}.`);
}

export function detailOf(json, text = '') {
  if (json && typeof json === 'object') {
    if (typeof json.detail === 'string') return json.detail;
    if (Array.isArray(json.detail)) {
      return json.detail.map((d) => {
        const loc = Array.isArray(d.loc) ? d.loc.join('.') : '';
        return loc ? `${loc}: ${d.msg || ''}` : d.msg || '';
      }).join('; ');
    }
    if (typeof json.error === 'string') return json.error;
    if (typeof json.message === 'string') return json.message;
  }
  return (text || '').slice(0, 300);
}

/**
 * Submits, polls and returns the GLB as a Blob.
 * onStatus(text) receives progress lines. onSubmitted(handle) lets the caller cancel.
 */
export async function generate(key, backend, refs, { signal, onStatus = () => {}, onSubmitted = () => {}, maxMinutes = 20 } = {}) {
  const b = BACKENDS[backend];
  const root = QUEUE + b.id;
  onStatus(`Submitting to ${b.name}…`);
  const sub = await call(key, root, { method: 'POST', body: payload(backend, refs), signal });
  if (!sub?.request_id) throw new FalError('fal.ai returned an unexpected reply when submitting.', 'generation');
  const handle = {
    key,
    statusURL: sub.status_url || `${root}/requests/${sub.request_id}/status`,
    responseURL: sub.response_url || `${root}/requests/${sub.request_id}`,
    cancelURL: sub.cancel_url || null,
  };
  onSubmitted(handle);
  const started = Date.now();
  for (;;) {
    if (Date.now() - started > maxMinutes * 60_000) {
      cancel(handle);
      throw new FalError(`Generation did not finish within ${maxMinutes} minutes, so it was cancelled. fal.ai may be busy; try again later.`, 'timeout');
    }
    await sleep(2500, signal);
    const st = await call(key, handle.statusURL + (handle.statusURL.includes('?') ? '&' : '?') + 'logs=1', { signal });
    const status = st?.status;
    const hasError = st?.error != null;
    if (status === 'COMPLETED' || status === 'FAILED' || status === 'ERROR' || hasError) break;
    const secs = Math.round((Date.now() - started) / 1000);
    if (status === 'IN_QUEUE') onStatus(`Waiting in fal.ai queue${st.queue_position != null ? ` (position ${st.queue_position})` : ''}… ${secs}s`);
    else onStatus(`Generating 3D model… ${secs}s${st?.logs?.length ? ' — ' + String(st.logs[st.logs.length - 1].message || '').slice(0, 80) : ''}`);
  }
  onStatus('Downloading model…');
  const result = await call(key, handle.responseURL, { signal, isResult: true });
  const url = glbURL(result);
  if (!url) throw new FalError('fal.ai finished but the result has no GLB model in it.', 'generation');
  let res;
  try { res = await fetch(url, { signal }); } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new FalError(`Could not download the model from ${new URL(url).host}. If this keeps happening, that host may be blocked by the page's security policy — please report it.`, 'network');
  }
  if (!res.ok) throw new FalError(`Downloading the model failed (HTTP ${res.status}).`, 'network');
  return res.blob();
}

export function cancel(handle) {
  if (!handle?.cancelURL) return;
  fetch(handle.cancelURL, { method: 'PUT', headers: { Authorization: `Key ${handle.key}` } }).catch(() => {});
}

export function glbURL(result) {
  if (!result || typeof result !== 'object') return null;
  for (const k of ['model_glb', 'model_mesh', 'glb', 'mesh', 'model']) {
    const v = result[k];
    if (v && typeof v === 'object' && typeof v.url === 'string') return v.url;
    if (typeof v === 'string' && v.startsWith('http')) return v;
  }
  if (result.model_urls?.glb?.url) return result.model_urls.glb.url;
  const walk = (v) => {
    if (typeof v === 'string') return v.startsWith('http') && v.toLowerCase().includes('.glb') ? v : null;
    if (Array.isArray(v)) { for (const x of v) { const u = walk(x); if (u) return u; } return null; }
    if (v && typeof v === 'object') { for (const x of Object.values(v)) { const u = walk(x); if (u) return u; } }
    return null;
  };
  return walk(result);
}

export async function testKey(key) {
  if (!key) throw new FalError('Enter a fal.ai key first.', 'missingKey');
  try {
    await call(key, QUEUE + 'fal-ai/trellis-2/requests/00000000-0000-0000-0000-000000000000/status');
  } catch (e) {
    if (e.kind === 'badKey' || e.kind === 'credits' || e.kind === 'network') throw e;
    // Any other answer (normally 404 for the made-up request id) means the key was accepted.
  }
  return 'fal.ai accepted the key.';
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Cancelled', 'AbortError'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Cancelled', 'AbortError')); }, { once: true });
  });
}
