import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createServer } from 'vite';
import { buildApp } from '../../server/src/app.ts';
import { initializeAccount } from '../../server/src/auth-password.ts';
import { PrismaClient } from '../../server/src/generated/prisma/client.js';
import configureVite from '../vite.config.ts';

async function connectReaderDevTools(profile) {
  const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
  const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  const reader = targets.find(({ type, url }) => type === 'page' && url.includes('?a5=reader'));
  assert.ok(reader, 'Edge reader tab missing from DevTools');
  const socket = new WebSocket(reader.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  return socket;
}

async function sendDevTools(socket, method, params) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error(method + ' timed out')), 3000);
    function finish(error) {
      clearTimeout(timeout);
      socket.removeEventListener('message', receive);
      if (error) reject(error);
      else resolve();
    }
    function receive({ data }) {
      const response = JSON.parse(data);
      if (response.id !== 1) return;
      if (response.error) finish(new Error(response.error.message));
      else {
        clearTimeout(timeout);
        socket.removeEventListener('message', receive);
        resolve(response.result);
      }
    }
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id: 1, method, params }));
  });
}

async function setNetworkOffline(socket, offline) {
  await sendDevTools(socket, 'Network.setBlockedURLs', { urls: offline ? ['*'] : [] });
  await sendDevTools(socket, 'Network.emulateNetworkConditions', {
    offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  });
}

function markReader() {
  const NativeSocket = globalThis.WebSocket;
  globalThis.WebSocket = class extends NativeSocket {
    constructor(url, ...protocols) {
      const target = new URL(url);
      if (target.pathname === '/api/events/stream') target.searchParams.set('reader', '1');
      super(target, ...protocols);
      if (target.pathname === '/api/events/stream') globalThis.testReaderSocket = this;
    }
  };
  const fetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    if (!String(url).startsWith('/api/')) return fetch(url, options);
    const headers = new Headers(options?.headers);
    headers.set('x-test-reader', '1');
    return fetch(url, { ...options, headers });
  };
}

async function browserChecks(password) {
  const checks = [];
  const assert = (condition, message) => { if (!condition) throw new Error(message); };
  const wait = async (check, message) => {
    const deadline = performance.now() + 6000;
    while (performance.now() < deadline) {
      if (check()) return;
      await new Promise((done) => setTimeout(done, 15));
    }
    throw new Error(message);
  };
  const click = async (tab, text) => {
    const find = () => [...tab.document.querySelectorAll('button, nav a')]
      .find((element) => (element.querySelector('strong') ?? element).textContent.trim() === text && !element.disabled);
    await wait(find, 'Missing control: ' + text);
    find().click();
  };
  const fill = (tab, selector, value) => {
    const field = tab.document.querySelector(selector);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value);
    field.dispatchEvent(new tab.Event('input', { bubbles: true }));
  };
  const say = (tab, text) => tab.document.body?.textContent.includes(text);
  const login = async (tab) => {
    await wait(() => tab.document.querySelector('#password'), 'Login input missing');
    fill(tab, '#password', password);
    await click(tab, '登录');
  };
  const create = async (tab, title) => {
    await click(tab, '新建笔记');
    await wait(() => tab.document.querySelector('#note-title'), 'Editor missing');
    fill(tab, '#note-title', title);
    fill(tab, '.note-editor textarea', '验收正文');
    await click(tab, '保存笔记');
    await wait(() => tab.document.querySelector('.note-detail h1')?.textContent === title, 'Writer did not save');
    await click(tab, '返回笔记列表');
  };
  const fixture = async (command) => {
    const response = await fetch('/api/__sync_test/' + command, { method: 'POST' });
    assert(response.ok, 'Fixture failed: ' + command + ' ' + await response.text());
  };
  const reader = open('/notes?a5=reader');
  let writer;
  try {
    await login(reader);
    await wait(() => say(reader, '笔记已同步。'), 'Reader initial sync failed');
    writer = open('/notes');
    await wait(() => say(writer, '笔记已同步。'), 'Writer initial sync failed');
    await create(writer, '首次双标签同步');
    await wait(() => say(reader, '首次双标签同步'), 'Reader did not receive first note');

    await fixture('drop');
    await wait(() => say(reader, '实时同步已断开，正在重连'), 'Missing WebSocket error status');
    await create(writer, '断线期间新增');
    assert(!say(reader, '断线期间新增'), 'Reader updated before reconnect');
    await fixture('resume');
    await wait(() => say(reader, '断线期间新增') && say(reader, '实时同步已连接。'), 'WebSocket reconnect did not catch up');
    checks.push('drop → reconnect → missed note visible');

    const oldSocket = reader.testReaderSocket;
    assert(oldSocket.readyState === reader.WebSocket.OPEN, 'Fault injection requires an open WebSocket');
    oldSocket.dispatchEvent(new reader.Event('error'));
    await wait(() => say(reader, '实时同步已断开，正在重连'), 'Missing error-only reconnect status');
    await wait(() => reader.testReaderSocket !== oldSocket && say(reader, '实时同步已连接。'),
      'WebSocket stayed on the original connection after an error without a close event');
    checks.push('error without close → new WebSocket connected');

    await fixture('mute');
    await create(writer, '切回前台补拉');
    assert(!say(reader, '切回前台补拉'), 'Reader got a muted notification');
    Object.defineProperty(reader.document, 'visibilityState', { configurable: true, value: 'visible' });
    reader.document.dispatchEvent(new reader.Event('visibilitychange'));
    await wait(() => say(reader, '切回前台补拉'), 'Foreground did not pull events');
    delete reader.document.visibilityState;
    await fixture('unmute');
    checks.push('visibilitychange → missed note visible');

    const firstNote = '首次双标签同步';
    const details = () => reader.document.querySelector('.note-detail');
    await click(reader, firstNote);
    await wait(() => details()?.textContent.includes('验收正文'), 'Reader did not load note to cache');
    await click(reader, '返回笔记列表');
    await wait(() => reader.document.querySelector('.note-result'), 'Reader list missing before network loss');
    reader.history.replaceState(reader.history.state, '', '/notes?a5=reader');
    await fixture('offline');
    await wait(() => say(reader, '离线，仅可查看。'), 'Offline status missing');
    const disabled = (label) => [...reader.document.querySelectorAll('button')]
      .find((element) => element.textContent.trim() === label)?.disabled;
    const onlineRequestFailed = await reader.eval("fetch('/api/health', { cache: 'no-store' }).then(() => false, () => true)");
    assert(onlineRequestFailed && !reader.navigator.onLine, 'Edge did not block actual HTTP');
    assert(disabled('新建笔记') && say(reader, '切回前台补拉'), 'Offline write guard or displayed list missing');
    await click(reader, firstNote);
    await wait(() => details()?.textContent.includes('验收正文'), 'Cached detail did not open with HTTP blocked');
    assert(disabled('编辑笔记') && disabled('删除笔记'), 'Offline detail enabled a write control');
    await click(reader, '返回笔记列表');
    await click(reader, '切回前台补拉');
    await wait(() => say(reader, '这条笔记尚未缓存，联网后可查看。'), 'Uncached detail lacked an offline message');
    await click(reader, '返回笔记列表');
    checks.push('Edge network offline → HTTP blocked, cached list/detail readable, writes disabled, uncached detail reported');
    await fixture('write-while-offline');
    assert(!say(reader, '上线后补拉'), 'Offline reader received an update');
    await fixture('online');
    await wait(() => say(reader, '上线后补拉') && say(reader, '实时同步已连接。'), 'Online event did not catch up');
    checks.push('offline → online → missed note visible');

    await fixture('expire');
    await wait(() => say(reader, '实时同步已断开，正在重连'), 'Token close status missing');
    await wait(() => say(reader, '实时同步已连接。'), 'Token refresh did not reconnect');
    await create(writer, '续期后自动同步');
    await wait(() => say(reader, '续期后自动同步'), 'Renewed connection did not receive notes');
    checks.push('4401 → refresh 200 → WebSocket notifications resumed');

    reader.history.replaceState(reader.history.state, '', '/notes?a5=reader');
    reader.location.reload();
    await wait(() => say(reader, '笔记已同步。') && say(reader, '续期后自动同步'), 'Reloaded reader did not subscribe');
    await create(writer, '刷新后自动同步');
    await wait(() => say(reader, '刷新后自动同步'), 'Reloaded reader did not receive updates');
    checks.push('reload → dual-tab notifications resumed');

    await fixture('expire-session');
    await click(reader, '同步笔记');
    await wait(() => say(reader, '登录已失效，请重新登录。'), 'Expired session did not return to login');
    await login(reader);
    await wait(() => say(reader, '笔记') && reader.location.pathname === '/notes', 'Login did not return to notes');
    await click(reader, '同步状态');
    await wait(() => reader.document.querySelector('.sync-status'), 'Sync status did not open');
    const values = [...reader.document.querySelectorAll('.sync-status dd')].map((element) => element.textContent);
    assert(values.join('|') === '尚未同步|尚未同步|无', 'Sync state leaked into new login: ' + values.join('|'));
    await fixture('resume');
    await click(reader, '笔记');
    await wait(() => say(reader, '笔记已同步。'), 'New session did not pull events');
    checks.push('login → 尚未同步|尚未同步|无 → GET events after=0');
    await report({ checks });
  } catch (error) {
    await report({ checks, error: error.message });
  } finally {
    reader?.close();
    writer?.close();
  }

  async function report(result) {
    await fetch('/api/__sync_test/result', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result),
    });
  }
}

test('A5 WebSocket 重连、离线只读、补拉与重新登录', { timeout: 50_000 }, async (t) => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  const schema = 'a5_sync_' + randomBytes(8).toString('hex');
  url.searchParams.set('schema', schema);
  process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');
  const db = new PrismaClient({ datasourceUrl: url.toString() });
  const app = buildApp({ logger: false, db });
  const password = randomBytes(24).toString('hex');
  const profile = await mkdtemp(join(tmpdir(), 'selfhub-edge-'));
  let vite;
  let browser;
  let devTools;
  let timeout;
  const { resolve: report, promise: result } = Promise.withResolvers();
  const pulls = [];
  const refreshes = [];
  let reader;
  let muted = false;
  let rejectSession = false;
  let pauseStream = false;
  let beforeRelogin = 0;
  let writerAuthorization;
  try {
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: url.toString() },
    });
    assert.equal(await initializeAccount(db, password), true);
    app.addHook('onRequest', async (request, reply) => {
      if (request.method === 'POST' && request.url === '/api/actions/note.create' && !request.headers['x-test-reader']) {
        writerAuthorization = request.headers.authorization;
      }
      if (pauseStream && request.url === '/api/events/stream?reader=1') return reply.code(503).send();
      if (!rejectSession || request.headers['x-test-reader'] !== '1') return;
      if (request.url === '/api/auth/refresh' || request.url.startsWith('/api/events?')) {
        if (request.url === '/api/auth/refresh') rejectSession = false;
        return reply.code(401).send();
      }
    });
    app.addHook('onSend', async (request, reply, payload) => {
      if (request.headers['x-test-reader'] !== '1') return;
      if (request.url === '/api/auth/refresh') refreshes.push(reply.statusCode);
      if (request.url.startsWith('/api/events?')) {
        const cursor = new URL(request.url, 'http://localhost').searchParams.get('after');
        const next = typeof payload === 'string' ? JSON.parse(payload)?.data?.next_after : undefined;
        pulls.push({ cursor, status: reply.statusCode, next });
      }
    });
    app.post('/api/__sync_test/:command', async (request, reply) => {
      switch (request.params.command) {
        case 'drop':
          pauseStream = true;
          reader.terminate();
          break;
        case 'mute': muted = true; break;
        case 'unmute': muted = false; break;
        case 'offline':
          devTools = await connectReaderDevTools(profile);
          await sendDevTools(devTools, 'Network.enable');
          await setNetworkOffline(devTools, true);
          break;
        case 'online':
          await setNetworkOffline(devTools, false);
          devTools.close();
          devTools = undefined;
          break;
        case 'write-while-offline': {
          assert.ok(writerAuthorization);
          const created = await app.inject({
            method: 'POST', url: '/api/actions/note.create',
            headers: { authorization: writerAuthorization },
            payload: { title: '上线后补拉', blocks: [] },
          });
          assert.equal(created.statusCode, 200);
          break;
        }
        case 'expire': reader.close(4401); break;
        case 'expire-session':
          beforeRelogin = pulls.length;
          rejectSession = pauseStream = true;
          break;
        case 'resume': pauseStream = false; break;
        case 'result': report(request.body); break;
        default: return reply.code(404).send();
      }
      return reply.code(204).send();
    });
    const upstream = await app.listen({ host: '127.0.0.1', port: 0 });
    app.websocketServer.on('connection', (socket, request) => {
      if (request.url !== '/api/events/stream?reader=1') return;
      reader = socket;
      const send = socket.send.bind(socket);
      socket.send = (data, ...args) => { if (!muted || data !== 'notes.changed') send(data, ...args); };
    });
    const viteConfig = configureVite({ command: 'serve', mode: 'development' });
    const proxy = viteConfig.server.proxy;
    vite = await createServer({
      ...viteConfig,
      configFile: false,
      cacheDir: join(profile, 'vite-cache'),
      root: resolve('../web'),
      logLevel: 'silent',
      plugins: [...viteConfig.plugins, {
        name: 'selfhub-sync-test',
        configureServer(server) {
          server.middlewares.use('/__sync_test', (_request, response) => {
            response.setHeader('Content-Type', 'text/html; charset=utf-8');
            response.end('<!doctype html><script>(' + browserChecks + ')(' + JSON.stringify(password) + ')</script>');
          });
        },
        transformIndexHtml: {
          order: 'pre',
          handler(html, { originalUrl }) {
            if (!originalUrl?.includes('?a5=reader')) return html;
            return html.replace('<head>', '<head><script>(' + markReader + ')()</script>');
          },
        },
      }],
      server: {
        ...viteConfig.server, port: 45173, strictPort: false, host: '127.0.0.1',
        proxy: { '/api/events/stream': { ...proxy['/api/events/stream'], target: upstream }, '/api': upstream },
      },
    });
    await vite.listen();
    const executable = process.env.SELFHUB_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
    browser = spawn(executable, [
      '--headless=new', '--no-first-run', '--disable-popup-blocking', '--disable-background-timer-throttling',
      '--user-data-dir=' + profile, '--remote-debugging-port=0', '--window-size=1280,800',
      vite.resolvedUrls.local[0] + '__sync_test',
    ], { windowsHide: true, stdio: 'ignore' });
    browser.once('error', (error) => report({ error: error.message, checks: [] }));
    timeout = setTimeout(() => report({ error: 'Edge checks timed out', checks: [] }), 40_000);
    const response = await result;
    response.checks.forEach((check) => t.diagnostic(check));
    pulls.forEach(({ cursor, status, next }) => t.diagnostic('GET /api/events?after=' + cursor + ' → ' + status + (next ? ' next_after=' + next : '')));
    t.diagnostic('Reader POST /api/auth/refresh → ' + refreshes.join(', '));
    assert.equal(response.error, undefined);
    assert.deepEqual(refreshes, [401, 200, 200, 401]);
    assert.ok(pulls.some(({ cursor, status, next }) => cursor !== '0' && status === 200 && BigInt(next) > BigInt(cursor)));
    assert.ok(pulls.slice(beforeRelogin).some(({ status }) => status === 401));
    assert.ok(pulls.slice(beforeRelogin).some(({ cursor, status }) => cursor === '0' && status === 200));
  } finally {
    clearTimeout(timeout);
    devTools?.close();
    if (browser?.pid && browser.exitCode === null) {
      const exited = new Promise((done) => browser.once('exit', done));
      browser.kill();
      await Promise.race([exited, delay(2000)]);
    }
    for (const client of app.websocketServer?.clients ?? []) client.terminate();
    await vite?.close();
    await app.close();
    try {
      // The generated name contains only letters, digits and underscores.
      await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    } finally {
      await db.$disconnect();
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
});

test('P2-2c Edge 断网冷启动笔记只读，联网恢复且 401 清缓存', { timeout: 40_000 }, async (t) => {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  const schema = 'offline_test_' + randomBytes(8).toString('hex');
  url.searchParams.set('schema', schema);
  process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');
  const db = new PrismaClient({ datasourceUrl: url.toString() });
  const app = buildApp({ logger: false, db, connectorPoll: false });
  const profile = await mkdtemp(join(tmpdir(), 'selfhub-edge-offline-'));
  const password = randomBytes(24).toString('base64url');
  let browser;
  let socket;
  let expire = false;
  const staticRoot = join(profile, 'static');
  const load = (name) => readFile(join(staticRoot, name));
  const noteTitle = 'P2-2c 离线笔记';
  const timeout = 7000;
  async function until(action, label) {
    const end = performance.now() + timeout;
    do {
      try {
        const value = await action();
        if (value) return value;
      } catch { /* The tab may be between navigations. */ }
      await delay(80);
    } while (performance.now() < end);
    throw Error(label);
  }
  try {
    execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', staticRoot, '--emptyOutDir'], {
      cwd: resolve('../web'), env: { ...process.env, NODE_ENV: 'production' },
    });
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: url.toString() },
    });
    await initializeAccount(db, password);
    app.addHook('onRequest', async (request, reply) => {
      if (expire && request.url === '/api/auth/refresh') return reply.code(401).send();
    });
    app.get('/*', async (request, reply) => {
      const path = new URL(request.url, 'http://localhost').pathname;
      const file = path === '/notes' || path.startsWith('/notes/') || path === '/login' ? 'index.html' : path.slice(1);
      const types = { js: 'text/javascript', css: 'text/css', html: 'text/html', png: 'image/png', webmanifest: 'application/manifest+json' };
      if (!/^(?:(?:assets|icons)\/)?[\w.-]+\.(?:js|css|html|png|webmanifest)$/.test(file)) return reply.code(404).send();
      const result = await load(file).catch(() => undefined);
      if (!result) return reply.code(404).send();
      return reply.type(types[file.split('.').at(-1)]).send(result);
    });
    const seeded = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } });
    assert.equal(seeded.statusCode, 200);
    const created = await app.inject({ method: 'POST', url: '/api/actions/note.create',
      headers: { authorization: 'Bearer ' + seeded.json().data.accessToken },
      payload: { title: noteTitle, blocks: [{ block_id: '01M99VC0PJMR98GAYRV890NGC2', type: 'text', text: '冷启动仍可查看的正文' }] } });
    assert.equal(created.statusCode, 200);
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    browser = spawn(process.env.SELFHUB_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      ['--headless=new', '--no-first-run', '--user-data-dir=' + profile, '--remote-debugging-port=0', origin + '/login?a5=reader'],
      { windowsHide: true, stdio: 'ignore' });
    socket = await until(() => connectReaderDevTools(profile), 'Edge tab did not start');
    const evaluate = async (expression) => {
      const result = await sendDevTools(socket, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error('Browser evaluation failed');
      return result.result.value;
    };
    const click = (text) => evaluate('(() => {const button = [...document.querySelectorAll("button")].find((node) => !node.disabled && node.textContent.trim().startsWith('
      + JSON.stringify(text) + ')); button?.click(); return Boolean(button);})()');
    await until(() => evaluate('Boolean(document.querySelector("#password"))'), 'Login form missing');
    await evaluate('document.querySelector("#password").value=' + JSON.stringify(password) + ';true');
    await click('登录');
    await until(() => click(noteTitle), 'Seeded note did not appear');
    await until(() => evaluate('document.querySelector(".note-detail")?.textContent.includes("冷启动仍可查看的正文")'), 'Seeded detail not displayed');
    await until(() => evaluate('Boolean(navigator.serviceWorker.controller) && Boolean(JSON.parse(localStorage.getItem("selfhub.offline.v1"))?.details.length)'), 'Cache or service worker missing');
    await sendDevTools(socket, 'Network.enable');
    await sendDevTools(socket, 'Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await sendDevTools(socket, 'Page.reload', {});
    await until(() => evaluate('document.body.textContent.includes("离线缓存，只读") && document.querySelector(".note-detail")?.textContent.includes("冷启动仍可查看的正文")'), 'Cold reload did not restore cached detail');
    assert.equal(await evaluate('[...document.querySelectorAll("button")].filter(b => /编辑笔记|删除笔记|同步笔记/.test(b.textContent)).every(b => b.disabled)'), true);
    await click('返回笔记列表');
    await until(() => evaluate('Boolean(document.querySelector(".note-result"))'), 'Cached list not displayed');
    assert.equal(await evaluate('[...document.querySelectorAll("button")].find(b => b.textContent === "新建笔记")?.disabled'), true);
    await sendDevTools(socket, 'Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await until(() => evaluate('document.body.textContent.includes("实时同步已连接")'), 'Reconnect did not restore session');
    expire = true;
    await sendDevTools(socket, 'Page.reload', {});
    await until(() => evaluate('Boolean(document.querySelector("#password"))'), '401 did not open login');
    assert.equal(await evaluate('localStorage.getItem("selfhub.offline.v1")'), null);
    t.diagnostic('Edge offline reload → cached detail and list; writes disabled → reconnect → refresh 401 clears cache');
  } finally {
    socket?.close();
    if (browser?.pid && browser.exitCode === null) browser.kill();
    for (const peer of app.websocketServer?.clients ?? []) peer.terminate();
    await app.close();
    try { await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); } finally { await db.$disconnect(); }
    await rm(profile, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
});
