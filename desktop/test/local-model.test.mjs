import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createLocalModel, validLocalMessages } from '../dist/local-model.js';

const model = 'qwen4-35b-a3b-nvfp4';
const messages = [{ role: 'user', content: '你好' }];
const frame = (value) => 'data: ' + JSON.stringify(value) + '\r\n\r\n';
const delta = (content) => frame({ choices: [{ delta: { content } }] });
const done = 'data: [DONE]\r\n\r\n';

async function fixture(t, handler, options) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return createLocalModel({ baseUrl: 'http://127.0.0.1:' + server.address().port, ...options });
}

test('checks availability of the configured model', async (t) => {
  let found = true;
  const local = await fixture(t, (request, response) => {
    assert.equal(request.method, 'GET');
    assert.equal(request.url, '/v1/models');
    response.end(JSON.stringify({ data: [{ id: found ? model : 'other' }] }));
  });
  assert.deepEqual(await local.status(), { ready: true, model });
  found = false;
  assert.deepEqual(await local.status(), { ready: false, error: 'local_model_offline' });
  assert.throws(() => createLocalModel({ baseUrl: 'https://example.invalid' }), /loopback HTTP/);
});

test('streams split UTF-8 text, discards reasoning, returns optional usage, and sends no tools', async (t) => {
  const chunks = [];
  let sent;
  const local = await fixture(t, async (request, response) => {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of request.setEncoding('utf8')) body += chunk;
    sent = JSON.parse(body);
    response.setHeader('Content-Type', 'text/event-stream');
    const output = Buffer.from(frame({ choices: [{ delta: { reasoning_content: '隐藏' } }] }) + delta('本地'));
    const split = output.indexOf(Buffer.from('本')) + 1;
    response.write(output.subarray(0, split));
    const tail = Buffer.from(delta('回答') + frame({ usage: { prompt_tokens: 12, completion_tokens: 8 } }) + done);
    setImmediate(() => response.end(Buffer.concat([output.subarray(split), tail])));
  });
  const result = await local.chat({ messages }, (text) => chunks.push(text), new AbortController().signal);
  assert.deepEqual(sent, { model, messages, stream: true, temperature: 0.7, max_tokens: 2048 });
  assert.deepEqual(chunks, ['本地', '回答']);
  assert.deepEqual(result, {
    ok: true, reply: '本地回答',
    usage: { model, input_tokens: 12, output_tokens: 8, duration_ms: result.usage?.duration_ms,
      cost: 0, failure: null, tools: [] },
  });
  assert.ok(Number.isInteger(result.usage.duration_ms));
});

test('stopping a live stream closes the connection and returns local_model_aborted', async (t) => {
  let closed;
  const local = await fixture(t, (_, response) => {
    closed = once(response, 'close');
    response.write(delta('部分'));
  });
  const controller = new AbortController();
  const result = await local.chat({ messages }, () => controller.abort(), controller.signal);
  assert.deepEqual(result, { ok: false, error: 'local_model_aborted' });
  await closed;
});

for (const phase of ['firstByte', 'idle', 'total']) {
  test('returns local_model_timeout for ' + phase, async (t) => {
    const local = await fixture(t, (_, response) => {
      if (phase === 'idle') response.write(delta('开始'));
    }, { timeouts: { firstByte: 1000, idle: 1000, total: 1000, [phase]: 50 } });
    const result = await local.chat({ messages }, () => {}, new AbortController().signal);
    assert.deepEqual(result, { ok: false, error: 'local_model_timeout' });
  });
}

test('reports HTTP, incomplete, empty and oversized replies without accepting them', async (t) => {
  const cases = [
    [503, '', 'local_model_http'],
    [200, delta('部分'), 'local_model_http'],
    [200, done, 'local_model_empty'],
    [200, delta('a'.repeat(120_001)) + done, 'local_model_invalid'],
    [200, delta('ok') + done, null],
  ];
  let index = 0;
  const local = await fixture(t, (_, response) => {
    const [status, body] = cases[index++];
    response.writeHead(status).end(body);
  });
  for (const [, , error] of cases) {
    const result = await local.chat({ messages }, () => {}, new AbortController().signal);
    assert.deepEqual(result, error ? { ok: false, error } : { ok: true, reply: 'ok' });
  }
});

test('reports an offline endpoint and rejects malformed messages before connecting', async () => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const local = createLocalModel({ baseUrl: 'http://127.0.0.1:' + server.address().port });
  server.close();
  await once(server, 'close');
  const signal = new AbortController().signal;
  assert.deepEqual(await local.status(), { ready: false, error: 'local_model_offline' });
  assert.deepEqual(await local.chat({ messages }, () => {}, signal), { ok: false, error: 'local_model_offline' });
  for (const invalid of [[], Array(21).fill(messages[0]), [{ role: 'tool', content: 'x' }],
    [{ role: 'user', content: 'a'.repeat(60_001) }], [{ role: 'assistant', content: 'x' }]]) {
    assert.equal(validLocalMessages(invalid), false);
    assert.deepEqual(await local.chat({ messages: invalid }, () => {}, signal),
      { ok: false, error: 'local_model_invalid' });
  }
});
