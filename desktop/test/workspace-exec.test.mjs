import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { workspaceExec } from '../dist/workspace-exec.js';

// P3-1 定向测试：正常 git status、越界/软链接/敏感文件拒绝、超时终止。不跑全量、不写矩阵。
const win = process.platform === 'win32';

function scope(root) {
  return {
    workspace: { id: 'fixture', path: root, excludes: ['private.txt'], tier: 'read' },
    signal: new AbortController().signal,
  };
}

test('P3-1 只读命令执行器：git status 正常、越界拒绝、超时终止', async (t) => {
  const fixture = await mkdtemp(join(win ? homedir() : tmpdir(), 'selfhub-exec-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'workspace');
  const outside = join(fixture, 'outside');
  await Promise.all([mkdir(root), mkdir(outside)]);
  await Promise.all([
    writeFile(join(root, 'tracked.txt'), 'fixture\n'),
    writeFile(join(root, '.env'), 'SECRET=1\n'),
    writeFile(join(root, 'private.txt'), 'hidden\n'),
    writeFile(join(outside, 'secret.txt'), 'outside\n'),
  ]);
  await symlink(outside, join(root, 'escape'), win ? 'junction' : 'dir');
  execFileSync('git', ['init', '--quiet'], { cwd: root, shell: false });
  execFileSync('git', ['add', 'tracked.txt'], { cwd: root, shell: false });
  const exec = workspaceExec(scope(root).workspace, new AbortController().signal);

  // 1. 正常路径：git status 返回输出与退出码。
  const status = await exec({ workspace_id: 'fixture', command: 'git status', argv: [] });
  assert.equal(status.command, 'git status');
  assert.equal(status.argc, 0);
  assert.equal(status.timed_out, false);
  assert.equal(status.truncated, false);
  assert.equal(status.exit_code, 0);
  assert.match(status.output, /tracked\.txt/);
  assert.ok(status.duration_ms >= 0 && status.duration_ms <= 15_000);

  // 2. 越界一律拒绝，且在创建进程前就拒绝。
  const rejected = async (input, code = 'workspace_exec_forbidden') => {
    await assert.rejects(exec(input), (error) => {
      assert.equal(error.code, code, `expected ${code} for ${JSON.stringify(input)}`);
      return true;
    });
  };
  // 白名单外命令由 schema 拦截，这里覆盖执行器自身的兜底。
  await rejected({ workspace_id: 'fixture', command: 'sudo', argv: [] });
  await rejected({ workspace_id: 'fixture', command: 'rm', argv: ['-rf', '/'] });
  await rejected({ workspace_id: 'fixture', command: 'curl', argv: ['example.com'] });
  await rejected({ workspace_id: 'fixture', command: 'sh', argv: ['-c', 'echo hi'] });
  // git status 固定无参数。
  await rejected({ workspace_id: 'fixture', command: 'git status', argv: ['--porcelain'] });
  // 以 - 开头的参数一律拒绝，覆盖 rg 的 --pre / --exec 等会启动外部程序的参数。
  await rejected({ workspace_id: 'fixture', command: 'rg', argv: ['--pre', 'x'] });
  await rejected({ workspace_id: 'fixture', command: 'rg', argv: ['--exec', 'x'] });
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['-la'] });
  // 工作区外路径、软链接（junction）逃逸与内置敏感目录/排除项。
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['..'] });
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['escape'] });
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['escape/secret.txt'] });
  await rejected({ workspace_id: 'fixture', command: 'rg', argv: ['x', 'escape'] });
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['.env'] });
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['.git'] });
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['private.txt'] });
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: [join(root, '..', 'outside')] });
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['/etc'] });
  await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['C:\\Windows'] });
  await rejected({ workspace_id: 'fixture', command: 'rg', argv: ['x', '../outside'] });
  // 正常的 `.` 相对根目录放行，但工作区根目录本身若被替换成 junction 同样拦截。
  const basePath = process.env.PATH ?? '';
  if (win) process.env.PATH = basePath + ';C:\\Program Files\\Git\\usr\\bin';
  try {
    const dot = await exec({ workspace_id: 'fixture', command: 'ls', argv: ['.'] });
    assert.equal(dot.exit_code, 0);
    assert.match(dot.output, /tracked\.txt/);
    await rejected({ workspace_id: 'fixture', command: 'ls', argv: ['escape'] });
  } finally {
    process.env.PATH = basePath;
  }
  const symlinkedExec = workspaceExec({ id: 'fixture', path: join(root, 'escape'), excludes: [], tier: 'read' }, new AbortController().signal);
  await assert.rejects(symlinkedExec({ workspace_id: 'fixture', command: 'git status', argv: [] }), { code: 'workspace_exec_forbidden' });
  // rg 缺少模式会被拒绝，而不是挂到超时。
  await rejected({ workspace_id: 'fixture', command: 'rg', argv: [] }, 'workspace_invalid_request');
  // 工作区 ID 不匹配。
  await rejected({ workspace_id: 'other', command: 'git status', argv: [] }, 'workspace_not_found');

  // 3. 超时终止：用一个真实阻塞的可执行文件冒充 ls，验证 10 秒后被杀并标记 timed_out。
  // ls 原样透传调用方参数，所以数字参数 60 会让 sleep 阻塞到超时。
  const shim = join(fixture, 'shim');
  await mkdir(shim);
  const previousPath = process.env.PATH;
  if (win) {
    await copyFile('C:\\Program Files\\Git\\usr\\bin\\sleep.exe', join(shim, 'ls.exe'));
    // Git coreutils 依赖同目录的 msys-2.0.dll；把 shim 放前面保证命中 ls.exe（sleep），usr\bin 放后面提供 DLL。
    process.env.PATH = shim + ';' + previousPath + ';C:\\Program Files\\Git\\usr\\bin';
  } else {
    await writeFile(join(shim, 'ls'), '#!/bin/sh\nsleep 60\n', { mode: 0o755 });
    process.env.PATH = shim + ':' + previousPath;
  }
  t.after(() => { process.env.PATH = previousPath; });
  const started = Date.now();
  const timedOut = await exec({ workspace_id: 'fixture', command: 'ls', argv: ['60'] });
  const elapsed = Date.now() - started;
  assert.equal(timedOut.timed_out, true);
  assert.equal(timedOut.exit_code, null);
  assert.equal(timedOut.command, 'ls');
  assert.equal(timedOut.argc, 1);
  assert.ok(elapsed >= 9_500, `expected ~10s timeout, got ${elapsed}ms`);
  assert.ok(elapsed < 20_000, `timeout did not terminate the process, took ${elapsed}ms`);
});

test('P3-2b 受控验证命令：限 write 档，node --test 通过，屏蔽密钥环境变量并拒绝越界参数', async (t) => {
  const { workspaceVerify } = await import('../dist/workspace-exec.js');
  const fixture = await mkdtemp(join(win ? homedir() : tmpdir(), 'selfhub-verify-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'workspace');
  await mkdir(join(root, 'test'), { recursive: true });
  await writeFile(join(root, 'test', 'sample.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict';\n"
    + "test('ok', () => { assert.equal(process.env.SELFHUB_DUMMY_SECRET, undefined); assert.equal(1 + 1, 2); });\n",
  );
  const previousSecret = process.env.SELFHUB_DUMMY_SECRET;
  process.env.SELFHUB_DUMMY_SECRET = 'do_not_leak';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.SELFHUB_DUMMY_SECRET;
    else process.env.SELFHUB_DUMMY_SECRET = previousSecret;
  });

  const roVerify = workspaceVerify({ id: 'fixture', path: root, excludes: [], tier: 'read' }, new AbortController().signal);
  await assert.rejects(roVerify({ workspace_id: 'fixture', command: 'node --test', argv: ['test/sample.test.mjs'] }), {
    code: 'workspace_readonly',
  });

  const verify = workspaceVerify({ id: 'fixture', path: root, excludes: [], tier: 'write' }, new AbortController().signal);
  const passed = await verify({ workspace_id: 'fixture', command: 'node --test', argv: ['test/sample.test.mjs'] });
  assert.equal(passed.exit_code, 0);
  assert.equal(passed.timed_out, false);

  await assert.rejects(verify({ workspace_id: 'fixture', command: 'node --test', argv: ['--eval', '1'] }), {
    code: 'workspace_exec_forbidden',
  });
  await assert.rejects(verify({ workspace_id: 'fixture', command: 'pnpm test', argv: ['extra'] }), {
    code: 'workspace_exec_forbidden',
  });
  await assert.rejects(verify({ workspace_id: 'fixture', command: 'node --test', argv: ['../outside.test.mjs'] }), {
    code: 'workspace_exec_forbidden',
  });
});
