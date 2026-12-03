import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '../src/index';
import { HTTP } from '../src/core/http';
import { retryDelay } from '../src/core/retry';
import { BASE, file, finished, json, problem, scripted } from './helpers';
afterEach(() => vi.useRealTimers());
function client(fetch: typeof globalThis.fetch, maxRetries = 0) {
  return new sdk.ZilAPI({ apiKey: 'fixture-key', baseURL: BASE, fetch, maxRetries });
}
const mappings = [
  [400, 'BadRequestError'],
  [401, 'AuthenticationError'],
  [402, 'InsufficientCreditError'],
  [403, 'PermissionDeniedError'],
  [404, 'NotFoundError'],
  [409, 'ConflictError'],
  [410, 'GoneError'],
  [413, 'UnprocessableEntityError'],
  [415, 'UnprocessableEntityError'],
  [422, 'UnprocessableEntityError'],
  [429, 'RateLimitError'],
  [500, 'InternalServerError'],
  [503, 'InternalServerError'],
  [418, 'APIError'],
] as const;
describe('errors', () => {
  it.each(mappings)('maps %s to %s with problem metadata', async (status, name) => {
    const m = scripted({
      method: 'GET',
      path: BASE + '/v1/me',
      reply: problem(status, { 'X-Request-Id': 'req_header', 'Retry-After': '3' }),
    });
    const err = await client(m.fetch)
      .me()
      .catch((e) => e as sdk.APIError);
    expect(err).toBeInstanceOf(sdk[name]);
    if (!(err instanceof sdk.APIError)) throw new Error('Expected APIError');
    expect(err.name).toBe(name);
    expect(err).toMatchObject({
      status,
      code: 'example',
      requestId: 'req_body',
      detail: 'Details',
      title: 'Example',
    });
    expect(err.message).toBe(`${status} example: Details (request_id: req_body)`);
    expect(err.headers.has('authorization')).toBe(false);
    expect(String(err)).not.toContain('fixture-key');
    expect(JSON.stringify(err)).not.toContain('fixture-key');
    if (err instanceof sdk.RateLimitError) expect(err.retryAfter).toBe(3);
  });
  it('handles non-JSON bodies and request ID fallback', async () => {
    const m = scripted({
      method: 'GET',
      path: BASE + '/v1/me',
      reply: new Response('gateway down', { status: 502, headers: { 'X-Request-Id': 'fallback' } }),
    });
    const err = await client(m.fetch)
      .me()
      .catch((e) => e as sdk.APIError);
    if (!(err instanceof sdk.APIError)) throw new Error('Expected APIError');
    expect(err.requestId).toBe('fallback');
    expect(err.body).toBe('gateway down');
  });
  it('parses HTTP dates and caps retry delays', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const h = new Headers({ 'Retry-After': 'Thu, 01 Jan 2026 00:00:04 GMT' });
    expect(sdk.APIError.from(429, {}, h)).toMatchObject({ retryAfter: 4 });
    expect(retryDelay(h, 0)).toBe(4000);
    expect(retryDelay(new Headers({ 'retry-after-ms': '23', 'Retry-After': '8' }), 0)).toBe(23);
    expect(retryDelay(new Headers({ 'Retry-After': '60' }), 0)).toBe(60000);
    expect(retryDelay(new Headers({ 'Retry-After': '61' }), 0)).toBeUndefined();
    expect(retryDelay(new Headers({ 'retry-after-ms': '60001' }), 0)).toBeUndefined();
    expect(retryDelay(new Headers(), 0)).toBeGreaterThanOrEqual(375);
    expect(retryDelay(new Headers(), 10)).toBeLessThanOrEqual(10000);
  });
  it('redacts keys even when transport errors or API bodies reflect them', async () => {
    for (const reply of [new Error('failure fixture-key'), json({ detail: 'fixture-key' }, 400)]) {
      const m = scripted({ method: 'GET', path: BASE + '/v1/me', reply });
      const e: unknown = await client(m.fetch)
        .me()
        .catch((e) => e);
      expect(String(e)).not.toContain('fixture-key');
      expect(JSON.stringify(e)).not.toContain('fixture-key');
    }
    const errors = [
      new sdk.ZilAPIError('x'),
      new sdk.APIConnectionError(),
      new sdk.APITimeoutError(),
      new sdk.APIUserAbortError(),
      new sdk.UploadError('upload failed'),
      new sdk.DownloadError('download failed'),
      new sdk.FileRejectedError(file('rejected')),
      new sdk.WaitTimeoutError(file()),
    ];
    for (const e of errors) {
      expect(e).toBeInstanceOf(sdk.ZilAPIError);
      expect(e.name).toBe(e.constructor.name);
      expect(JSON.stringify(e)).not.toContain('fixture-key');
    }
  });
});
describe('retries and aborts', () => {
  it.each([408, 429, 500, 502, 503, 'network'] as const)('retries GET failures: %s', async (status) => {
    vi.useFakeTimers();
    const m = scripted(
      ...Array.from({ length: 3 }, () => ({
        method: 'GET',
        path: BASE + '/v1/me',
        reply: status === 'network' ? new TypeError('offline') : problem(status, { 'Retry-After': '1' }),
      })),
    );
    const pending = expect(client(m.fetch, 2).me()).rejects.toBeInstanceOf(
      status === 'network' ? sdk.APIConnectionError : sdk.APIError,
    );
    await vi.runAllTimersAsync();
    await pending;
    expect(m.calls).toHaveLength(3);
  });
  it.each([400, 401, 404, 409, 422])('never retries %s', async (status) => {
    const m = scripted({ method: 'GET', path: BASE + '/v1/me', reply: problem(status) });
    await expect(client(m.fetch, 3).me()).rejects.toBeInstanceOf(sdk.APIError);
    expect(m.calls).toHaveLength(1);
  });
  it('honors Retry-After and per-call retry limits', async () => {
    vi.useFakeTimers();
    const m = scripted(
      { method: 'GET', path: BASE + '/v1/me', reply: problem(429, { 'Retry-After': '2' }) },
      { method: 'GET', path: BASE + '/v1/me', reply: json({}) },
    );
    const p = client(m.fetch).me({ maxRetries: 1 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(m.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(m.calls).toHaveLength(2);
  });
  it('does not retry raw POSTs, retries keyed POSTs with the same key', async () => {
    vi.useFakeTimers();
    const m = scripted(
      { method: 'POST', path: BASE + '/raw', reply: problem(500) },
      { method: 'POST', path: BASE + '/raw', reply: problem(500) },
      { method: 'POST', path: BASE + '/raw', reply: json({ ok: true }) },
    );
    const h = new HTTP(
      { baseURL: BASE, fetch: m.fetch, timeout: 60000, transferTimeout: 60000, maxRetries: 1 },
      () => 'x',
    );
    await expect(h.request('POST', '/raw')).rejects.toBeInstanceOf(sdk.InternalServerError);
    const p = h.request('POST', '/raw', { idempotencyKey: 'stable' });
    await vi.runAllTimersAsync();
    await p;
    expect(m.calls.map((c) => c.headers.get('idempotency-key'))).toEqual([null, 'stable', 'stable']);
  });
  it('retries attempt timeouts and cleans up timers', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
    const p = expect(client(fetch, 1).me({ timeout: 10 })).rejects.toBeInstanceOf(sdk.APITimeoutError);
    await vi.runAllTimersAsync();
    await p;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('covers body consumption with the attempt timeout', async () => {
    vi.useFakeTimers();
    const m = scripted({
      method: 'GET',
      path: BASE + '/v1/me',
      reply: new Response(new ReadableStream({ start() {} })),
    });
    const p = expect(client(m.fetch).me({ timeout: 10 })).rejects.toBeInstanceOf(sdk.APITimeoutError);
    await vi.runAllTimersAsync();
    await p;
  });
  it('user abort is prompt, including during retry sleep, and never retries', async () => {
    vi.useFakeTimers();
    for (const reply of [() => new Promise<Response>(() => {}), problem(503, { 'Retry-After': '10' })]) {
      const m = scripted({ method: 'GET', path: BASE + '/v1/me', reply });
      const ac = new AbortController();
      const p = expect(client(m.fetch, 2).me({ signal: ac.signal })).rejects.toThrow('stop');
      await vi.advanceTimersByTimeAsync(1);
      ac.abort(new Error('stop'));
      await p;
      expect(m.calls).toHaveLength(1);
    }
    const ac = new AbortController();
    ac.abort();
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(client(fetch).me({ signal: ac.signal })).rejects.toBeDefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});
it('does not invoke a queued custom fetch after immediate cancellation', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
  const ac = new AbortController();
  const p = expect(client(fetch).me({ signal: ac.signal })).rejects.toThrow('stop');
  ac.abort(new Error('stop'));
  await p;
  expect(fetch).not.toHaveBeenCalled();
});
it('removes signal listeners on cancellation even when custom work never settles', async () => {
  const { withSignal } = await import('../src/core/sleep');
  const ac = new AbortController();
  const remove = vi.spyOn(ac.signal, 'removeEventListener');
  const p = expect(withSignal(() => new Promise(() => {}), ac.signal)).rejects.toThrow();
  await Promise.resolve();
  ac.abort();
  await p;
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
});
describe('transfer timeouts', () => {
  it('uses transferTimeout, not the API timeout, for signed downloads', async () => {
    vi.useFakeTimers();
    const link = {
      url: 'https://storage.example.test/out.mp3?sig=s',
      expires_at: '2026-10-06T01:00:00Z',
      filename: 'a-denoised.mp3',
    };
    const slow = () =>
      new Promise<Response>((resolve) =>
        setTimeout(() => resolve(new Response(new Uint8Array([1, 2, 3]))), 5000),
      );
    const m = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(finished()) },
      { method: 'GET', path: BASE + '/v1/jobs/job_1/output', reply: json(link) },
      { method: 'GET', path: /storage\.example\.test/, reply: slow },
    );
    const c = new sdk.ZilAPI({
      apiKey: 'fixture-key',
      baseURL: BASE,
      fetch: m.fetch,
      maxRetries: 0,
      timeout: 1000,
      transferTimeout: 10000,
    });
    const p = c.jobs.download('job_1');
    await vi.runAllTimersAsync();
    expect((await p).data).toEqual(new Uint8Array([1, 2, 3]));
  });
  it('times out a signed download after transferTimeout', async () => {
    vi.useFakeTimers();
    const link = {
      url: 'https://storage.example.test/out.mp3?sig=s',
      expires_at: '2026-10-06T01:00:00Z',
      filename: 'a-denoised.mp3',
    };
    const m = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(finished()) },
      { method: 'GET', path: BASE + '/v1/jobs/job_1/output', reply: json(link) },
      { method: 'GET', path: /storage\.example\.test/, reply: () => new Promise<Response>(() => {}) },
    );
    const c = new sdk.ZilAPI({
      apiKey: 'fixture-key',
      baseURL: BASE,
      fetch: m.fetch,
      maxRetries: 0,
      transferTimeout: 2000,
    });
    const p = expect(c.jobs.download('job_1')).rejects.toBeInstanceOf(sdk.DownloadError);
    await vi.runAllTimersAsync();
    await p;
  });
});

describe('abandoned bodies and per-call transfer timeouts', () => {
  it('cancels a response body that keeps streaming after an attempt times out', async () => {
    vi.useFakeTimers();
    let cancelled = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"partial":'));
        },
        cancel() {
          cancelled++;
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const c = new sdk.ZilAPI({ apiKey: 'fixture-key', baseURL: BASE, fetch, maxRetries: 1, timeout: 50 });
    const p = expect(c.me()).rejects.toBeInstanceOf(sdk.APITimeoutError);
    await vi.runAllTimersAsync();
    await p;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(cancelled).toBe(2);
  });

  it('honours a per-call transferTimeout for signed downloads', async () => {
    vi.useFakeTimers();
    const link = {
      url: 'https://storage.example.test/out.mp3?sig=s',
      expires_at: '2026-10-06T01:00:00Z',
      filename: 'a-denoised.mp3',
    };
    const m = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(finished()) },
      { method: 'GET', path: BASE + '/v1/jobs/job_1/output', reply: json(link) },
      { method: 'GET', path: /storage\.example\.test/, reply: () => new Promise<Response>(() => {}) },
    );
    const c = new sdk.ZilAPI({ apiKey: 'fixture-key', baseURL: BASE, fetch: m.fetch, maxRetries: 0 });
    const p = expect(c.jobs.download('job_1', { transferTimeout: 100 })).rejects.toBeInstanceOf(
      sdk.DownloadError,
    );
    await vi.advanceTimersByTimeAsync(150);
    await p;
  });
});
