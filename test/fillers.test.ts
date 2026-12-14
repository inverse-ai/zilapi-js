import { expect, it } from 'vitest';
import { ZilAPI, ZilAPIError, type FillerReport, type Job } from '../src/index';
import { BASE, SIGNED, file, job, json, scripted } from './helpers';

const FUTURE = '2999-01-01T00:00:00Z';
const REPORT: FillerReport = {
  object: 'filler_removal',
  count: 2,
  removed_seconds: 0.7,
  input_duration_seconds: 61,
  output_duration_seconds: 60.3,
  segments: [
    { start_s: 1, end_s: 1.4, duration_s: 0.4, label: 'filled_pause', confidence: 0.9 },
    { start_s: 2, end_s: 2.3, duration_s: 0.3, label: 'filled_pause' }, // no score: the key is absent
  ],
};
const BODY = new TextEncoder().encode(JSON.stringify(REPORT));
function client(fetch: typeof globalThis.fetch) {
  return new ZilAPI({ apiKey: 'x', baseURL: BASE, fetch });
}
function fillerJob(): Job {
  return {
    ...job('succeeded'),
    task: 'audio.remove_fillers',
    model: 'zilapi/filler-1.0',
    options: {},
    output: {
      format: 'mp3',
      bitrate_kbps: 320,
      expires_at: FUTURE,
      size_bytes: null,
      files: [
        { name: 'audio', size_bytes: 20, format: 'mp3' },
        { name: 'fillers', size_bytes: BODY.byteLength, format: 'json' },
      ],
    },
    result: { fillers: REPORT },
  };
}

it('creates filler removal jobs from a file or a URL, with timestamps_only', async () => {
  const m = scripted(
    ...[1, 2, 3].map(() => ({
      method: 'POST',
      path: BASE + '/v1/audio/remove-fillers',
      reply: json(job(), 202),
    })),
  );
  const c = client(m.fetch);
  await c.audio.removeFillers({ file: 'file_1' });
  await c.audio.removeFillers({ file: file(), model: 'zilapi/filler-1.0' }, { idempotencyKey: 'mine' });
  await c.audio.removeFillers({ input_url: 'https://example.com/a.wav', timestamps_only: true });
  expect(JSON.parse(m.calls[0]!.body as string)).toEqual({ file: 'file_1' });
  expect(m.calls[0]!.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
  expect(JSON.parse(m.calls[1]!.body as string)).toEqual({ file: 'file_1', model: 'zilapi/filler-1.0' });
  expect(m.calls[1]!.headers.get('idempotency-key')).toBe('mine');
  expect(JSON.parse(m.calls[2]!.body as string)).toEqual({
    input_url: 'https://example.com/a.wav',
    options: { timestamps_only: true },
  });
});

it('needs exactly one of file or input_url', async () => {
  const m = scripted();
  const c = client(m.fetch);
  // @ts-expect-error: an input is required
  await expect(c.audio.removeFillers({})).rejects.toBeInstanceOf(ZilAPIError);
  await expect(
    // @ts-expect-error: only one input is allowed
    c.audio.removeFillers({ file: 'file_1', input_url: 'https://example.com/a.wav' }),
  ).rejects.toThrow('exactly one');
  expect(m.calls).toHaveLength(0);
});

it('exposes the typed report on the job', async () => {
  const m = scripted({ method: 'GET', path: BASE + '/v1/jobs/job_1', reply: json(fillerJob()) });
  const done = await client(m.fetch).jobs.retrieve('job_1');
  const report = done.result?.fillers;
  expect(report?.count).toBe(2);
  expect(report?.segments?.[0]).toEqual({
    start_s: 1,
    end_s: 1.4,
    duration_s: 0.4,
    label: 'filled_pause',
    confidence: 0.9,
  });
  expect(report?.segments?.[1]?.confidence).toBeUndefined();
  expect(done.output?.files?.map((f) => f.name)).toEqual(['audio', 'fillers']);
});

it('downloads and parses the fillers JSON output', async () => {
  const m = scripted(
    {
      method: 'GET',
      path: BASE + '/v1/jobs/job_1/output?name=fillers',
      reply: json({ url: SIGNED, filename: 'a-fillers.json', expires_at: FUTURE, name: 'fillers' }),
    },
    {
      method: 'GET',
      path: SIGNED,
      reply: new Response(BODY, { headers: { 'Content-Type': 'application/json' } }),
    },
  );
  const report = await client(m.fetch).jobs.fillers(fillerJob());
  expect(report).toEqual(REPORT);
  expect(m.calls[1]!.headers.has('authorization')).toBe(false);
  expect(m.remaining()).toBe(0);
});

it('rejects a fillers output that is not JSON', async () => {
  const bad = new TextEncoder().encode('not json');
  const j = fillerJob();
  j.output!.files![1]!.size_bytes = bad.byteLength;
  const m = scripted(
    {
      method: 'GET',
      path: BASE + '/v1/jobs/job_1/output?name=fillers',
      reply: json({ url: SIGNED, filename: 'a-fillers.json', expires_at: FUTURE, name: 'fillers' }),
    },
    { method: 'GET', path: SIGNED, reply: new Response(bad) },
  );
  await expect(client(m.fetch).jobs.fillers(j)).rejects.toThrow('not valid JSON');
});
