import assert from 'node:assert/strict';
import { lookup } from 'node:dns/promises';
import { channel } from 'node:diagnostics_channel';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { probeService } from '../dist/service-probe.js';

for (const host of ['127.0.0.1', '::1']) {
  test('localhost reaches a listener bound only to ' + host, async (t) => {
    const server = createServer((_request, reply) => reply.writeHead(200).end());
    await new Promise((resolve, reject) => server.listen(0, host, resolve).once('error', reject));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const addresses = await lookup('localhost', { all: true });
    assert.ok(addresses.some(({ address }) => address === host));
    const result = await probeService('http://localhost:' + server.address().port + '/', new AbortController().signal);
    assert.deepEqual([result.reachable, result.http_status, result.error_code], [true, 200, null]);
    t.diagnostic(JSON.stringify({ host, addresses, ...result }));
  });
}

test('public and metadata addresses are rejected before starting an HTTP request', async (t) => {
  const starts = channel('http.client.request.start');
  let requests = 0;
  const observe = () => { requests++; };
  starts.subscribe(observe);
  t.after(() => starts.unsubscribe(observe));
  for (const host of ['203.0.113.1', '169.254.169.254']) {
    const result = await probeService('http://' + host + '/', new AbortController().signal);
    assert.deepEqual([result.reachable, result.http_status, result.error_code], [false, null, 'invalid']);
  }
  assert.equal(requests, 0);
  t.diagnostic('error_code=invalid outboundHttpStarts=0');
});

test('abort cancels a localhost probe waiting for response headers', async (t) => {
  const controller = new AbortController();
  const server = createServer(() => controller.abort());
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const result = await probeService('http://127.0.0.1:' + server.address().port + '/', controller.signal);
  assert.deepEqual([result.reachable, result.http_status, result.error_code], [false, null, 'timeout']);
});
