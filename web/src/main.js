import './style.css';
import * as store from './store.js';
import * as settings from './settings.js';
import * as fal from './fal.js';
import * as claude from './claude.js';
import { userTurn, retryTurn } from './prompt.js';
import { toJPEG, blobToDataURI } from './images.js';
import { loadGLB, normalize, extractMesh, meshToObject, exportGLB, exportSTL } from './meshio.js';
import { runScript, computeStats } from './runner.js';
import { Viewer } from './viewer.js';

// ---------- tiny DOM helper (text is always set with textContent: replies are never parsed as HTML) ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
const $ = (sel, root = document) => root.querySelector(sel);

const SLOTS = [
  { id: 'front', label: 'Front', required: true },
  { id: 'back', label: 'Back' },
  { id: 'left', label: 'Left' },
  { id: 'right', label: 'Right' },
];
const HISTORY_REQUESTS = 8;

// ---------- state ----------
const state = {
  project: null,
  busy: null,          // { message, abort: AbortController, onCancel }
  thumbs: {},          // slot -> object URL
  scene: null,         // three.js object of the shown version
  mesh: null,          // { positions, indices } of the shown version
  shownVersionId: null,
  tab: 'model',
};

// ---------- layout ----------
const app = $('#app');
app.append(
  h('header', { class: 'topbar' },
    h('button', { class: 'icon-btn', id: 'projectsBtn', title: 'Projects', 'aria-label': 'Projects', onclick: openProjects }, '☰'),
    h('div', { class: 'brand' }, h('span', { class: 'logo' }, '◆'), 'Forge3D'),
    h('button', { class: 'project-name', id: 'projectName', title: 'Rename project', onclick: renameProject }),
    h('div', { class: 'spacer' }),
    h('button', { class: 'icon-btn', id: 'settingsBtn', title: 'Settings', 'aria-label': 'Settings', onclick: openSettings }, '⚙'),
  ),
  h('div', { class: 'statusbar hidden', id: 'statusbar', role: 'status' },
    h('span', { class: 'spinner' }), h('span', { id: 'statusText' }),
    h('button', { class: 'btn small', id: 'cancelBtn', onclick: cancelBusy }, 'Cancel')),
  h('main', { class: 'panels', id: 'panels', 'data-tab': 'model' },
    h('section', { class: 'panel refs', id: 'refsPanel' },
      h('h2', {}, 'Reference images'),
      h('p', { class: 'hint' }, 'Front is required. Extra views help Hunyuan3D get the back and sides right.'),
      h('div', { class: 'slots', id: 'slots' }),
      h('div', { class: 'gen-form' },
        h('label', {}, 'Model',
          h('select', { id: 'backend' },
            h('option', { value: 'hunyuan' }, 'Hunyuan3D v3 (uses all views)'),
            h('option', { value: 'trellis' }, 'Trellis 2 (front only)'))),
        h('label', {}, 'Height (mm)', h('input', { id: 'height', type: 'number', min: '1', max: '2000', step: '1', inputmode: 'decimal' })),
        h('button', { class: 'btn primary wide', id: 'generateBtn', onclick: generate }, 'Generate 3D model'),
        h('p', { class: 'hint', id: 'genHint' }),
      ),
    ),
    h('section', { class: 'panel viewer-panel', id: 'viewerPanel' },
      h('div', { class: 'viewer-toolbar' },
        h('select', { id: 'versionSelect', title: 'Version', onchange: (e) => showVersion(e.target.value) }),
        h('button', { class: 'btn small toggle', id: 'wireBtn', 'aria-pressed': 'false', onclick: toggleWire }, 'Wireframe'),
        h('button', { class: 'btn small', id: 'frameBtn', onclick: () => viewer.resetView() }, 'Fit'),
        h('div', { class: 'spacer' }),
        h('button', { class: 'btn small', id: 'stlBtn', onclick: () => exportFile('stl') }, 'STL'),
        h('button', { class: 'btn small', id: 'glbBtn', onclick: () => exportFile('glb') }, 'GLB'),
      ),
      h('div', { class: 'viewer', id: 'viewer' },
        h('div', { class: 'empty', id: 'viewerEmpty' },
          h('div', { class: 'empty-icon' }, '◆'),
          h('p', {}, 'Add a front image and tap Generate to make your first model.'))),
      h('div', { class: 'dims', id: 'dims' }),
    ),
    h('section', { class: 'panel chat', id: 'chatPanel' },
      h('h2', {}, 'Refine with Claude'),
      h('div', { class: 'messages', id: 'messages' }),
      h('form', { class: 'composer', id: 'composer', onsubmit: (e) => { e.preventDefault(); sendRefine(); } },
        h('textarea', { id: 'prompt', rows: '2', placeholder: 'e.g. "Make it 120 mm tall and hollow with 2 mm walls"', enterkeyhint: 'send' }),
        h('button', { class: 'btn primary', id: 'sendBtn', type: 'submit' }, 'Send')),
    ),
  ),
  h('nav', { class: 'tabbar', id: 'tabbar' },
    ...[['refs', 'Images', '▣'], ['model', 'Model', '◆'], ['chat', 'Chat', '✎']].map(([id, label, icon]) =>
      h('button', { 'data-tab': id, onclick: () => setTab(id) }, h('span', { class: 'tab-icon' }, icon), label))),
  h('div', { class: 'toast hidden', id: 'toast', role: 'alert' }),
);

const viewer = new Viewer($('#viewer'));
window.__forge3dViewer = viewer;  // handy for debugging in the browser console
$('#prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && window.matchMedia('(pointer: fine)').matches) { e.preventDefault(); sendRefine(); }
});
$('#backend').addEventListener('change', (e) => { if (state.project) { state.project.backend = e.target.value; save(); } updateUI(); });
$('#height').addEventListener('change', (e) => { if (state.project) { state.project.targetHeight = Number(e.target.value); save(); } });

function setTab(tab) {
  state.tab = tab;
  $('#panels').dataset.tab = tab;
  for (const b of $('#tabbar').children) b.classList.toggle('active', b.dataset.tab === tab);
  if (tab === 'chat') scrollMessages();
}

// ---------- toast & busy ----------
let toastTimer;
function toast(message, kind = 'error') {
  const t = $('#toast');
  t.textContent = message;
  t.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), kind === 'error' ? 9000 : 3500);
}
$('#toast').addEventListener('click', () => $('#toast').classList.add('hidden'));

function startBusy(message, onCancel) {
  const abort = new AbortController();
  state.busy = { abort, onCancel };
  setBusyText(message);
  updateUI();
  return abort.signal;
}
function setBusyText(text) { $('#statusText').textContent = text; }
function endBusy() { state.busy = null; updateUI(); }
function cancelBusy() {
  if (!state.busy) return;
  state.busy.onCancel?.();
  state.busy.abort.abort();
}
const isAbort = (e) => e?.name === 'AbortError';

// ---------- persistence ----------
async function save() {
  try { await store.saveProject(state.project); } catch (e) { toast(e.message); }
}

function newProjectData(name) {
  const prefs = settings.getPrefs();
  return {
    id: store.newId(), name, created: Date.now(), updated: Date.now(),
    refs: {}, backend: prefs.backend, targetHeight: prefs.defaultHeight,
    versions: [], currentVersionId: null, chat: [],
  };
}

async function openProject(project) {
  for (const url of Object.values(state.thumbs)) URL.revokeObjectURL(url);
  state.thumbs = {};
  state.project = project;
  state.scene = null; state.mesh = null; state.shownVersionId = null;
  localStorage.setItem('forge3d.lastProject', project.id);
  for (const slot of SLOTS) {
    const id = project.refs[slot.id];
    if (!id) continue;
    const blob = await store.getFile(id).catch(() => null);
    if (blob) state.thumbs[slot.id] = URL.createObjectURL(blob);
    else delete project.refs[slot.id];
  }
  $('#backend').value = project.backend;
  $('#height').value = project.targetHeight;
  renderSlots();
  renderMessages();
  viewer.setModel(null);
  if (project.currentVersionId) await showVersion(project.currentVersionId);
  updateUI();
}

async function boot() {
  store.requestPersistence();
  let projects = [];
  try { projects = await store.listProjects(); } catch (e) { toast(e.message); }
  const last = localStorage.getItem('forge3d.lastProject');
  let project = projects.find((p) => p.id === last) || projects[0];
  if (!project) {
    project = newProjectData('My first model');
    await store.saveProject(project).catch((e) => toast(e.message));
  }
  await openProject(project);
  setTab(window.matchMedia('(max-width: 899px)').matches && !project.versions.length ? 'refs' : 'model');
  if (!settings.getKey('fal') || !settings.getKey('anthropic')) openSettings({ firstRun: true });
}

// ---------- reference slots ----------
function renderSlots() {
  const wrap = $('#slots');
  wrap.replaceChildren(...SLOTS.map((slot) => {
    const url = state.thumbs[slot.id];
    const input = h('input', { type: 'file', accept: 'image/*', class: 'visually-hidden', 'aria-label': `${slot.label} image` });
    input.addEventListener('change', () => { if (input.files[0]) setRef(slot.id, input.files[0]); input.value = ''; });
    const box = h('label', { class: `slot ${url ? 'filled' : ''}`, 'data-slot': slot.id },
      input,
      url ? h('img', { src: url, alt: `${slot.label} reference` }) : h('span', { class: 'slot-plus' }, '+'),
      h('span', { class: 'slot-label' }, slot.label + (slot.required ? ' *' : '')),
      url ? h('button', { class: 'slot-remove', type: 'button', title: 'Remove', 'aria-label': `Remove ${slot.label} image`, onclick: (e) => { e.preventDefault(); removeRef(slot.id); } }, '×') : null,
    );
    box.addEventListener('dragover', (e) => { e.preventDefault(); box.classList.add('drag'); });
    box.addEventListener('dragleave', () => box.classList.remove('drag'));
    box.addEventListener('drop', (e) => {
      e.preventDefault(); box.classList.remove('drag');
      const file = [...(e.dataTransfer?.files || [])].find((f) => f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name));
      if (file) setRef(slot.id, file); else toast('Drop an image file here (a picture dragged from a web page cannot be used; save it first).');
    });
    return box;
  }));
}

async function setRef(slotId, file) {
  if (state.busy) return;
  try {
    const jpeg = await toJPEG(file);
    const old = state.project.refs[slotId];
    state.project.refs[slotId] = await store.putFile(jpeg);
    if (old) store.deleteFile(old).catch(() => {});
    if (state.thumbs[slotId]) URL.revokeObjectURL(state.thumbs[slotId]);
    state.thumbs[slotId] = URL.createObjectURL(jpeg);
    await save();
    renderSlots(); updateUI();
  } catch (e) { toast(e.message); }
}

async function removeRef(slotId) {
  if (state.busy) return;
  const id = state.project.refs[slotId];
  delete state.project.refs[slotId];
  if (id) store.deleteFile(id).catch(() => {});
  if (state.thumbs[slotId]) URL.revokeObjectURL(state.thumbs[slotId]);
  delete state.thumbs[slotId];
  await save();
  renderSlots(); updateUI();
}

// ---------- generation ----------
async function generate() {
  if (state.busy) return;
  const p = state.project;
  const key = settings.getKey('fal');
  if (!key) { toast('Add your fal.ai API key in Settings first.'); openSettings(); return; }
  if (!p.refs.front) { toast('Add a front image first.'); setTab('refs'); return; }
  const height = Number($('#height').value);
  if (!(height >= 1 && height <= 2000)) { toast('Height must be between 1 and 2000 mm.'); return; }
  p.targetHeight = height;
  let handle = null;
  const signal = startBusy('Preparing images…', () => { if (handle) fal.cancel(handle); });
  try {
    const refs = {};
    const slots = fal.BACKENDS[p.backend].extraViews ? SLOTS : SLOTS.slice(0, 1);
    for (const slot of slots) {
      const id = p.refs[slot.id];
      if (!id) continue;
      const blob = await store.getFile(id);
      if (blob) refs[slot.id] = await blobToDataURI(blob);
    }
    const glb = await fal.generate(key, p.backend, refs, { signal, onStatus: setBusyText, onSubmitted: (hd) => { handle = hd; } });
    setBusyText('Scaling and measuring the model…');
    const raw = await loadGLB(glb);
    const scene = normalize(raw, height);
    const normalizedGLB = await exportGLB(scene);
    const mesh = extractMesh(scene);
    const stats = await computeStats(mesh, { signal });
    const version = await addVersion(normalizedGLB, stats, 'generated', `${fal.BACKENDS[p.backend].name}, ${height} mm tall`);
    addNote(`Generated v${version.n} with ${fal.BACKENDS[p.backend].name}. ${stats.watertight ? 'It is a closed solid.' : 'It is not a closed solid yet — ask Claude to repair it before printing.'}`);
    await save();
    await showVersion(version.id, { scene, mesh });
    setTab('model');
    toast(`Model v${version.n} ready.`, 'ok');
  } catch (e) {
    if (isAbort(e)) toast('Generation cancelled.', 'ok');
    else toast(e.message || String(e));
  } finally {
    endBusy();
  }
}

async function addVersion(blob, stats, source, note) {
  const p = state.project;
  const fileId = await store.putFile(blob);
  const n = (p.versions.reduce((m, v) => Math.max(m, v.n), 0)) + 1;
  const version = { id: store.newId(), n, source, note, fileId, stats, created: Date.now() };
  p.versions.push(version);
  p.currentVersionId = version.id;
  return version;
}

const currentVersion = () => state.project?.versions.find((v) => v.id === state.project.currentVersionId) || null;

async function showVersion(id, preloaded) {
  const p = state.project;
  const v = p.versions.find((x) => x.id === id);
  if (!v) return;
  p.currentVersionId = id;
  try {
    let scene = preloaded?.scene, mesh = preloaded?.mesh;
    if (!scene) {
      const blob = await store.getFile(v.fileId);
      if (!blob) throw new Error(`The file for v${v.n} is missing from this browser's storage.`);
      scene = await loadGLB(blob);
      mesh = extractMesh(scene);
    }
    if (state.project !== p) return;
    const sameProject = state.shownVersionId && p.versions.some((x) => x.id === state.shownVersionId);
    state.scene = scene; state.mesh = mesh; state.shownVersionId = id;
    viewer.setModel(scene, { keepCamera: sameProject });
  } catch (e) {
    toast(e.message);
  }
  save();
  updateUI();
}

// ---------- refine with Claude ----------
function addNote(text) {
  state.project.chat.push({ id: store.newId(), role: 'note', text, at: Date.now() });
  renderMessages();
}

function historyTurns() {
  const assistants = state.project.chat.filter((m) => m.role === 'assistant' && m.turns?.length);
  return assistants.slice(-HISTORY_REQUESTS).flatMap((m) => m.turns);
}

async function sendRefine() {
  const text = $('#prompt').value.trim();
  if (!text || state.busy) return;
  const key = settings.getKey('anthropic');
  if (!key) { toast('Add your Anthropic API key in Settings first.'); openSettings(); return; }
  const version = currentVersion();
  if (!version || !state.mesh) { toast('Generate a model first, then describe the change you want.'); return; }
  $('#prompt').value = '';
  const p = state.project;
  p.chat.push({ id: store.newId(), role: 'user', text, at: Date.now(), versionN: version.n });
  renderMessages();
  await save();
  const turn = userTurn(text, version.stats);
  await askAndRun([...historyTurns(), { role: 'user', content: turn }], [{ role: 'user', content: turn }], 1);
}

/** Asks Claude, records the reply, then runs (or queues for review) the script. */
async function askAndRun(messages, newTurns, attempt) {
  const p = state.project;
  const prefs = settings.getPrefs();
  const signal = startBusy(attempt === 1 ? 'Asking Claude…' : 'Asking Claude to fix the script…');
  let msg;
  try {
    const r = await claude.askForScript(settings.getKey('anthropic'), prefs.model, messages, { signal, onProgress: setBusyText });
    msg = {
      id: store.newId(), role: 'assistant', text: r.reply, script: r.script, at: Date.now(), attempt,
      model: r.model, requestId: r.requestId, baseVersionId: p.currentVersionId,
      turns: [...newTurns, { role: 'assistant', content: r.raw }],
      status: r.script.trim() ? (prefs.reviewScripts ? 'awaitingApproval' : 'running') : 'noChange',
    };
    p.chat.push(msg);
    renderMessages();
    await save();
  } catch (e) {
    endBusy();
    if (isAbort(e)) addNote('Cancelled.'); else addNote(`Claude request failed: ${e.message}`);
    await save();
    return;
  }
  endBusy();
  if (msg.status === 'running') await runMessageScript(msg);
}

async function runMessageScript(msg) {
  const p = state.project;
  if (state.busy) return;
  const base = p.versions.find((v) => v.id === msg.baseVersionId) || currentVersion();
  if (!base) return;
  msg.status = 'running';
  renderMessages();
  const signal = startBusy(`Running Claude's script on v${base.n}… (up to 60 s)`);
  let result;
  try {
    let mesh = state.mesh;
    if (state.shownVersionId !== base.id) {
      const blob = await store.getFile(base.fileId);
      mesh = extractMesh(await loadGLB(blob));
    }
    result = await runScript(msg.script, mesh, { signal });
  } catch (e) {
    endBusy();
    msg.status = 'failed';
    msg.error = isAbort(e) ? 'Cancelled.' : (e.message || String(e));
    renderMessages(); await save();
    return;
  }
  msg.logs = result.logs;
  if (result.ok) {
    try {
      setBusyText('Saving the new version…');
      const scene = meshToObject(result.mesh);
      const glb = await exportGLB(scene);
      const version = await addVersion(glb, result.stats, 'refined', msg.text.slice(0, 120));
      msg.status = 'applied';
      msg.versionN = version.n;
      endBusy();
      renderMessages(); await save();
      await showVersion(version.id, { scene, mesh: result.mesh });
      return;
    } catch (e) {
      result = { ok: false, error: e.message || String(e), logs: result.logs };
    }
  }
  endBusy();
  msg.status = 'failed';
  msg.error = result.error;
  renderMessages(); await save();
  if (msg.attempt === 1) {
    // One automatic retry: send the error back to Claude.
    const turn = retryTurn(result.error, result.logs);
    const turns = [...historyTurns(), { role: 'user', content: turn }];
    await askAndRun(turns, [{ role: 'user', content: turn }], 2);
  }
}

// ---------- chat rendering ----------
function renderMessages() {
  const list = $('#messages');
  const chat = state.project?.chat || [];
  if (!chat.length) {
    list.replaceChildren(h('div', { class: 'chat-empty' },
      h('p', {}, 'Once you have a model, describe changes in plain language:'),
      h('ul', {}, ...['Make it 120 mm tall', 'Repair it so it is watertight', 'Hollow it out with 2 mm walls and a 5 mm drain hole underneath', 'Flatten the base so it stands up', 'Split it in half down the middle'].map((s) =>
        h('li', {}, h('button', { class: 'suggestion', type: 'button', onclick: () => { $('#prompt').value = s; $('#prompt').focus(); } }, s))))));
    return;
  }
  list.replaceChildren(...chat.map(renderMessage));
  scrollMessages();
}

function renderMessage(m) {
  if (m.role === 'user') return h('div', { class: 'msg user' }, h('div', { class: 'bubble' }, m.text));
  if (m.role === 'note') return h('div', { class: 'msg note' }, m.text);
  const statusText = {
    awaitingApproval: 'Waiting for you to run it',
    running: 'Running…',
    applied: `Applied → v${m.versionN}`,
    failed: m.attempt === 1 ? 'Failed — asking Claude to fix it' : 'Failed',
    noChange: 'No change to the model',
    discarded: 'Discarded',
  }[m.status] || '';
  const last = state.project.chat[state.project.chat.length - 1] === m;
  return h('div', { class: 'msg assistant' },
    h('div', { class: 'bubble' },
      m.attempt > 1 ? h('div', { class: 'retry-tag' }, 'Retry') : null,
      h('div', {}, m.text),
      m.script?.trim() ? h('details', { class: 'code' }, h('summary', {}, 'View code'), h('pre', {}, h('code', {}, m.script))) : null,
      m.logs?.length ? h('details', { class: 'code', open: m.status === 'applied' }, h('summary', {}, 'Output'), h('pre', {}, m.logs.join('\n'))) : null,
      m.error ? h('div', { class: 'error-text' }, m.error) : null,
      h('div', { class: `msg-status ${m.status}` }, statusText),
      m.status === 'awaitingApproval' ? h('div', { class: 'actions' },
        h('button', { class: 'btn primary small', disabled: !!state.busy, onclick: () => runMessageScript(m) }, 'Run script'),
        h('button', { class: 'btn small', disabled: !!state.busy, onclick: () => { m.status = 'discarded'; renderMessages(); save(); } }, 'Discard')) : null,
      m.status === 'failed' && m.attempt > 1 && last ? h('div', { class: 'actions' },
        h('button', { class: 'btn small', disabled: !!state.busy, onclick: () => retryAgain(m) }, 'Try again')) : null,
    ));
}

async function retryAgain(m) {
  const turn = retryTurn(m.error || 'unknown error', m.logs);
  await askAndRun([...historyTurns(), { role: 'user', content: turn }], [{ role: 'user', content: turn }], 2);
}

function scrollMessages() { const l = $('#messages'); requestAnimationFrame(() => { l.scrollTop = l.scrollHeight; }); }

// ---------- viewer bits ----------
function toggleWire() {
  const on = $('#wireBtn').getAttribute('aria-pressed') !== 'true';
  $('#wireBtn').setAttribute('aria-pressed', String(on));
  viewer.setWireframe(on);
}

function exportFile(kind) {
  const v = currentVersion();
  if (!v || !state.mesh) return;
  const base = `${state.project.name.replace(/[^\w\- ]+/g, '').trim() || 'model'}-v${v.n}`;
  const run = async () => {
    const blob = kind === 'stl' ? exportSTL(state.mesh) : await store.getFile(v.fileId);
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: `${base}.${kind}` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
  run().catch((e) => toast('Export failed: ' + e.message));
}

const fmt = (n) => (n == null ? '?' : n >= 100 ? n.toFixed(0) : n.toFixed(1));

function updateUI() {
  const p = state.project;
  const busy = !!state.busy;
  $('#projectName').textContent = p?.name || '';
  $('#statusbar').classList.toggle('hidden', !busy);
  $('#generateBtn').disabled = busy || !p?.refs.front;
  $('#sendBtn').disabled = busy || !p?.versions.length;
  $('#prompt').disabled = !p?.versions.length;
  $('#prompt').placeholder = p?.versions.length ? 'e.g. "Make it 120 mm tall and hollow with 2 mm walls"' : 'Generate a model first';
  $('#genHint').textContent = !p?.refs.front ? 'Add a front image to start.'
    : p.backend === 'trellis' && SLOTS.slice(1).some((s) => p.refs[s.id]) ? 'Trellis 2 uses only the front image.' : '';
  for (const el of document.querySelectorAll('.slot-remove, .slot input')) el.disabled = busy;

  const sel = $('#versionSelect');
  const versions = p?.versions || [];
  sel.replaceChildren(...[...versions].reverse().map((v) =>
    h('option', { value: v.id, selected: v.id === p.currentVersionId }, `v${v.n} · ${v.source === 'generated' ? 'generated' : 'refined'}`)));
  sel.disabled = busy || !versions.length;
  for (const id of ['stlBtn', 'glbBtn', 'wireBtn', 'frameBtn']) $('#' + id).disabled = !versions.length;
  $('#viewerEmpty').classList.toggle('hidden', !!versions.length);

  const s = currentVersion()?.stats;
  $('#dims').replaceChildren(...(s ? [
    h('span', { class: 'dim-size' }, `${fmt(s.extents[0])} × ${fmt(s.extents[1])} × ${fmt(s.extents[2])} mm`),
    h('span', { class: 'dim-sub' }, 'W × H × D'),
    h('span', { class: `badge ${s.watertight ? 'ok' : 'warn'}` }, s.watertight ? 'Closed solid' : 'Not watertight'),
    s.watertight && s.bodies > 1 ? h('span', { class: 'badge' }, `${s.bodies} parts`) : null,
    h('span', { class: 'dim-sub' }, `${s.triangles.toLocaleString()} triangles`),
    s.volumeMM3 ? h('span', { class: 'dim-sub' }, `${(s.volumeMM3 / 1000).toFixed(1)} cm³`) : null,
  ].filter(Boolean) : []));
  for (const b of document.querySelectorAll('.msg .actions button')) b.disabled = busy;
}

// ---------- dialogs ----------
function dialog(title, body, { onClose } = {}) {
  const d = h('dialog', { class: 'dialog' },
    h('div', { class: 'dialog-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => d.close() }, '✕')),
    body);
  d.addEventListener('close', () => { onClose?.(); d.remove(); });
  d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
  document.body.append(d);
  d.showModal();
  return d;
}

function keyField(which, label, help) {
  const input = h('input', { type: 'password', id: `key-${which}`, autocomplete: 'off', spellcheck: 'false', value: settings.getKey(which), placeholder: 'Paste your key' });
  const result = h('div', { class: 'test-result' });
  const show = h('button', { class: 'btn small', type: 'button', onclick: () => { input.type = input.type === 'password' ? 'text' : 'password'; show.textContent = input.type === 'password' ? 'Show' : 'Hide'; } }, 'Show');
  const test = h('button', { class: 'btn small', type: 'button', onclick: async () => {
    result.className = 'test-result'; result.textContent = 'Testing…'; test.disabled = true;
    try {
      const msg = which === 'fal' ? await fal.testKey(input.value.trim()) : await claude.testKey(input.value.trim());
      result.className = 'test-result ok'; result.textContent = '✓ ' + msg;
    } catch (e) { result.className = 'test-result err'; result.textContent = '✕ ' + e.message; }
    test.disabled = false;
  } }, 'Test key');
  return h('div', { class: 'field' }, h('label', { for: input.id }, label), h('div', { class: 'row' }, input, show, test), h('p', { class: 'hint' }, help), result);
}

function openSettings({ firstRun = false } = {}) {
  const prefs = settings.getPrefs();
  const model = h('input', { id: 'set-model', value: prefs.model, spellcheck: 'false', autocomplete: 'off' });
  const review = h('input', { id: 'set-review', type: 'checkbox', checked: prefs.reviewScripts });
  const height = h('input', { id: 'set-height', type: 'number', min: '1', max: '2000', value: prefs.defaultHeight });
  const d = dialog(firstRun ? 'Welcome to Forge3D' : 'Settings', h('form', { class: 'settings', method: 'dialog', onsubmit: (e) => {
    e.preventDefault();
    settings.setKey('anthropic', $('#key-anthropic', d).value);
    settings.setKey('fal', $('#key-fal', d).value);
    const hgt = Number(height.value);
    settings.setPrefs({ model: model.value.trim() || settings.DEFAULT_PREFS.model, reviewScripts: review.checked, defaultHeight: hgt >= 1 && hgt <= 2000 ? hgt : prefs.defaultHeight });
    d.close();
    toast('Settings saved.', 'ok');
    updateUI();
  } },
    firstRun ? h('p', {}, 'Forge3D uses your own API keys: fal.ai makes the 3D model from your photos, Claude edits it. Add both to get started.') : null,
    keyField('fal', 'fal.ai API key', 'From fal.ai/dashboard/keys. Used to turn images into 3D models.'),
    keyField('anthropic', 'Anthropic API key', 'From platform.claude.com. Used for “Refine with Claude”.'),
    h('p', { class: 'hint privacy' }, 'Keys are stored only in this browser (local storage for this site) and are sent only to fal.ai and Anthropic. They never go into projects or exports. On a shared computer, clear them when you are done.'),
    h('div', { class: 'field' }, h('label', { for: 'set-model' }, 'Claude model'), model),
    h('div', { class: 'field inline' }, review, h('label', { for: 'set-review' }, 'Let me review each script before it runs')),
    h('div', { class: 'field' }, h('label', { for: 'set-height' }, 'Default height for new projects (mm)'), height),
    h('div', { class: 'dialog-actions' },
      h('button', { class: 'btn', type: 'button', onclick: () => { if (confirm('Remove both API keys from this browser?')) { settings.setKey('fal', ''); settings.setKey('anthropic', ''); d.close(); toast('Keys removed.', 'ok'); } } }, 'Clear keys'),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn primary', type: 'submit' }, 'Save')),
  ));
}

async function openProjects() {
  if (state.busy) { toast('Wait for the current task to finish (or cancel it) before switching projects.'); return; }
  let projects = [];
  try { projects = await store.listProjects(); } catch (e) { toast(e.message); return; }
  const list = h('ul', { class: 'project-list' }, ...projects.map((p) => h('li', { class: p.id === state.project?.id ? 'current' : '' },
    h('button', { class: 'project-open', onclick: async () => { d.close(); const fresh = await store.getProject(p.id); if (fresh) await openProject(fresh); } },
      h('span', { class: 'pname' }, p.name),
      h('span', { class: 'pmeta' }, `${p.versions.length} version${p.versions.length === 1 ? '' : 's'} · ${new Date(p.updated).toLocaleDateString()}`)),
    h('button', { class: 'icon-btn danger', title: 'Delete project', 'aria-label': `Delete ${p.name}`, onclick: async () => {
      if (!confirm(`Delete “${p.name}” and all its versions? This cannot be undone.`)) return;
      await store.deleteProject(p).catch((e) => toast(e.message));
      d.close();
      if (p.id === state.project?.id) {
        const rest = await store.listProjects();
        await openProject(rest[0] || await createProject('My first model'));
      } else openProjects();
    } }, '🗑'))));
  const d = dialog('Projects', h('div', {},
    h('button', { class: 'btn primary wide', onclick: async () => {
      const name = prompt('Project name', `Model ${projects.length + 1}`);
      if (!name?.trim()) return;
      d.close();
      await openProject(await createProject(name.trim()));
      setTab('refs');
    } }, '+ New project'),
    list,
    h('p', { class: 'hint' }, 'Projects are saved in this browser only. Export STL/GLB files to keep copies elsewhere.')));
}

async function createProject(name) {
  const p = newProjectData(name);
  await store.saveProject(p).catch((e) => toast(e.message));
  return p;
}

async function renameProject() {
  if (!state.project) return;
  const name = prompt('Rename project', state.project.name);
  if (!name?.trim()) return;
  state.project.name = name.trim();
  await save();
  updateUI();
}

window.addEventListener('beforeunload', (e) => { if (state.busy) { e.preventDefault(); e.returnValue = ''; } });

boot().catch((e) => toast('Forge3D could not start: ' + e.message));
