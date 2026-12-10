import { randomBytes } from 'node:crypto';
import { encodeUlid } from '@selfhub/shared';

export function ulid(now: number = Date.now()): string {
  return encodeUlid(now, randomBytes(10));
}
