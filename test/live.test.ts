import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { ZilAPI } from '../src/index';
const key = process.env.ZILAPI_KEY || process.env.ZILAPI_API_KEY;
if (key?.startsWith('zil_live_')) throw new Error('Live SDK tests refuse live keys; use a test key.');
function wav(): Uint8Array {
  const samples = 32000;
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, buffer.byteLength - 8, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++)
    view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / 16000) * 8000), true);
  return new Uint8Array(buffer);
}
/** A 16x16 RGB PNG (a red square on white), written without an imaging library. */
function png(): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Uint8Array) => {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (kind: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(new TextEncoder().encode(kind), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, 16);
  new DataView(header.buffer).setUint32(4, 16);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = new Uint8Array(16 * (1 + 16 * 3));
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const red = x >= 4 && x < 12 && y >= 4 && y < 12;
      rows.set(red ? [255, 0, 0] : [255, 255, 255], y * 49 + 1 + x * 3);
    }
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', new Uint8Array(deflateSync(rows))),
    chunk('IEND', new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
describe.skipIf(!key)('live API (test keys only)', () => {
  it('uploads, denoises, waits, lists, downloads and deletes', async () => {
    const c = new ZilAPI({
      apiKey: key,
      baseURL: process.env.ZILAPI_BASE_URL ?? 'https://api.zilapi.com',
    });
    expect((await c.me()).mode).toBe('test');
    const models = await c.models.list();
    expect(models.data.length).toBeGreaterThan(0);
    expect((await c.models.get(models.data[0]!.id)).id).toBe(models.data[0]!.id);
    await c.credits.retrieve();
    const f = await c.files.create(wav(), { filename: 'sdk-live-test.wav', contentType: 'audio/wav' });
    expect(f.status).toBe('ready');
    try {
      const created = await c.audio.denoise({ file: f });
      const done = await c.jobs.wait(created.id, { pollInterval: 2000, timeout: 120000 });
      expect(done.status).toBe('succeeded');
      expect((await c.jobs.retrieve(created.id)).id).toBe(created.id);
      let page = await c.jobs.list({ limit: 100 });
      let found = false;
      for (let n = 0; n < 3; n++) {
        found ||= page.data.some((j) => j.id === created.id);
        if (found || !page.hasNextPage() || n === 2) break;
        page = await page.getNextPage();
      }
      expect(found).toBe(true);
      expect((await c.jobs.output(created.id)).url).toBeTruthy();
      const { data } = await c.jobs.download(created.id);
      expect(data.length).toBeGreaterThan(3);
      expect(
        new TextDecoder().decode(data.slice(0, 3)) === 'ID3' ||
          (data[0] === 0xff && ((data[1] ?? 0) & 0xe0) === 0xe0),
      ).toBe(true);
    } finally {
      await c.files.delete(f.id);
    }
  }, 180000);
  it('removes the background of a small PNG and fetches both outputs', async () => {
    const c = new ZilAPI({
      apiKey: key,
      baseURL: process.env.ZILAPI_BASE_URL ?? 'https://api.zilapi.com',
    });
    const result = await c.images.removeBackground(
      { image: png(), filename: 'sdk-live-square.png' },
      { waitTimeout: 120000 },
    );
    expect(result.status).toBe('succeeded');
    expect(result.image && result.mask).toBeTruthy();
    const signature = [0x89, 0x50, 0x4e, 0x47];
    expect([...(await result.download()).data.slice(0, 4)]).toEqual(signature);
    expect([...(await result.downloadMask()).data.slice(0, 4)]).toEqual(signature);
  }, 180000);
});
