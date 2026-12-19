import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Compares without giving away, through the time it takes, how much of a guess was right. */
export const isSame = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/** Whether a webhook really came from the sender who shares this secret with us. */
export function isSigned(
  body: Buffer,
  signature: unknown,
  secret: string,
  encoding: 'base64' | 'hex'
) {
  const expected = createHmac('sha256', secret).update(body).digest(encoding);
  return typeof signature === 'string' && isSame(signature, expected);
}
