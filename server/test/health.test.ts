/**
 * A0 的测试：证明 GET /api/health 符合统一信封。
 *
 * 用 Node 22 内置的 test runner（node:test + node:assert），零新依赖。
 * 跑法见 server/package.json 的 test 脚本（node --import tsx --test 加通配路径）。
 *
 * 约定（从 A1 起要靠它证明数据事实）：
 *   断言写「数据长什么样」，不写「函数被调用了」。
 *   例：A1 要断言 item 一行 version=1、event 一行 kind=note.created。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.js';

test('GET /api/health 返回 200 与统一信封 { ok: true, data: {} }', async () => {
  const app = buildApp({ logger: false });
  try {
    const response = await app.inject({ method: 'GET', url: '/api/health' });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, data: {} });
  } finally {
    await app.close();
  }
});
