import { z } from 'zod';
import { serviceEndpointPattern } from './service-endpoint.js';

const id = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const httpStatus = z.number().int().min(100).max(599);
const latency = z.number().int().nonnegative().max(60_000);
const networkError = z.enum(['timeout', 'refused', 'dns', 'invalid', 'tls']);
export const serviceErrorCodeSchema = z.enum([...networkError.options, 'http_error']);
export const serviceAlertStatusSchema = z.enum(['down', 'recovered']);

const endpoint = z.string().trim().max(2048).url().regex(serviceEndpointPattern, '请输入无凭据的 HTTP 或 HTTPS 地址');
const tags = z.array(z.string().trim().min(1).max(64)).max(24);
const version = z.number().int().positive();
const timestamp = z.string().datetime();

export const serviceProbeResultSchema = z.union([
  z.object({
    reachable: z.literal(true), http_status: httpStatus.min(200).max(299), latency_ms: latency, error_code: z.null(),
  }).strict(),
  z.object({
    reachable: z.literal(false), http_status: z.union([httpStatus.max(199), httpStatus.min(300)]),
    latency_ms: latency, error_code: z.literal('http_error'),
  }).strict(),
  z.object({
    reachable: z.literal(false), http_status: z.null(), latency_ms: latency, error_code: networkError,
  }).strict(),
]);

export const servicePayloadSchema = z.object({
  endpoint, via_runtime: id, health: z.literal('http'), last_ok: timestamp.nullable(),
  last_checked_at: timestamp.nullable(), last_status: httpStatus.nullable(), last_latency_ms: latency.nullable(),
  last_error: serviceErrorCodeSchema.nullable(),
  auto_probe: z.boolean().default(false),
  consecutive_failures: z.number().int().nonnegative().default(0),
  alert_opened_at: timestamp.nullable().default(null),
  alert_last_error: serviceErrorCodeSchema.nullable().default(null),
  alert_last_recovered_at: timestamp.nullable().default(null),
});

export const serviceRegisterSchema = z.object({
  title: z.string().trim().min(1).max(200), endpoint, runtime_id: id, tags: tags.optional(),
}).strict();
export const serviceIdSchema = z.object({ service_id: id }).strict();
export const serviceRecordSchema = serviceIdSchema.extend({
  base_version: version, result: serviceProbeResultSchema, checked_at: timestamp,
});
export const serviceRemoveSchema = serviceIdSchema.extend({ base_version: version });
export const serviceRenameSchema = serviceRemoveSchema.extend({ title: z.string().trim().min(1).max(200) });
export const serviceAutoProbeSchema = serviceRemoveSchema;
export const serviceSetAutoProbeSchema = serviceRemoveSchema.extend({ auto_probe: z.boolean() });
export const serviceListSchema = z.object({}).strict();
export const serviceSchema = servicePayloadSchema.extend({
  id, title: z.string(), tags, version, probe_unavailable: z.boolean().default(false),
});
export const serviceListDataSchema = z.object({ services: z.array(serviceSchema) });

export const serviceCommandSchema = z.object({
  type: z.literal('service.command'), requestId: z.string().uuid(), endpoint,
}).strict();
export const serviceResultSchema = z.object({
  type: z.literal('service.result'), requestId: z.string().uuid(), result: serviceProbeResultSchema,
}).strict();

// This version is advertised on the current connection before dispatch.
export function supportsServiceProbe(version: string | undefined) {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
  if (!parts) return false;
  const [major, minor, patch] = parts.slice(1).map(Number);
  return major! > 0 || minor! > 3 || (minor === 3 && patch! >= 2);
}

export type ServiceProbeResult = z.infer<typeof serviceProbeResultSchema>;
export type ServiceCommand = z.infer<typeof serviceCommandSchema>;
export type Service = z.infer<typeof serviceSchema>;
