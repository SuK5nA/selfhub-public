// Chat Completions and our chat route both use data-only SSE frames.
export async function* sseData(
  body: { getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<void>;
    releaseLock(): void;
  } },
  decoder: { decode(value?: Uint8Array, options?: { stream: boolean }): string },
) {
  const reader = body.getReader();
  let pending = '';
  try {
    for (;;) {
      const result = await reader.read();
      pending += result.done ? decoder.decode() : decoder.decode(result.value, { stream: true });
      let start = 0;
      for (const boundary of pending.matchAll(/\r?\n\r?\n/g)) {
        const lines = pending.slice(start, boundary.index).split(/\r?\n/);
        const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, ''));
        if (data.length) yield data.join('\n');
        start = boundary.index + boundary[0].length;
      }
      pending = pending.slice(start);
      if (pending.length > 1_000_000) throw new Error('SSE frame is too large');
      if (result.done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
