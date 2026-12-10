import { z } from 'zod';
import {
  workspaceExecAllowedFlags, workspaceExecArgLength, workspaceExecArgvLimit, workspaceExecCommands, workspaceExecDeniedArgs,
  workspaceExecFixedArgv, workspaceExecOutputLimit, workspaceExecTimeoutMs, type WorkspaceExecCommand,
  workspaceVerifyArgvLimit, workspaceVerifyCommands, workspaceVerifyFixedArgv, workspaceVerifyTimeoutMs,
  type WorkspaceVerifyCommand,
} from './workspace-exec-rules.js';

export {
  workspaceExecAllowedFlags, workspaceExecArgLength, workspaceExecArgvLimit, workspaceExecCommands, workspaceExecDeniedArgs,
  workspaceExecFixedArgv, workspaceExecOutputLimit, workspaceExecTimeoutMs, type WorkspaceExecCommand,
  workspaceVerifyArgvLimit, workspaceVerifyCommands, workspaceVerifyFixedArgv, workspaceVerifyTimeoutMs,
  type WorkspaceVerifyCommand,
};

const id = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const exclude = z.string().min(1).max(255).regex(/^[^\\/:\x00]+$/);
export const workspaceRegisterSchema = z.object({
  name: z.string().min(1).max(100),
  path: z.string().min(1).max(1024),
  runtimeId: id,
  tier: z.literal('read'),
  excludes: z.array(exclude).max(32),
}).strict();
export const workspaceIdSchema = z.object({ id }).strict();

const workspaceTarget = z.object({ workspace_id: id, path: z.string().max(1024).default('') }).strict();
export const workspaceCatalogSchema = z.object({}).strict();
export const workspaceListSchema = workspaceTarget.extend({ depth: z.number().int().min(1).max(12).default(1) });
export const workspaceSearchSchema = workspaceTarget.extend({ keyword: z.string().min(1).max(200) });
export const workspaceReadSchema = workspaceTarget.extend({
  path: z.string().min(1).max(1024),
  start_line: z.number().int().min(1).max(1_000_000).optional(),
  end_line: z.number().int().min(1).max(1_000_000).optional(),
}).strict();
export const workspaceOutlineSchema = workspaceTarget.extend({
  path: z.string().max(1024).default(''),
}).strict();
export const workspaceTierSchema = z.object({ workspace_id: id, tier: z.enum(['read', 'write']) }).strict();
export const workspaceSha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const workspaceEditLimit = 40 * 1024;
export const workspaceWriteLimit = 256 * 1024;
export const workspacePatchMaxBytes = 1024 * 1024;
export const workspaceWriteSchema = workspaceReadSchema.extend({
  text: z.string().max(workspaceWriteLimit), base_sha256: workspaceSha256.optional(),
});
export const workspacePatchEditSchema = z.object({
  old_text: z.string().min(1).max(64 * 1024),
  new_text: z.string().max(64 * 1024),
}).strict();
export const workspacePatchSchema = workspaceReadSchema.extend({
  base_sha256: workspaceSha256,
  edits: z.array(workspacePatchEditSchema).min(1).max(20),
}).strict();
export const workspaceRestoreSchema = z.object({
  workspace_id: id, snapshot_id: id, base_sha256: workspaceSha256,
}).strict();
export const workspaceRestoreBatchItemSchema = z.object({
  snapshot_id: id, base_sha256: workspaceSha256.nullable(),
}).strict();
export const workspaceRestoreBatchSchema = z.object({
  workspace_id: id,
  items: z.array(workspaceRestoreBatchItemSchema).min(1).max(20),
}).strict();
const diffSchema = z.object({
  rows: z.array(z.object({ kind: z.enum(['context', 'add', 'remove']), text: z.string() })).max(400),
  added: z.number().int().nonnegative(), removed: z.number().int().nonnegative(), truncated: z.boolean(),
});
export const workspaceWrittenSchema = z.object({
  path: z.string().min(1).max(1024), bytes: z.number().int().min(0).max(workspacePatchMaxBytes),
  sha256: workspaceSha256, snapshot_id: id, diff: diffSchema,
}).strict();
export const workspaceRestoredSchema = z.object({
  path: z.string().min(1).max(1024), sha256: workspaceSha256.nullable(), restored_from: id, backup_snapshot_id: id,
}).strict();
export const workspaceBatchRestoredSchema = z.object({
  restored: z.array(workspaceRestoredSchema).min(1).max(20),
}).strict();
export type WorkspaceDiff = z.infer<typeof diffSchema>;
export type WorkspaceWritten = z.infer<typeof workspaceWrittenSchema>;
export type WorkspaceRestored = z.infer<typeof workspaceRestoredSchema>;
export type WorkspaceBatchRestored = z.infer<typeof workspaceBatchRestoredSchema>;
export type WorkspaceWrite = z.infer<typeof workspaceWriteSchema>;
export type WorkspacePatchEdit = z.infer<typeof workspacePatchEditSchema>;
export type WorkspacePatch = z.infer<typeof workspacePatchSchema>;
export type WorkspaceRestore = z.infer<typeof workspaceRestoreSchema>;
export type WorkspaceRestoreBatchItem = z.infer<typeof workspaceRestoreBatchItemSchema>;
export type WorkspaceRestoreBatch = z.infer<typeof workspaceRestoreBatchSchema>;

// P3-1 只读命令执行器规则常量统一来自 ./workspace-exec-rules.js，已在顶部重导出。
export const workspaceExecSchema = z.object({
  workspace_id: id,
  command: z.enum(workspaceExecCommands),
  argv: z.array(z.string().max(workspaceExecArgLength)).max(workspaceExecArgvLimit).default([]),
}).strict();
export type WorkspaceExec = z.infer<typeof workspaceExecSchema>;
// 输出正文只回给调用方，不进事件也不进日志。
export const workspaceExecResultSchema = z.object({
  command: z.enum(workspaceExecCommands),
  argc: z.number().int().min(0).max(workspaceExecArgvLimit),
  exit_code: z.number().int().min(0).max(255).nullable(),
  duration_ms: z.number().int().min(0).max(workspaceExecTimeoutMs + 5_000),
  truncated: z.boolean(),
  timed_out: z.boolean(),
  output: z.string().max(workspaceExecOutputLimit),
}).strict();
export type WorkspaceExecResult = z.infer<typeof workspaceExecResultSchema>;
// 事件 payload 只记元数据，不含输出正文。
export const workspaceExecutedSchema = workspaceExecResultSchema.omit({ output: true }).strict();
export type WorkspaceExecuted = z.infer<typeof workspaceExecutedSchema>;

export const workspaceVerifySchema = z.object({
  workspace_id: id,
  command: z.enum(workspaceVerifyCommands),
  argv: z.array(z.string().max(workspaceExecArgLength)).max(workspaceVerifyArgvLimit).default([]),
}).strict();
export type WorkspaceVerify = z.infer<typeof workspaceVerifySchema>;
export const workspaceVerifyResultSchema = z.object({
  command: z.enum(workspaceVerifyCommands),
  argc: z.number().int().min(0).max(workspaceVerifyArgvLimit),
  exit_code: z.number().int().min(0).max(255).nullable(),
  duration_ms: z.number().int().min(0).max(workspaceVerifyTimeoutMs + 5_000),
  truncated: z.boolean(),
  timed_out: z.boolean(),
  output: z.string().max(workspaceExecOutputLimit),
}).strict();
export type WorkspaceVerifyResult = z.infer<typeof workspaceVerifyResultSchema>;
export const workspaceVerifiedSchema = workspaceVerifyResultSchema.omit({ output: true }).strict();
export type WorkspaceVerified = z.infer<typeof workspaceVerifiedSchema>;

const command = z.object({ type: z.literal('workspace.command'), requestId: z.string().uuid() }).strict();
export const workspaceCommandSchema = z.discriminatedUnion('method', [
  command.extend({ method: z.literal('list'), params: workspaceListSchema }),
  command.extend({ method: z.literal('search'), params: workspaceSearchSchema }),
  command.extend({ method: z.literal('outline'), params: workspaceOutlineSchema }),
  command.extend({ method: z.literal('read'), params: workspaceReadSchema }),
  command.extend({ method: z.literal('write'), params: workspaceWriteSchema }),
  command.extend({ method: z.literal('patch'), params: workspacePatchSchema }),
  command.extend({ method: z.literal('restore'), params: workspaceRestoreSchema }),
  command.extend({ method: z.literal('restore_batch'), params: workspaceRestoreBatchSchema }),
  command.extend({ method: z.literal('exec'), params: workspaceExecSchema }),
  command.extend({ method: z.literal('verify'), params: workspaceVerifySchema }),
]);
export type WorkspaceCommand = z.infer<typeof workspaceCommandSchema>;

export const workspaceResultSchema = z.object({
  type: z.literal('workspace.result'), requestId: z.string().uuid(),
  result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), data: z.unknown() }),
    z.object({ ok: z.literal(false), error: z.object({ code: z.string().regex(/^[a-z_]{1,60}$/), message: z.string().max(160) }) }),
  ]),
}).strict();
export const workspaceOutputSchema = z.object({
  type: z.literal('workspace.output'),
  requestId: z.string().uuid(),
  chunk: z.string().max(16_384),
}).strict();
export type WorkspaceOutput = z.infer<typeof workspaceOutputSchema>;

export const workspaceDataSchemas = {
  list: z.array(z.object({ path: z.string().max(1024), kind: z.enum(['directory', 'file']) })).max(200),
  search: z.array(z.object({ path: z.string().max(1024), line: z.number().int().positive(), excerpt: z.string().max(240) })).max(200),
  outline: z.array(z.object({
    path: z.string().max(1024),
    symbols: z.array(z.object({ line: z.number().int().positive(), kind: z.string().max(32), name: z.string().max(120) })).max(60),
  })).max(60),
  read: z.object({
    path: z.string().max(1024), text: z.string().max(workspaceEditLimit), bytes: z.number().int().nonnegative().max(workspaceEditLimit),
    truncated: z.boolean(), fileBytes: z.number().int().nonnegative().max(1024 * 1024),
    sha256: workspaceSha256,
    start_line: z.number().int().min(1).optional(),
    end_line: z.number().int().min(1).optional(),
    total_lines: z.number().int().min(1).optional(),
  }),
  exec: workspaceExecResultSchema,
  verify: workspaceVerifyResultSchema,
};

export type Workspace = {
  id: string; runtimeId: string; name: string; path: string; tier: 'read' | 'write'; excludes: string[]; createdAt: string;
};
export type WorkspaceEntry = { path: string; kind: 'directory' | 'file' };
export type WorkspaceMatch = { path: string; line: number; excerpt: string };
export type WorkspaceFile = z.infer<typeof workspaceDataSchemas.read>;
export type WorkspaceSnapshot = {
  snapshot_id: string; workspace_id: string; path: string; created_at: string; reason: 'write' | 'restore';
  before_sha256: string | null; before_bytes: number | null; after_sha256: string | null;
};
export type WorkspaceReply<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };
export type WorkspaceBridge = {
  register(name: string, excludes: string[]): Promise<WorkspaceReply<Workspace | null>>;
  unregister(id: string): Promise<WorkspaceReply<null>>;
  workspaces(): Promise<WorkspaceReply<{ workspaces: Workspace[]; cached: boolean }>>;
  list(id: string, path: string, depth: number): Promise<WorkspaceReply<WorkspaceEntry[]>>;
  search(id: string, path: string, keyword: string): Promise<WorkspaceReply<WorkspaceMatch[]>>;
  read(id: string, path: string, maxBytes?: number): Promise<WorkspaceReply<WorkspaceFile>>;
  tier(id: string, tier: Workspace['tier']): Promise<WorkspaceReply<{ tier: Workspace['tier'] }>>;
  write(input: WorkspaceWrite): Promise<WorkspaceReply<WorkspaceWritten>>;
  patch(input: WorkspacePatch): Promise<WorkspaceReply<WorkspaceWritten>>;
  restore(input: WorkspaceRestore): Promise<WorkspaceReply<WorkspaceRestored>>;
  restoreBatch(input: WorkspaceRestoreBatch): Promise<WorkspaceReply<WorkspaceBatchRestored>>;
  snapshots(id: string): Promise<WorkspaceReply<WorkspaceSnapshot[]>>;
  exec(input: WorkspaceExec): Promise<WorkspaceReply<WorkspaceExecResult>>;
  verify(input: WorkspaceVerify): Promise<WorkspaceReply<WorkspaceVerifyResult>>;
};
