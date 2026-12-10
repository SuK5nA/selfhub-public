import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startLocalService } from '../dist/local-service.js';
import { canonicalWorkspaceRoot, workspaceFiles } from '../dist/workspace-files.js';

test('工作区端点只读取登记根内的 UTF-8 文件', async (t) => {
  const fixture = await mkdtemp(join(process.platform === 'win32' ? homedir() : tmpdir(), 'selfhub-workspace-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'workspace');
  const outside = join(fixture, 'outside');
  await Promise.all([mkdir(root), mkdir(outside)]);
  const content = '{"name":"workspace-fixture"}\n';
  await Promise.all([
    writeFile(join(root, 'package.json'), content),
    writeFile(join(root, '.env'), 'only-a-test-fixture'),
    writeFile(join(root, 'hidden.pem'), 'only-a-test-fixture'),
    writeFile(join(root, 'private.txt'), 'workspace-fixture'),
    writeFile(join(root, 'large.txt'), Buffer.alloc(2 * 1024 * 1024, 65)),
    writeFile(join(root, 'binary.dat'), Buffer.from([0, 1, 2, 255])),
    writeFile(join(root, 'matches.txt'), 'common needle\n'.repeat(220)),
    writeFile(join(outside, 'secret.txt'), 'outside workspace'),
  ]);
  await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await symlink(outside, join(fixture, 'escape-root'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(canonicalWorkspaceRoot(join(fixture, 'escape-root')), { code: 'workspace_path_forbidden' });
  await assert.rejects(canonicalWorkspaceRoot(root + '/..'), { code: 'workspace_path_forbidden' });
  const scope = {
    workspace: { id: 'fixture', path: await canonicalWorkspaceRoot(root), excludes: ['private.txt'] },
    signal: new AbortController().signal,
  };
  const local = await startLocalService('test', () => assert.fail('local service error'),
    (id) => id === scope.workspace.id ? scope : undefined, () => 1);
  t.after(local.stop);
  const call = (name, path, options = {}) => local.call('/workspace/' + name, { id: 'fixture', path, ...options });
  const list = await call('list', '', { depth: 2 });
  assert.equal(list.ok, true);
  assert.deepEqual(list.data.map((entry) => entry.path).sort(), ['binary.dat', 'large.txt', 'matches.txt', 'package.json']);
  const checked = {};
  for (const [path, code] of [
    ['../outside/secret.txt', 'workspace_path_forbidden'], ['escape/secret.txt', 'workspace_path_forbidden'],
    [join(outside, 'secret.txt'), 'workspace_path_forbidden'], ['package.json:alternate', 'workspace_path_forbidden'],
    ['.env', 'workspace_path_forbidden'], ['hidden.pem', 'workspace_path_forbidden'], ['private.txt', 'workspace_path_forbidden'],
    ['large.txt', 'workspace_file_too_large'], ['binary.dat', 'workspace_binary_file'],
  ]) {
    const result = await call('read', path);
    assert.equal(result.ok, false, path);
    assert.equal(result.error.code, code, path);
    checked[path] = result.error.code;
  }
  const file = await call('read', 'package.json');
  assert.deepEqual(file, { ok: true, data: { path: 'package.json', text: content, bytes: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex') } });
  const match = await call('search', '', { keyword: 'workspace-fixture' });
  assert.equal(match.ok, true);
  assert.deepEqual(match.data.map((result) => result.path), ['package.json']);
  const capped = await call('search', '', { keyword: 'common needle' });
  assert.equal(capped.ok, true);
  assert.equal(capped.data.length, 200);
  assert.equal(await readFile(join(root, 'package.json'), 'utf8'), content);
  delete checked[join(outside, 'secret.txt')];
  t.diagnostic(JSON.stringify({ list: list.data.length, read: file.data.bytes, search: match.data.length,
    cap: capped.data.length, absolutePath: 'workspace_path_forbidden', rejected: checked }));
});

test('桌面写入核对权限与哈希，保留快照，新建文件可恢复为不存在', async (t) => {
  const fixture = await mkdtemp(join(process.platform === 'win32' ? homedir() : tmpdir(), 'selfhub-workspace-write-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'workspace');
  const outside = join(fixture, 'outside');
  const snapshots = join(fixture, 'snapshots');
  await Promise.all([mkdir(root), mkdir(outside)]);
  await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(root, 'binary.dat'), Buffer.from([0, 1, 2, 255]));
  await writeFile(join(root, 'large.txt'), Buffer.alloc(2 * 1024 * 1024, 65));
  const scope = { workspace: { id: '01M99VC0PJMR98GAYRV890NGC2',
    path: await canonicalWorkspaceRoot(root), excludes: [], tier: 'read' }, signal: new AbortController().signal };
  const local = await startLocalService('test', () => assert.fail('local service error'), (id) =>
    id === scope.workspace.id ? scope : undefined, () => 1, snapshots);
  t.after(local.stop);
  const change = (name, body = {}) => local.call('/workspace/' + name, { id: scope.workspace.id, ...body });
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const path = 'fixture.txt';
  assert.equal((await change('write', { path, text: 'first' })).error.code, 'workspace_readonly');
  scope.workspace.tier = 'write';
  for (const [forbidden, text, code] of [
    ['../outside/bad', '', 'workspace_path_forbidden'], ['escape/bad', '', 'workspace_path_forbidden'],
    ['.env', '', 'workspace_path_forbidden'], ['binary.dat', '', 'workspace_binary_file'],
    ['large.txt', '', 'workspace_file_too_large_to_edit'], [path, '中'.repeat(100000), 'workspace_file_too_large'],
  ]) {
    assert.equal((await change('write', { path: forbidden, text })).error.code, code);
  }
  const create = await change('write', { path, text: '\uFEFF第一行\n第二行\n' });
  assert.equal(create.ok, true);
  assert.equal(create.data.sha256, sha('\uFEFF第一行\n第二行\n'));
  assert.equal((await change('write', { path, text: 'no overwrite without hash' })).error.code, 'workspace_conflict');
  const modified = await change('write', { path, text: 'overwritten\n', base: create.data.sha256 });
  assert.equal(modified.ok, true);
  assert.equal(modified.data.diff.added, 1);
  assert.equal(modified.data.diff.removed, 2);
  assert.equal((await change('restore', { snapshot: create.data.snapshot_id, base: modified.data.sha256 })).error.code, 'workspace_conflict');
  const restored = await change('restore', { snapshot: modified.data.snapshot_id, base: modified.data.sha256 });
  assert.equal(restored.ok, true);
  assert.equal(restored.data.sha256, create.data.sha256);
  assert.equal(await readFile(join(root, path), 'utf8'), '\uFEFF第一行\n第二行\n');
  assert.equal(await readFile(join(snapshots, scope.workspace.id, restored.data.backup_snapshot_id, 'before.bin'), 'utf8'), 'overwritten\n');
  const undone = await change('restore', { snapshot: create.data.snapshot_id, base: restored.data.sha256 });
  assert.equal(undone.ok, true);
  assert.equal(undone.data.sha256, null);
  await assert.rejects(readFile(join(root, path)), { code: 'ENOENT' });
  assert.equal(await readFile(join(snapshots, scope.workspace.id, undone.data.backup_snapshot_id, 'before.bin'), 'utf8'), '\uFEFF第一行\n第二行\n');
  let base;
  for (let index = 0; index < 51; index++) {
    const saved = await change('write', { path, text: String(index), base });
    assert.ok(saved.ok, saved.error?.code);
    base = saved.data.sha256;
  }
  const listed = await change('snapshots');
  assert.equal(listed.data.length, 50);
  assert.equal(listed.data.some(({ snapshot_id }) => snapshot_id === create.data.snapshot_id), false);
  t.diagnostic('readonly rejected; SHA conflict and forbidden paths rejected; overwrite and restore match bytes; new file removed only through snapshot restore; retained=50');
});

test('40 KiB 编辑边界和 100 KiB 文件回滚', async (t) => {
  const fixture = await mkdtemp(join(process.platform === 'win32' ? homedir() : tmpdir(), 'selfhub-workspace-preview-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'workspace');
  const snapshotRoot = join(fixture, 'snapshots');
  await mkdir(root);
  const workspace = {
    id: '01M99VC0PJMR98GAYRV890NGC2', path: await canonicalWorkspaceRoot(root), excludes: [], tier: 'write',
  };
  const files = workspaceFiles(workspace, new AbortController().signal, snapshotRoot);
  const boundary = 40 * 1024;
  const full = 'a'.repeat(boundary - 1) + '中' + 'b'.repeat(100 * 1024 - boundary - 2);
  const original = await files.write('large.txt', full);
  const preview = await files.preview('large.txt');
  assert.deepEqual({ bytes: preview.bytes, fileBytes: preview.fileBytes, truncated: preview.truncated, sha256: preview.sha256 },
    { bytes: boundary - 1, fileBytes: 100 * 1024, truncated: true, sha256: original.sha256 });
  await assert.rejects(files.write('large.txt', preview.text, preview.sha256), { code: 'workspace_file_too_large_to_edit' });
  assert.equal((await files.snapshots()).length, 1);
  const unchanged = await readFile(join(root, 'large.txt'));
  assert.deepEqual(unchanged, Buffer.from(full));

  // Overwrite a small file with full contents, then restore its snapshot while the current file is large.
  await writeFile(join(root, 'boundary.txt'), 's'.repeat(boundary));
  const small = await files.preview('boundary.txt');
  assert.equal(small.truncated, false);
  const saved = await files.write('boundary.txt', full, small.sha256);
  assert.deepEqual([saved.diff.added, saved.diff.removed], [1, 1]);
  const restored = await files.restore(saved.snapshot_id, saved.sha256);
  assert.equal(restored.sha256, small.sha256);
  const backup = join(snapshotRoot, workspace.id, restored.backup_snapshot_id, 'before.bin');
  assert.deepEqual(await readFile(backup), Buffer.from(full));
  const largeRestored = await files.restore(restored.backup_snapshot_id, restored.sha256);
  assert.equal(largeRestored.sha256, original.sha256);
  assert.deepEqual(await readFile(join(root, 'boundary.txt')), Buffer.from(full));
  t.diagnostic(JSON.stringify({ previewBytes: preview.bytes, fileBytes: preview.fileBytes, truncated: true,
    before: Buffer.byteLength(full), after: unchanged.length, boundaryEdited: boundary,
    largeRestoreBytes: (await readFile(join(root, 'boundary.txt'))).length }));
});

test('P3-2 局部替换支持 100 KiB 文件，核对唯一匹配与快照回滚', async (t) => {
  const fixture = await mkdtemp(join(process.platform === 'win32' ? homedir() : tmpdir(), 'selfhub-workspace-patch-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'workspace');
  const snapshotRoot = join(fixture, 'snapshots');
  await mkdir(root);
  const tail = 'TAIL_MARKER_UNIQUE_1\n';
  const originalText = 'a'.repeat(50 * 1024) + '\nDUP_LINE\nDUP_LINE\n' + 'b'.repeat(50 * 1024) + '\n' + tail;
  await writeFile(join(root, 'big.txt'), originalText, 'utf8');
  const scope = {
    workspace: { id: '01M99VC0PJMR98GAYRV890NGC4', path: await canonicalWorkspaceRoot(root), excludes: [], tier: 'write' },
    signal: new AbortController().signal,
  };
  const local = await startLocalService('test', () => assert.fail('local service error'),
    (id) => id === scope.workspace.id ? scope : undefined, () => 1, snapshotRoot);
  t.after(local.stop);
  const preview = await local.call('/workspace/read', { id: scope.workspace.id, path: 'big.txt', preview: true });
  assert.equal(preview.ok, true);
  assert.equal(preview.data.truncated, true);
  const base = preview.data.sha256;

  // 片段不存在、不唯一、或 base 过期均拒绝，原文件字节不变。
  const missing = await local.call('/workspace/patch', {
    id: scope.workspace.id, path: 'big.txt', base, edits: [{ old_text: 'NOT_EXISTS', new_text: 'X' }],
  });
  assert.deepEqual([missing.ok, missing.error?.code], [false, 'workspace_patch_not_found']);
  const ambiguous = await local.call('/workspace/patch', {
    id: scope.workspace.id, path: 'big.txt', base, edits: [{ old_text: 'DUP_LINE', new_text: 'ONCE' }],
  });
  assert.deepEqual([ambiguous.ok, ambiguous.error?.code], [false, 'workspace_patch_ambiguous']);
  const conflict = await local.call('/workspace/patch', {
    id: scope.workspace.id, path: 'big.txt', base: '0'.repeat(64), edits: [{ old_text: tail, new_text: 'TAIL_UPDATED\n' }],
  });
  assert.deepEqual([conflict.ok, conflict.error?.code], [false, 'workspace_conflict']);

  const patched = await local.call('/workspace/patch', {
    id: scope.workspace.id, path: 'big.txt', base, edits: [{ old_text: tail, new_text: 'TAIL_UPDATED\n' }],
  });
  assert.equal(patched.ok, true);
  const expectedText = originalText.replace(tail, 'TAIL_UPDATED\n');
  assert.equal(patched.data.bytes, Buffer.byteLength(expectedText));
  assert.equal(await readFile(join(root, 'big.txt'), 'utf8'), expectedText);

  const restored = await local.call('/workspace/restore', {
    id: scope.workspace.id, snapshot: patched.data.snapshot_id, base: patched.data.sha256,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.data.sha256, base);
  assert.equal(await readFile(join(root, 'big.txt'), 'utf8'), originalText);
});

test('P3-2b 批量快照回滚：冲突时整批中止、正常全部恢复及还原已删除文件', async (t) => {
  const fixture = await mkdtemp(join(process.platform === 'win32' ? homedir() : tmpdir(), 'selfhub-batch-restore-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'workspace');
  const snapshotRoot = join(fixture, 'snapshots');
  await mkdir(root);
  await writeFile(join(root, 'a.txt'), 'A1', 'utf8');
  await writeFile(join(root, 'b.txt'), 'B1', 'utf8');
  const scope = {
    workspace: { id: '01M99VC0PJMR98GAYRV890NGC5', path: await canonicalWorkspaceRoot(root), excludes: [], tier: 'write' },
    signal: new AbortController().signal,
  };
  const local = await startLocalService('test', () => assert.fail('local service error'),
    (id) => id === scope.workspace.id ? scope : undefined, () => 1, snapshotRoot);
  t.after(local.stop);

  const readA = await local.call('/workspace/read', { id: scope.workspace.id, path: 'a.txt' });
  const readB = await local.call('/workspace/read', { id: scope.workspace.id, path: 'b.txt' });
  const writeA = await local.call('/workspace/write', { id: scope.workspace.id, path: 'a.txt', text: 'A2', base: readA.data.sha256 });
  const writeB = await local.call('/workspace/write', { id: scope.workspace.id, path: 'b.txt', text: 'B2', base: readB.data.sha256 });
  assert.equal(writeA.ok && writeB.ok, true);

  // 其中一项哈希冲突时，整批中止，两个文件都保持 A2/B2。
  const conflict = await local.call('/workspace/restore-batch', {
    id: scope.workspace.id,
    items: [
      { snapshot_id: writeA.data.snapshot_id, base_sha256: writeA.data.sha256 },
      { snapshot_id: writeB.data.snapshot_id, base_sha256: '0'.repeat(64) },
    ],
  });
  assert.deepEqual([conflict.ok, conflict.error?.code], [false, 'workspace_conflict']);
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'A2');
  assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'B2');

  // 传正确当前哈希，批量恢复成功。
  const batch = await local.call('/workspace/restore-batch', {
    id: scope.workspace.id,
    items: [
      { snapshot_id: writeA.data.snapshot_id, base_sha256: writeA.data.sha256 },
      { snapshot_id: writeB.data.snapshot_id, base_sha256: writeB.data.sha256 },
    ],
  });
  assert.equal(batch.ok, true);
  assert.equal(batch.data.restored.length, 2);
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'A1');
  assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), 'B1');

  // 删除文件 a.txt 后，通过回滚前备份快照传 base_sha256: null 将文件拉回。
  await rm(join(root, 'a.txt'));
  const backupSnapId = batch.data.restored[0].backup_snapshot_id;
  const revived = await local.call('/workspace/restore-batch', {
    id: scope.workspace.id, items: [{ snapshot_id: backupSnapId, base_sha256: null }],
  });
  assert.equal(revived.ok, true);
  assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), 'A2');
});
