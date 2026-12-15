// Claude (Anthropic Messages API) straight from the browser with the user's own key.
import Anthropic from '@anthropic-ai/sdk';
import { SYSTEM, SCHEMA } from './prompt.js';

export class ClaudeError extends Error {
  constructor(message, kind = 'api') { super(message); this.kind = kind; }
}

const FALLBACK_PREFIXES = ['claude-opus-5', 'claude-fable-5', 'claude-sonnet-5-5', 'claude-mythos-5'];

function client(key) {
  return new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 2, timeout: 10 * 60 * 1000 });
}

/**
 * Sends the conversation and returns { reply, script, model, requestId }.
 * `messages` is [{ role: 'user'|'assistant', content: string }], ending with a user turn.
 */
export async function askForScript(key, model, messages, { signal, onProgress = () => {} } = {}) {
  if (!key) throw new ClaudeError('Add your Anthropic API key in Settings first.', 'missingKey');
  const params = {
    model,
    max_tokens: 64000,
    system: SYSTEM,
    messages,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
  };
  const useFallback = FALLBACK_PREFIXES.some((p) => model.startsWith(p));
  if (useFallback) {
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }
  let message, requestId = null;
  try {
    const stream = client(key).beta.messages.stream(params, { signal });
    let chars = 0;
    stream.on('streamEvent', (ev) => {
      if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') onProgress('Claude is thinking…');
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        chars += ev.delta.text.length;
        onProgress(`Claude is writing the script… ${chars.toLocaleString()} characters`);
      }
    });
    message = await stream.finalMessage();
    requestId = stream.request_id || null;
  } catch (e) {
    throw mapError(e);
  }
  if (message.stop_reason === 'refusal') {
    throw new ClaudeError('Claude declined this request. Try rephrasing it as a concrete change to the model.', 'refused');
  }
  if (message.stop_reason === 'max_tokens') {
    throw new ClaudeError('Claude\'s reply was cut off (too long). Try a smaller, more specific request.', 'badReply');
  }
  // Use only what the final (serving) model wrote: content after the last fallback block.
  const blocks = message.content;
  let start = 0;
  blocks.forEach((b, i) => { if (b.type === 'fallback') start = i + 1; });
  const text = blocks.slice(start).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const parsed = parseJSONObject(text);
  if (!parsed || typeof parsed.reply !== 'string' || typeof parsed.script !== 'string') {
    throw new ClaudeError('Claude\'s reply was not in the expected format. Try sending the request again.', 'badReply');
  }
  return { reply: parsed.reply.trim(), script: parsed.script, raw: text, model: message.model, requestId };
}

export function parseJSONObject(text) {
  try { return JSON.parse(text); } catch {}
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} }
  return null;
}

export function mapError(e) {
  if (e instanceof ClaudeError) return e;
  if (e instanceof Anthropic.APIUserAbortError || e?.name === 'AbortError') {
    const err = new DOMException('Cancelled', 'AbortError');
    return err;
  }
  const detail = e?.error?.error?.message || e?.message || String(e);
  if (e instanceof Anthropic.AuthenticationError) return new ClaudeError('Anthropic rejected the API key. Check it in Settings.', 'badKey');
  if (e instanceof Anthropic.PermissionDeniedError) return new ClaudeError(`Your Anthropic key is not allowed to do this: ${detail}`, 'badKey');
  if (e instanceof Anthropic.NotFoundError) return new ClaudeError(`Anthropic does not recognise the model name. Check "Claude model" in Settings. (${detail})`, 'api');
  if (e instanceof Anthropic.RateLimitError) return new ClaudeError('Anthropic is rate-limiting your key. Wait a minute and try again.', 'rate');
  if (e instanceof Anthropic.BadRequestError) {
    if (/credit balance|billing/i.test(detail)) return new ClaudeError('Your Anthropic account is out of credits. Add credit at platform.claude.com, then try again.', 'credits');
    return new ClaudeError(`Anthropic rejected the request: ${detail}`, 'api');
  }
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new ClaudeError('Claude took too long to answer. Try again.', 'network');
  if (e instanceof Anthropic.APIConnectionError) return new ClaudeError('Could not reach Anthropic. Check your internet connection (or an ad blocker blocking api.anthropic.com).', 'network');
  if (e instanceof Anthropic.InternalServerError || e?.status === 529) {
    return new ClaudeError(e?.status === 529 ? 'Claude is overloaded right now. Try again in a minute.' : `Anthropic had a server error (${e?.status}). Try again.`, 'overloaded');
  }
  if (e instanceof Anthropic.APIError) return new ClaudeError(`Anthropic returned an error${e.status ? ` (HTTP ${e.status})` : ''}: ${detail}`, 'api');
  return new ClaudeError(String(detail), 'api');
}

export async function testKey(key) {
  if (!key) throw new ClaudeError('Enter an Anthropic key first.', 'missingKey');
  try {
    await client(key).models.list({ limit: 1 });
  } catch (e) {
    throw mapError(e);
  }
  return 'Anthropic accepted the key.';
}
