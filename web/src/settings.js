// Keys and preferences. Browsers have no keychain for web pages, so keys are kept
// in this browser's localStorage for this site only. They are sent only to
// api.anthropic.com and queue.fal.run, never logged and never put in projects.
const K = { anthropic: 'forge3d.key.anthropic', fal: 'forge3d.key.fal', prefs: 'forge3d.prefs' };

export const DEFAULT_PREFS = { model: 'claude-opus-5-5', reviewScripts: false, defaultHeight: 80, backend: 'hunyuan' };

export function getKey(which) { try { return localStorage.getItem(K[which]) || ''; } catch { return ''; } }
export function setKey(which, value) {
  const v = (value || '').trim();
  if (v) localStorage.setItem(K[which], v); else localStorage.removeItem(K[which]);
}

export function getPrefs() {
  try { return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(K.prefs) || '{}') }; } catch { return { ...DEFAULT_PREFS }; }
}
export function setPrefs(p) { localStorage.setItem(K.prefs, JSON.stringify({ ...getPrefs(), ...p })); }
