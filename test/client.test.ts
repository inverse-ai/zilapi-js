import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import { ZilAPI, ZilAPIError, VERSION } from '../src/index';
import pkg from '../package.json';
import { BASE, json, scripted } from './helpers';
afterEach(() => vi.unstubAllGlobals());
afterEach(() => vi.unstubAllEnvs());
describe('client', () => {
  it('uses environment defaults, strips slashes and sends headers', async () => {
    vi.stubEnv('ZILAPI_KEY', 'fixture-key');
    vi.stubEnv('ZILAPI_API_KEY', '');
    vi.stubEnv('ZILAPI_BASE_URL', BASE + '///');
    const mock = scripted({ method: 'GET', path: BASE + '/v1/me', reply: json({ mode: 'test' }) });
    const client = new ZilAPI({ fetch: mock.fetch, defaultHeaders: { 'X-Default': 'yes' } });
    await client.me({ headers: { 'X-Request': 'yes' } });
    const h = mock.calls[0]!.headers;
    expect(h.get('authorization')).toBe('Bearer fixture-key');
    expect(h.get('accept')).toBe('application/json');
    expect(h.get('x-zilapi-client')).toBe(`zilapi-js/${VERSION}`);
    expect(h.get('user-agent')?.startsWith(`zilapi-js/${VERSION} node/`)).toBe(true);
    expect(h.get('x-default')).toBe('yes');
    expect(h.get('x-request')).toBe('yes');
    expect(JSON.stringify(client)).not.toContain('fixture-key');
    expect(inspect(client)).not.toContain('fixture-key');
    expect(JSON.parse(JSON.stringify(client)).apiKey).toBe('[redacted]');
  });
  it.each(['https://api.zilapi.com/v1', 'https://api.zilapi.com/v1/', 'https://api.zilapi.com///'])(
    'trims a trailing /v1 and slashes from the base URL (%s)',
    async (baseURL) => {
      const mock = scripted({
        method: 'GET',
        path: 'https://api.zilapi.com/v1/me',
        reply: json({ mode: 'test' }),
      });
      const c = new ZilAPI({ apiKey: 'x', baseURL, fetch: mock.fetch });
      expect(c.baseURL).toBe('https://api.zilapi.com');
      await c.me();
      expect(mock.remaining()).toBe(0);
    },
  );
  it('requires a key and fetch', () => {
    vi.stubEnv('ZILAPI_KEY', '');
    vi.stubEnv('ZILAPI_API_KEY', '');
    expect(() => new ZilAPI()).toThrow(
      'Missing API key: pass apiKey or set the ZILAPI_KEY environment variable',
    );
    vi.stubGlobal('fetch', undefined);
    expect(() => new ZilAPI({ apiKey: 'x' })).toThrow(/fetch/);
  });
  it('guards browsers, permits explicit opt-in, omits User-Agent', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', {});
    expect(() => new ZilAPI({ apiKey: 'x' })).toThrow(/exposes/);
    const mock = scripted({ method: 'GET', path: BASE + '/v1/me', reply: json({}) });
    await new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch: mock.fetch, dangerouslyAllowBrowser: true }).me();
    expect(mock.calls[0]!.headers.has('user-agent')).toBe(false);
  });
  it('works in workers without process or document', async () => {
    vi.stubGlobal('process', undefined);
    const mock = scripted({ method: 'GET', path: BASE + '/v1/me', reply: json({}) });
    await new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch: mock.fetch }).me();
    expect(mock.calls[0]!.headers.has('user-agent')).toBe(false);
  });
  it('implements models, credits and me; encodes model segments', async () => {
    const mock = scripted(
      { method: 'GET', path: BASE + '/v1/models', reply: json({ data: [] }) },
      { method: 'GET', path: BASE + '/v1/models/zil%20api/nr%2F4.1', reply: json({ id: 'zil api/nr/4.1' }) },
      { method: 'GET', path: BASE + '/v1/credits', reply: json({ balance_micros: 9 }) },
      { method: 'GET', path: BASE + '/v1/me', reply: json({ mode: 'test' }) },
    );
    const c = new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch: mock.fetch });
    expect((await c.models.list()).data).toEqual([]);
    expect((await c.models.get('zil api/nr/4.1')).id).toBe('zil api/nr/4.1');
    await expect(c.models.get('bad')).rejects.toBeInstanceOf(ZilAPIError);
    expect((await c.credits.retrieve()).balance_micros).toBe(9);
    expect((await c.me()).mode).toBe('test');
    expect(mock.remaining()).toBe(0);
  });
  it('keeps the package version synchronized', () => expect(VERSION).toBe(pkg.version));
});
