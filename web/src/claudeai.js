// "Refine with Claude" inside Claude.ai: the page asks Claude through the artifact's
// `sample` capability, on the viewer's own Claude plan. No API key.
import { SYSTEM } from './prompt.js';
import { ClaudeError } from './claude.js';

let samplePromise = null;
export function getSample() {
  samplePromise ||= (async () => (window.claude?.use ? await window.claude.use('sample') : null))().catch(() => null);
  return samplePromise;
}

const FORMAT = '\n\nReply with ONLY a JSON object of the form {"reply": "…", "script": "…"} and no other text.';

export async function askForScript(messages, { signal, onProgress = () => {} } = {}) {
  const sample = await getSample();
  if (!sample) throw new ClaudeError('Claude is not available on this page. Open Forge3D from claude.ai while signed in.', 'missingKey');
  // No system prompt here: the instructions go first as a user turn the page always keeps.
  const input = [{ role: 'user', content: SYSTEM + FORMAT }, ...messages];
  input[input.length - 1] = { ...input[input.length - 1], content: input[input.length - 1].content + FORMAT };
  onProgress('Claude is thinking…');
  let value;
  try {
    value = await sample.json(input, {
      modelTier: 'complex', cache: false, signal,
      onText: ({ text }) => onProgress(`Claude is writing the script… ${text.length.toLocaleString()} characters`),
    });
  } catch (e) {
    throw mapSampleError(e);
  }
  if (!value || typeof value.reply !== 'string' || typeof value.script !== 'string') {
    throw new ClaudeError('Claude\'s reply was not in the expected format. Try sending the request again.', 'badReply');
  }
  return { reply: value.reply.trim(), script: value.script, raw: JSON.stringify(value), model: 'claude.ai', requestId: null };
}

function mapSampleError(e) {
  const code = e?.code;
  if (code === 'cancelled') return new DOMException('Cancelled', 'AbortError');
  const msg = {
    not_granted: 'Claude was not allowed for this page. Reload and choose Allow when asked.',
    sampling_disabled: 'Claude is not available for your account here.',
    not_declared: 'This page is not set up to use Claude.',
    capability_disabled: 'Claude is not available in this view.',
    capability_removed: 'Your Claude app is too old for this page. Update it and try again.',
    rate_limited: e?.reason === 'usage_limit' ? 'You have reached your Claude usage limit. Try again later.' : 'Too many requests to Claude. Wait a minute and try again.',
    session_expired: 'Your Claude session expired. Sign in again.',
    refused: 'Claude declined this request. Try rephrasing it as a concrete change to the model.',
    empty_completion: 'Claude gave an empty reply. Try a simpler request.',
    invalid_json: 'Claude\'s reply was not in the expected format (or was cut off). Try a smaller, more specific request.',
    prompt_too_large: 'The conversation is too long for Claude. Start a new project or clear the chat.',
  }[code] || `Claude had a problem (${code || 'unknown'}). Try again.`;
  return new ClaudeError(msg, code || 'api');
}

let downloadsPromise = null;
/** Saves a file through Claude.ai's downloads capability. Returns false if unavailable. */
export async function saveDownload(filename, blob) {
  downloadsPromise ||= (async () => (window.claude?.use ? await window.claude.use('downloads') : null))().catch(() => null);
  const downloads = await downloadsPromise;
  if (!downloads) return false;
  await downloads.save({ filename, data: blob });
  return true;
}
