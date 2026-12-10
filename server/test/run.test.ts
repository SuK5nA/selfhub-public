import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { runDetailResponseSchema, runListResponseSchema } from '@selfhub/shared';
import { buildApp } from '../src/app.js';
import { initializeAccount } from '../src/auth-password.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { activeRuns, createRunRecord, resolveRunLimits, updateRunCheckpoint } from '../src/runs.js';
import { ulid } from '../src/lib/ulid.js';

const schema = 'run_test_' + randomBytes(8).toString('hex');
let db: PrismaClient;
let app: ReturnType<typeof buildApp>;
let headers: { authorization: string };
let deviceId: string;
let serverInfo: string | null = null;

async function getServerUrl(): Promise<string> {
  if (!serverInfo) serverInfo = await app.listen({ port: 0, host: '127.0.0.1' });
  return serverInfo;
}

before(async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), '运行测试需要本地 PostgreSQL');
  url.searchParams.set('schema', schema);
  process.env.AUTH_JWT_SECRET = randomBytes(32).toString('hex');
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url.toString() }, encoding: 'utf8',
  });
  db = new PrismaClient({ datasourceUrl: url.toString() });
  const password = randomBytes(24).toString('hex');
  await initializeAccount(db, password);
  app = buildApp({ db, logger: false, connectorPoll: false, servicePoll: false });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'self', password } });
  assert.equal(login.statusCode, 200);
  const accessToken = login.json<{ data: { accessToken: string } }>().data.accessToken;
  headers = { authorization: 'Bearer ' + accessToken };
  const payload = JSON.parse(Buffer.from(accessToken.split('.')[1]!, 'base64url').toString('utf8')) as { device_id: string };
  deviceId = payload.device_id;
});

after(async () => {
  await app?.close();
  if (db) {
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await db.$disconnect();
  }
});

test('P3-3 检查点1：run 创建、检查点更新、行锁防覆写与 run.abort 中断事件', async () => {
  const prevCost = process.env.MODEL_MAX_RUN_COST;
  process.env.MODEL_MAX_RUN_COST = '1.25';
  try {
    const limits = resolveRunLimits();
    assert.deepEqual(limits, { max_steps: 12, max_tool_calls: 24, max_cost: 1.25 });
  } finally {
    if (prevCost === undefined) delete process.env.MODEL_MAX_RUN_COST;
    else process.env.MODEL_MAX_RUN_COST = prevCost;
  }

  const thread = await db.chatThread.create({ data: { id: ulid(), title: '测试编码任务' } });
  const created = await createRunRecord(db, {
    threadId: thread.id,
    title: '修复工作区测试失败并验证通过',
    limits: resolveRunLimits({ max_steps: 8, max_cost: 0.3 }),
    actor: 'user',
    deviceId,
    initialMessages: [{ role: 'user', content: '请修复测试并跑通' }],
  });
  assert.equal(created.item.version, 1);
  assert.equal(created.summary.status, 'running');

  const controller = new AbortController();
  activeRuns.set(created.item.id, controller);

  const cp = await updateRunCheckpoint(
    db,
    created.item.id,
    (cur) => ({ ...cur, steps_used: 1, tool_calls_used: 2, status: 'waiting_approval' }),
    { actor: 'ai', kind: 'run.checkpointed', deviceId },
  );
  assert.equal(cp.summary.version, 2);
  assert.equal(cp.summary.status, 'waiting_approval');

  const detail = await app.inject({ url: `/api/runs/${created.item.id}`, headers });
  assert.equal(detail.statusCode, 200);
  const parsedDetail = runDetailResponseSchema.parse(detail.json()).data;
  assert.equal(parsedDetail.steps_used, 1);
  assert.equal('checkpoint_messages' in parsedDetail, false);

  const listed = await app.inject({ url: '/api/runs', headers });
  assert.equal(listed.statusCode, 200);
  assert.equal(runListResponseSchema.parse(listed.json()).data.runs.some((r) => r.id === created.item.id), true);

  const aborted = await app.inject({
    method: 'POST', url: '/api/actions/run.abort', headers, payload: { run_id: created.item.id },
  });
  assert.equal(aborted.statusCode, 200);
  assert.equal(aborted.json<{ data: { status: string; version: number } }>().data.status, 'aborted');
  assert.equal(aborted.json<{ data: { version: number } }>().data.version, 3);
  assert.equal(controller.signal.aborted, true);
  activeRuns.delete(created.item.id);

  // 终态后再次中断返回 409，且后续检查点写入自动跳过（不覆盖已中断状态）。
  const repeat = await app.inject({
    method: 'POST', url: '/api/actions/run.abort', headers, payload: { run_id: created.item.id },
  });
  assert.equal(repeat.statusCode, 409);

  const lateCp = await updateRunCheckpoint(
    db,
    created.item.id,
    (cur) => ({ ...cur, status: 'completed' }),
    { actor: 'ai', kind: 'run.completed', deviceId },
  );
  assert.equal(lateCp.skipped, true);
  assert.equal(lateCp.summary.status, 'aborted');

  const events = await db.event.findMany({
    where: { subjectType: 'item', subjectId: created.item.id }, orderBy: { seq: 'asc' },
  });
  assert.deepEqual(events.map(({ kind, actor }) => [kind, actor]), [
    ['run.created', 'user'],
    ['run.checkpointed', 'ai'],
    ['run.aborted', 'user'],
  ]);
});

test('P3-3 检查点2：完整编码闭环（读代码→修改审批→跑测试报错→修复审批→复测通过）与刹车上限', async (t) => {
  // 1. 注册并连接桌面运行时模拟端（0.3.3，支持 read/patch/verify）。
  const regRt = await app.inject({
    method: 'POST', url: '/api/runtimes/register', headers,
    payload: { capabilities: ['workspace.read', 'workspace.patch', 'workspace.verify'], version: '0.3.3' },
  });
  assert.equal(regRt.statusCode, 201);
  const { runtimeId, token } = regRt.json<{ data: { runtimeId: string; token: string } }>().data;
  const wsUrl = new URL('/api/runtime/stream', await getServerUrl());
  wsUrl.protocol = 'ws:';
  const socket = new WebSocket(wsUrl);
  t.after(() => socket.close());
  await once(socket, 'open');
  const firstMsg = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'auth', token }));
  await firstMsg;
  const ack = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.3' }));
  await ack;
  socket.send(JSON.stringify({ type: 'workspace.write_ready' }));

  const regWs = await app.inject({
    method: 'POST', url: '/api/actions/workspace.register',
    headers: { ...headers, 'x-selfhub-runtime-token': token },
    payload: { name: 'loop-ws', path: 'C:\\SelfhubTest\\loop-ws', runtimeId, tier: 'read', excludes: [] },
  });
  assert.equal(regWs.statusCode, 200);
  const wsId = regWs.json<{ data: { workspace: { id: string } } }>().data.workspace.id;
  assert.equal((await app.inject({
    method: 'POST', url: '/api/actions/workspace.tier', headers, payload: { workspace_id: wsId, tier: 'write' },
  })).statusCode, 200);

  let fileText = 'return 1;';
  let verifyCount = 0;
  let patchCount = 0;
  socket.addEventListener('message', ({ data }) => {
    const cmd = JSON.parse(data as string);
    if (cmd.type !== 'workspace.command') return;
    if (cmd.method === 'read') {
      const sha = createHash('sha256').update(fileText).digest('hex');
      socket.send(JSON.stringify({
        type: 'workspace.result', requestId: cmd.requestId,
        result: { ok: true, data: { path: 'math.js', text: fileText, bytes: Buffer.byteLength(fileText), fileBytes: Buffer.byteLength(fileText), truncated: false, sha256: sha } },
      }));
    } else if (cmd.method === 'patch') {
      patchCount += 1;
      fileText = cmd.params.edits[0].new_text;
      const sha = createHash('sha256').update(fileText).digest('hex');
      socket.send(JSON.stringify({
        type: 'workspace.result', requestId: cmd.requestId,
        result: { ok: true, data: {
          path: 'math.js', bytes: Buffer.byteLength(fileText), sha256: sha,
          snapshot_id: patchCount === 1 ? '01M99VC0PJMR98GAYRV890NGE1' : '01M99VC0PJMR98GAYRV890NGE2',
          diff: { rows: [], added: 1, removed: 1, truncated: false },
        } },
      }));
    } else if (cmd.method === 'verify') {
      verifyCount += 1;
      const passed = verifyCount >= 2;
      socket.send(JSON.stringify({
        type: 'workspace.result', requestId: cmd.requestId,
        result: { ok: true, data: {
          command: 'node --test', argc: 0, exit_code: passed ? 0 : 1, duration_ms: 12,
          truncated: false, timed_out: false,
          output: passed ? 'pass 1\n' : 'FAIL_OUTPUT_TOKEN_1: expected 2 got 99',
        } },
      }));
    }
  });

  // 等待运行时在线。
  for (let i = 0; i < 30; i += 1) {
    const cat = await app.inject({ method: 'POST', url: '/api/actions/workspace.catalog', headers, payload: {} });
    if (cat.json<{ data: { workspaces: { online: boolean }[] } }>().data.workspaces.some((w) => w.online)) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  // 2. 模拟多步编码代理模型响应。
  const modelCalls: { messages: { role: string; content: string | null }[] }[] = [];
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { messages: { role: string; content: string | null }[] };
    modelCalls.push(body);
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    const lastTool = toolMsgs.at(-1)?.content ?? '';
    const sendCall = (id: string, name: string, args: object) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.01 } }) + '\n\ndata: [DONE]\n\n');
    };
    const sendText = (text: string) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.01 } }) + '\n\ndata: [DONE]\n\n');
    };

    if (toolMsgs.length === 0) {
      return sendCall('c1', 'workspace__read', { workspace_id: wsId, path: 'math.js' });
    }
    if (toolMsgs.length === 1) {
      const readSha = JSON.parse(lastTool).data.sha256;
      return sendCall('c2', 'workspace__patch', {
        workspace_id: wsId, path: 'math.js', base_sha256: readSha, edits: [{ old_text: 'return 1;', new_text: 'return 99;' }],
      });
    }
    if (toolMsgs.length === 2) {
      return sendCall('c3', 'workspace__verify', { workspace_id: wsId, command: 'node --test', argv: [] });
    }
    if (toolMsgs.length === 3) {
      // 模型必须收到了内存里保留的测试失败输出 FAIL_OUTPUT_TOKEN_1，才能决定再改回 return 2;
      assert.match(lastTool, /FAIL_OUTPUT_TOKEN_1/);
      const sha99 = createHash('sha256').update('return 99;').digest('hex');
      return sendCall('c4', 'workspace__patch', {
        workspace_id: wsId, path: 'math.js', base_sha256: sha99, edits: [{ old_text: 'return 99;', new_text: 'return 2;' }],
      });
    }
    if (toolMsgs.length === 4) {
      return sendCall('c5', 'workspace__verify', { workspace_id: wsId, command: 'node --test', argv: [] });
    }
    return sendText('已修复 math.js 并通过全部测试。');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.close(); model.closeAllConnections(); });
  const modelAddr = model.address();
  assert.ok(modelAddr && typeof modelAddr !== 'string');
  const prevEnv = { MODEL_BASE_URL: process.env.MODEL_BASE_URL, MODEL_API_KEY: process.env.MODEL_API_KEY, MODEL_NAME: process.env.MODEL_NAME };
  process.env.MODEL_BASE_URL = 'http://127.0.0.1:' + modelAddr.port;
  process.env.MODEL_API_KEY = 'fixture';
  process.env.MODEL_NAME = 'fixture';
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  // 3. 发起工作区编码任务：第 1 步 read 自动流转到第 2 步 patch 并停在 waiting_approval。
  const startRes = await app.inject({
    method: 'POST', url: '/api/chat/stream', headers,
    payload: { page: '/ai', workspace: true, message: '把 math.js 改成返回 2 并跑通测试', max_steps: 10 },
  });
  assert.equal(startRes.statusCode, 200);
  const runFrames1 = startRes.body.split('\n\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)))
    .filter((f) => f.type === 'run');
  const runPaused1 = runFrames1.at(-1).run;
  assert.equal(runPaused1.status, 'waiting_approval');
  assert.equal(runPaused1.steps_used, 2);
  assert.equal(runPaused1.workspace_id, wsId);
  assert.equal(runPaused1.pending_approvals.length, 1);

  // 未批准前直接续跑返回 409 approval_still_pending。
  const earlyResume = await app.inject({ method: 'POST', url: `/api/runs/${runPaused1.id}/resume`, headers });
  assert.equal(earlyResume.statusCode, 409);
  assert.equal(earlyResume.json<{ error: { code: string } }>().error.code, 'approval_still_pending');

  // 依次批准 patch1 → 续跑出 verify1 → 批准 verify1(报错) → 续跑出 patch2 → 批准 patch2 → 续跑出 verify2 → 批准 verify2(通过) → 续跑完成。
  const approveAndResume = async (runId: string, approvalId: string) => {
    const appRes = await app.inject({ method: 'POST', url: `/api/approvals/${approvalId}/approve`, headers });
    assert.equal(appRes.statusCode, 200);
    const res = await app.inject({ method: 'POST', url: `/api/runs/${runId}/resume`, headers });
    assert.equal(res.statusCode, 200);
    const frames = res.body.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    return frames.filter((f) => f.type === 'run').at(-1).run;
  };

  const runPaused2 = await approveAndResume(runPaused1.id, runPaused1.pending_approvals[0].approval_id);
  assert.equal(runPaused2.status, 'waiting_approval');
  assert.equal(runPaused2.pending_approvals[0].action, 'workspace.verify');
  assert.equal(runPaused2.changed_files.length, 1);

  const runPaused3 = await approveAndResume(runPaused2.id, runPaused2.pending_approvals[0].approval_id);
  assert.equal(runPaused3.status, 'waiting_approval');
  assert.equal(runPaused3.pending_approvals[0].action, 'workspace.patch');

  const runPaused4 = await approveAndResume(runPaused3.id, runPaused3.pending_approvals[0].approval_id);
  assert.equal(runPaused4.status, 'waiting_approval');
  assert.equal(runPaused4.pending_approvals[0].action, 'workspace.verify');
  assert.equal(runPaused4.changed_files.length, 2);

  const runDone = await approveAndResume(runPaused4.id, runPaused4.pending_approvals[0].approval_id);
  assert.equal(runDone.status, 'completed');
  assert.equal(runDone.steps_used, 6);
  assert.equal(fileText, 'return 2;');
  assert.deepEqual(runDone.changed_files.map((c: { snapshot_id: string }) => c.snapshot_id), [
    '01M99VC0PJMR98GAYRV890NGE1', '01M99VC0PJMR98GAYRV890NGE2',
  ]);

  // 确认测试报错正文没有落入事件流或审批数据库。
  const runEvents = await db.event.findMany({ where: { subjectType: 'item', subjectId: runDone.id }, orderBy: { seq: 'asc' } });
  assert.equal(runEvents.at(0)?.kind, 'run.created');
  assert.equal(runEvents.at(-1)?.kind, 'run.completed');
  assert.equal(JSON.stringify(runEvents.map((e) => e.payload)).includes('FAIL_OUTPUT_TOKEN_1'), false);

  // 4. 步数刹车上限测试（max_steps=2，第 1 步发 tool_call，第 2 步模型若仍发或完成则达到上限）。
  const limitRes = await app.inject({
    method: 'POST', url: '/api/chat/stream', headers,
    payload: { page: '/ai', workspace: true, message: '死循环测试', max_steps: 2 },
  });
  // 因为第 2 步是 isLastStep=true（传入空 tools），如果上面模型仍尝试根据 toolMsgs 返回 call，会被刹车截获成 limit_reached！
  const limitRun = limitRes.body.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
    .filter((f) => f.type === 'run').at(-1).run;
  assert.equal(limitRun.status, 'limit_reached');
  assert.equal(limitRun.steps_used, 2);
});

test('P3-3 拒绝审批后续跑收口与模型费用刹车上限', async (t) => {
  const regRt = await app.inject({
    method: 'POST', url: '/api/runtimes/register', headers,
    payload: { capabilities: ['workspace.read', 'workspace.verify'], version: '0.3.3' },
  });
  const { runtimeId, token } = regRt.json<{ data: { runtimeId: string; token: string } }>().data;
  const wsUrl = new URL('/api/runtime/stream', await getServerUrl());
  wsUrl.protocol = 'ws:';
  const socket = new WebSocket(wsUrl);
  t.after(() => socket.close());
  await once(socket, 'open');
  const firstMsg = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'auth', token }));
  await firstMsg;
  const ack = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'heartbeat', version: '0.3.3' }));
  await ack;
  socket.send(JSON.stringify({ type: 'workspace.write_ready' }));

  const regWs = await app.inject({
    method: 'POST', url: '/api/actions/workspace.register',
    headers: { ...headers, 'x-selfhub-runtime-token': token },
    payload: { name: 'reject-cost-ws', path: 'C:\\SelfhubTest\\reject-cost-ws', runtimeId, tier: 'read', excludes: [] },
  });
  const wsId = regWs.json<{ data: { workspace: { id: string } } }>().data.workspace.id;
  await app.inject({ method: 'POST', url: '/api/actions/workspace.tier', headers, payload: { workspace_id: wsId, tier: 'write' } });
  for (let i = 0; i < 30; i += 1) {
    const cat = await app.inject({ method: 'POST', url: '/api/actions/workspace.catalog', headers, payload: {} });
    if (cat.json<{ data: { workspaces: { id: string; online: boolean }[] } }>().data.workspaces.some((w) => w.id === wsId && w.online)) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { messages: { role: string; content: string | null }[] };
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    const isCost = body.messages.some((m) => typeof m.content === 'string' && m.content.includes('费用刹车'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (isCost) {
      return res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c_cost',
        function: { name: 'workspace__catalog', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 20, cost: 0.25 } }) + '\n\ndata: [DONE]\n\n');
    }
    if (toolMsgs.length === 0) {
      return res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'v_rej',
        function: { name: 'workspace__verify', arguments: JSON.stringify({ workspace_id: wsId, command: 'node --test', argv: [] }) } }] },
        finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }) + '\n\ndata: [DONE]\n\n');
    }
    assert.match(toolMsgs[0]!.content ?? '', /approval_rejected/);
    return res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '已收到拒绝通知，停止执行。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }) + '\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.close(); model.closeAllConnections(); });
  const addr = model.address();
  assert.ok(addr && typeof addr !== 'string');
  const prevEnv = { MODEL_BASE_URL: process.env.MODEL_BASE_URL, MODEL_API_KEY: process.env.MODEL_API_KEY, MODEL_NAME: process.env.MODEL_NAME };
  process.env.MODEL_BASE_URL = 'http://127.0.0.1:' + addr.port;
  process.env.MODEL_API_KEY = 'fixture';
  process.env.MODEL_NAME = 'fixture';
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  // 1. 拒绝审批后调用 resume，模型收到 approval_rejected 后收口完成。
  const started = await app.inject({
    method: 'POST', url: '/api/chat/stream', headers,
    payload: { page: '/ai', workspace: true, message: '请求跑验证测试' },
  });
  const paused = started.body.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
    .filter((f) => f.type === 'run').at(-1).run;
  const approvalId = paused.pending_approvals[0].approval_id;
  assert.equal((await app.inject({ method: 'POST', url: `/api/approvals/${approvalId}/reject`, headers })).statusCode, 200);
  const resumed = await app.inject({ method: 'POST', url: `/api/runs/${paused.id}/resume`, headers });
  const completed = resumed.body.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
    .filter((f) => f.type === 'run').at(-1).run;
  assert.equal(completed.status, 'completed');

  // 2. 费用达到 max_cost (0.2) 即触发 limit_reached 刹车，不再发第二步。
  const costRes = await app.inject({
    method: 'POST', url: '/api/chat/stream', headers,
    payload: { page: '/ai', workspace: true, message: '费用刹车测试', max_cost: 0.2 },
  });
  const costRun = costRes.body.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
    .filter((f) => f.type === 'run').at(-1).run;
  assert.equal(costRun.status, 'limit_reached');
  assert.equal(costRun.steps_used, 1);
  assert.ok(costRun.cost_used >= 0.25);
});
