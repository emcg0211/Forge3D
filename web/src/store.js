// Projects live in this browser's IndexedDB: one record per project plus a
// separate store for files (reference images, GLB versions).
const DB_NAME = 'forge3d';
let dbPromise = null;

function open() {
  dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('projects', { keyPath: 'id' });
      db.createObjectStore('files');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error('This browser would not open local storage (IndexedDB). Private browsing windows sometimes block it.'));
  });
  return dbPromise;
}

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(storageError(t.error));
    t.onabort = () => reject(storageError(t.error));
  });
}

function storageError(e) {
  if (e?.name === 'QuotaExceededError') return new Error('This browser is out of storage space for Forge3D. Delete old projects or versions and try again.');
  return new Error('Saving failed: ' + (e?.message || e));
}

const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

export const newId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

export async function listProjects() {
  const all = await tx(['projects'], 'readonly', (t) => req(t.objectStore('projects').getAll()));
  return all.sort((a, b) => b.updated - a.updated);
}

export const getProject = (id) => tx(['projects'], 'readonly', (t) => req(t.objectStore('projects').get(id)));

export function saveProject(project) {
  project.updated = Date.now();
  // Store a plain copy (no UI-only fields).
  const copy = JSON.parse(JSON.stringify(project));
  return tx(['projects'], 'readwrite', (t) => { t.objectStore('projects').put(copy); });
}

export async function deleteProject(project) {
  const fileIds = [
    ...Object.values(project.refs || {}),
    ...(project.versions || []).map((v) => v.fileId),
  ].filter(Boolean);
  return tx(['projects', 'files'], 'readwrite', (t) => {
    t.objectStore('projects').delete(project.id);
    for (const id of fileIds) t.objectStore('files').delete(id);
  });
}

export async function putFile(blob) {
  const id = newId();
  await tx(['files'], 'readwrite', (t) => { t.objectStore('files').put(blob, id); });
  return id;
}

export const getFile = (id) => tx(['files'], 'readonly', (t) => req(t.objectStore('files').get(id)));

export const deleteFile = (id) => tx(['files'], 'readwrite', (t) => { t.objectStore('files').delete(id); });

export async function requestPersistence() {
  try { if (navigator.storage?.persist) await navigator.storage.persist(); } catch {}
}
