import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createHttp } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createServer as createVite } from 'vite';
import { buildApp } from '../../server/src/app.ts';
import { initializeAccount } from '../../server/src/auth-password.ts';
import { PrismaClient } from '../../server/src/generated/prisma/client.js';
import viteConfig from '../vite.config.ts';

const titles = ['联系陈老师', '整理会议纪要', '购买打印纸'];
const noteBody = '今天要' + titles.join('、') + '。';

async function waitFor(check, description) {
  for (let elapsed = 0; elapsed < 150; elapsed += 1) {
    try {
      const result = await check();
      if (result) return result;
    } catch { /* Browser may still be starting. */ }
    await delay(70);
  }
  throw new Error(description);
}

function command(socket, counter, limit) {
  return (method, params) => new Promise((resolveCommand, reject) => {
    const id = ++counter.id;
    const timer = setTimeout(() => done(new Error(method + ' timed out')), limit);
    function done(error, result) {
      clearTimeout(timer);
      socket.removeEventListener('message', receive);
      if (error) reject(error);
      else resolveCommand(result);
    }
    function receive({ data }) {
      const message = JSON.parse(data);
      if (message.id === id) done(message.error, message.result);
    }
    socket.addEventListener('message', receive);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function flow(password, realModel) {
  const until = async (check, label, limit = 10_500) => {
    const deadline = Date.now() + limit;
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await new Promise((done) => setTimeout(done, 70));
    }
    throw new Error(label);
  };
  const findButton = (label, scope = document) => Array.from(scope.querySelectorAll('button'))
    .find((element) => element.textContent.trim() === label && !element.disabled);
  const click = async (label, scope) => (await until(() => findButton(label, scope), 'Missing button: ' + label)).click();
  const link = async (path) => (await until(() => document.querySelector('nav a[href="' + path + '"]'), 'Missing nav: ' + path)).click();
  const fill = async (selector, text) => {
    const input = await until(() => document.querySelector(selector), 'Missing input: ' + selector);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  await fill('#password', password);
  await click('登录');
  await link('/notes');
  await until(() => document.body.textContent.includes('实时同步已连接'), 'WebSocket not ready');
  await click('新建笔记');
  await fill('#note-title', '今天的安排');
  await fill('.note-editor textarea', '今天要联系陈老师、整理会议纪要、购买打印纸。');
  await click('保存笔记');
  await until(() => document.querySelector('.note-detail h1')?.textContent === '今天的安排', 'Note did not save');
  await link('/ai');
  await fill('#ai-prompt', '把这条笔记整理成三条待办');
  await click('发送');
  await until(() => {
    const error = document.querySelector('.ai-panel [role=alert]');
    if (error) throw new Error(error.textContent);
    return document.querySelectorAll('.chat-message').length >= 2 && Boolean(findButton('新会话'));
  }, 'AI reply missing', realModel ? 125_000 : 10_500);
  const tools = Array.from(document.querySelectorAll('.chat-tools li'));
  if (tools.filter((row) => row.textContent.includes('task.create · 已执行')).length !== 3) {
    throw new Error('Expected three successful task.create calls');
  }
  if (!realModel && tools.length !== 4) throw new Error('Expected four tool calls');
  await link('/tasks');
  await until(() => document.querySelectorAll('.task-row').length === 3, 'Three tasks did not appear');
  await link('/activity');
  const filter = await until(() => document.querySelector('.workspace-heading select'), 'Missing actor filter');
  filter.value = 'ai';
  filter.dispatchEvent(new Event('change', { bubbles: true }));
  const rows = () => Array.from(document.querySelectorAll('.audit-row'))
    .filter((element) => element.textContent.includes('AI · task.created'));
  const target = await until(() => rows().length === 3 && rows()[0], 'AI events missing');
  const undoneTitle = target.querySelector('p').textContent;
  await click('撤销', target);
  await until(() => rows().some((element) => element.querySelector('p').textContent === undoneTitle
    && element.textContent.includes('已撤销')), 'Undo not visible');
  await link('/tasks');
  await until(() => document.querySelectorAll('.task-row').length === 2, 'Undo not reflected in task list');
  await link('/ai');
  const picker = await until(() => document.querySelector('select[aria-label="历史会话"] option:nth-child(2)'), 'Missing persisted session');
  picker.parentElement.value = picker.value;
  picker.parentElement.dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => document.querySelectorAll('.chat-message').length >= 2
    && document.body.textContent.includes('模型用量'), 'Persisted conversation missing');
  return 'note → read → three AI writes → actor filter → undo → two tasks → persisted chat and usage';
}

const realModel = process.env.SELFHUB_REAL_MODEL === '1';
test('A6–A8 Edge and model tools against an isolated local database', { timeout: realModel ? 180_000 : 60_000 }, async (t) => {
  if (realModel) {
    assert.ok(process.env.MODEL_API_KEY?.trim() && process.env.MODEL_BASE_URL?.trim(), 'Set local model credentials first');
  }
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  const schema = 'a6_flow_' + randomBytes(8).toString('hex');
  url.searchParams.set('schema', schema);
  const password = randomBytes(24).toString('hex');
  process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');
  if (!realModel) {
    process.env.MODEL_API_KEY = randomBytes(32).toString('hex');
    process.env.MODEL_NAME = 'local-openai-fixture';
    delete process.env.MODEL_FALLBACK_NAME;
  }
  const profile = await mkdtemp(join(tmpdir(), 'selfhub-a6-edge-'));
  const db = new PrismaClient({ datasourceUrl: url.toString() });
  const app = buildApp({ logger: false, db });
  const childEnv = { ...process.env };
  delete childEnv.MODEL_API_KEY;
  delete childEnv.AUTH_JWT_SECRET;
  delete childEnv.DATABASE_URL;
  let phase = 0;
  let upstreamError;
  const model = createHttp(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      assert.ok(request.headers.authorization === 'Bearer ' + process.env.MODEL_API_KEY);
      let body = '';
      for await (const chunk of request) body += chunk;
      const { messages, tools } = JSON.parse(body);
      assert.ok(tools.every(({ function: value }) => !value.name.startsWith('chat__')));
      const last = messages.at(-1);
      const frame = (data) => response.write('data: ' + JSON.stringify(data) + '\n\n');
      if (phase++ === 0) {
        response.writeHead(503).end();
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const call = (index, name, args) => ({
        index, id: 'call_' + phase + '_' + index, function: { name, arguments: JSON.stringify(args) },
      });
      if (phase === 2) {
        const content = messages[0].content;
        assert.ok(content.includes(noteBody));
        const data = JSON.parse(content.slice(content.lastIndexOf('\n') + 1));
        assert.equal(data.selected_note, data.notes[0].id);
        frame({ choices: [{ delta: { tool_calls: [call(0, 'note__read', { id: data.selected_note })] }, finish_reason: 'tool_calls' }] });
      } else if (phase === 3) {
        assert.equal(last.role, 'tool');
        assert.ok(last.content.includes(noteBody));
        frame({ choices: [{ delta: { tool_calls: titles.map((title, index) => call(index, 'task__create', { title })) }, finish_reason: 'tool_calls' }] });
      } else {
        assert.equal(phase, 4);
        assert.equal(messages.slice(-3).filter(({ role, content }) => role === 'tool' && JSON.parse(content).ok).length, 3);
        frame({ choices: [{ delta: { content: '已整理三条' } }] });
        frame({ choices: [{ delta: { content: '待办' }, finish_reason: 'stop' }] });
      }
      frame({ choices: [], usage: { prompt_tokens: 250, completion_tokens: 40, cost: 0.001 } });
      response.end('data: [DONE]\n\n');
    } catch (error) {
      upstreamError = error;
      response.destroy();
    }
  });
  let vite;
  let browser;
  let socket;
  try {
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env: { ...childEnv, DATABASE_URL: url.toString() },
    });
    await initializeAccount(db, password);
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    if (!realModel) {
      await new Promise((done) => model.listen(0, '127.0.0.1', done));
      process.env.MODEL_BASE_URL = 'http://127.0.0.1:' + model.address().port + '/v1';
    }
    vite = await createVite({
      ...viteConfig, configFile: false, root: resolve('../web'), cacheDir: join(profile, 'vite-cache'), logLevel: 'silent',
      server: { host: '127.0.0.1', port: 45179, strictPort: false,
        proxy: { '/api/events/stream': { target: address, ws: true }, '/api': address } },
    });
    await vite.listen();
    const executable = process.env.SELFHUB_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
    browser = spawn(executable, ['--headless=new', '--no-first-run', '--remote-debugging-port=0',
      '--user-data-dir=' + profile, new URL('/login', vite.resolvedUrls.local[0]).href],
    { stdio: 'ignore', windowsHide: true, env: childEnv });
    browser.on('error', () => {});
    const target = await waitFor(async () => {
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/);
      const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      return pages.find(({ type, url }) => type === 'page' && url.includes('/login'));
    }, 'Could not open test browser');
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((done, fail) => {
      socket.addEventListener('open', done, { once: true });
      socket.addEventListener('error', fail, { once: true });
    });
    const send = command(socket, { id: 0 }, realModel ? 150_000 : 40_000);
    await waitFor(async () => (await send('Runtime.evaluate', {
      expression: "document.readyState === 'complete' && Boolean(document.querySelector('#password'))",
      returnByValue: true,
    })).result.value, 'Login form did not load');
    const result = await send('Runtime.evaluate', {
      expression: '(' + flow + ')(' + JSON.stringify(password) + ',' + realModel + ')', awaitPromise: true, returnByValue: true,
    });
    assert.ifError(upstreamError);
    assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
    t.diagnostic(result.result.value);
    const created = await db.event.findMany({ where: { kind: 'task.created', actor: 'ai' } });
    assert.equal(created.length, 3);
    const undone = await db.event.findFirstOrThrow({ where: { kind: 'task.undone', actor: 'user' } });
    assert.ok(created.some(({ seq, subjectId }) => seq === undone.undoesSeq && subjectId === undone.subjectId));
    const task = await db.item.findUniqueOrThrow({ where: { id: undone.subjectId } });
    assert.equal(task.version, 2);
    assert.ok(task.deletedAt);
    assert.equal(await db.item.count({ where: { type: 'task', deletedAt: null } }), 2);
    assert.equal(await db.chatThread.count(), 1);
    assert.equal(await db.chatMessage.count(), 2);
    assert.ok(await db.modelUsage.count({ where: { failure: null } }) > 0);
    if (!realModel) {
      assert.equal(await db.modelUsage.count(), 4);
      assert.equal(await db.modelUsage.count({ where: { failure: 'upstream_http_503' } }), 1);
      assert.equal(await db.modelUsage.count({ where: { inputTokens: 250, outputTokens: 40, cost: 0.001 } }), 3);
      t.diagnostic('503 retried; four usage rows');
    }
    t.diagnostic('3 × task.created actor=ai; task.undone actor=user; version=2/deleted_at set');
  } finally {
    socket?.close();
    if (browser?.pid && browser.exitCode === null) {
      const exited = new Promise((done) => browser.once('exit', done));
      browser.kill();
      await Promise.race([exited, delay(2000)]);
    }
    for (const client of app.websocketServer?.clients ?? []) client.terminate();
    await vite?.close();
    await app.close();
    model.closeAllConnections();
    await new Promise((done) => model.close(done));
    try { await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE'); }
    finally { await db.$disconnect(); }
    await rm(profile, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
});
