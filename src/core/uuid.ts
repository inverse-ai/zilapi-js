import { nodeImport } from './node';
/** Generate a cryptographically random v4 idempotency key in browsers and Node 18. */
export async function uuid(): Promise<string> {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  if (globalThis.crypto?.getRandomValues) {
    const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6]! & 0x0f) | 0x40;
    b[8] = (b[8]! & 0x3f) | 0x80;
    const hex = [...b].map((n) => n.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  const { randomUUID } = await nodeImport<typeof import('node:crypto')>('node:crypto');
  return randomUUID();
}
/** SHA-256 of a string as lowercase hex (Web Crypto, or node:crypto where it is missing). */
export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  if (globalThis.crypto?.subtle) {
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    return [...digest].map((n) => n.toString(16).padStart(2, '0')).join('');
  }
  const { createHash } = await nodeImport<typeof import('node:crypto')>('node:crypto');
  return createHash('sha256').update(bytes).digest('hex');
}
