import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  isAllowedDesktopPage,
  isAllowedWidgetNavigation,
  isValidWidgetId,
  sanitizeWidgetBounds,
} from '../dist/widget-rules.js';

const ORIGIN = 'https://hub.sukuna.xin';
const VALID_ID = '01JC3G6B6E0Q9K3A7P1Y3X7N2Z';
const OTHER_ID = '01JC3G6B6E0Q9K3A7P1Y3X7N2Y';

test('桌面端路由放行 /cards 与合法 /widget/:id，并隔离独立小窗导航及窗口边界', () => {
  assert.equal(isValidWidgetId(VALID_ID), true);
  assert.equal(isValidWidgetId('not-a-ulid'), false);

  assert.equal(isAllowedDesktopPage(ORIGIN, `${ORIGIN}/`), true);
  assert.equal(isAllowedDesktopPage(ORIGIN, `${ORIGIN}/cards`), true);
  assert.equal(isAllowedDesktopPage(ORIGIN, `${ORIGIN}/widget/${VALID_ID}`), true);
  assert.equal(isAllowedDesktopPage(ORIGIN, `${ORIGIN}/widget/invalid-id`), false);
  assert.equal(isAllowedDesktopPage(ORIGIN, `${ORIGIN}/widget/${VALID_ID}/extra`), false);
  assert.equal(isAllowedDesktopPage(ORIGIN, `https://evil.example/widget/${VALID_ID}`), false);

  assert.equal(isAllowedWidgetNavigation(ORIGIN, VALID_ID, `${ORIGIN}/widget/${VALID_ID}`), true);
  assert.equal(isAllowedWidgetNavigation(ORIGIN, VALID_ID, `${ORIGIN}/workspaces`), false);
  assert.equal(isAllowedWidgetNavigation(ORIGIN, VALID_ID, `${ORIGIN}/ai`), false);
  assert.equal(isAllowedWidgetNavigation(ORIGIN, VALID_ID, `${ORIGIN}/widget/${OTHER_ID}`), false);

  const clamped = sanitizeWidgetBounds(
    { x: -300, y: 4000, width: 1200, height: 50 },
    { x: 0, y: 0, width: 1920, height: 1040 },
  );
  assert.deepEqual(clamped, { x: 0, y: 880, width: 680, height: 160 });
});

test('小窗 preload 仅暴露 selfhubWidget，严格隔离工作区与本地模型高危 IPC', async () => {
  const preloadPath = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/widget-preload.cjs');
  const code = await readFile(preloadPath, 'utf8');

  const exposed = {};
  const invoked = [];
  const listeners = new Map();

  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(key, value) {
        exposed[key] = value;
      },
    },
    ipcRenderer: {
      invoke(channel, ...args) {
        invoked.push([channel, args]);
        if (channel === 'selfhub:widget:set-always-on-top') return Promise.resolve({ ok: true, alwaysOnTop: Boolean(args[1]) });
        if (channel === 'selfhub:widget:is-always-on-top') return Promise.resolve(true);
        if (channel === 'selfhub:widget:list-detached') return Promise.resolve([VALID_ID]);
        return Promise.resolve({ ok: true });
      },
      on(channel, fn) {
        listeners.set(channel, fn);
      },
      removeListener(channel) {
        listeners.delete(channel);
      },
    },
  };

  vm.runInNewContext(code, {
    require: (id) => {
      if (id === 'electron') return mockElectron;
      throw new Error(`Unexpected require in sandboxed widget preload: ${id}`);
    },
    module: { exports: {} },
    exports: {},
  });

  assert.deepEqual(Object.keys(exposed), ['selfhubWidget']);
  assert.equal(exposed.selfhubWorkspace, undefined);
  assert.equal(exposed.selfhubLocalModel, undefined);

  await exposed.selfhubWidget.detachCard(VALID_ID, { alwaysOnTop: true });
  await exposed.selfhubWidget.setAlwaysOnTop(VALID_ID, false);
  await exposed.selfhubWidget.reattachCard(VALID_ID);
  await exposed.selfhubWidget.closeWidget(VALID_ID);
  const detached = await exposed.selfhubWidget.listDetached();
  assert.deepEqual(detached, [VALID_ID]);

  let received = [];
  const unsubscribe = exposed.selfhubWidget.onDetachedChange((ids) => {
    received = ids;
  });
  listeners.get('selfhub:widget:detached-changed')?.(null, [VALID_ID, OTHER_ID]);
  assert.deepEqual(received, [VALID_ID, OTHER_ID]);
  unsubscribe();
  assert.equal(listeners.size, 0);

  assert.ok(invoked.length === 5);
  assert.ok(invoked.every(([ch]) => ch.startsWith('selfhub:widget:')));
});
