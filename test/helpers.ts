import { vi } from 'vitest';
import type { FileObject, Job } from '../src/index';
export const BASE = 'https://api.example.test';
export const SIGNED = 'https://storage.example.test/object?signature=secret';
export interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: BodyInit | null | undefined;
  signal: AbortSignal | null | undefined;
}
export type Step = {
  method: string;
  path: string | RegExp;
  reply: Response | Error | ((call: Call) => Response | Promise<Response>);
};
export function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...Object.fromEntries(new Headers(headers)) },
  });
}
export function problem(status: number, headers?: HeadersInit): Response {
  return json(
    {
      type: 'https://zilapi.com/errors/example',
      title: 'Example',
      detail: 'Details',
      code: 'example',
      request_id: 'req_body',
    },
    status,
    { 'Content-Type': 'application/problem+json', ...Object.fromEntries(new Headers(headers)) },
  );
}
export function scripted(...steps: Step[]) {
  const calls: Call[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body,
      signal: init?.signal,
    };
    calls.push(call);
    const step = steps.shift();
    if (
      !step ||
      step.method !== call.method ||
      !(typeof step.path === 'string' ? call.url === step.path : step.path.test(call.url))
    ) {
      throw new Error(`Unexpected request: ${call.method} ${call.url}`);
    }
    if (step.reply instanceof Error) throw step.reply;
    return typeof step.reply === 'function' ? step.reply(call) : step.reply;
  });
  return { fetch, calls, remaining: () => steps.length };
}
export function file(status = 'ready', extra: Partial<FileObject> = {}): FileObject {
  return {
    id: 'file_1',
    object: 'file',
    filename: 'a.wav',
    content_type: 'audio/wav',
    size_bytes: 6,
    status,
    duration_seconds: 2,
    error: null,
    mode: 'test',
    created_at: '2026-10-06T00:00:00Z',
    ready_at: null,
    expires_at: null,
    ...extra,
  };
}
export function job(status: Job['status'] = 'queued', id = 'job_1'): Job {
  return {
    id,
    object: 'job',
    task: 'audio.denoise',
    model: 'zilapi/nr-4.1',
    status,
    progress: 0,
    input: { file: 'file_1', duration_seconds: 2 },
    output: null,
    cost: { estimated_micros: 0, charged_micros: null, display: '$0' },
    receipt: {
      billable_seconds: 60,
      minimum_applied: true,
      unit_price_micros: 0,
      pricing_version: 1,
      charged_micros: null,
      ledger_txn_id: null,
    },
    error: null,
    mode: 'test',
    created_at: '2026-10-06T00:00:00Z',
    started_at: null,
    finished_at: null,
  };
}
/** A succeeded job whose output size is not reported: downloads check Content-Length only, with no re-read. */
export function finished(id = 'job_1'): Job {
  return {
    ...job('succeeded', id),
    output: { format: 'mp3', bitrate_kbps: 320, expires_at: '2999-01-01T00:00:00Z', size_bytes: null },
  };
}
export async function bytes(body: Call['body']): Promise<number[]> {
  return [...new Uint8Array(await new Response(body).arrayBuffer())];
}
