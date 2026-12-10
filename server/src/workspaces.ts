import { createHash, randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import {
  runtimeAuthFrameSchema, workspaceIdSchema, workspaceRegisterSchema, workspaceCatalogSchema, workspaceDataSchemas,
  workspaceListSchema, workspaceSearchSchema, workspaceOutlineSchema, workspaceReadSchema, type WorkspaceCommand,
  workspaceTierSchema, workspaceRestoreSchema, workspaceRestoredSchema, workspaceRestoreBatchSchema,
  workspaceBatchRestoredSchema, workspaceWriteSchema, workspaceWrittenSchema,
  workspacePatchSchema, workspacePatchMaxBytes, workspaceEditLimit, workspaceWriteLimit,
  type WorkspacePatch, type WorkspaceRestore, type WorkspaceRestoreBatch, type WorkspaceWrite,
  workspaceExecAllowedFlags, workspaceExecSchema, workspaceExecResultSchema, workspaceExecutedSchema, workspaceExecDeniedArgs,
  workspaceExecFixedArgv, workspaceVerifySchema, workspaceVerifyResultSchema, workspaceVerifiedSchema,
  workspaceVerifyFixedArgv, type WorkspaceExec, type WorkspaceVerify,
} from '@selfhub/shared';
import type { FastifyInstance } from 'fastify';
import { requireAccess } from './auth.js';
import { appendEvent } from './db/events.js';
import { Prisma, type PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { ActionError, defineAction, type ActionContext, type RuntimeWriteResult } from './registry.js';
import type { createRuntimeCommands } from './runtimes.js';

const action = { mode: 'cloud', tier: 'write', effects: 'local', humanOnly: true } as const;

const legacyWorkspaceReadSchema = workspaceDataSchemas.read.extend({ sha256: workspaceDataSchemas.read.shape.sha256.optional() });

function validWorkspacePreview(file: { path: string; bytes: number; text: string; fileBytes: number; truncated: boolean; sha256?: string }, path: string) {
  return file.path === path && file.bytes === Buffer.byteLength(file.text) && file.fileBytes >= file.bytes
    && file.truncated === (file.fileBytes > workspaceEditLimit)
    && (file.truncated || (file.fileBytes === file.bytes
      && (file.sha256 === undefined || createHash('sha256').update(file.text).digest('hex') === file.sha256)));
}

function parseWorkspaceRead(data: unknown, path: string) {
  const parsed = workspaceDataSchemas.read.safeParse(data);
  if (!parsed.success || !validWorkspacePreview(parsed.data, path)) {
    throw new ActionError(502, 'runtime_invalid_result', '桌面运行时返回了无效的读取结果');
  }
  return parsed.data;
}

function runtimeOwner(deviceId: string) {
  return { deviceId, revokedAt: null, device: { refreshHash: { not: null } } };
}

function canonicalRoot(path: string) {
  const drivePath = /^[a-z]:\\/i.test(path);
  const syntax = drivePath ? win32 : posix;
  return (drivePath || posix.isAbsolute(path)) && path !== syntax.parse(path).root
    && syntax.normalize(path) === path && !path.startsWith('//') && !path.includes('\0');
}

async function lockOwnedRuntime(tx: Prisma.TransactionClient, runtimeId: string, deviceId: string, tokenHash?: string) {
  const proof = tokenHash
    ? Prisma.sql`AND r.token_hash = ${tokenHash}`
    : Prisma.empty;
  return (await tx.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM runtime r INNER JOIN device d ON d.id = r.device_id
    WHERE r.id = ${runtimeId} AND d.id = ${deviceId}
      AND r.revoked_at IS NULL AND d.refresh_hash IS NOT NULL ${proof}
    FOR UPDATE OF r FOR SHARE OF d
  `).length > 0;
}

async function changeDeleted(id: string, ctx: ActionContext, restore: boolean) {
  const row = await ctx.tx.workspace.findUnique({ where: { id }, select: { runtimeId: true, path: true } });
  if (!row || !await lockOwnedRuntime(ctx.tx, row.runtimeId, ctx.deviceId)) return false;
  if (restore && await ctx.tx.workspace.findFirst({
    where: { runtimeId: row.runtimeId, path: row.path, deletedAt: null }, select: { id: true },
  })) return false;
  const updated = await ctx.tx.workspace.updateMany({
    where: { id, deletedAt: restore ? { not: null } : null },
    data: { deletedAt: restore ? null : new Date() },
  });
  return updated.count === 1;
}

export const workspaceActions = [
  defineAction({
    ...action, name: 'workspace.tier', description: '切换已登记工作区的读写档位。', params: workspaceTierSchema,
    async run({ workspace_id: id, tier }, { tx, deviceId, actor }) {
      const workspace = await tx.workspace.findUnique({ where: { id } });
      if (!workspace || !await lockOwnedRuntime(tx, workspace.runtimeId, deviceId)) {
        throw new ActionError(404, 'workspace_not_found', '工作区不存在');
      }
      const current = await tx.workspace.findUniqueOrThrow({ where: { id } });
      if (current.deletedAt) throw new ActionError(404, 'workspace_not_found', '工作区不存在');
      if (current.tier !== tier) {
        await tx.workspace.update({ where: { id }, data: { tier } });
        await appendEvent(tx, {
          actor, kind: 'workspace.tier_changed', subjectType: 'workspace', subjectId: id,
          payload: { from: current.tier, to: tier },
        });
      }
      return { workspace_id: id, tier };
    },
    undo: { eventKind: 'workspace.tier_changed', async run(event, { tx, deviceId }) {
      const id = event.subjectId;
      const row = await tx.workspace.findUnique({ where: { id } });
      if (!row || !await lockOwnedRuntime(tx, row.runtimeId, deviceId)) return false;
      const payload = event.payload as { from?: unknown; to?: unknown };
      const { from, to } = payload;
      if ((from !== 'read' && from !== 'write') || (to !== 'read' && to !== 'write')) return false;
      const later = await tx.event.findFirst({ where: {
        subjectType: 'workspace', subjectId: id, kind: 'workspace.tier_changed', seq: { gt: event.seq },
        undoneBy: null,
      } });
      if (later) return false;
      return (await tx.workspace.updateMany({ where: { id, deletedAt: null, tier: to }, data: { tier: from } })).count === 1;
    } },
  }),
  defineAction<typeof workspaceRegisterSchema>({
    ...action, name: 'workspace.register', description: '登记桌面运行时确认过的只读目录。',
    params: workspaceRegisterSchema,
    async run(input: typeof workspaceRegisterSchema._output, { tx, deviceId, actor, runtimeToken }: ActionContext) {
      if (!canonicalRoot(input.path)) throw new ActionError(409, 'invalid_workspace_root', '工作区根目录无效');
      const proof = runtimeAuthFrameSchema.shape.token.safeParse(runtimeToken);
      if (!proof.success || !await lockOwnedRuntime(tx, input.runtimeId, deviceId,
        createHash('sha256').update(proof.data).digest('hex'))) {
        throw new ActionError(403, 'workspace_runtime_forbidden', '需要与当前设备匹配的桌面运行时凭据');
      }
      if (await tx.workspace.findFirst({
        where: { runtimeId: input.runtimeId, path: input.path, deletedAt: null }, select: { id: true },
      })) throw new ActionError(409, 'workspace_exists', '该目录已登记');
      const row = await tx.workspace.create({ data: { id: ulid(), ...input } });
      await appendEvent(tx, {
        actor, kind: 'workspace.registered', subjectType: 'workspace', subjectId: row.id,
        payload: { runtimeId: row.runtimeId, byDeviceId: deviceId },
      });
      return { workspace: { ...row, createdAt: row.createdAt.toISOString(), deletedAt: null } };
    },
    undo: { eventKind: 'workspace.registered', run: (event, ctx) => changeDeleted(event.subjectId, ctx, false) },
  }),
  defineAction<typeof workspaceIdSchema>({
    ...action, name: 'workspace.unregister', description: '注销只读工作区登记。',
    params: workspaceIdSchema,
    async run({ id }: typeof workspaceIdSchema._output, ctx: ActionContext) {
      if (!await changeDeleted(id, ctx, false)) throw new ActionError(404, 'workspace_not_found', '工作区不存在');
      await appendEvent(ctx.tx, {
        actor: ctx.actor, kind: 'workspace.unregistered', subjectType: 'workspace', subjectId: id,
        payload: { byDeviceId: ctx.deviceId },
      });
      return { id };
    },
    undo: { eventKind: 'workspace.unregistered', run: (event, ctx) => changeDeleted(event.subjectId, ctx, true) },
  }),
];

export function workspaceReadActions(db: PrismaClient, commands: ReturnType<typeof createRuntimeCommands>) {
  const read = { mode: 'runtime', tier: 'read', effects: 'runtime', undoReason: '只读操作，无状态变更。' } as const;
  async function dispatch(command: Extract<WorkspaceCommand, { method: 'list' | 'search' | 'outline' | 'read' }>, ctx: { deviceId: string; signal: AbortSignal }) {
    const query = () => db.workspace.findFirst({
      where: { id: command.params.workspace_id, deletedAt: null, tier: { in: ['read', 'write'] }, runtime: runtimeOwner(ctx.deviceId) },
      select: { runtimeId: true },
    });
    const workspace = await query();
    if (!workspace) throw new ActionError(404, 'workspace_not_found', '当前设备找不到该工作区');
    const response = await commands.call(workspace.runtimeId, command, ctx.signal);
    if ((await query())?.runtimeId !== workspace.runtimeId) {
      throw new ActionError(404, 'workspace_not_found', '工作区登记已变更');
    }
    if (!response.ok) {
      const errors = {
        workspace_path_forbidden: [403, '文件路径受限'],
        workspace_path_unavailable: [404, '无法访问指定的文件路径'],
        workspace_not_found: [404, '桌面运行时找不到该工作区'],
        workspace_file_too_large: [413, '文件超过 1 MiB 安全读取上限'],
        workspace_binary_file: [415, '仅支持 UTF-8 文本文件'],
        runtime_busy: [429, '桌面运行时正在处理其他文件请求'],
      } as const;
      const code = response.error.code;
      if (Object.hasOwn(errors, code)) {
        const [status, message] = errors[code as keyof typeof errors];
        throw new ActionError(status, code, message);
      }
      throw new ActionError(502, 'runtime_read_failed', '桌面文件读取失败');
    }
    if (command.method === 'read') {
      // Deployed read-only runtimes predate SHA-256 and cannot participate in writes.
      if (!commands.supportsWorkspaceWrite(workspace.runtimeId)) {
        const legacy = legacyWorkspaceReadSchema.safeParse(response.data);
        if (legacy.success && validWorkspacePreview(legacy.data, command.params.path)) return legacy.data;
      }
      return parseWorkspaceRead(response.data, command.params.path);
    }
    const data = workspaceDataSchemas[command.method].safeParse(response.data);
    if (!data.success) {
      throw new ActionError(502, 'runtime_invalid_result', '桌面运行时返回了无效的读取结果');
    }
    return data.data;
  }
  return [
    defineAction({
      mode: 'cloud', effects: 'local', tier: 'read', name: 'workspace.catalog',
      params: workspaceCatalogSchema, description: '列出当前设备登记的工作区 ID、名称和在线状态。无参数。',
      async run(_input: object, { tx, deviceId }: ActionContext) {
        const workspaces = await tx.workspace.findMany({
          where: { deletedAt: null, tier: { in: ['read', 'write'] }, runtime: runtimeOwner(deviceId) },
          select: { id: true, runtimeId: true, name: true }, orderBy: { id: 'asc' }, take: 200,
        });
        return { workspaces: workspaces.map(({ id, runtimeId, name }) => ({
          workspace_id: id, name, online: commands.online(runtimeId),
        })) };
      },
    }),
    defineAction({
      ...read, name: 'workspace.list', params: workspaceListSchema,
      description: '列出工作区的相对路径。根目录用空字符串，默认深度 1。',
      run(params: Extract<WorkspaceCommand, { method: 'list' }>['params'],
        ctx: Parameters<typeof dispatch>[1]) {
        return dispatch({ type: 'workspace.command', requestId: randomUUID(), method: 'list', params }, ctx);
      },
    }),
    defineAction({
      ...read, name: 'workspace.search', params: workspaceSearchSchema,
      description: '在工作区相对目录搜索文字，返回文件路径、行号和片段。',
      run(params: Extract<WorkspaceCommand, { method: 'search' }>['params'], ctx: Parameters<typeof dispatch>[1]) {
        return dispatch({ type: 'workspace.command', requestId: randomUUID(), method: 'search', params }, ctx);
      },
    }),
    defineAction({
      ...read, name: 'workspace.outline', params: workspaceOutlineSchema,
      description: '提取工作区相对目录下 TS/JS 源码文件的导出符号与行号大纲（Repo Map），用于快速定位。',
      run(params: Extract<WorkspaceCommand, { method: 'outline' }>['params'], ctx: Parameters<typeof dispatch>[1]) {
        return dispatch({ type: 'workspace.command', requestId: randomUUID(), method: 'outline', params }, ctx);
      },
    }),
    defineAction({
      ...read, name: 'workspace.read', params: workspaceReadSchema,
      description: '读取工作区相对路径下的 UTF-8 文件。最多返回 40 KiB，结果带截断标记。',
      run(params: Extract<WorkspaceCommand, { method: 'read' }>['params'], ctx: Parameters<typeof dispatch>[1]) {
        return dispatch({ type: 'workspace.command', requestId: randomUUID(), method: 'read', params }, ctx);
      },
    }),
  ];
}

function checkCommandArgv<T extends string>(
  fixedArgv: Partial<Record<T, readonly string[]>>,
  command: T,
  argv: readonly string[],
) {
  const denied = (message: string) => new ActionError(403, 'workspace_exec_forbidden', message);
  if (Object.hasOwn(fixedArgv, command)) {
    // 固定无参命令禁止传任何参数，防止被改写成其他子命令或覆盖选项。
    if (argv.length) throw denied(`${command} 不接受参数`);
    return;
  }
  for (const arg of argv) {
    if (!arg || arg.length > 200 || arg.includes('\0')) throw denied('参数包含无效字符');
    if (arg.startsWith('-')) {
      if (workspaceExecAllowedFlags[command as keyof typeof workspaceExecAllowedFlags]?.includes(arg)) continue;
      throw denied('参数不在只读白名单内');
    }
    if (/^[a-z]:/i.test(arg) || arg.startsWith('/') || arg.startsWith('\\') || arg.startsWith('~')) {
      throw denied('不接受绝对路径或主目录路径');
    }
    if (arg.split(/[/\\]/).some((part) => part === '..')) throw denied('参数不得越出工作区');
    if (workspaceExecDeniedArgs.includes(arg)) throw denied('参数不在白名单内');
  }
}

export function workspaceWriteActions(db: PrismaClient, commands: ReturnType<typeof createRuntimeCommands>) {
  const definition = { mode: 'runtime', effects: 'runtime', tier: 'write',
    undoReason: '文件写入不能自动撤销，可用快照手动回滚' } as const;
  async function check({ workspace_id }: { workspace_id: string }, { deviceId }: { deviceId: string }) {
    const row = await db.workspace.findFirst({ where: { id: workspace_id, deletedAt: null, runtime: runtimeOwner(deviceId) },
      select: { runtimeId: true, tier: true } });
    if (!row) throw new ActionError(404, 'workspace_not_found', '当前设备找不到该工作区');
    if (row.tier !== 'write') throw new ActionError(403, 'workspace_readonly', '工作区当前为只读');
    return row.runtimeId;
  }
  async function verifyTargetFile(
    params: { workspace_id: string; path: string; base_sha256?: string },
    ctx: Pick<ActionContext, 'deviceId' | 'actor'> & { signal?: AbortSignal },
    options: { allowCreate: boolean; allowTruncated: boolean },
  ) {
    const runtimeId = await check(params, ctx);
    if (ctx.actor !== 'ai') return;
    if (options.allowTruncated) commands.requireExecReady(runtimeId);
    // Read current metadata before approval, independently of the model's supplied metadata.
    const response = await commands.call(runtimeId, {
      type: 'workspace.command', requestId: randomUUID(), method: 'read',
      params: { workspace_id: params.workspace_id, path: params.path },
    }, ctx.signal ?? new AbortController().signal, true);
    ctx.signal?.throwIfAborted();
    if (!response.ok) {
      const code = response.error.code;
      if (code === 'workspace_path_unavailable' && options.allowCreate) return;
      if (code === 'workspace_file_too_large') {
        throw new ActionError(
          413,
          options.allowTruncated ? 'workspace_file_too_large' : 'workspace_file_too_large_to_edit',
          options.allowTruncated ? '文件超过 1 MiB 上限，请在本地编辑' : '文件较大，请在本地编辑',
        );
      }
      if (code === 'workspace_path_forbidden') throw new ActionError(403, code, '文件路径受限');
      if (code === 'workspace_binary_file') throw new ActionError(415, code, '仅支持 UTF-8 文本文件');
      if (code === 'workspace_path_unavailable') {
        throw options.allowCreate
          ? new ActionError(409, 'workspace_conflict', '文件已变更，请重新读取后再操作')
          : new ActionError(404, 'workspace_path_unavailable', '无法访问指定的文件路径');
      }
      throw new ActionError(502, 'workspace_write_failed', '无法确认文件当前状态');
    }
    const file = parseWorkspaceRead(response.data, params.path);
    if (!options.allowTruncated && file.truncated) {
      throw new ActionError(413, 'workspace_file_too_large_to_edit', '文件较大，请在本地编辑');
    }
    if (file.sha256 !== params.base_sha256) {
      throw new ActionError(409, 'workspace_conflict', '文件已变更，请重新读取后再操作');
    }
  }
  async function dispatch(command: Extract<WorkspaceCommand, { method: 'write' | 'patch' | 'restore' | 'restore_batch' | 'verify' }>,
    ctx: Pick<ActionContext, 'actor' | 'deviceId'>): Promise<RuntimeWriteResult> {
    const id = command.params.workspace_id;
    const runtimeId = await check(command.params, ctx);
    let response: Awaited<ReturnType<typeof commands.call>>;
    try {
      response = await commands.call(runtimeId, command, new AbortController().signal, false,
        command.method === 'verify' ? 25_000 : undefined);
    } catch (error) {
      if (error instanceof ActionError && ['runtime_timeout', 'runtime_offline'].includes(error.code)) {
        const msg = command.method === 'verify'
          ? '未收到桌面验证命令结果，请检查工作区状态'
          : '未收到桌面写入确认，请核对文件和快照再操作';
        throw new ActionError(error.status, error.code, msg);
      }
      throw error;
    }
    if (!response.ok) {
      const errors = {
        workspace_readonly: [403, '工作区当前为只读'],
        workspace_conflict: [409, '文件已变更，请重新读取后再操作'],
        workspace_patch_not_found: [409, '找不到待替换的原文本片段'],
        workspace_patch_ambiguous: [409, '待替换片段在文件中出现多次，请提供更多上下文'],
        workspace_snapshot_not_found: [404, '快照不存在'],
        workspace_path_forbidden: [403, '文件路径受限'],
        workspace_path_unavailable: [404, '无法访问指定的文件路径'],
        workspace_not_found: [404, '桌面运行时找不到该工作区'],
        workspace_invalid_request: [400, '工作区操作参数无效'],
        workspace_exec_forbidden: [403, '命令或参数不在允许白名单内'],
        workspace_exec_unsupported: [409, '本机缺少对应命令行工具或需升级桌面客户端'],
        workspace_file_too_large: [413, '文件超过大小上限'],
        workspace_file_too_large_to_edit: [413, '文件较大，请在本地编辑'],
        workspace_binary_file: [415, '仅支持 UTF-8 文本文件'],
        runtime_busy: [429, '桌面运行时正在处理其他文件请求'],
      } as const;
      const code = response.error.code;
      if (Object.hasOwn(errors, code)) {
        const [status, message] = errors[code as keyof typeof errors];
        throw new ActionError(status, code, message);
      }
      throw new ActionError(502, 'workspace_write_failed', '桌面文件操作失败，请核对文件及快照');
    }
    const event = { actor: ctx.actor, subjectType: 'workspace', subjectId: id } as const;
    if (command.method === 'write') {
      const result = workspaceWrittenSchema.safeParse(response.data);
      if (result.success && result.data.path === command.params.path
        && result.data.bytes === Buffer.byteLength(command.params.text)
        && result.data.sha256 === createHash('sha256').update(command.params.text).digest('hex')) {
        const { diff: _diff, ...payload } = result.data;
        return { data: result.data, event: { ...event, kind: 'workspace.written', payload } };
      }
    } else if (command.method === 'patch') {
      const result = workspaceWrittenSchema.safeParse(response.data);
      if (result.success && result.data.path === command.params.path && result.data.bytes <= workspacePatchMaxBytes) {
        const { diff: _diff, ...payload } = result.data;
        return { data: result.data, event: { ...event, kind: 'workspace.written',
          payload: { ...payload, mode: 'patch', edits: command.params.edits.length } } };
      }
    } else if (command.method === 'restore_batch') {
      const result = workspaceBatchRestoredSchema.safeParse(response.data);
      if (result.success && result.data.restored.length === command.params.items.length) {
        return {
          data: result.data,
          event: {
            ...event, kind: 'workspace.batch_restored',
            payload: {
              count: result.data.restored.length,
              files: result.data.restored.map((row) => ({
                path: row.path, restored_from: row.restored_from, backup_snapshot_id: row.backup_snapshot_id,
              })),
            },
          },
        };
      }
    } else if (command.method === 'verify') {
      const result = workspaceVerifyResultSchema.safeParse(response.data);
      if (result.success && result.data.command === command.params.command && result.data.argc === command.params.argv.length) {
        const { output: _output, ...payload } = result.data;
        const audited = workspaceVerifiedSchema.safeParse(payload);
        if (audited.success) {
          return { data: result.data, event: { ...event, kind: 'workspace.verified', payload: audited.data } };
        }
      }
    } else {
      const result = workspaceRestoredSchema.safeParse(response.data);
      if (result.success && result.data.restored_from === command.params.snapshot_id) {
        return { data: result.data, event: { ...event, kind: 'workspace.restored', payload: result.data } };
      }
    }
    throw new ActionError(502, 'workspace_write_failed', '桌面写入结果无法核验，请核对文件及快照');
  }
  return [
    defineAction({ ...definition, name: 'workspace.write', params: workspaceWriteSchema,
      check: (params, ctx) => verifyTargetFile(params, ctx, { allowCreate: params.base_sha256 === undefined, allowTruncated: false }),
      description: '新建 UTF-8 文件或覆盖完整读取的现有文件。现有文件超过 40 KiB 不可编辑，truncated 为 true 时禁止写入。',
      validate: ({ text }) => Buffer.byteLength(text) > workspaceWriteLimit
        ? [{ code: 'custom', path: ['text'], message: '文本不能超过 256 KiB' }] : [],
      run: (params: WorkspaceWrite, ctx: Pick<ActionContext, 'actor' | 'deviceId'>) =>
        dispatch({ type: 'workspace.command', requestId: randomUUID(), method: 'write', params }, ctx),
    }),
    defineAction({ ...definition, name: 'workspace.patch', params: workspacePatchSchema,
      check: (params, ctx) => verifyTargetFile(params, ctx, { allowCreate: false, allowTruncated: true }),
      description: '按原文精确替换已存在的 UTF-8 文件片段（支持最大 1 MiB 文件，须先读取获取完整 base_sha256）。每条 old_text 须在文中唯一出现。',
      validate: ({ edits }) => edits.flatMap((edit, index) => edit.old_text === edit.new_text
        ? [{ code: 'custom' as const, path: ['edits', index, 'new_text'], message: '替换内容须与原文本不同' }] : []),
      run: (params: WorkspacePatch, ctx: Pick<ActionContext, 'actor' | 'deviceId'>) =>
        dispatch({ type: 'workspace.command', requestId: randomUUID(), method: 'patch', params }, ctx),
    }),
    defineAction({ ...definition, name: 'workspace.restore', params: workspaceRestoreSchema, check, humanOnly: true,
      description: '从快照回滚单个文件，并备份回滚前版本。',
      run: (params: WorkspaceRestore, ctx: Pick<ActionContext, 'actor' | 'deviceId'>) =>
        dispatch({ type: 'workspace.command', requestId: randomUUID(), method: 'restore', params }, ctx),
    }),
    defineAction({ ...definition, name: 'workspace.restore_batch', params: workspaceRestoreBatchSchema, check, humanOnly: true,
      description: '按快照列表批量恢复多个工作区文件（全部预检通过后执行），并备份回滚前版本。',
      validate: ({ items }) => {
        const seen = new Set<string>();
        const issues: { code: 'custom'; path: (string | number)[]; message: string }[] = [];
        items.forEach((item, index) => {
          if (seen.has(item.snapshot_id)) issues.push({ code: 'custom', path: ['items', index, 'snapshot_id'], message: '快照编号重复' });
          seen.add(item.snapshot_id);
        });
        return issues;
      },
      run: (params: WorkspaceRestoreBatch, ctx: Pick<ActionContext, 'actor' | 'deviceId'>) =>
        dispatch({ type: 'workspace.command', requestId: randomUUID(), method: 'restore_batch', params }, ctx),
    }),
    defineAction({ ...definition, name: 'workspace.verify', params: workspaceVerifySchema,
      undoReason: '验证命令已真实执行，执行记录不可撤销。',
      check: async (params, ctx) => {
        checkCommandArgv(workspaceVerifyFixedArgv, params.command, params.argv);
        const runtimeId = await check(params, ctx);
        if (ctx.actor === 'ai') commands.requireExecReady(runtimeId);
        return runtimeId;
      },
      description: '在可写工作区内运行白名单测试或构建验证命令（仅限 node --test、pnpm test、pnpm typecheck、pnpm build、npm test）。'
        + '不接受任何 - 开头参数，不经过 shell，输出最多 64 KiB，超时 15 秒。',
      run: (params: WorkspaceVerify, ctx: Pick<ActionContext, 'actor' | 'deviceId'>) => {
        checkCommandArgv(workspaceVerifyFixedArgv, params.command, params.argv);
        return dispatch({ type: 'workspace.command', requestId: randomUUID(), method: 'verify', params }, ctx);
      },
    }),
  ];
}

export function workspaceExecActions(db: PrismaClient, commands: ReturnType<typeof createRuntimeCommands>) {
  const execErrors = {
    workspace_exec_forbidden: [403, '命令或参数不在只读白名单内'],
    workspace_exec_unsupported: [409, '请升级桌面客户端以运行只读命令'],
    workspace_path_forbidden: [403, '路径超出工作区'],
    workspace_not_found: [404, '桌面运行时找不到该工作区'],
    workspace_invalid_request: [400, '命令参数无效'],
    runtime_busy: [429, '桌面运行时正在处理其他请求'],
  } as const;

  async function run(params: WorkspaceExec, ctx: { deviceId: string; actor: ActionContext['actor']; signal: AbortSignal }) {
    checkCommandArgv(workspaceExecFixedArgv, params.command, params.argv);
    const query = () => db.workspace.findFirst({
      where: { id: params.workspace_id, deletedAt: null, tier: { in: ['read', 'write'] }, runtime: runtimeOwner(ctx.deviceId) },
      select: { runtimeId: true },
    });
    const workspace = await query();
    if (!workspace) throw new ActionError(404, 'workspace_not_found', '当前设备找不到该工作区');
    const response = await commands.call(workspace.runtimeId, {
      type: 'workspace.command', requestId: randomUUID(), method: 'exec', params,
    }, ctx.signal);
    if ((await query())?.runtimeId !== workspace.runtimeId) {
      throw new ActionError(404, 'workspace_not_found', '工作区登记已变更');
    }
    if (!response.ok) {
      const code = response.error.code;
      if (Object.hasOwn(execErrors, code)) {
        const [status, message] = execErrors[code as keyof typeof execErrors];
        throw new ActionError(status, code, message);
      }
      throw new ActionError(502, 'workspace_exec_failed', '桌面命令执行失败');
    }
    const result = workspaceExecResultSchema.safeParse(response.data);
    if (!result.success || result.data.command !== params.command || result.data.argc !== params.argv.length) {
      throw new ActionError(502, 'workspace_exec_failed', '桌面返回的命令结果无法核验');
    }
    // The command already ran, so the audit record is written in its own transaction after the call.
    const { output: _output, ...payload } = result.data;
    const audited = workspaceExecutedSchema.safeParse(payload);
    if (!audited.success) throw new ActionError(502, 'workspace_exec_failed', '桌面返回的命令结果无法核验');
    await db.$transaction((tx) => appendEvent(tx, {
      actor: ctx.actor, kind: 'workspace.executed', subjectType: 'workspace', subjectId: params.workspace_id,
      payload: audited.data,
    }));
    return result.data;
  }

  return [
    defineAction({
      mode: 'runtime', tier: 'read', effects: 'runtime', name: 'workspace.exec', params: workspaceExecSchema,
      undoReason: '命令已真实执行，执行记录不可撤销。',
      description: '在已登记工作区内运行只读命令。command 仅允许 git status、git diff、git log、git show、ls、rg；参数按数组传递，不经过 shell。'
        + 'git status 不接受参数；首版不接受任何以 - 开头的参数，也不接受绝对路径。输出最多 64 KiB，超时 10 秒。',
      run: (params: WorkspaceExec, ctx: { deviceId: string; actor: ActionContext['actor']; signal: AbortSignal }) => run(params, ctx),
    }),
  ];
}

export function registerWorkspaceRoutes(app: FastifyInstance, db: PrismaClient) {
  app.get('/api/workspaces', { preHandler: requireAccess }, async (request, reply) => {
    const device = await db.device.findFirst({
      where: { id: request.deviceId, refreshHash: { not: null } }, select: { id: true },
    });
    if (!device) return reply.code(401).send({ ok: false, error: { code: 'unauthorized', message: '设备会话无效' } });
    const workspaces = await db.workspace.findMany({
      where: { deletedAt: null, runtime: runtimeOwner(request.deviceId) },
      select: { id: true, runtimeId: true, name: true, path: true, tier: true, excludes: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return reply.header('Cache-Control', 'no-store').send({ ok: true, data: { workspaces } });
  });
}
