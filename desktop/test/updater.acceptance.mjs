import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../../server/src/app.ts';
import { initializeAccount } from '../../server/src/auth-password.ts';
import { PrismaClient } from '../../server/src/generated/prisma/client.js';
import { ulid } from '../../server/src/lib/ulid.ts';

assert.equal(process.platform, 'win32');
const desktop = fileURLToPath(new URL('../', import.meta.url));
const server = fileURLToPath(new URL('../../server/', import.meta.url));
const require = createRequire(join(desktop, 'package.json'));
const { build, Platform, Arch } = require('electron-builder');
const { build: packaging } = require('./package.json');
const id = randomBytes(5).toString('hex');
const packageName = 'selfhub-update-test-' + id;
const product = 'SelfhubUpdateTest-' + id;
const appData = resolve(process.env.LOCALAPPDATA);
const userFolder = resolve(homedir());
const root = await mkdtemp(join(appData, 'Selfhub-update-test-'));
const updateCache = join(appData, packageName + '-updater');
const workspace = await mkdtemp(join(userFolder, 'selfhub-c5-workspace-'));
assert.equal(dirname(root), appData);
assert.equal(dirname(updateCache), appData);
assert.equal(dirname(workspace), userFolder);
const install = join(root, 'installed');
const profile = join(root, 'profile');
const control = join(root, 'control');
const trace = join(root, 'trace.jsonl');
const executable = join(install, product + '.exe');
const uninstall = join(install, 'Uninstall ' + product + '.exe');
const password = randomBytes(24).toString('base64url');
const noteTitle = 'C5 升级前创建的笔记';
const noteText = '升级后仍能读取这段正文。';
const schema = 'c5_update_' + id;
const database = new URL(process.env.DATABASE_URL);
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(database.hostname));
database.searchParams.set('schema', schema);
process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');
const db = new PrismaClient({ datasourceUrl: database.href });
const app = buildApp({ db, logger: false, connectorPoll: false });
const safeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(ELECTRON_RUN_AS_NODE|MODEL_|DATABASE_URL|AUTH_JWT_SECRET|GITHUB_TOKEN)/i.test(key)));
const info = (label, data) => console.log(JSON.stringify({ label, ...data }));

async function wait(label, test, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await test();
    if (result) return result;
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error('等待超时 ' + label);
}

async function listen(http, port = 0) {
  http.listen(port, '127.0.0.1');
  await once(http, 'listening');
  return http.address().port;
}

async function freePort() {
  const socket = createServer();
  const port = await listen(socket);
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

async function evaluate(page, fn, ...args) {
  const connection = new WebSocket(page.webSocketDebuggerUrl);
  try {
    await once(connection, 'open', { signal: AbortSignal.timeout(5_000) });
    const packet = once(connection, 'message', { signal: AbortSignal.timeout(8_000) });
    connection.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate', params: {
        expression: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')',
        awaitPromise: true, returnByValue: true,
      },
    }));
    const [{ data }] = await packet;
    const message = JSON.parse(data);
    assert.ok(!message.error && !message.result.exceptionDetails, '桌面页面验收表达式失败');
    return message.result.result.value;
  } finally {
    connection.close();
  }
}

async function traceRows() {
  const raw = await readFile(trace, 'utf8').catch(() => '');
  return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function logRows() {
  const raw = await readFile(join(profile, 'logs', 'desktop.log'), 'utf8').catch(() => '');
  return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function packageInstaller(version, dist, feed, output) {
  const config = {
    ...packaging, appId: 'xin.sukuna.selfhub.updatetest.' + id, productName: product,
    extraMetadata: { version, name: packageName },
    compression: 'store',
    directories: { output },
    publish: { provider: 'generic', url: feed },
    files: [{ from: dist, to: 'dist', filter: packaging.files.map((path) => path.slice(5)) }],
    nsis: { ...packaging.nsis, createDesktopShortcut: false, createStartMenuShortcut: false },
  };
  await build({ projectDir: desktop, config, targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64), publish: 'never' });
  return join(output, product + '-' + version + '-x64-setup.exe');
}

let feedServer;
let child;
let debugPort;
let failure;
async function pageFor() {
  try {
    const pages = await fetch('http://127.0.0.1:' + debugPort + '/json/list', { signal: AbortSignal.timeout(800) }).then((response) => response.json());
    return pages.find(({ type, url }) => type === 'page' && url.startsWith('http://127.0.0.1:'));
  } catch { return undefined; }
}

function launch() {
  child = spawn(executable, [], { env: safeEnv, stdio: 'ignore', windowsHide: true });
  return once(child, 'spawn');
}

async function quit() {
  const log = (await logRows()).findLast(({ event }) => event === 'startup');
  await writeFile(control, 'quit');
  await wait('桌面退出', async () => (await logRows()).some(
    ({ event, request_id }) => event === 'exit' && request_id === log?.request_id,
  ));
  await rm(control, { force: true });
}

try {
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    cwd: server, env: { ...process.env, DATABASE_URL: database.href }, stdio: 'pipe',
  });
  await initializeAccount(db, password);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const fixture = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } });
  assert.equal(fixture.statusCode, 200);
  const note = await app.inject({
    method: 'POST', url: '/api/actions/note.create',
    headers: { authorization: 'Bearer ' + fixture.json().data.accessToken },
    payload: { title: noteTitle, blocks: [{ block_id: ulid(), type: 'text', text: noteText }] },
  });
  assert.equal(note.statusCode, 200);
  const noteId = (await db.item.findFirstOrThrow({ where: { title: noteTitle } })).id;
  const contents = '{"name":"c5-workspace"}';
  await writeFile(join(workspace, 'package.json'), contents);
  const feedPort = await freePort();
  const feed = 'http://127.0.0.1:' + feedPort + '/windows/x64/';
  debugPort = await freePort();
  const dist = join(root, 'test-dist');
  await mkdir(dist);
  for (const file of packaging.files.filter((path) => path.endsWith('.js') || path.endsWith('.cjs'))) {
    await cp(join(desktop, file), join(dist, file.slice(5)));
  }
  await cp(join(desktop, 'dist', 'renderer'), join(dist, 'renderer'), { recursive: true });
  const mainPath = join(dist, 'main.js');
  const main = (await readFile(mainPath, 'utf8'))
    .replace('https://selfhub.example.com', origin)
    .replace('wss://selfhub.example.com', origin.replace('http:', 'ws:'))
    .replace("protocol.handle('https'", "protocol.handle('http'");
  // This harness code is compiled into the separately named test installers only.
  const harness = `
import { appendFileSync as appendTrace, readFileSync } from 'node:fs';
app.setPath('userData', ${JSON.stringify(profile)});
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');
app.commandLine.appendSwitch('remote-debugging-port', ${JSON.stringify(String(debugPort))});
const readControl = () => {
  try { return readFileSync(${JSON.stringify(control)}, 'utf8'); } catch { return ''; }
};
const record = (data) => appendTrace(${JSON.stringify(trace)}, JSON.stringify(data) + '\\n');
const originalDialog = dialog.showMessageBox.bind(dialog);
dialog.showMessageBox = (window, options) => {
  if (options.title !== 'Selfhub 更新') return originalDialog(window, options);
  const response = readControl() === 'install' ? 0 : 1;
  record({ version: app.getVersion(), buttons: options.buttons, response });
  return Promise.resolve({ response, checkboxChecked: false });
};
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(workspace)}] });
app.on('ready', () => {
  record({ version: app.getVersion(), pid: process.pid });
  const watch = setInterval(() => { if (readControl() === 'quit') app.quit(); }, 150);
  app.once('before-quit', () => clearInterval(watch));
});
`;
  await mkdir(profile);
  await writeFile(mainPath, harness + main);
  const updaterPath = join(dist, 'updater.js');
  await writeFile(updaterPath, (await readFile(updaterPath, 'utf8'))
    .replace(packaging.publish.url, feed));

  const original = await packageInstaller('0.2.0', dist, feed, join(root, 'old'));
  const newOutput = join(root, 'new');
  const updated = await packageInstaller('0.2.1', dist, feed, newOutput);
  const manifest = join(newOutput, 'latest.yml');
  const file = await stat(updated);
  const sha512 = createHash('sha512').update(await readFile(updated)).digest('base64');
  assert.ok((await readFile(manifest, 'utf8')).includes(sha512));
  execFileSync(original, ['/S', '/D=' + install], { env: safeEnv, stdio: 'ignore', timeout: 60_000 });
  assert.ok((await stat(uninstall)).size > 0);
  await launch();
  let page = await wait('断网时仍打开窗口', pageFor);
  await wait('断网时仍显示登录页', () => evaluate(page, () => Boolean(document.querySelector('#password'))));
  await wait('断网日志', async () => (await logRows()).some((row) => row.event === 'update_failed'));
  assert.equal((await traceRows()).filter((row) => row.buttons).length, 0);
  await evaluate(page, (value) => {
    document.querySelector('#password').value = value;
    document.querySelector('#password').form.requestSubmit();
  }, password);
  await wait('登录完成', () => evaluate(page, () => Boolean(document.querySelector('nav a[href="/workspaces"]'))));
  await evaluate(page, () => document.querySelector('nav a[href="/workspaces"]').click());
  await wait('桌面运行时在线', () => db.runtime.findFirst({ where: { lastSeenAt: { not: null } } }));
  await wait('登记表单可用', () => evaluate(page, () => document.querySelector('form button[type=submit]')?.disabled === false));
  await evaluate(page, () => document.querySelector('form button[type=submit]').click());
  const row = await wait('工作区已登记', () => db.workspace.findFirst());
  const credential = await readFile(join(profile, 'runtime-credential.bin'));
  await quit();

  let latest = false;
  const requests = [];
  feedServer = createServer((request, response) => {
    const path = new URL(request.url, feed).pathname;
    requests.push(path);
    if (!latest) return response.writeHead(404).end();
    if (path.endsWith('/latest.yml')) {
      response.writeHead(200, { 'Content-Type': 'text/yaml' });
      return createReadStream(manifest).pipe(response);
    }
    if (decodeURIComponent(path).split('/').at(-1) === product + '-0.2.1-x64-setup.exe') {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.size });
      return createReadStream(updated).pipe(response);
    }
    response.writeHead(404).end();
  });
  await listen(feedServer, feedPort);
  await launch();
  await wait('404 日志', async () => (await logRows()).some((row) => row.event === 'update_failed' && row.code === 404));
  assert.equal((await traceRows()).filter((row) => row.buttons).length, 0);
  await quit();
  latest = true;
  await launch();
  await wait('稍后提示', async () => (await logRows()).some((row) => row.event === 'update_deferred'));
  await quit();
  assert.equal((await traceRows()).filter((row) => row.version === '0.2.1').length, 0);
  await writeFile(control, 'install');
  const started = performance.now();
  await launch();
  await wait('自动重启 0.2.1', async () => (await traceRows()).some((row) => row.version === '0.2.1'), 90_000);
  const elapsedMs = Math.round(performance.now() - started);
  // NSIS's automatic relaunch can drop the debugging listener. Confirm the process/version
  // first, then open the installed binary directly to inspect the same desktop profile.
  await wait('重启后检查最新版本', async () => (await logRows()).some((row) => row.event === 'update_current'));
  await quit();
  await launch();
  page = await wait('新版本窗口', pageFor);
  await wait('登录态保留', () => evaluate(page, () => Boolean(document.querySelector('nav a[href="/notes"]'))));
  await evaluate(page, () => document.querySelector('nav a[href="/workspaces"]').click());
  await wait('升级后仍可浏览工作区', async () => evaluate(page, () => {
    const browse = [...document.querySelectorAll('button')].find((button) => button.textContent === '浏览' && !button.disabled);
    if (browse) browse.click();
    return Boolean(browse);
  }));
  await wait('升级后工作区文件可读', () => evaluate(page, () => Boolean(
    [...document.querySelectorAll('button')].find((button) => button.textContent === 'package.json'),
  )));
  await evaluate(page, () => [...document.querySelectorAll('button')].find((button) => button.textContent === 'package.json').click());
  await wait('升级后预览', () => evaluate(page, (value) => document.querySelector('article pre')?.textContent === value, contents));
  await evaluate(page, () => document.querySelector('nav a[href="/notes"]').click());
  await wait('升级后笔记列表', () => evaluate(page, (title) => {
    const note = [...document.querySelectorAll('.note-result')].find((button) => button.textContent.includes(title) && !button.disabled);
    note?.click();
    return Boolean(note);
  }, noteTitle));
  await wait('升级后笔记正文', () => evaluate(page, (id, value) =>
    location.pathname === '/notes/' + id && document.body.innerText.includes(value), noteId, noteText));
  await wait('当前版本日志', async () => (await logRows()).some((row) => row.event === 'update_current'));
  assert.deepEqual(await readFile(join(profile, 'runtime-credential.bin')), credential);
  assert.ok(await db.workspace.findUnique({ where: { id: row.id } }));
  const recorded = await traceRows();
  const prompts = recorded.filter((row) => row.buttons);
  assert.deepEqual(prompts.map(({ version, buttons, response }) => [version, buttons, response]), [
    ['0.2.0', ['重启安装', '稍后'], 1], ['0.2.0', ['重启安装', '稍后'], 0],
  ]);
  assert.ok(requests.some((path) => path.endsWith('.exe')));
  assert.equal(requests.some((path) => path.endsWith('.blockmap')), false);
  const logs = await logRows();
  assert.ok(!JSON.stringify(logs).includes(password));
  assert.ok(!JSON.stringify(logs).includes(feed));
  info('update', { from: '0.2.0', to: '0.2.1', prompts: prompts.length, elapsedMs,
    loginRestored: true, workspaceId: row.id, noteId, runtimeCredentialRetained: true, installerBytes: file.size, sha512 });
  info('checks', { offline: true, notFound: 404, deferredStayedOnOldVersion: true, current: '0.2.1',
    promptsOnCurrent: 0, fullDownload: true, blockmapRequests: 0, events: logs.filter((row) => row.event.startsWith('update_')).map((row) => row.event) });
  await quit();
} catch (error) {
  failure = error;
} finally {
  if (await pageFor()) await quit().catch(() => {});
  if (child?.exitCode === null) child.kill();
  if (feedServer?.listening) {
    feedServer.closeAllConnections();
    await new Promise((resolve) => feedServer.close(resolve));
  }
  if (await stat(uninstall).catch(() => undefined)) {
    execFileSync(uninstall, ['/S'], { env: safeEnv, stdio: 'ignore', timeout: 45_000 });
  }
  await app.close();
  await db.$executeRawUnsafe('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await db.$disconnect();
  await rm(workspace, { recursive: true, force: true, maxRetries: 3 });
  await rm(updateCache, { recursive: true, force: true, maxRetries: 3 });
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
}
if (failure) throw failure;
