import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BackgroundRemoval,
  JobFailedError,
  WaitTimeoutError,
  ZilAPI,
  ZilAPIError,
  type Job,
} from '../src/index';
import { BASE, file, job, json, scripted, type Call } from './helpers';
afterEach(() => vi.useRealTimers());

const FUTURE = '2999-01-01T00:00:00Z';
const ENDPOINT = BASE + '/v1/image/remove-background';
const JOB = BASE + '/v1/jobs/job_1';
const OUTPUT = JOB + '/output';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const CUTOUT = new TextEncoder().encode('cutout-png-bytes');
const MASK = new TextEncoder().encode('mask-png');
const SIGNED_IMAGE = 'https://storage.example.test/cutout?signature=secret';
const SIGNED_MASK = 'https://storage.example.test/mask?signature=secret';

function client(fetch: typeof globalThis.fetch) {
  return new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch });
}
function bgr(status: Job['status'] = 'succeeded', extra: Partial<Job> = {}): Job {
  return {
    ...job(status),
    task: 'image.remove_background',
    model: 'zilapi/bgr-1.0',
    input: { file: 'file_1', duration_seconds: null },
    receipt: {
      billable_seconds: 0,
      billable_units: 1,
      billable_ms: 0,
      unit: 'image',
      minimum_applied: false,
      unit_price_micros: 10000,
      unit_price_micros_per_minute: 600000,
      unit_price_display: '$0.01 / image',
      pricing_version: 1,
      charged_micros: status === 'succeeded' ? 10000 : null,
      ledger_txn_id: null,
    },
    output:
      status === 'succeeded'
        ? {
            format: 'png',
            bitrate_kbps: null,
            expires_at: FUTURE,
            deleted: false,
            size_bytes: null,
            files: [
              { name: 'image', size_bytes: CUTOUT.byteLength, format: 'png' },
              { name: 'mask', size_bytes: MASK.byteLength, format: 'png' },
            ],
          }
        : null,
    ...extra,
  };
}
async function form(call: Call): Promise<FormData> {
  expect(call.body).toBeInstanceOf(FormData);
  return call.body as FormData;
}
async function blobBytes(value: FormDataEntryValue | null): Promise<number[]> {
  expect(value).toBeInstanceOf(Blob);
  return [...new Uint8Array(await (value as Blob).arrayBuffer())];
}

it('sends a local image as one multipart request, then waits with the image cadence', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) },
    { method: 'GET', path: JOB, reply: json(bgr('processing')) },
    { method: 'GET', path: JOB, reply: json(bgr('succeeded')) },
  );
  const pending = client(m.fetch).images.removeBackground({
    image: PNG,
    filename: 'photo.jpg',
    end_user: 'user-42',
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(m.calls.length).toBe(2); // create + first poll, immediately
  await vi.advanceTimersByTimeAsync(999);
  expect(m.calls.length).toBe(2);
  await vi.advanceTimersByTimeAsync(1);
  const result = await pending;
  expect(m.remaining()).toBe(0);
  const create = m.calls[0]!;
  expect(create.headers.get('content-type')).toBeNull(); // fetch adds multipart/form-data; boundary=…
  expect(create.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
  expect(m.calls[1]!.headers.get('idempotency-key')).toBeNull(); // polls do not carry the key
  const body = await form(create);
  const part = body.get('file') as File;
  expect(part.name).toBe('photo.jpg');
  expect(part.type).toBe('image/jpeg');
  expect(await blobBytes(part)).toEqual([...PNG]);
  expect(body.get('end_user')).toBe('user-42');
  expect([...body.keys()].sort()).toEqual(['end_user', 'file']); // model: the server default
  expect(result).toBeInstanceOf(BackgroundRemoval);
  expect(result.succeeded).toBe(true);
  expect(result.id).toBe('job_1');
  expect(result.image).toEqual({ name: 'image', size_bytes: CUTOUT.byteLength, format: 'png' });
  expect(result.mask?.name).toBe('mask');
  expect(result.expiresAt).toBe(FUTURE);
  expect(result.job.receipt.unit).toBe('image');
  expect(result.job.receipt.billable_ms).toBe(0);
  expect(result.job.receipt.unit_price_display).toBe('$0.01 / image');
  expect(JSON.parse(JSON.stringify(result)).id).toBe('job_1');
});

it('reads a Node file path once and names the part after it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-bgr-'));
  try {
    const path = join(dir, 'photo.png');
    await writeFile(path, PNG);
    const m = scripted({ method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) });
    await client(m.fetch).images.removeBackground({ image: path }, { wait: false });
    const part = (await form(m.calls[0]!)).get('file') as File;
    expect([part.name, part.type]).toEqual(['photo.png', 'image/png']);
    expect(await blobBytes(part)).toEqual([...PNG]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('accepts bytes, Blobs and explicit content types, and needs a name and a known type', async () => {
  const m = scripted(
    ...[1, 2].map(() => ({ method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) })),
  );
  const c = client(m.fetch);
  await c.images.removeBackground({ image: PNG, filename: 'a.webp' }, { wait: false });
  await c.images.removeBackground(
    { image: new Blob([PNG]), filename: 'blob', contentType: 'image/png', model: 'zilapi/bgr-1.0' },
    { wait: false, idempotencyKey: 'mine' },
  );
  const first = (await form(m.calls[0]!)).get('file') as File;
  expect([first.name, first.type]).toEqual(['a.webp', 'image/webp']);
  const second = await form(m.calls[1]!);
  expect((second.get('file') as File).type).toBe('image/png');
  expect(second.get('model')).toBe('zilapi/bgr-1.0');
  expect(m.calls[1]!.headers.get('idempotency-key')).toBe('mine');
  await expect(c.images.removeBackground({ image: PNG })).rejects.toThrow(/filename is required/);
  await expect(c.images.removeBackground({ image: PNG, filename: 'a.heic' })).rejects.toThrow(
    /Unsupported or unknown file type: "a\.heic".*or pass contentType/,
  );
  await expect(c.images.removeBackground({ image: new Uint8Array(), filename: 'a.png' })).rejects.toThrow(
    /empty/,
  );
});

it('sends file IDs and URLs as JSON with the optional fields', async () => {
  const m = scripted(
    ...[1, 2].map(() => ({ method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) })),
  );
  const c = client(m.fetch);
  const queued = await c.images.removeBackground(
    { file: file(), webhook_url: 'https://example.com/hooks/zilapi' },
    { wait: false },
  );
  expect(queued.status).toBe('queued');
  expect(queued.image).toBeUndefined();
  await c.images.removeBackground({ input_url: 'https://example.com/p.jpg' }, { wait: false });
  expect(m.calls[0]!.headers.get('content-type')).toBe('application/json');
  expect(JSON.parse(m.calls[0]!.body as string)).toEqual({
    file: 'file_1',
    webhook_url: 'https://example.com/hooks/zilapi',
  });
  expect(JSON.parse(m.calls[1]!.body as string)).toEqual({ input_url: 'https://example.com/p.jpg' });
});

it('requires exactly one input', async () => {
  const c = client(scripted().fetch);
  for (const input of [{}, { file: 'f', input_url: 'https://example.com/a.png' }, { image: PNG, file: 'f' }])
    await expect(c.images.removeBackground(input)).rejects.toThrow(/exactly one of image, file or input_url/);
});

it('resends the identical multipart body under the same key on a retry', async () => {
  vi.useFakeTimers();
  const m = scripted(
    { method: 'POST', path: ENDPOINT, reply: new Response('', { status: 503 }) },
    { method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) },
  );
  const pending = client(m.fetch).images.removeBackground({ image: PNG, filename: 'a.png' }, { wait: false });
  await vi.runAllTimersAsync();
  await pending;
  const [a, b] = m.calls;
  expect(a!.headers.get('idempotency-key')).toBe(b!.headers.get('idempotency-key'));
  expect(await blobBytes((await form(a!)).get('file'))).toEqual(
    await blobBytes((await form(b!)).get('file')),
  );
});

it('downloads and saves the cut-out and the mask', async () => {
  const link = (name: string) =>
    json({
      url: name === 'mask' ? SIGNED_MASK : SIGNED_IMAGE,
      filename: `photo-${name === 'mask' ? 'mask' : 'cutout'}.png`,
      expires_at: FUTURE,
      name,
    });
  const png = (bytes: Uint8Array) =>
    new Response(bytes as BodyInit, { headers: { 'Content-Type': 'image/png' } });
  const m = scripted(
    { method: 'POST', path: ENDPOINT, reply: json(bgr('succeeded'), 202) },
    { method: 'GET', path: JOB, reply: json(bgr('succeeded')) },
    { method: 'GET', path: OUTPUT + '?name=image', reply: link('image') },
    { method: 'GET', path: SIGNED_IMAGE, reply: png(CUTOUT) },
    { method: 'GET', path: OUTPUT + '?name=mask', reply: link('mask') },
    { method: 'GET', path: SIGNED_MASK, reply: png(MASK) },
    { method: 'GET', path: OUTPUT + '?name=image', reply: link('image') },
    { method: 'GET', path: SIGNED_IMAGE, reply: png(CUTOUT) },
    { method: 'GET', path: OUTPUT + '?name=mask', reply: link('mask') },
    { method: 'GET', path: SIGNED_MASK, reply: png(MASK) },
  );
  const result = await client(m.fetch).images.removeBackground({ image: PNG, filename: 'photo.png' });
  const cutout = await result.download();
  expect([...cutout.data]).toEqual([...CUTOUT]);
  expect(cutout.filename).toBe('photo-cutout.png');
  expect(cutout.contentType).toBe('image/png');
  expect([...(await result.downloadMask()).data]).toEqual([...MASK]);
  const dir = await mkdtemp(join(tmpdir(), 'zilapi-bgr-'));
  try {
    const saved = await result.saveTo(join(dir, 'cutout.png'));
    expect(saved.bytes).toBe(CUTOUT.byteLength);
    expect([...(await readFile(join(dir, 'cutout.png')))]).toEqual([...CUTOUT]);
    await result.saveMaskTo(join(dir, 'mask.png'));
    expect([...(await readFile(join(dir, 'mask.png')))]).toEqual([...MASK]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  expect(m.remaining()).toBe(0);
  // Signed storage requests never carry the API key.
  for (const call of m.calls.filter((c) => c.url.startsWith('https://storage.')))
    expect(call.headers.get('authorization')).toBeNull();
});

it('resolves failed jobs and throws JobFailedError for their outputs', async () => {
  const failed = bgr('failed', {
    error: { code: 'invalid_image', message: 'Not a PNG, JPEG or WebP image' },
  });
  const m = scripted(
    { method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) },
    { method: 'GET', path: JOB, reply: json(failed) },
  );
  const result = await client(m.fetch).images.removeBackground({ input_url: 'https://example.com/x.png' });
  expect(result.succeeded).toBe(false);
  expect(result.error?.code).toBe('invalid_image');
  const error = await result.download().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(JobFailedError);
  expect(error).toBeInstanceOf(ZilAPIError);
  expect((error as JobFailedError).code).toBe('invalid_image');
  expect((error as JobFailedError).job.id).toBe('job_1');
  await expect(result.saveMaskTo('/nonexistent/never-written.png')).rejects.toBeInstanceOf(JobFailedError);
});

it('returns at once with wait: false, then waits, refreshes, and times out with the last job', async () => {
  const m = scripted(
    { method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) },
    { method: 'GET', path: JOB, reply: json(bgr('processing')) },
    { method: 'GET', path: JOB, reply: json(bgr('succeeded')) },
  );
  const queued = await client(m.fetch).images.removeBackground({ file: 'file_1' }, { wait: false });
  expect(m.calls.length).toBe(1);
  const refreshed = await queued.refresh();
  expect(refreshed.status).toBe('processing');
  const polls: string[] = [];
  const done = await refreshed.wait({ pollInterval: 0, onPoll: (j) => polls.push(j.status) });
  expect(done.succeeded).toBe(true);
  expect(polls).toEqual(['succeeded']);

  vi.useFakeTimers();
  const slow = scripted(
    { method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) },
    ...Array.from({ length: 10 }, () => ({ method: 'GET', path: JOB, reply: json(bgr('processing')) })),
  );
  const pending = client(slow.fetch)
    .images.removeBackground({ file: 'file_1' }, { waitTimeout: 3000 })
    .catch((e: unknown) => e);
  await vi.runAllTimersAsync();
  const timeout = await pending;
  expect(timeout).toBeInstanceOf(WaitTimeoutError);
  expect((timeout as WaitTimeoutError<Job>).last.status).toBe('processing');
});

it('uploads images above 20 MiB with files.create and sends the file ID', async () => {
  const big = new Uint8Array(20 * 1024 * 1024 + 1);
  const m = scripted(
    {
      method: 'POST',
      path: BASE + '/v1/files',
      reply: json(
        {
          id: 'file_1',
          status: 'uploading',
          upload: { method: 'PUT', url: SIGNED_IMAGE, headers: {}, expires_at: FUTURE },
        },
        201,
      ),
    },
    { method: 'PUT', path: SIGNED_IMAGE, reply: new Response(null, { status: 200 }) },
    { method: 'POST', path: BASE + '/v1/files/file_1/complete', reply: json(file('validating'), 202) },
    { method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) },
  );
  await client(m.fetch).images.removeBackground(
    { image: new Blob([big], { type: 'image/png' }), filename: 'big.png', end_user: 'u1' },
    { wait: false, idempotencyKey: 'op-1' },
  );
  expect(JSON.parse(m.calls[0]!.body as string)).toEqual({
    filename: 'big.png',
    size_bytes: big.byteLength,
    content_type: 'image/png',
  });
  expect(m.calls[0]!.headers.get('idempotency-key')).toBe('op-1:file');
  const create = m.calls[3]!;
  expect(create.headers.get('content-type')).toBe('application/json');
  expect(create.headers.get('idempotency-key')).toBe('op-1');
  expect(JSON.parse(create.body as string)).toEqual({ file: 'file_1', end_user: 'u1' });
});

it('lets fetch set the multipart Content-Type even over defaultHeaders', async () => {
  const m = scripted({ method: 'POST', path: ENDPOINT, reply: json(bgr('queued'), 202) });
  const c = new ZilAPI({
    apiKey: 'x',
    baseURL: BASE,
    fetch: m.fetch,
    defaultHeaders: { 'Content-Type': 'application/json' },
  });
  await c.images.removeBackground({ image: PNG, filename: 'a.png' }, { wait: false });
  expect(m.calls[0]!.headers.get('content-type')).toBeNull();
});

it('validates wait options before creating a job, and resolves finished jobs without polling', async () => {
  const none = scripted();
  const c = client(none.fetch);
  await expect(c.images.removeBackground({ file: 'file_1' }, { waitTimeout: -1 })).rejects.toThrow(/timeout/);
  await expect(c.images.removeBackground({ file: 'file_1' }, { pollInterval: Number.NaN })).rejects.toThrow(
    /pollInterval/,
  );
  expect(none.calls.length).toBe(0);
  const m = scripted({ method: 'POST', path: ENDPOINT, reply: json(bgr('succeeded'), 202) });
  const result = await client(m.fetch).images.removeBackground({ file: 'file_1' });
  expect(result.succeeded).toBe(true);
  expect(m.calls.length).toBe(1);
});

it('fetches outputs of a payment_required job through the output endpoint, which pays first', async () => {
  const locked = bgr('payment_required', {
    output: null,
    payment: { amount_due_micros: 10000, display: '$0.01', expires_at: FUTURE },
  });
  const m = scripted(
    { method: 'POST', path: ENDPOINT, reply: json(locked, 202) },
    {
      method: 'GET',
      path: OUTPUT + '?name=image',
      reply: new Response(
        JSON.stringify({ title: 'Payment required', code: 'payment_required', status: 402 }),
        { status: 402, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    },
  );
  const result = await client(m.fetch).images.removeBackground({ file: 'file_1' }, { wait: false });
  expect(result.job.payment?.amount_due_micros).toBe(10000);
  const error = await result.download().catch((e: unknown) => e);
  expect(error).not.toBeInstanceOf(JobFailedError);
  expect((error as { status?: number }).status).toBe(402);
  expect(m.remaining()).toBe(0);
});

it('pays a payment_required job first, then downloads it size-checked', async () => {
  const locked = bgr('payment_required', {
    output: null,
    payment: { amount_due_micros: 10000, display: '$0.01', expires_at: FUTURE },
  });
  const link = () => json({ url: SIGNED_IMAGE, filename: 'p-cutout.png', expires_at: FUTURE, name: 'image' });
  const m = scripted(
    { method: 'POST', path: ENDPOINT, reply: json(locked, 202) },
    { method: 'GET', path: OUTPUT + '?name=image', reply: link() }, // pays
    { method: 'GET', path: JOB, reply: json(bgr('succeeded')) },
    { method: 'GET', path: OUTPUT + '?name=image', reply: link() },
    { method: 'GET', path: SIGNED_IMAGE, reply: new Response(CUTOUT as BodyInit) },
  );
  const result = await client(m.fetch).images.removeBackground({ file: 'file_1' }, { wait: false });
  expect([...(await result.download()).data]).toEqual([...CUTOUT]);
  expect(m.remaining()).toBe(0);
});
