import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  modelProfileCreateSchema, modelProfileDeleteSchema, modelProfileStoredPayloadSchema,
  modelProfileSummarySchema, modelProfileUpdateSchema,
  type ModelProfileStoredPayload, type ModelProfileSummary,
} from '@selfhub/shared';
import { requireAccess } from './auth.js';
import { appendEvent } from './db/events.js';
import { SELF_OWNER_ID } from './db/items.js';
import type { Event, Item, Prisma, PrismaClient } from './generated/prisma/client.js';
import { ulid } from './lib/ulid.js';
import { getModelConfig, parseModelEndpoint, type ModelConfig } from './model.js';
import { ActionError, defineAction, defineModule, type ActionContext, type ActionIssue } from './registry.js';
import { databaseUnavailable, rejectRequest } from './review.js';

const active = { type: 'model_profile', ownerId: SELF_OWNER_ID, deletedAt: null };
const localHumanWrite = { mode: 'cloud', tier: 'write', effects: 'local', humanOnly: true } as const;
const secretKeyMinLength = 16;

export const modelProfileModule = defineModule({
  type: 'model_profile',
  schema: modelProfileStoredPayloadSchema,
  views: ['list'],
  triggers: ['model.profile_created', 'model.profile_updated', 'model.profile_deleted', 'model.undone'],
});

function derivedSecretKey(): Buffer | undefined {
  const raw = process.env.MODEL_SECRET_KEY?.trim();
  if (!raw || raw.length < secretKeyMinLength) return undefined;
  return createHash('sha256').update('selfhub-model-secret:v1:' + raw).digest();
}

export function hasModelSecretKey() {
  return Boolean(derivedSecretKey());
}

export function maskApiKey(key: string) {
  const trimmed = key.trim();
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 3)}****${trimmed.slice(-4)}`;
}

function encryptApiKey(plaintext: string): string {
  const key = derivedSecretKey();
  if (!key) {
    throw new ActionError(503, 'model_secret_not_configured', '服务端尚未配置 MODEL_SECRET_KEY（至少 16 位），无法加密保存自定义密钥');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptApiKey(ciphertext: string): string {
  const key = derivedSecretKey();
  if (!key) {
    throw new ActionError(503, 'model_secret_not_configured', '服务端尚未配置 MODEL_SECRET_KEY，无法解密自定义模型密钥');
  }
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new ActionError(503, 'model_secret_invalid', '已保存的模型密钥格式无效，请重新填写密钥');
  }
  try {
    const iv = Buffer.from(parts[1]!, 'base64');
    const tag = Buffer.from(parts[2]!, 'base64');
    const data = Buffer.from(parts[3]!, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new ActionError(503, 'model_secret_invalid', '自定义模型密钥解密失败，请核对 MODEL_SECRET_KEY 或重新保存密钥');
  }
}

function validateUrlField(baseUrl: string): ActionIssue[] {
  if (!parseModelEndpoint(baseUrl)) {
    return [{
      code: 'custom',
      path: ['base_url'],
      message: 'API 地址须为 https://（仅本机回环地址允许 http://），且不得包含账号、查询串或片段',
    }];
  }
  return [];
}

function parsePayload(item: Pick<Item, 'payload'>): ModelProfileStoredPayload {
  return modelProfileStoredPayloadSchema.parse(item.payload);
}

function serializeSummary(item: Item): ModelProfileSummary {
  const payload = parsePayload(item);
  return modelProfileSummarySchema.parse({
    id: item.id,
    source_kind: 'custom',
    title: item.title,
    base_url: payload.base_url,
    key_hint: payload.key_hint,
    model_name: payload.model_name,
    fallback_model: payload.fallback_model,
    max_context_tokens: payload.max_context_tokens,
    max_output_tokens: payload.max_output_tokens,
    thinking_level: payload.thinking_level,
    input_cost_per_million: payload.input_cost_per_million,
    output_cost_per_million: payload.output_cost_per_million,
    is_default: payload.is_default,
    version: item.version,
    updated_at: item.updatedAt.toISOString(),
  });
}

async function clearOtherDefaults(tx: Prisma.TransactionClient, excludeId?: string) {
  const others = await tx.item.findMany({
    where: {
      ...active,
      ...(excludeId ? { id: { not: excludeId } } : {}),
      payload: { path: ['is_default'], equals: true },
    },
  });
  for (const row of others) {
    const parsed = modelProfileStoredPayloadSchema.safeParse(row.payload);
    if (!parsed.success || !parsed.data.is_default) continue;
    await tx.item.update({
      where: { id: row.id },
      data: { payload: { ...parsed.data, is_default: false }, version: { increment: 1 } },
    });
  }
}

function versionFrom(event: Readonly<Event>) {
  if (event.subjectType !== 'item' || !event.payload || typeof event.payload !== 'object'
    || Array.isArray(event.payload) || typeof event.payload.version !== 'number') return;
  return event.payload.version;
}

async function undoModelProfile(event: Readonly<Event>, { tx }: ActionContext) {
  const version = versionFrom(event);
  if (version === undefined) return false;
  const where = { ...active, id: event.subjectId, version };
  if (event.kind === 'model.profile_created') {
    return (await tx.item.updateMany({ where, data: { deletedAt: new Date(), version: { increment: 1 } } })).count === 1;
  }
  if (event.kind === 'model.profile_deleted') {
    return (await tx.item.updateMany({
      where: { type: 'model_profile', ownerId: SELF_OWNER_ID, id: event.subjectId, version, deletedAt: { not: null } },
      data: { deletedAt: null, version: { increment: 1 } },
    })).count === 1;
  }
  const before = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
    ? event.payload.before : undefined;
  if (!before || typeof before !== 'object' || Array.isArray(before) || typeof before.title !== 'string') return false;
  const payload = modelProfileStoredPayloadSchema.safeParse(before.payload);
  if (!payload.success) return false;
  if (payload.data.is_default) await clearOtherDefaults(tx, event.subjectId);
  return (await tx.item.updateMany({
    where,
    data: { title: before.title, payload: payload.data, version: { increment: 1 } },
  })).count === 1;
}

const missingProfile = () => new ActionError(404, 'model_profile_not_found', '模型来源不存在');
const versionConflict = () => new ActionError(409, 'version_conflict', '模型来源版本已变化，请刷新后重试');

export const modelProfileActions = [
  defineAction({
    ...localHumanWrite,
    name: 'model.profile_create',
    description: '新增一个自定义模型来源（API 密钥加密存储）。',
    params: modelProfileCreateSchema,
    validate: (input) => validateUrlField(input.base_url),
    async run(input, { tx, actor, deviceId }) {
      const id = ulid();
      const encryptedKey = encryptApiKey(input.api_key);
      const keyHint = maskApiKey(input.api_key);
      const isDefault = input.is_default ?? false;
      if (isDefault) await clearOtherDefaults(tx);
      const payload: ModelProfileStoredPayload = {
        base_url: input.base_url,
        encrypted_key: encryptedKey,
        key_hint: keyHint,
        model_name: input.model_name,
        fallback_model: input.fallback_model?.trim() || null,
        max_context_tokens: input.max_context_tokens,
        max_output_tokens: input.max_output_tokens,
        thinking_level: input.thinking_level,
        input_cost_per_million: input.input_cost_per_million ?? null,
        output_cost_per_million: input.output_cost_per_million ?? null,
        is_default: isDefault,
      };
      const item = await tx.item.create({
        data: { id, ownerId: SELF_OWNER_ID, type: modelProfileModule.type, title: input.title, payload, tags: [], version: 1 },
      });
      const event = await appendEvent(tx, {
        actor,
        kind: 'model.profile_created',
        subjectId: item.id,
        // Never write api_key or ciphertext into event logs.
        payload: { item_id: item.id, version: item.version, model_name: payload.model_name, base_url: payload.base_url, byDeviceId: deviceId },
      });
      return { id: item.id, version: item.version, seq: event.seq.toString(), key_hint: keyHint };
    },
    undo: { eventKind: 'model.profile_created', run: undoModelProfile },
  }),
  defineAction({
    ...localHumanWrite,
    name: 'model.profile_update',
    description: '修改自定义模型来源参数或更换密钥。',
    params: modelProfileUpdateSchema,
    validate: (input) => (input.base_url !== undefined ? validateUrlField(input.base_url) : []),
    async run(input, { tx, actor, deviceId }) {
      const current = await tx.item.findFirst({ where: { ...active, id: input.id } });
      if (!current) throw missingProfile();
      if (current.version !== input.base_version) throw versionConflict();
      const before = parsePayload(current);
      const encryptedKey = input.api_key !== undefined ? encryptApiKey(input.api_key) : before.encrypted_key;
      const keyHint = input.api_key !== undefined ? maskApiKey(input.api_key) : before.key_hint;
      const nextDefault = input.is_default ?? before.is_default;
      if (nextDefault) await clearOtherDefaults(tx, current.id);
      const nextPayload: ModelProfileStoredPayload = {
        base_url: input.base_url ?? before.base_url,
        encrypted_key: encryptedKey,
        key_hint: keyHint,
        model_name: input.model_name ?? before.model_name,
        fallback_model: input.fallback_model === undefined ? before.fallback_model : (input.fallback_model?.trim() || null),
        max_context_tokens: input.max_context_tokens ?? before.max_context_tokens,
        max_output_tokens: input.max_output_tokens ?? before.max_output_tokens,
        thinking_level: input.thinking_level ?? before.thinking_level,
        input_cost_per_million: input.input_cost_per_million === undefined ? before.input_cost_per_million : input.input_cost_per_million,
        output_cost_per_million: input.output_cost_per_million === undefined ? before.output_cost_per_million : input.output_cost_per_million,
        is_default: nextDefault,
      };
      const nextTitle = input.title ?? current.title;
      const updated = await tx.item.updateMany({
        where: { ...active, id: current.id, version: input.base_version },
        data: { title: nextTitle, payload: nextPayload, version: { increment: 1 } },
      });
      if (updated.count !== 1) throw versionConflict();
      const nextVersion = input.base_version + 1;
      const event = await appendEvent(tx, {
        actor,
        kind: 'model.profile_updated',
        subjectId: current.id,
        payload: {
          before: { title: current.title, payload: before },
          version: nextVersion,
          model_name: nextPayload.model_name,
          byDeviceId: deviceId,
        },
      });
      return { id: current.id, version: nextVersion, seq: event.seq.toString(), key_hint: keyHint };
    },
    undo: { eventKind: 'model.profile_updated', run: undoModelProfile },
  }),
  defineAction({
    ...localHumanWrite,
    name: 'model.profile_delete',
    description: '软删除自定义模型来源，可撤销。',
    params: modelProfileDeleteSchema,
    async run(input, { tx, actor, deviceId }) {
      const current = await tx.item.findFirst({ where: { ...active, id: input.id } });
      if (!current) throw missingProfile();
      if (current.version !== input.base_version) throw versionConflict();
      const updated = await tx.item.updateMany({
        where: { ...active, id: current.id, version: input.base_version },
        data: { deletedAt: new Date(), version: { increment: 1 } },
      });
      if (updated.count !== 1) throw versionConflict();
      const nextVersion = input.base_version + 1;
      const event = await appendEvent(tx, {
        actor,
        kind: 'model.profile_deleted',
        subjectId: current.id,
        payload: { item_id: current.id, version: nextVersion, byDeviceId: deviceId },
      });
      return { id: current.id, version: nextVersion, seq: event.seq.toString() };
    },
    undo: { eventKind: 'model.profile_deleted', run: undoModelProfile },
  }),
];

function configFromStored(payload: ModelProfileStoredPayload): ModelConfig {
  const endpoint = parseModelEndpoint(payload.base_url);
  if (!endpoint) throw new ActionError(400, 'invalid_model_url', '模型来源地址无效');
  const key = decryptApiKey(payload.encrypted_key);
  const names = payload.fallback_model && payload.fallback_model !== payload.model_name
    ? [payload.model_name, payload.fallback_model] : [payload.model_name];
  return {
    endpoint,
    key,
    names,
    inputRate: payload.input_cost_per_million ?? NaN,
    outputRate: payload.output_cost_per_million ?? NaN,
    maxContextTokens: payload.max_context_tokens,
    maxOutputTokens: payload.max_output_tokens,
    thinkingLevel: payload.thinking_level,
  };
}

export async function resolveModelConfig(db: PrismaClient, profileId?: string): Promise<ModelConfig | undefined> {
  if (profileId === 'env-default') return getModelConfig();
  if (profileId) {
    const item = await db.item.findFirst({ where: { ...active, id: profileId } });
    if (!item) throw missingProfile();
    return configFromStored(parsePayload(item));
  }
  const defaultItem = await db.item.findFirst({
    where: { ...active, payload: { path: ['is_default'], equals: true } },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
  });
  if (defaultItem) return configFromStored(parsePayload(defaultItem));
  return getModelConfig();
}

export function registerModelProfileRoutes(app: FastifyInstance, db: PrismaClient) {
  app.get('/api/model-profiles', { preHandler: requireAccess }, async (_request, reply) => {
    try {
      const rows = await db.item.findMany({
        where: active,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: 50,
      });
      const custom = rows.map(serializeSummary);
      const env = getModelConfig();
      const hasCustomDefault = custom.some((p) => p.is_default);
      const envSummary: ModelProfileSummary[] = env ? [{
        id: 'env-default',
        source_kind: 'env',
        title: '环境变量默认模型',
        base_url: new URL('.', env.endpoint).toString().replace(/\/$/, ''),
        key_hint: maskApiKey(env.key),
        model_name: env.names[0]!,
        fallback_model: env.names[1] ?? null,
        max_context_tokens: env.maxContextTokens,
        max_output_tokens: env.maxOutputTokens,
        thinking_level: env.thinkingLevel,
        input_cost_per_million: Number.isFinite(env.inputRate) ? env.inputRate : null,
        output_cost_per_million: Number.isFinite(env.outputRate) ? env.outputRate : null,
        is_default: !hasCustomDefault,
        version: 0,
        updated_at: null,
      }] : [];
      return { ok: true, data: { profiles: [...custom, ...envSummary], secret_configured: hasModelSecretKey() } };
    } catch (error) {
      if (databaseUnavailable(error)) return rejectRequest(reply, 503, 'database_unavailable', '数据库暂不可用');
      throw error;
    }
  });
}
