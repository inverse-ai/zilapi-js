import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZilAPI } from '../src/index';
import { BASE, json, scripted } from './helpers';
// The API key comes from ZILAPI_KEY first, then ZILAPI_API_KEY (the older name).
const NEW = 'zil_test_KEYENVNEWNAME';
const OLD = 'zil_test_KEYENVOLDNAME';
afterEach(() => vi.unstubAllEnvs());
async function sentKey(
  env: Record<string, string>,
  options: { apiKey?: string } = {},
): Promise<string | null> {
  vi.stubEnv('ZILAPI_KEY', env.ZILAPI_KEY ?? '');
  vi.stubEnv('ZILAPI_API_KEY', env.ZILAPI_API_KEY ?? '');
  const mock = scripted({ method: 'GET', path: BASE + '/v1/me', reply: json({ mode: 'test' }) });
  await new ZilAPI({ ...options, baseURL: BASE, fetch: mock.fetch }).me();
  return mock.calls[0]!.headers.get('authorization');
}
describe('API key environment variables', () => {
  it.each([
    ['ZILAPI_KEY only', { ZILAPI_KEY: NEW }, NEW],
    ['ZILAPI_API_KEY only (older name)', { ZILAPI_API_KEY: OLD }, OLD],
    ['both set: ZILAPI_KEY wins', { ZILAPI_KEY: NEW, ZILAPI_API_KEY: OLD }, NEW],
    ['both set to the same key', { ZILAPI_KEY: NEW, ZILAPI_API_KEY: NEW }, NEW],
  ])('%s', async (_name, env: Record<string, string>, expected) => {
    expect(await sentKey(env)).toBe(`Bearer ${expected}`);
  });
  it('an explicit apiKey beats both variables', async () => {
    expect(await sentKey({ ZILAPI_KEY: NEW, ZILAPI_API_KEY: OLD }, { apiKey: 'zil_test_EXPLICIT' })).toBe(
      'Bearer zil_test_EXPLICIT',
    );
  });
  it('neither set: a clear error naming ZILAPI_KEY (and the older name)', () => {
    vi.stubEnv('ZILAPI_KEY', '');
    vi.stubEnv('ZILAPI_API_KEY', '');
    expect(() => new ZilAPI({ baseURL: BASE })).toThrow(/ZILAPI_KEY environment variable/);
    expect(() => new ZilAPI({ baseURL: BASE })).toThrow(/ZILAPI_API_KEY, the older name/);
  });
});
