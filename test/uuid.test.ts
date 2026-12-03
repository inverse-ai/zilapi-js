import { afterEach, expect, it, vi } from 'vitest';
import { uuid } from '../src/core/uuid';
afterEach(() => vi.unstubAllGlobals());
it('prefers randomUUID when available', async () => {
  const randomUUID = vi.fn(() => 'chosen');
  vi.stubGlobal('crypto', { randomUUID });
  expect(await uuid()).toBe('chosen');
  expect(randomUUID).toHaveBeenCalledOnce();
});
it('builds a v4 UUID using getRandomValues in edge runtimes', async () => {
  vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(255) });
  expect(await uuid()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
});
it('falls back to dynamic node:crypto without global crypto', async () => {
  vi.stubGlobal('crypto', undefined);
  expect(await uuid()).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
});

it('hashes strings with SHA-256', async () => {
  const { sha256Hex } = await import('../src/core/uuid');
  expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
