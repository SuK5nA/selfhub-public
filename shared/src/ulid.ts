const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** ULID 编码，随机字节由调用端提供。 */
export function encodeUlid(now: number, entropy: Uint8Array): string {
  if (!Number.isSafeInteger(now) || now < 0 || now > 0xffffffffffff) {
    throw new RangeError('ULID 时间戳必须在 0 到 281474976710655 之间');
  }
  if (entropy.length !== 10) throw new RangeError('ULID 需要 10 个随机字节');

  let time = BigInt(now);
  let result = '';
  for (let i = 0; i < 10; i += 1) {
    result = alphabet.charAt(Number(time & 31n)) + result;
    time >>= 5n;
  }

  let random = 0n;
  for (const byte of entropy) random = (random << 8n) | BigInt(byte);
  for (let i = 0; i < 16; i += 1) {
    result += alphabet.charAt(Number(random & 31n));
    random >>= 5n;
  }
  return result;
}
