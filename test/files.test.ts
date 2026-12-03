import { afterEach, expect, it, vi } from 'vitest';
import { File as NodeFile } from 'node:buffer';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZilAPI, ZilAPIError, UploadError, FileRejectedError, WaitTimeoutError } from '../src/index';
import { BASE, SIGNED, bytes, file, json, scripted, type Step } from './helpers';
afterEach(() => vi.useRealTimers());
const data = new Uint8Array([0, 1, 2, 3, 4, 5]);
const createStep = (
  upload: unknown = { method: 'PUT', url: SIGNED, headers: { 'Content-Type': 'audio/wav' }, expires_at: '' },
  status = 'uploading',
): Step => ({ method: 'POST', path: BASE + '/v1/files', reply: json({ id: 'file_1', status, upload }, 201) });
const completeStep = (status = 'ready'): Step => ({
  method: 'POST',
  path: BASE + '/v1/files/file_1/complete',
  reply: json(file(status), 202),
});
const multipart = {
  method: 'multipart',
  part_size: 2,
  parts: [3, 1, 2].map((n) => ({ part_number: n, url: SIGNED + '&part=' + n })),
  expires_at: '',
};
function client(fetch: typeof globalThis.fetch) {
  return new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch, maxRetries: 0 });
}
it('PUT uploads use only signed headers, complete {}, poll validation, progress and distinct keys', async () => {
  vi.useFakeTimers();
  const m = scripted(
    createStep(),
    { method: 'PUT', path: SIGNED, reply: new Response() },
    completeStep('validating'),
    { method: 'GET', path: BASE + '/v1/files/file_1', reply: json(file('validating')) },
    { method: 'GET', path: BASE + '/v1/files/file_1', reply: json(file()) },
  );
  const progress = vi.fn();
  const p = client(m.fetch).files.create(data, { filename: 'a.wav', onProgress: progress });
  await vi.runAllTimersAsync();
  expect((await p).status).toBe('ready');
  const [create, put, complete] = m.calls;
  expect(JSON.parse(create!.body as string)).toEqual({
    filename: 'a.wav',
    size_bytes: 6,
    content_type: 'audio/wav',
  });
  expect([...put!.headers]).toEqual([['content-type', 'audio/wav']]);
  expect(await bytes(put!.body)).toEqual([...data]);
  expect(JSON.parse(complete!.body as string)).toEqual({});
  expect(create!.headers.get('idempotency-key')).toMatch(/^[\da-f-]{36}$/);
  expect(complete!.headers.get('idempotency-key')).not.toBe(create!.headers.get('idempotency-key'));
  expect(progress).toHaveBeenCalledWith({ loaded: 6, total: 6 });
});
it('uploads multipart exact ranges with concurrency two, retries and sorted quoted ETags', async () => {
  vi.useFakeTimers();
  let active = 0;
  let max = 0;
  const seen: Record<number, number[][]> = {};
  const attempts: Record<number, number> = {};
  const m = scripted(createStep(multipart), completeStep());
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (init?.method !== 'PUT') return m.fetch(url, init);
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    const n = Number(new URL(String(url)).searchParams.get('part'));
    active++;
    max = Math.max(max, active);
    (seen[n] ??= []).push(await bytes(init.body));
    await new Promise((resolve) => setTimeout(resolve, n === 3 ? 10 : 20));
    active--;
    attempts[n] = (attempts[n] ?? 0) + 1;
    return n === 1 && attempts[n] === 1
      ? new Response(null, { status: 500 })
      : new Response(null, { headers: { ETag: `"etag${n}"` } });
  };
  const progress = vi.fn();
  const p = client(fetch).files.create(data, { filename: 'a.wav', concurrency: 2, onProgress: progress });
  await vi.runAllTimersAsync();
  await p;
  expect(max).toBe(2);
  expect(seen).toEqual({
    1: [
      [0, 1],
      [0, 1],
    ],
    2: [[2, 3]],
    3: [[4, 5]],
  });
  expect(JSON.parse(m.calls[1]!.body as string)).toEqual({
    parts: [1, 2, 3].map((n) => ({ part_number: n, etag: `"etag${n}"` })),
  });
  expect(progress.mock.calls.at(-1)).toEqual([{ loaded: 6, total: 6 }]);
});
it('aborts sibling multipart requests after a permanent failure', async () => {
  let aborted = false;
  const m = scripted(createStep(multipart));
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (init?.method !== 'PUT') return m.fetch(url, init);
    if (String(url).endsWith('3')) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(null, { status: 500 });
    }
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => {
          aborted = true;
          reject(init.signal?.reason);
        },
        { once: true },
      );
    });
  };
  const p = client(fetch).files.create(data, { filename: 'a.wav', concurrency: 2, partRetries: 0 });
  await expect(p).rejects.toMatchObject({ name: 'UploadError', partNumber: 3, status: 500 });
  expect(aborted).toBe(true);
});
it('missing multipart ETag explains browser CORS and strips signed URLs', async () => {
  const m = scripted(createStep({ ...multipart, parts: [multipart.parts[0]] }), {
    method: 'PUT',
    path: SIGNED + '&part=3',
    reply: new Response(),
  });
  const e = await client(m.fetch)
    .files.create(data, { filename: 'a.wav' })
    .catch((e) => e as Error);
  expect(e).toBeInstanceOf(UploadError);
  if (!(e instanceof UploadError)) throw new Error('Expected UploadError');
  expect(e.message).toMatch(/CORS.*ETag/);
  expect(e.message).not.toContain('signature=');
});
it('returns validation immediately with wait:false; preserves custom creation key', async () => {
  const m = scripted(
    createStep(),
    { method: 'PUT', path: SIGNED, reply: new Response() },
    completeStep('validating'),
  );
  expect(
    (await client(m.fetch).files.create(data, { filename: 'a.wav', wait: false, idempotencyKey: 'custom' }))
      .status,
  ).toBe('validating');
  expect(m.calls[0]!.headers.get('idempotency-key')).toBe('custom');
  expect(m.calls[2]!.headers.get('idempotency-key')).not.toBe('custom');
});
it('handles replay with upload:null without completing a non-uploading file', async () => {
  const m = scripted(createStep(null, 'ready'), {
    method: 'GET',
    path: BASE + '/v1/files/file_1',
    reply: json(file()),
  });
  expect((await client(m.fetch).files.create(data, { filename: 'a.wav', wait: false })).filename).toBe(
    'a.wav',
  );
  expect(m.calls).toHaveLength(2);
});
it('completes an uploading replay with upload:null', async () => {
  const m = scripted(createStep(null), completeStep());
  expect((await client(m.fetch).files.create(data, { filename: 'a.wav' })).status).toBe('ready');
});
it.each(['rejected', 'deleted', 'expired'])('rejects file terminal status %s', async (status) => {
  const m = scripted({
    method: 'GET',
    path: BASE + '/v1/files/file_1',
    reply: json(file(status, { error: { code: 'invalid_audio', message: 'Not audio' } })),
  });
  await expect(client(m.fetch).files.waitUntilReady('file_1')).rejects.toMatchObject({
    name: 'FileRejectedError',
    code: 'invalid_audio',
    detail: 'Not audio',
  });
});
it('reports an unsupported format (.wma) before any request', async () => {
  const m = scripted();
  await expect(client(m.fetch).files.create(data, { filename: 'talk.wma' })).rejects.toThrow(
    /Unsupported or unknown file type: "talk\.wma"\. Supported extensions: wav, mp3/,
  );
  await expect(client(m.fetch).images.removeBackground({ image: data, filename: 'cut.wma' })).rejects.toThrow(
    /Unsupported or unknown file type/,
  );
  expect(m.calls).toHaveLength(0);
});
it('treats fetching (URL import, size not known yet) as pending until ready', async () => {
  const m = scripted(
    {
      method: 'GET',
      path: BASE + '/v1/files/file_1',
      reply: json(file('fetching', { size_bytes: null, duration_seconds: null })),
    },
    { method: 'GET', path: BASE + '/v1/files/file_1', reply: json(file('validating')) },
    { method: 'GET', path: BASE + '/v1/files/file_1', reply: json(file('ready')) },
  );
  const ready = await client(m.fetch).files.waitUntilReady('file_1', { pollInterval: 1 });
  expect(ready.status).toBe('ready');
  expect(m.remaining()).toBe(0);
});
it('wait times out with last file; deletion handles 204', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'GET', path: BASE + '/v1/files/file_1', reply: json(file('validating')) },
    { method: 'DELETE', path: BASE + '/v1/files/file_1', reply: new Response(null, { status: 204 }) },
  );
  const c = client(m.fetch);
  const p = expect(
    c.files.waitUntilReady('file_1', { timeout: 50, pollInterval: 100 }),
  ).rejects.toBeInstanceOf(WaitTimeoutError);
  await vi.runAllTimersAsync();
  await p;
  await expect(c.files.delete('file_1')).resolves.toBeUndefined();
});
it('requires filename and known content type; validates concurrency', async () => {
  const m = scripted();
  const c = client(m.fetch);
  await expect(c.files.create(data)).rejects.toBeInstanceOf(ZilAPIError);
  await expect(c.files.create(data, { filename: 'a.unknown' })).rejects.toThrow(/contentType/);
  await expect(c.files.create(data, { filename: 'a.wav', concurrency: 0 })).rejects.toThrow(/concurrency/);
  expect(m.calls).toHaveLength(0);
});
it.each(['uint8', 'arraybuffer', 'view', 'blob', 'file', 'webstream', 'nodestream', 'path'])(
  'accepts %s input and reads exact bytes',
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), 'zilapi-source-'));
    try {
      const path = join(dir, 'a.wav');
      await writeFile(path, data);
      const input =
        kind === 'arraybuffer'
          ? data.buffer
          : kind === 'view'
            ? new DataView(new Uint8Array([8, ...data, 9]).buffer, 1, 6)
            : kind === 'blob'
              ? new Blob([data], { type: 'audio/custom' })
              : kind === 'file'
                ? (new NodeFile([data], 'a.wav') as unknown as File)
                : kind === 'webstream'
                  ? new ReadableStream({
                      start(c) {
                        c.enqueue(data.subarray(0, 2));
                        c.enqueue(data.subarray(2));
                        c.close();
                      },
                    })
                  : kind === 'nodestream'
                    ? Readable.from([data])
                    : kind === 'path'
                      ? path
                      : data;
      const m = scripted(
        createStep(),
        { method: 'PUT', path: SIGNED, reply: new Response() },
        completeStep(),
      );
      await client(m.fetch).files.create(input, {
        ...(kind === 'path' || kind === 'file' ? {} : { filename: 'a.wav' }),
        size: 999,
      });
      expect(await bytes(m.calls[1]!.body)).toEqual([...data]);
      expect(JSON.parse(m.calls[0]!.body as string).content_type).toBe(
        kind === 'blob' ? 'audio/custom' : 'audio/wav',
      );
      expect(await readFile(path)).toEqual(Buffer.from(data));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
it('reads multipart path inputs by exact byte ranges', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-ranges-'));
  try {
    const path = join(dir, 'a.wav');
    await writeFile(path, data);
    const m = scripted(
      createStep(multipart),
      ...[3, 1, 2].map((n) => ({
        method: 'PUT',
        path: SIGNED + '&part=' + n,
        reply: new Response(null, { headers: { ETag: `"${n}"` } }),
      })),
      completeStep(),
    );
    await client(m.fetch).files.create(path, { concurrency: 1 });
    expect(await Promise.all(m.calls.filter((c) => c.method === 'PUT').map((c) => bytes(c.body)))).toEqual([
      [4, 5],
      [0, 1],
      [2, 3],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('exposes rejected error file', () => {
  const f = file('rejected');
  expect(new FileRejectedError(f).file).toBe(f);
});
it('never forwards an Authorization header supplied in upload metadata', async () => {
  const m = scripted(
    createStep({
      method: 'PUT',
      url: SIGNED,
      headers: { Authorization: 'unexpected', 'Content-Type': 'audio/wav' },
      expires_at: '',
    }),
    { method: 'PUT', path: SIGNED, reply: new Response() },
    completeStep(),
  );
  await client(m.fetch).files.create(data, { filename: 'a.wav' });
  expect(m.calls[1]!.headers.has('authorization')).toBe(false);
});
