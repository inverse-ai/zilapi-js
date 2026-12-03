import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZilAPI, DownloadError, IncompleteDownloadError, expectedOutputSize, type Job } from '../src/index';
import { BASE, SIGNED, job, json, scripted } from './helpers';
afterEach(() => vi.useRealTimers());

const FUTURE = '2999-01-01T00:00:00Z';
const FULL = new TextEncoder().encode('ID3' + 'x'.repeat(97)); // 100 bytes
const OUTPUT = BASE + '/v1/jobs/job_1/output';
function client(fetch: typeof globalThis.fetch) {
  return new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch });
}
function done(size: number | null, files?: { name: string; size_bytes: number | null }[]): Job {
  return {
    ...job('succeeded'),
    output: { format: 'mp3', bitrate_kbps: 320, expires_at: FUTURE, size_bytes: size as number, files },
  };
}
function link(extra: Record<string, unknown> = {}) {
  return json({ url: SIGNED, filename: 'a.mp3', expires_at: FUTURE, name: 'audio', ...extra });
}
/** A 200 whose body ends before the announced Content-Length. */
function short(bytes: number, announced = FULL.byteLength): Response {
  return new Response(FULL.slice(0, bytes), { headers: { 'Content-Length': String(announced) } });
}
async function settle<T>(promise: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return promise;
}

it('retries a body short of the stored size once, with a fresh link', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(FULL.slice(0, 10)) },
    { method: 'GET', path: OUTPUT + '?name=audio', reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(FULL) },
  );
  const result = await settle(client(m.fetch).jobs.download('job_1'));
  expect(result.data).toEqual(FULL);
  expect(m.remaining()).toBe(0);
});

it('retries a stored-size mismatch only once, then raises', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(FULL.slice(0, 10)) },
    { method: 'GET', path: OUTPUT + '?name=audio', reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(FULL.slice(0, 10)) },
  );
  const err = await settle(
    client(m.fetch)
      .jobs.download('job_1', { maxRetries: 5 })
      .catch((e: unknown) => e),
  );
  expect(err).toBeInstanceOf(IncompleteDownloadError);
  expect(err).toMatchObject({ receivedBytes: 10, expectedBytes: 100 });
  expect(m.remaining()).toBe(0);
});

it('stops reading once more bytes arrive than the stored size', async () => {
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled++;
      c.enqueue(new Uint8Array(64));
    },
  });
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(endless) },
  );
  const err = await client(m.fetch)
    .jobs.download('job_1', { maxRetries: 0 })
    .catch((e: unknown) => e);
  expect(err).toMatchObject({ name: 'IncompleteDownloadError', receivedBytes: 128, expectedBytes: 100 });
  expect(pulled).toBeLessThan(5);
});

it('reports a connection drop after bytes on the last attempt as incomplete', async () => {
  let pulls = 0;
  const broken = () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (pulls++ === 0) c.enqueue(FULL.slice(0, 30));
          else c.error(new Error('socket hang up'));
        },
      }),
    );
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    { method: 'GET', path: SIGNED, reply: broken },
  );
  const err = await client(m.fetch)
    .jobs.download('job_1', { maxRetries: 0 })
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(IncompleteDownloadError);
  expect(err).toMatchObject({ receivedBytes: 30, expectedBytes: 100 });
});

it('bounds a persistent 403 to one fresh-link retry', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 403 }) },
    { method: 'GET', path: OUTPUT + '?name=audio', reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 403 }) },
  );
  const err = await settle(
    client(m.fetch)
      .jobs.download('job_1', { maxRetries: 5 })
      .catch((e: unknown) => e),
  );
  expect(err).toMatchObject({ name: 'DownloadError', status: 403 });
  expect(m.remaining()).toBe(0);
});

it('does not retry a 403 that follows another failure on a fresh link', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 503 }) },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 403 }) },
  );
  const err = await settle(
    client(m.fetch)
      .jobs.download('job_1')
      .catch((e: unknown) => e),
  );
  expect(err).toMatchObject({ status: 403 });
  expect(m.remaining()).toBe(0);
});

it('refreshes a link because it is about to expire, and keeps a fresh one', async () => {
  vi.useFakeTimers();
  const soon = new Date(Date.now() + 30000).toISOString();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link({ expires_at: soon }) },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 503 }) },
    { method: 'GET', path: OUTPUT + '?name=audio', reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 503 }) },
    { method: 'GET', path: SIGNED, reply: new Response(FULL) },
  );
  expect((await settle(client(m.fetch).jobs.download('job_1'))).data).toEqual(FULL);
  expect(m.remaining()).toBe(0); // Refreshed once for expiry; the fresh link was then kept.
});

it('does not retry the link refresh itself', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(null, { status: 403 }) },
    { method: 'GET', path: OUTPUT + '?name=audio', reply: new Response(null, { status: 503 }) },
  );
  const err = await settle(
    client(m.fetch)
      .jobs.download('job_1')
      .catch((e: unknown) => e),
  );
  expect(err).toMatchObject({ name: 'InternalServerError', status: 503 });
  expect(m.remaining()).toBe(0);
});

it('measures a gzip body after decoding and ignores its Content-Length', async () => {
  const packed = new Uint8Array(
    await new Response(new Blob([FULL]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer(),
  );
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    {
      method: 'GET',
      path: SIGNED,
      reply: new Response(FULL, {
        headers: { 'Content-Encoding': 'gzip', 'Content-Length': String(packed.byteLength) },
      }),
    },
  );
  const result = await client(m.fetch).jobs.download('job_1', { maxRetries: 0 });
  expect(result.data).toEqual(FULL);
});

it('skips the Content-Length comparison in browsers', async () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', {});
  try {
    const m = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(null)) },
      { method: 'GET', path: OUTPUT, reply: link() },
      { method: 'GET', path: SIGNED, reply: short(69) },
    );
    const browser = new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch: m.fetch, dangerouslyAllowBrowser: true });
    const result = await browser.jobs.download('job_1', { maxRetries: 0 });
    expect(result.data.byteLength).toBe(69);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('retries a Content-Length mismatch when the stored size is unknown', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(null)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    { method: 'GET', path: SIGNED, reply: short(69) },
    { method: 'GET', path: SIGNED, reply: new Response(FULL) },
  );
  expect((await settle(client(m.fetch).jobs.download('job_1'))).data).toEqual(FULL);
});

it('raises IncompleteDownloadError once retries are exhausted', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    ...[1, 2, 3].map(() => ({ method: 'GET', path: SIGNED, reply: () => short(69) })),
  );
  const err = await settle(
    client(m.fetch)
      .jobs.download('job_1')
      .catch((e: unknown) => e),
  );
  expect(err).toBeInstanceOf(IncompleteDownloadError);
  expect(err).toBeInstanceOf(DownloadError);
  expect(err).toMatchObject({ receivedBytes: 69, expectedBytes: 100 });
  expect(String(err)).not.toContain('signature=');
  expect(m.remaining()).toBe(0);
});

it('downloadTo retries a truncated body and never leaves a partial file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-integrity-'));
  const path = join(dir, 'out.mp3');
  try {
    const ok = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
      { method: 'GET', path: OUTPUT, reply: link() },
      { method: 'GET', path: SIGNED, reply: new Response(FULL.slice(0, 50)) },
      { method: 'GET', path: OUTPUT + '?name=audio', reply: link() },
      { method: 'GET', path: SIGNED, reply: new Response(FULL) },
    );
    const c = new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch: ok.fetch });
    vi.spyOn(Math, 'random').mockReturnValue(0); // Shortest backoff, real timers.
    expect(await c.jobs.downloadTo('job_1', path)).toEqual({ path, filename: 'a.mp3', bytes: 100 });
    expect(new Uint8Array(await readFile(path))).toEqual(FULL);

    await writeFile(path, 'previous');
    const bad = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
      { method: 'GET', path: OUTPUT, reply: link() },
      ...[1, 2].map(() => ({ method: 'GET', path: SIGNED, reply: () => short(69) })),
    );
    const err = await client(bad.fetch)
      .jobs.downloadTo('job_1', path, { maxRetries: 1 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteDownloadError);
    expect(await readFile(path, 'utf8')).toBe('previous');
    expect(await readdir(dir)).toEqual(['out.mp3']);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it('refreshes an expired signed link before retrying', async () => {
  vi.useFakeTimers();
  const stale = 'https://storage.example.test/object?signature=old';
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link({ url: stale, expires_at: '2020-01-01T00:00:00Z' }) },
    { method: 'GET', path: stale, reply: new Response('expired', { status: 403 }) },
    { method: 'GET', path: OUTPUT + '?name=audio', reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(FULL) },
  );
  expect((await settle(client(m.fetch).jobs.download('job_1'))).data).toEqual(FULL);
  expect(m.remaining()).toBe(0);
});

it('retries a connection drop mid-body', async () => {
  vi.useFakeTimers();
  const broken = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(FULL.slice(0, 10));
      c.error(new Error('socket hang up'));
    },
  });
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
    { method: 'GET', path: OUTPUT, reply: link() },
    { method: 'GET', path: SIGNED, reply: new Response(broken) },
    { method: 'GET', path: SIGNED, reply: new Response(FULL) },
  );
  expect((await settle(client(m.fetch).jobs.download('job_1'))).data).toEqual(FULL);
});

it('uses a passed Job and the named output size without re-reading the job', async () => {
  const target = done(null, [
    { name: 'vocals', size_bytes: 5 },
    { name: 'instrumental', size_bytes: 7 },
  ]);
  const m = scripted(
    { method: 'GET', path: OUTPUT + '?name=instrumental', reply: link({ name: 'instrumental' }) },
    { method: 'GET', path: SIGNED, reply: new Response('1234567') },
  );
  const result = await client(m.fetch).jobs.download(target, { name: 'instrumental' });
  expect(new TextDecoder().decode(result.data)).toBe('1234567');
  await expect(client(m.fetch).jobs.output('job_1', { name: '' })).rejects.toThrow(/name/);
});

it('expectedOutputSize reads files[] first, then the legacy size', () => {
  const split = done(null, [
    { name: 'vocals', size_bytes: 5 },
    { name: 'instrumental', size_bytes: 7 },
  ]);
  expect(expectedOutputSize(split)).toBe(5);
  expect(expectedOutputSize(split, 'instrumental')).toBe(7);
  expect(expectedOutputSize(split, 'other')).toBeUndefined();
  expect(expectedOutputSize(done(9))).toBe(9);
  expect(expectedOutputSize(done(0))).toBeUndefined();
  expect(expectedOutputSize(job('queued'))).toBeUndefined();
});

// A payment_required job has output: null; the output link request settles it, so the SDK reads the job again and
// checks the body against the stored size (a short body that matches its own Content-Length must not pass).
const paidSteps = () => [
  { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(job('payment_required')) },
  { method: 'GET', path: OUTPUT, reply: link() },
  { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
  { method: 'GET', path: SIGNED, reply: () => short(10, 10) },
  { method: 'GET', path: OUTPUT + '?name=audio', reply: link() },
  { method: 'GET', path: SIGNED, reply: () => short(10, 10) },
];

it('download of a paid (payment_required) job re-reads it and checks the stored size', async () => {
  vi.useFakeTimers();
  const m = scripted(...paidSteps());
  const err = await settle(
    client(m.fetch)
      .jobs.download('job_1')
      .catch((e: unknown) => e),
  );
  expect(err).toBeInstanceOf(IncompleteDownloadError);
  expect(err).toMatchObject({ receivedBytes: 10, expectedBytes: 100 });
  expect(m.remaining()).toBe(0);
});

it('downloadTo of a paid job re-reads it, checks the stored size and leaves nothing behind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-paid-'));
  const path = join(dir, 'out.mp3');
  try {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const m = scripted(...paidSteps());
    const err = await client(m.fetch)
      .jobs.downloadTo(job('payment_required'), path)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteDownloadError);
    expect(err).toMatchObject({ receivedBytes: 10, expectedBytes: 100 });
    expect(m.remaining()).toBe(0);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

// The first read says processing (output null); the link request then succeeds because the job finished.
const finishedLateSteps = () => [
  { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(job('processing')) },
  { method: 'GET', path: OUTPUT, reply: link() },
  { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
  { method: 'GET', path: SIGNED, reply: () => short(10, 10) },
  { method: 'GET', path: OUTPUT + '?name=audio', reply: link() },
  { method: 'GET', path: SIGNED, reply: () => short(10, 10) },
];

it('download of a job that finished before the link re-reads it and checks the stored size', async () => {
  vi.useFakeTimers();
  const m = scripted(...finishedLateSteps());
  const err = await settle(
    client(m.fetch)
      .jobs.download('job_1')
      .catch((e: unknown) => e),
  );
  expect(err).toBeInstanceOf(IncompleteDownloadError);
  expect(err).toMatchObject({ receivedBytes: 10, expectedBytes: 100 });
  expect(m.remaining()).toBe(0);
});

it('downloadTo of a job that finished before the link re-reads it and checks the stored size', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-late-'));
  const path = join(dir, 'out.mp3');
  try {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const m = scripted(...finishedLateSteps());
    const err = await client(m.fetch)
      .jobs.downloadTo('job_1', path)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteDownloadError);
    expect(err).toMatchObject({ receivedBytes: 10, expectedBytes: 100 });
    expect(m.remaining()).toBe(0);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it('downloadTo works for a destination name near the 255-byte filename limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-long-'));
  const path = join(dir, 'a'.repeat(236) + '.mp3');
  try {
    const m = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
      { method: 'GET', path: OUTPUT, reply: link() },
      { method: 'GET', path: SIGNED, reply: new Response(FULL) },
    );
    expect((await client(m.fetch).jobs.downloadTo('job_1', path)).bytes).toBe(100);
    expect(new Uint8Array(await readFile(path))).toEqual(FULL);
    expect(await readdir(dir)).toEqual(['a'.repeat(236) + '.mp3']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('downloadTo of a paid job succeeds with the full stored size', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-paid-'));
  const path = join(dir, 'out.mp3');
  try {
    const m = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(job('payment_required')) },
      { method: 'GET', path: OUTPUT, reply: link() },
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
      { method: 'GET', path: SIGNED, reply: new Response(FULL) },
    );
    expect(await client(m.fetch).jobs.downloadTo('job_1', path)).toEqual({
      path,
      filename: 'a.mp3',
      bytes: 100,
    });
    expect(new Uint8Array(await readFile(path))).toEqual(FULL);
    expect(m.remaining()).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('downloadTo never touches an existing out.mp3.part, on success or failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-part-'));
  const path = join(dir, 'out.mp3');
  try {
    await writeFile(path + '.part', 'someone else');
    const ok = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
      { method: 'GET', path: OUTPUT, reply: link() },
      { method: 'GET', path: SIGNED, reply: new Response(FULL) },
    );
    await client(ok.fetch).jobs.downloadTo('job_1', path);
    expect(new Uint8Array(await readFile(path))).toEqual(FULL);
    expect(await readFile(path + '.part', 'utf8')).toBe('someone else');
    expect((await readdir(dir)).sort()).toEqual(['out.mp3', 'out.mp3.part']);

    const failing = scripted(
      { method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(done(FULL.byteLength)) },
      { method: 'GET', path: OUTPUT, reply: link() },
      { method: 'GET', path: SIGNED, reply: new Response('denied', { status: 500 }) },
    );
    await expect(
      client(failing.fetch).jobs.downloadTo('job_1', path, { maxRetries: 0 }),
    ).rejects.toBeInstanceOf(DownloadError);
    expect(await readFile(path + '.part', 'utf8')).toBe('someone else');
    expect(new Uint8Array(await readFile(path))).toEqual(FULL);
    expect((await readdir(dir)).sort()).toEqual(['out.mp3', 'out.mp3.part']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
