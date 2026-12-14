import { expect, it } from 'vitest';
import { ZilAPI, ZilAPIError, type AudioJobParams, type DenoiseIn } from '../src/index';
import { BASE, file, job, json, scripted } from './helpers';

function client(fetch: typeof globalThis.fetch) {
  return new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch });
}
const URL_IN = 'https://example.com/talk.wav';
const METHODS = ['denoise', 'enhance', 'separate', 'removeFillers'] as const;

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

it('every audio method forwards webhook_url and end_user, and omits them when unset', async () => {
  const paths = ['/v1/audio/denoise', '/v1/audio/enhance', '/v1/audio/separate', '/v1/audio/remove-fillers'];
  const m = scripted(
    ...paths.flatMap((path) =>
      [1, 2].map(() => ({ method: 'POST', path: BASE + path, reply: json(job(), 202) })),
    ),
  );
  const c = client(m.fetch);
  const extra = { webhook_url: 'https://app.example.com/hooks/zilapi', end_user: 'user-42' };
  for (const method of METHODS) {
    await c.audio[method]({ input_url: URL_IN, ...extra });
    await c.audio[method]({ file: 'file_1' });
  }
  for (let i = 0; i < METHODS.length; i++) {
    expect(JSON.parse(m.calls[2 * i]!.body as string)).toEqual({ input_url: URL_IN, ...extra });
    expect(JSON.parse(m.calls[2 * i + 1]!.body as string)).toEqual({ file: 'file_1' });
  }
});

it('every audio method needs exactly one of file or input_url, before any request', async () => {
  const m = scripted();
  const c = client(m.fetch);
  const loose = (value: unknown) => value as AudioJobParams; // what plain JavaScript callers can pass
  for (const method of METHODS) {
    // @ts-expect-error: an input is required
    await expect(c.audio[method]({})).rejects.toBeInstanceOf(ZilAPIError);
    // @ts-expect-error: only one input is allowed
    await expect(c.audio[method]({ file: 'file_1', input_url: URL_IN })).rejects.toThrow('exactly one');
    for (const bad of [
      undefined,
      null,
      { file: null },
      { input_url: null },
      { file: null, input_url: null },
    ]) {
      await expect(c.audio[method](loose(bad))).rejects.toThrow('Pass exactly one of file or input_url');
    }
  }
  expect(m.calls).toHaveLength(0);
});

it('each audio method rejects neither and both inputs at compile time', () => {
  const c = client(scripted().fetch);
  const never = () => {
    // @ts-expect-error: denoise needs an input
    void c.audio.denoise({});
    // @ts-expect-error: denoise takes one input
    void c.audio.denoise({ file: 'f', input_url: URL_IN });
    // @ts-expect-error: enhance needs an input
    void c.audio.enhance({});
    // @ts-expect-error: enhance takes one input
    void c.audio.enhance({ file: 'f', input_url: URL_IN });
    // @ts-expect-error: separate needs an input
    void c.audio.separate({});
    // @ts-expect-error: separate takes one input
    void c.audio.separate({ file: 'f', input_url: URL_IN });
    // @ts-expect-error: removeFillers needs an input
    void c.audio.removeFillers({ timestamps_only: true });
    // @ts-expect-error: removeFillers takes one input
    void c.audio.removeFillers({ file: 'f', input_url: URL_IN });
  };
  expect(typeof never).toBe('function'); // compile-time only; never called
});

it('the DenoiseIn wire type takes a file or an input_url', () => {
  const byFile: DenoiseIn = { file: 'file_1' };
  const byUrl: DenoiseIn = { input_url: URL_IN, model: null };
  // @ts-expect-error: not both
  const both: DenoiseIn = { file: 'file_1', input_url: URL_IN };
  expect([byFile, byUrl, both]).toHaveLength(3);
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
