// Retry limits, waits that ride out outages, the browser guard, DELETE retries and error body size.
import { afterEach, expect, it, vi } from 'vitest';
import * as sdk from '../src/index';
import { BASE, file, finished, job, json, problem, scripted } from './helpers';
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function client(fetch: typeof globalThis.fetch, maxRetries = 2) {
  return new sdk.ZilAPI({ apiKey: 'zil_test_fixture', baseURL: BASE, fetch, maxRetries });
}

it('does not retry when Retry-After exceeds 60 s (quota window) and surfaces retryAfter', async () => {
  vi.useFakeTimers();
  const m = scripted({
    method: 'GET',
    path: BASE + '/v1/me',
    reply: problem(429, { 'Retry-After': '3480' }),
  });
  const err = await client(m.fetch)
    .me()
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(sdk.RateLimitError);
  expect((err as sdk.RateLimitError).retryAfter).toBe(3480);
  expect(m.calls).toHaveLength(1);
});

it('files.create /complete with a long Retry-After fails once instead of three times', async () => {
  vi.useFakeTimers();
  const m = scripted(
    {
      method: 'POST',
      path: BASE + '/v1/files',
      reply: json({ id: 'file_1', status: 'uploading', upload: null }, 201),
    },
    {
      method: 'POST',
      path: BASE + '/v1/files/file_1/complete',
      reply: problem(429, { 'Retry-After': '3600' }),
    },
  );
  const p = client(m.fetch)
    .files.create(new Uint8Array([1, 2, 3]), { filename: 'a.wav' })
    .catch((e: unknown) => e);
  await vi.runAllTimersAsync();
  expect(await p).toBeInstanceOf(sdk.RateLimitError);
  expect(m.calls.filter((c) => c.url.endsWith('/complete'))).toHaveLength(1);
});

it('signed transfers also stop retrying on a long Retry-After', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(finished()) },
    {
      method: 'GET',
      path: BASE + '/v1/jobs/job_1/output',
      reply: json({ url: 'https://storage.example.test/o?sig=s', expires_at: '', filename: 'o.mp3' }),
    },
    {
      method: 'GET',
      path: /storage\.example\.test/,
      reply: new Response(null, { status: 503, headers: { 'Retry-After': '120' } }),
    },
  );
  const p = client(m.fetch)
    .jobs.download('job_1')
    .catch((e: unknown) => e);
  await vi.runAllTimersAsync();
  expect(await p).toBeInstanceOf(sdk.DownloadError);
  expect(m.calls).toHaveLength(3);
});

it('jobs.wait keeps polling through a burst of 503s and network errors', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: /\/job_1$/, reply: json(job('processing')) },
    // First poll after 15 s: 3 attempts (maxRetries 2) all fail -> transient, keep waiting.
    { method: 'GET', path: /\/job_1$/, reply: problem(503) },
    { method: 'GET', path: /\/job_1$/, reply: problem(503) },
    { method: 'GET', path: /\/job_1$/, reply: problem(503) },
    // Next poll: network errors exhaust retries again.
    { method: 'GET', path: /\/job_1$/, reply: new TypeError('fetch failed') },
    { method: 'GET', path: /\/job_1$/, reply: new TypeError('fetch failed') },
    { method: 'GET', path: /\/job_1$/, reply: new TypeError('fetch failed') },
    { method: 'GET', path: /\/job_1$/, reply: json(job('succeeded')) },
  );
  const onPoll = vi.fn();
  const p = client(m.fetch).jobs.wait('job_1', { onPoll });
  await vi.runAllTimersAsync();
  expect((await p).status).toBe('succeeded');
  expect(m.remaining()).toBe(0);
  expect(onPoll).toHaveBeenCalledTimes(2);
});

it('jobs.wait still stops on non-transient errors and at its own deadline during an outage', async () => {
  vi.useFakeTimers();
  const notFound = scripted({ method: 'GET', path: /\/job_1$/, reply: problem(404) });
  await expect(client(notFound.fetch).jobs.wait('job_1')).rejects.toBeInstanceOf(sdk.NotFoundError);

  const fetch = vi.fn<typeof globalThis.fetch>(async () => problem(503));
  const p = expect(
    client(fetch, 0).jobs.wait('job_1', { timeout: 100, pollInterval: 10 }),
  ).rejects.toBeInstanceOf(sdk.WaitTimeoutError);
  await vi.runAllTimersAsync();
  await p;
  expect(fetch.mock.calls.length).toBeGreaterThan(1);
});

it('jobs.wait honours AbortSignal while riding out errors', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => problem(503));
  const controller = new AbortController();
  const p = client(fetch, 0)
    .jobs.wait('job_1', { signal: controller.signal })
    .catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(20000);
  controller.abort();
  const err = await p;
  expect(err).not.toBeInstanceOf(sdk.InternalServerError);
  expect(err).not.toBeInstanceOf(sdk.WaitTimeoutError);
});

it('files.waitUntilReady keeps polling through transient errors', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/files/file_1', reply: problem(502) },
    { method: 'GET', path: BASE + '/v1/files/file_1', reply: new TypeError('fetch failed') },
    { method: 'GET', path: BASE + '/v1/files/file_1', reply: json(file('ready')) },
  );
  const p = client(m.fetch, 0).files.waitUntilReady('file_1');
  await vi.runAllTimersAsync();
  expect((await p).status).toBe('ready');
});

it('refuses live keys in browsers even with dangerouslyAllowBrowser', () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', {});
  expect(() => new sdk.ZilAPI({ apiKey: 'zil_live_abc', dangerouslyAllowBrowser: true })).toThrow(
    /Live API keys/,
  );
  expect(() => new sdk.ZilAPI({ apiKey: 'zil_test_abc', dangerouslyAllowBrowser: true })).not.toThrow();
});

it('applies the browser guard inside browser web and service workers', () => {
  class WorkerGlobalScope {}
  Object.setPrototypeOf(globalThis, WorkerGlobalScope.prototype);
  try {
    vi.stubGlobal('WorkerGlobalScope', WorkerGlobalScope);
    vi.stubGlobal('importScripts', () => {});
    expect(() => new sdk.ZilAPI({ apiKey: 'zil_test_abc' })).toThrow(/exposes/);
    expect(() => new sdk.ZilAPI({ apiKey: 'zil_live_abc', dangerouslyAllowBrowser: true })).toThrow(
      /Live API keys/,
    );
    expect(() => new sdk.ZilAPI({ apiKey: 'zil_test_abc', dangerouslyAllowBrowser: true })).not.toThrow();
  } finally {
    Object.setPrototypeOf(globalThis, Object.prototype);
  }
});

it('server edge runtimes (no window, no WorkerGlobalScope) need no opt-in', () => {
  expect(() => new sdk.ZilAPI({ apiKey: 'zil_live_abc' })).not.toThrow();
});

it('a retried DELETE that gets 404 after a lost response counts as success', async () => {
  vi.useFakeTimers();
  for (const first of [new TypeError('socket hang up'), problem(503)]) {
    const m = scripted(
      { method: 'DELETE', path: BASE + '/v1/files/file_1', reply: first },
      { method: 'DELETE', path: BASE + '/v1/files/file_1', reply: problem(404) },
    );
    const p = client(m.fetch).files.delete('file_1');
    await vi.runAllTimersAsync();
    await expect(p).resolves.toBeUndefined();
    expect(m.calls).toHaveLength(2);
  }
});

it('DELETE 404 is still an error on the first attempt or after a 429', async () => {
  vi.useFakeTimers();
  const direct = scripted({ method: 'DELETE', path: BASE + '/v1/files/file_1', reply: problem(404) });
  await expect(client(direct.fetch).files.delete('file_1')).rejects.toBeInstanceOf(sdk.NotFoundError);
  const limited = scripted(
    { method: 'DELETE', path: BASE + '/v1/files/file_1', reply: problem(429, { 'Retry-After': '1' }) },
    { method: 'DELETE', path: BASE + '/v1/files/file_1', reply: problem(404) },
  );
  const p = client(limited.fetch)
    .files.delete('file_1')
    .catch((e: unknown) => e);
  await vi.runAllTimersAsync();
  expect(await p).toBeInstanceOf(sdk.NotFoundError);
});

it('truncates large non-JSON error bodies in the message but keeps the full body', async () => {
  const html = '<html><body>' + 'Bad gateway '.repeat(1000) + '</body></html>';
  const m = scripted({
    method: 'GET',
    path: BASE + '/v1/me',
    reply: new Response(html, { status: 502, headers: { 'Content-Type': 'text/html' } }),
  });
  const err = (await client(m.fetch, 0)
    .me()
    .catch((e: unknown) => e)) as sdk.APIError;
  expect(err).toBeInstanceOf(sdk.InternalServerError);
  expect(err.message.length).toBeLessThan(300);
  expect(err.message).toContain('[truncated]');
  expect(err.body).toBe(html);
});
