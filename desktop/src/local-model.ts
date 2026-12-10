import { request, type IncomingMessage } from 'node:http';
import type { LocalModelBridge, LocalModelErrorCode, LocalModelMessage, LocalModelResult } from '../../shared/dist/ai.js';

const defaults = { connect: 5_000, firstByte: 180_000, idle: 120_000, total: 300_000 };
const maxFrame = 1_000_000;

export function validLocalMessages(value: unknown): value is LocalModelMessage[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return false;
  let size = 0;
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 2
      || (entry.role !== 'user' && entry.role !== 'assistant' && entry.role !== 'system')
      || typeof entry.content !== 'string' || !entry.content.trim()) return false;
    size += entry.content.length;
  }
  return size <= 60_000 && value.at(-1)?.role === 'user';
}

class LocalModelFailure extends Error {
  constructor(readonly code: LocalModelErrorCode) { super(code); }
}

function failure(error: unknown, timedOut: boolean, signal?: AbortSignal): { ok: false; error: LocalModelErrorCode } {
  if (signal?.aborted) return { ok: false, error: 'local_model_aborted' };
  if (timedOut) return { ok: false, error: 'local_model_timeout' };
  if (error instanceof LocalModelFailure) return { ok: false, error: error.code };
  const refused = (error as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED';
  return { ok: false, error: refused ? 'local_model_offline' : 'local_model_http' };
}

function open(url: URL, signal: AbortSignal, body?: string, connected?: () => void) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const call = request(url, {
      agent: false, signal, method: body ? 'POST' : 'GET',
      ...(body && { headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        Accept: 'text/event-stream' } }),
    }, resolve);
    call.once('error', reject);
    if (connected) call.once('socket', (socket) => {
      if (socket.connecting) socket.once('connect', connected);
      else connected();
    });
    call.end(body);
  });
}

function checkResponse(response: IncomingMessage) {
  if (response.statusCode === 200) return;
  response.destroy();
  throw new LocalModelFailure('local_model_http');
}

async function* frames(response: IncomingMessage, onBytes: () => void) {
  response.setEncoding('utf8');
  let pending = '';
  for await (const chunk of response) {
    onBytes();
    pending += chunk;
    let start = 0;
    for (const boundary of pending.matchAll(/\r?\n\r?\n/g)) {
      if (boundary.index - start > maxFrame) throw new LocalModelFailure('local_model_invalid');
      const lines = pending.slice(start, boundary.index).split(/\r?\n/);
      const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, ''));
      if (data.length) yield data.join('\n');
      start = boundary.index + boundary[0].length;
    }
    pending = pending.slice(start);
    if (pending.length > maxFrame) throw new LocalModelFailure('local_model_invalid');
  }
}

function tokenCount(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
}

export function createLocalModel({
  baseUrl = 'http://127.0.0.1:8082', model = 'qwen4-35b-a3b-nvfp4', timeouts = {},
}: { baseUrl?: string; model?: string; timeouts?: Partial<typeof defaults> } = {}) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password) {
    throw new Error('Local model endpoint must use loopback HTTP');
  }
  const limits = { ...defaults, ...timeouts };

  async function status(): ReturnType<LocalModelBridge['status']> {
    const timeout = AbortSignal.timeout(2_000);
    try {
      const response = await open(new URL('/v1/models', base), timeout);
      checkResponse(response);
      response.setEncoding('utf8');
      let text = '';
      for await (const chunk of response) {
        text += chunk;
        if (text.length > maxFrame) throw new LocalModelFailure('local_model_invalid');
      }
      const data: unknown = JSON.parse(text)?.data;
      return Array.isArray(data) && data.some((entry) => entry?.id === model)
        ? { ready: true, model } : { ready: false, error: 'local_model_offline' };
    } catch (error) {
      return { ready: false, error: failure(error, timeout.aborted).error };
    }
  }

  async function chat({ messages }: { messages: LocalModelMessage[] }, onDelta: (text: string) => void,
    signal: AbortSignal): Promise<LocalModelResult> {
    if (signal.aborted) return { ok: false, error: 'local_model_aborted' };
    if (!validLocalMessages(messages)) return { ok: false, error: 'local_model_invalid' };
    const started = performance.now();
    const timeout = new AbortController();
    const total = setTimeout(() => timeout.abort(), limits.total);
    let phase = setTimeout(() => timeout.abort(), limits.connect);
    function resetPhase(ms: number) {
      clearTimeout(phase);
      phase = setTimeout(() => timeout.abort(), ms);
    }
    const requestSignal = AbortSignal.any([timeout.signal, signal]);
    let response: IncomingMessage | undefined;
    try {
      response = await open(new URL('/v1/chat/completions', base), requestSignal,
        JSON.stringify({ model, messages, stream: true, temperature: 0.7, max_tokens: 2048 }),
        () => resetPhase(limits.firstByte));
      checkResponse(response);
      let reply = '';
      let usage: { prompt_tokens?: unknown; completion_tokens?: unknown } | undefined;
      let ended = false;
      for await (const frame of frames(response, () => resetPhase(limits.idle))) {
        requestSignal.throwIfAborted();
        if (frame.trim() === '[DONE]') {
          ended = true;
          break;
        }
        const chunk = JSON.parse(frame);
        if (!chunk || chunk.error) throw new LocalModelFailure('local_model_http');
        if (chunk.usage && typeof chunk.usage === 'object' && !Array.isArray(chunk.usage)) usage = chunk.usage;
        const text = chunk.choices?.[0]?.delta?.content;
        if (typeof text !== 'string' || !text) continue;
        if (reply.length + text.length > 120_000) throw new LocalModelFailure('local_model_invalid');
        reply += text;
        onDelta(text);
      }
      if (!reply.trim()) throw new LocalModelFailure('local_model_empty');
      if (!ended) throw new LocalModelFailure('local_model_http');
      return { ok: true, reply, ...(usage && { usage: {
        model, input_tokens: tokenCount(usage.prompt_tokens), output_tokens: tokenCount(usage.completion_tokens),
        duration_ms: Math.round(performance.now() - started), cost: 0, failure: null, tools: [],
      } }) };
    } catch (error) {
      return failure(error, timeout.signal.aborted, signal);
    } finally {
      clearTimeout(total);
      clearTimeout(phase);
      response?.destroy();
    }
  }

  return { status, chat };
}
