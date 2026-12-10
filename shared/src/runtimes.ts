import { z } from 'zod';

const capabilitiesSchema = z.array(z.string().trim().min(1).max(64)).max(32);
const versionSchema = z.string().regex(/^[0-9A-Za-z.+-]{1,64}$/);

export const registerRuntimeSchema = z.object({
  capabilities: capabilitiesSchema,
  version: versionSchema.optional(),
}).strict();

export const runtimeListResponseSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    runtimes: z.array(z.object({
      id: z.string(),
      deviceId: z.string(),
      version: versionSchema.nullable().optional(),
      capabilities: capabilitiesSchema,
      lastSeenAt: z.string().datetime().nullable(),
      online: z.boolean(),
    })),
  }),
});

export const runtimeAuthFrameSchema = z.object({
  type: z.literal('auth'),
  token: z.string().regex(/^rt_[A-Za-z0-9_-]{43}$/),
}).strict();

export const runtimeHeartbeatFrameSchema = z.object({ type: z.literal('heartbeat'), version: versionSchema.optional() }).strict();

// 命令执行（0.3.3 起支持）需要在下发给桌面端前校验版本，避免旧客户端收到不认识的命令。
export function supportsWorkspaceExec(version: string | undefined) {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
  if (!parts) return false;
  const [major, minor, patch] = parts.slice(1).map(Number);
  return major! > 0 || minor! > 3 || (minor === 3 && patch! >= 3);
}
