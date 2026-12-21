import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZilAPI, DownloadError, WaitTimeoutError } from '../src/index';
import { BASE, SIGNED, file, finished, job, json, problem, scripted } from './helpers';
afterEach(() => vi.useRealTimers());
function client(fetch: typeof globalThis.fetch) {
  return new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch });
}
it('creates denoise jobs with wire bodies and auto/custom keys', async () => {
  const m = scripted(
    ...[1, 2].map(() => ({ method: 'POST', path: BASE + '/v1/audio/denoise', reply: json(job(), 202) })),
  );
  const c = client(m.fetch);
  await c.audio.denoise({ file: 'file_1' });
  await c.audio.denoise({ file: file(), model: 'zilapi/nr-4.1' }, { idempotencyKey: 'mine' });
  expect(JSON.parse(m.calls[0]!.body as string)).toEqual({ file: 'file_1' });
  expect(m.calls[0]!.headers.get('idempotency-key')).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  expect(JSON.parse(m.calls[1]!.body as string)).toEqual({ file: 'file_1', model: 'zilapi/nr-4.1' });
  expect(m.calls[1]!.headers.get('idempotency-key')).toBe('mine');
});
it('retrieves, retries naturally idempotent cancel without a key and gets output', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(job()) },
    { method: 'POST', path: BASE + '/v1/jobs/job_1/cancel', reply: problem(500) },
    { method: 'POST', path: BASE + '/v1/jobs/job_1/cancel', reply: json(job('canceled')) },
    { method: 'GET', path: BASE + '/v1/jobs/job_1/output', reply: json({ url: SIGNED }) },
  );
  const c = client(m.fetch);
  expect((await c.jobs.retrieve('job_1')).id).toBe('job_1');
  const p = c.jobs.cancel('job_1', {
    idempotencyKey: 'ignored',
    headers: { 'Idempotency-Key': 'also-ignored' },
  });
  await vi.runAllTimersAsync();
  expect((await p).status).toBe('canceled');
  expect(m.calls[1]!.headers.has('idempotency-key')).toBe(false);
  expect((await c.jobs.output('job_1')).url).toBe(SIGNED);
});
it('list is awaitable and lazily async iterable across three pages with params preserved', async () => {
  const m = scripted(
    ...[0, 1, 2].map((n) => ({
      method: 'GET',
      path: /\/v1\/jobs\?/,
      reply: json({ data: [job('succeeded', 'job_' + n)], next_cursor: n < 2 ? 'cursor ' + (n + 1) : null }),
    })),
  );
  const pp = client(m.fetch).jobs.list({
    status: 'succeeded',
    model: 'zilapi/nr-4.1',
    limit: 1,
    cursor: undefined,
  });
  const first = await pp;
  expect(first.data[0]!.id).toBe('job_0');
  expect(first.hasNextPage()).toBe(true);
  expect(m.calls).toHaveLength(1);
  const ids: string[] = [];
  for await (const j of pp) ids.push(j.id);
  expect(ids).toEqual(['job_0', 'job_1', 'job_2']);
  for (const [i, call] of m.calls.entries()) {
    const q = new URL(call.url).searchParams;
    expect(q.get('status')).toBe('succeeded');
    expect(q.get('model')).toBe('zilapi/nr-4.1');
    expect(q.get('limit')).toBe('1');
    expect(q.get('cursor')).toBe(i === 0 ? null : 'cursor ' + i);
  }
});
it('pages support explicit getNextPage and terminal page detection', async () => {
  const m = scripted(
    { method: 'GET', path: /\/v1\/jobs/, reply: json({ data: [], next_cursor: 'c' }) },
    { method: 'GET', path: /cursor=c/, reply: json({ data: [], next_cursor: null }) },
  );
  const p = await client(m.fetch).jobs.list();
  const next = await p.getNextPage();
  expect(next.hasNextPage()).toBe(false);
  await expect(next.getNextPage()).rejects.toThrow(/page/i);
});
it('downloads with no SDK headers and retries signed-host failures', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(finished()) },
    { method: 'GET', path: BASE + '/v1/jobs/job_1/output', reply: json({ url: SIGNED, filename: 'a.mp3' }) },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 500 }) },
    {
      method: 'GET',
      path: SIGNED,
      reply: new Response('ID3hello', { headers: { 'Content-Type': 'audio/mpeg' } }),
    },
  );
  const p = client(m.fetch).jobs.download('job_1', { headers: { Authorization: 'extra', 'X-Custom': 'x' } });
  await vi.runAllTimersAsync();
  const result = await p;
  expect(result.filename).toBe('a.mp3');
  expect(result.contentType).toBe('audio/mpeg');
  expect(new TextDecoder().decode(result.data)).toBe('ID3hello');
  for (const call of m.calls.slice(2)) expect([...call.headers]).toEqual([]);
});
it('streams downloadTo through a temporary file and removes it on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-download-'));
  const path = join(dir, 'out.mp3');
  try {
    const m = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(finished()) },
      { method: 'GET', path: /\/output$/, reply: json({ url: SIGNED, filename: 'a.mp3' }) },
      { method: 'GET', path: SIGNED, reply: new Response('ID3hello') },
    );
    expect(await client(m.fetch).jobs.downloadTo('job_1', path)).toEqual({
      path,
      filename: 'a.mp3',
      bytes: 8,
    });
    expect(await readFile(path, 'utf8')).toBe('ID3hello');
    expect(await readdir(dir)).toEqual(['out.mp3']);
    const failing = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(finished()) },
      { method: 'GET', path: /\/output$/, reply: json({ url: SIGNED, filename: 'a.mp3' }) },
      {
        method: 'GET',
        path: SIGNED,
        reply: new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array([1]));
              c.error(new Error('broken'));
            },
          }),
        ),
      },
    );
    await expect(
      client(failing.fetch).jobs.downloadTo('job_1', path, { maxRetries: 0 }),
    ).rejects.toBeInstanceOf(DownloadError);
    expect(await readdir(dir)).toEqual(['out.mp3']);
    expect(await readFile(path, 'utf8')).toBe('ID3hello');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('download errors do not reveal signed URL query strings', async () => {
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(finished()) },
    { method: 'GET', path: /\/output$/, reply: json({ url: SIGNED, filename: 'a.mp3' }) },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 403 }) },
    { method: 'GET', path: /\/output$/, reply: json({ url: SIGNED, filename: 'a.mp3' }) },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 403 }) },
  );
  vi.useFakeTimers();
  const p = client(m.fetch)
    .jobs.download('job_1')
    .catch((e) => e as Error);
  await vi.runAllTimersAsync();
  const err = await p;
  expect(err).toBeInstanceOf(DownloadError);
  expect(String(err)).not.toContain('signature=');
  // One retry with a fresh link, then the 403 is raised.
  expect(m.calls.map((c) => new URL(c.url).pathname)).toEqual([
    '/v1/jobs/job_1',
    '/v1/jobs/job_1/output',
    '/object',
    '/v1/jobs/job_1/output',
    '/object',
  ]);
  expect(m.remaining()).toBe(0);
});
it.each(['succeeded', 'failed', 'canceled'] as const)(
  'wait returns terminal %s without throwing',
  async (status) => {
    const m = scripted({ method: 'GET', path: /\/job_1$/, reply: json(job(status)) });
    expect((await client(m.fetch).jobs.wait('job_1')).status).toBe(status);
  },
);
it('wait checks immediately, every 2s for 5 minutes, then every 60s', async () => {
  vi.useFakeTimers();
  const times: number[] = [];
  const start = Date.now();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    times.push(Date.now() - start);
    return json(job(times.length === 153 ? 'succeeded' : 'processing'));
  });
  const onPoll = vi.fn();
  const p = client(fetch).jobs.wait('job_1', { onPoll });
  await vi.runAllTimersAsync();
  await p;
  expect(times).toEqual([...Array.from({ length: 151 }, (_, i) => i * 2000), 360000, 420000]);
  expect(onPoll).toHaveBeenCalledTimes(153);
});
it.each(['number', 'function'])('wait supports custom %s intervals', async (kind) => {
  vi.useFakeTimers();
  const calls: number[] = [];
  const start = Date.now();
  const interval = vi.fn((_elapsed: number, attempt: number) => attempt * 10);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    calls.push(Date.now() - start);
    return json(job(calls.length === 3 ? 'succeeded' : 'queued'));
  });
  const p = client(fetch).jobs.wait('job_1', { pollInterval: kind === 'number' ? 7 : interval });
  await vi.runAllTimersAsync();
  await p;
  expect(calls).toEqual(kind === 'number' ? [0, 7, 14] : [0, 10, 30]);
  if (kind === 'function') expect(interval).toHaveBeenCalledWith(10, 2);
});
it('wait timeout carries last object, including while a fetch is hung', async () => {
  vi.useFakeTimers();
  for (const pollInterval of [100, 10]) {
    const m = scripted(
      { method: 'GET', path: /\/job_1$/, reply: json(job()) },
      { method: 'GET', path: /\/job_1$/, reply: () => new Promise(() => {}) },
    );
    const p = expect(client(m.fetch).jobs.wait('job_1', { timeout: 20, pollInterval })).rejects.toMatchObject(
      { name: 'WaitTimeoutError', last: { id: 'job_1' } },
    );
    await vi.runAllTimersAsync();
    await p;
  }
  expect(new WaitTimeoutError(job())).toBeInstanceOf(Error);
});
it('wait aborts mid-sleep promptly', async () => {
  vi.useFakeTimers();
  const m = scripted({ method: 'GET', path: /\/job_1$/, reply: json(job()) });
  const ac = new AbortController();
  const p = expect(client(m.fetch).jobs.wait('job_1', { signal: ac.signal })).rejects.toThrow('stop');
  await vi.advanceTimersByTimeAsync(1);
  ac.abort(new Error('stop'));
  await p;
  expect(m.calls).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});
it('a late custom fetch cannot start writing after download cancellation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-late-download-'));
  const path = join(dir, 'late.mp3');
  let resolveResponse: ((response: Response) => void) | undefined;
  let started: (() => void) | undefined;
  const fetched = new Promise<void>((resolve) => {
    started = resolve;
  });
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(finished()) },
    { method: 'GET', path: /\/output$/, reply: json({ url: SIGNED, filename: 'a.mp3' }) },
    {
      method: 'GET',
      path: SIGNED,
      reply: () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
          started!();
        }),
    },
  );
  try {
    const ac = new AbortController();
    const p = expect(client(m.fetch).jobs.downloadTo('job_1', path, { signal: ac.signal })).rejects.toThrow(
      'stop',
    );
    await fetched;
    ac.abort(new Error('stop'));
    await p;
    resolveResponse!(new Response('ID3late'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await readdir(dir)).toEqual([]);
    await expect(stat(path)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
