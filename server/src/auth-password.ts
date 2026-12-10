import { hash, verify, type Options } from '@node-rs/argon2';
import { maxPasswordLength } from '@selfhub/shared';
import { appendEvent } from './db/events.js';
import type { PrismaClient } from './generated/prisma/client.js';

export const selfUsername = 'self';

const argonOptions: Options = {
  algorithm: 2, // Argon2id，在该库类型中是 ambient const enum。
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
};

export function hashPassword(password: string) {
  return hash(password, argonOptions);
}

export function verifyPassword(passwordHash: string, password: string) {
  return verify(passwordHash, password, argonOptions);
}

export class WeakPassword extends Error {}

export function checkPasswordStrength(password: string): void {
  const length = [...password].length;
  const compact = password.trim().toLowerCase();
  const obvious = /^(?:password|selfhub|qwerty|letmein|admin|changeme)[\d\p{P}\p{S}\s]*$/u;
  const repeating = /^(.{1,4})\1+$/u;
  const sequences = [
    '012345678901234567890123456789', '987654321098765432109876543210',
    'abcdefghijklmnopqrstuvwxyz', 'zyxwvutsrqponmlkjihgfedcba',
  ];
  if (length < 15 || length > maxPasswordLength || !compact || obvious.test(compact)
    || repeating.test(compact) || sequences.some((sequence) => sequence.includes(compact))) {
    throw new WeakPassword('密码须为 15–128 个字符，且不能是常见口令、简单重复或顺序串。');
  }
}

export async function initializeAccount(db: PrismaClient, password: string): Promise<boolean> {
  checkPasswordStrength(password);
  const passwordHash = await hashPassword(password);
  return db.$transaction(async (tx) => {
    const inserted = await tx.$executeRaw`
      INSERT INTO "user" ("id", "password_hash", "updated_at")
      VALUES (${selfUsername}, ${passwordHash}, CURRENT_TIMESTAMP)
      ON CONFLICT ("id") DO NOTHING
    `;
    if (inserted === 0) return false;

    await appendEvent(tx, {
      actor: 'user',
      kind: 'user.initialized',
      subjectType: 'user',
      subjectId: selfUsername,
      payload: {},
    });
    return true;
  });
}
