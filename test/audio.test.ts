import { expect, it } from 'vitest';
import { ZilAPI, ZilAPIError } from '../src/index';
import { BASE, file, job, json, scripted } from './helpers';

function client(fetch: typeof globalThis.fetch) {
  return new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch });
}
const URL_IN = 'https://example.com/talk.wav';

it('creates denoise jobs from an https input_url', async () => {
  const m = scripted({ method: 'POST', path: BASE + '/v1/audio/denoise', reply: json(job(), 202) });
  await client(m.fetch).audio.denoise({ input_url: URL_IN, model: 'zilapi/nr-4.0' });
  expect(JSON.parse(m.calls[0]!.body as string)).toEqual({ input_url: URL_IN, model: 'zilapi/nr-4.0' });
  expect(m.calls[0]!.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
});

for (const [method, path] of [
  ['enhance', '/v1/audio/enhance'],
  ['separate', '/v1/audio/separate'],
] as const) {
  it(`creates ${method} jobs from a file, a FileObject or an input_url`, async () => {
    const m = scripted(
      ...[1, 2, 3].map(() => ({ method: 'POST', path: BASE + path, reply: json(job(), 202) })),
    );
    const c = client(m.fetch);
    const created = await c.audio[method]({ file: 'file_1' });
    expect(created.id).toBe('job_1');
    await c.audio[method]({ file: file(), model: 'zilapi/model-x' }, { idempotencyKey: 'mine' });
    await c.audio[method]({ input_url: URL_IN });
    expect(JSON.parse(m.calls[0]!.body as string)).toEqual({ file: 'file_1' });
    expect(m.calls[0]!.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(m.calls[1]!.body as string)).toEqual({ file: 'file_1', model: 'zilapi/model-x' });
    expect(m.calls[1]!.headers.get('idempotency-key')).toBe('mine');
    expect(JSON.parse(m.calls[2]!.body as string)).toEqual({ input_url: URL_IN });
  });
}

it('every audio method needs exactly one of file or input_url, before any request', async () => {
  const m = scripted();
  const c = client(m.fetch);
  for (const method of ['denoise', 'enhance', 'separate', 'removeFillers'] as const) {
    await expect(c.audio[method]({})).rejects.toBeInstanceOf(ZilAPIError);
    await expect(c.audio[method]({ file: 'file_1', input_url: URL_IN })).rejects.toThrow('exactly one');
  }
  expect(m.calls).toHaveLength(0);
});

it('retries a create with the same idempotency key', async () => {
  const m = scripted(
    {
      method: 'POST',
      path: BASE + '/v1/audio/separate',
      reply: json({ code: 'busy' }, 503, { 'Retry-After': '0' }),
    },
    { method: 'POST', path: BASE + '/v1/audio/separate', reply: json(job(), 202) },
  );
  await client(m.fetch).audio.separate({ input_url: URL_IN });
  expect(m.calls).toHaveLength(2);
  expect(m.calls[1]!.headers.get('idempotency-key')).toBe(m.calls[0]!.headers.get('idempotency-key'));
});
