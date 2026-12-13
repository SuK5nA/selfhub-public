import { sseData, type ModelUsage, type ThinkingLevel } from '@selfhub/shared';

export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type ModelMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; content: string; tool_call_id: string };
export type ModelTool = {
  type: 'function';
  function: { name: string; description: string; parameters: object };
};
type Chunk = {
  choices?: { delta?: { content?: string; tool_calls?: {
    index: number; id?: string; function?: { name?: string; arguments?: string };
  }[] }; finish_reason?: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  error?: unknown;
};
export class ModelFailure extends Error {
  constructor(readonly code: string, readonly retryable = false) { super(code); }
}

export type ModelConfig = {
  endpoint: URL;
  key: string;
  names: string[];
  inputRate: number;
  outputRate: number;
  maxContextTokens: number;
  maxOutputTokens: number;
  thinkingLevel: ThinkingLevel;
};

export function parseModelEndpoint(base: string): URL | undefined {
  try {
    const url = new URL(base.endsWith('/') ? base : base + '/');
    const host = url.hostname.toLowerCase();
    const local = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
    if (url.username || url.password || url.search || url.hash) return undefined;
    if (host === 'metadata.google.internal' || host.startsWith('169.254.')) return undefined;
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return undefined;
    return new URL('chat/completions', url);
  } catch {
    return undefined;
  }
}

export function getModelConfig(): ModelConfig | undefined {
  const key = process.env.MODEL_API_KEY?.trim();
  const base = process.env.MODEL_BASE_URL?.trim();
  const model = process.env.MODEL_NAME?.trim() || 'deepseek/deepseek-v4.1-flash-1017';
  if (!key || !base) return;
  const endpoint = parseModelEndpoint(base);
  if (!endpoint) return undefined;
  const fallback = process.env.MODEL_FALLBACK_NAME?.trim();
  const rate = (value?: string) => value?.trim() ? Number(value) : NaN;
  return {
    endpoint, key,
    names: fallback && fallback !== model ? [model, fallback] : [model],
    inputRate: rate(process.env.MODEL_INPUT_COST_PER_MILLION),
    outputRate: rate(process.env.MODEL_OUTPUT_COST_PER_MILLION),
    maxContextTokens: 128_000,
    maxOutputTokens: 65536,
    thinkingLevel: 'off',
  };
}

type Config = ModelConfig;

function tokenCount(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
}

export async function completeModel(
  config: Config, messages: ModelMessage[], tools: ModelTool[], signal: AbortSignal,
  emitText: (text: string) => void, record: (usage: ModelUsage) => Promise<void>,
) {
  let lastError = new ModelFailure('upstream_unavailable');
  for (const [index, model] of config.names.entries()) {
    for (let attempt = 0; attempt < (index === 0 ? 2 : 1); attempt += 1) {
      signal.throwIfAborted();
      const began = performance.now();
      const usage: ModelUsage = {
        model, input_tokens: null, output_tokens: null, duration_ms: 0, cost: null, failure: null, tools: [],
      };
      const calls = new Map<number, ToolCall>();
      let text = '';
      const timeout = AbortSignal.timeout(25_000);
      try {
        const thinkingParams = /(?:^|\/)deepseek[-/]/i.test(model)
          ? { thinking: { type: config.thinkingLevel === 'off' ? 'disabled' : 'enabled' } }
          : config.thinkingLevel !== 'off'
            ? { reasoning_effort: config.thinkingLevel }
            : {};
        const response = await fetch(config.endpoint, {
          method: 'POST', redirect: 'error',
          headers: { Authorization: 'Bearer ' + config.key, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model, messages, ...(tools.length ? { tools } : {}), stream: true,
            stream_options: { include_usage: true }, max_tokens: config.maxOutputTokens,
            ...thinkingParams,
          }),
          signal: AbortSignal.any([signal, timeout]),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new ModelFailure('upstream_http_' + response.status, response.status === 429 || response.status >= 500);
        }
        if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
          await response.body?.cancel().catch(() => {});
          throw new ModelFailure('upstream_invalid_format', true);
        }
        let done = false;
        let finishReason: string | null = null;
        for await (const data of sseData(response.body, new TextDecoder())) {
          if (data === '[DONE]') { done = true; break; }
          const chunk = JSON.parse(data) as Chunk;
          if (chunk.error) throw new ModelFailure('upstream_stream_error', true);
          const choice = chunk.choices?.[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const fragment = choice?.delta?.content;
          if (typeof fragment === 'string' && fragment) {
            text += fragment;
            if (text.length > 24_000) throw new ModelFailure('response_limit');
            emitText(fragment);
          }
          for (const item of choice?.delta?.tool_calls ?? []) {
            if (!Number.isInteger(item.index) || item.index < 0 || item.index >= 12) throw new ModelFailure('tool_limit');
            const call = calls.get(item.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
            call.id += item.id ?? '';
            call.function.name += item.function?.name ?? '';
            call.function.arguments += item.function?.arguments ?? '';
            if (call.id.length > 200 || call.function.name.length > 100 || call.function.arguments.length > 30_000) {
              throw new ModelFailure('tool_limit');
            }
            calls.set(item.index, call);
          }
          if (chunk.usage) {
            usage.input_tokens = tokenCount(chunk.usage.prompt_tokens);
            usage.output_tokens = tokenCount(chunk.usage.completion_tokens);
            const reported = chunk.usage.cost;
            if (typeof reported === 'number' && Number.isFinite(reported) && reported >= 0) {
              usage.cost = reported;
            } else if (usage.input_tokens !== null && usage.output_tokens !== null
              && Number.isFinite(config.inputRate) && config.inputRate >= 0
              && Number.isFinite(config.outputRate) && config.outputRate >= 0) {
              const estimate = (usage.input_tokens * config.inputRate + usage.output_tokens * config.outputRate) / 1_000_000;
              if (Number.isFinite(estimate)) usage.cost = estimate;
            }
          }
        }
        if (!done || (finishReason !== 'stop' && finishReason !== 'tool_calls')) throw new ModelFailure('upstream_incomplete', true);
        const toolCalls = [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call);
        if (toolCalls.some((call) => !call.id || !call.function.name) || (finishReason === 'tool_calls' && !toolCalls.length)
          || new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length) {
          throw new ModelFailure('upstream_invalid_tools', true);
        }
        usage.tools = toolCalls.map((call) => call.function.name);
        return { text, calls: toolCalls };
      } catch (error) {
        const reason = signal.aborted ? 'turn_aborted' : timeout.aborted ? 'upstream_timeout' : 'upstream_connection';
        lastError = error instanceof ModelFailure ? error : new ModelFailure(reason, !signal.aborted);
        usage.failure = lastError.code;
        if (signal.aborted || text) throw lastError;
      } finally {
        await record({ ...usage, duration_ms: Math.round(performance.now() - began) });
      }
      if (!lastError.retryable) break;
    }
  }
  throw lastError;
}
