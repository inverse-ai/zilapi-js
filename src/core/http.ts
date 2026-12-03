import { VERSION } from '../version';
import {
  APIConnectionError,
  APIError,
  APITimeoutError,
  DownloadError,
  UploadError,
  ZilAPIError,
} from './errors';
import { isBrowser, isNode } from './env';
import { storedSizeMismatch, type RetryVerdict } from './download';
import { retryDelay, retryableStatus } from './retry';
import { abortReason, sleep, throwIfAborted, withSignal } from './sleep';
export interface RequestOptions {
  signal?: AbortSignal;
  /** Timeout in milliseconds for each API request attempt. */
  timeout?: number;
  /** Timeout in milliseconds for each presigned upload/download attempt (defaults to the client's transferTimeout). */
  transferTimeout?: number;
  maxRetries?: number;
  headers?: Record<string, string>;
  idempotencyKey?: string;
}
export interface HTTPOptions {
  baseURL: string;
  fetch: typeof globalThis.fetch;
  timeout: number;
  /** Per-attempt timeout for presigned upload/download transfers (large bodies). */
  transferTimeout: number;
  maxRetries: number;
  defaultHeaders?: Record<string, string>;
}
interface InternalOptions extends RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  idempotent?: boolean;
  omitIdempotencyKey?: boolean;
}
export class HTTP {
  #options: HTTPOptions;
  #key: () => string;
  constructor(options: HTTPOptions, key: () => string) {
    this.#options = options;
    this.#key = key;
  }
  /** The client's default retry limit. */
  get maxRetries(): number {
    return this.#options.maxRetries;
  }
  #redact(value: string): string {
    return value.split(this.#key()).join('[redacted]');
  }
  #safeBody(value: unknown): unknown {
    if (typeof value === 'string') return this.#redact(value);
    if (Array.isArray(value)) return value.map((v) => this.#safeBody(v));
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.#redact(k), this.#safeBody(v)]));
    return value;
  }
  async #attempt<T>(
    work: (signal: AbortSignal) => Promise<T>,
    options: RequestOptions,
    defaultTimeout: number,
  ): Promise<T> {
    throwIfAborted(options.signal);
    const controller = new AbortController();
    const onAbort = () => controller.abort(abortReason(options.signal));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timeout = options.timeout ?? defaultTimeout;
    const timer = setTimeout(() => controller.abort(new APITimeoutError()), timeout);
    try {
      return await withSignal(() => work(controller.signal), controller.signal);
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error instanceof ZilAPIError) throw error;
      // Custom fetch errors can contain request configuration. Keep only a redacted cause message.
      const cause = new Error(this.#redact(error instanceof Error ? error.message : 'Network error'));
      throw new APIConnectionError('Connection failed', { cause });
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
  async request<T>(method: string, path: string, options: InternalOptions = {}): Promise<T> {
    throwIfAborted(options.signal);
    const url = new URL(this.#options.baseURL + path);
    for (const [key, value] of Object.entries(options.query ?? {}))
      if (value !== undefined) url.searchParams.set(key, String(value));
    const headers = new Headers({ Accept: 'application/json', 'X-ZilAPI-Client': `zilapi-js/${VERSION}` });
    if (isNode() && !isBrowser())
      headers.set('User-Agent', `zilapi-js/${VERSION} node/${process.versions.node}`);
    // A FormData body (multipart upload) gets its Content-Type, with the boundary, from fetch.
    const form = typeof FormData !== 'undefined' && options.body instanceof FormData;
    if (options.body !== undefined && !form) headers.set('Content-Type', 'application/json');
    for (const extra of [this.#options.defaultHeaders, options.headers])
      for (const [key, value] of Object.entries(extra ?? {})) headers.set(key, value);
    if (form) headers.delete('Content-Type'); // even from defaultHeaders: fetch must set the boundary
    headers.set('Authorization', `Bearer ${this.#key()}`);
    if (isBrowser()) headers.delete('User-Agent');
    if (options.idempotencyKey !== undefined) headers.set('Idempotency-Key', options.idempotencyKey);
    if (options.omitIdempotencyKey) headers.delete('Idempotency-Key');
    const retryable =
      method === 'GET' ||
      method === 'DELETE' ||
      (method === 'POST' && (headers.has('Idempotency-Key') || options.idempotent));
    const retries = options.maxRetries ?? this.#options.maxRetries;
    // Set once an attempt failed in a way the server may already have applied (lost response, 5xx).
    let maybeApplied = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#attempt(
          async (signal) => {
            const response = await this.#options.fetch(url.toString(), {
              method,
              headers,
              ...(options.body !== undefined
                ? { body: form ? (options.body as FormData) : JSON.stringify(options.body) }
                : {}),
              signal,
            });
            const raw =
              response.status === 204 ? '' : new TextDecoder().decode(await readBody(response, signal));
            let body: unknown = raw || undefined;
            if (raw) {
              try {
                body = JSON.parse(raw);
              } catch {
                /* Preserve non-JSON error bodies. */
              }
            }
            if (!response.ok) {
              const safeHeaders = new Headers();
              response.headers.forEach((v, k) => safeHeaders.set(k, this.#redact(v)));
              throw APIError.from(response.status, this.#safeBody(body), safeHeaders);
            }
            return body as T;
          },
          options,
          this.#options.timeout,
        );
      } catch (error) {
        throwIfAborted(options.signal);
        // A retried DELETE that finds nothing means an earlier attempt already deleted it.
        if (method === 'DELETE' && maybeApplied && error instanceof APIError && error.status === 404)
          return undefined as T;
        if (
          !retryable ||
          attempt >= retries ||
          !(
            error instanceof APIConnectionError ||
            (error instanceof APIError && retryableStatus(error.status))
          )
        )
          throw error;
        const delay = retryDelay(error instanceof APIError ? error.headers : new Headers(), attempt);
        if (delay === undefined) throw error;
        if (error instanceof APIConnectionError || (error instanceof APIError && error.status >= 500))
          maybeApplied = true;
        await sleep(delay, options.signal);
      }
    }
  }
  /** Transport for presigned hosts: no client headers or credentials are inherited. */
  async signed<T>(
    url: string,
    init: RequestInit,
    options: RequestOptions,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
    kind: 'upload' | 'download',
    partNumber?: number,
    /** Downloads only: per-failure retry rules, and a way to fetch a fresh signed URL. */
    download?: { decide: (error: unknown, attempt: number) => RetryVerdict; refresh: () => Promise<string> },
  ): Promise<T> {
    const retries = options.maxRetries ?? this.#options.maxRetries;
    const headers = new Headers(init.headers);
    headers.delete('Authorization');
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#attempt(
          async (signal) => {
            const response = await this.#options.fetch(url, { ...init, headers, signal });
            if (signal.aborted) {
              void response.body?.cancel().catch(() => {});
              throwIfAborted(signal);
            }
            if (!response.ok) {
              // Do not retain signed-host response bodies, which can echo signed URLs.
              await response.body?.cancel();
              throw APIError.from(response.status, {}, response.headers);
            }
            return await consume(response, signal);
          },
          options,
          options.transferTimeout ?? this.#options.transferTimeout,
        );
      } catch (error) {
        throwIfAborted(options.signal);
        const verdict = download?.decide(error, attempt) ?? {};
        const canRetry =
          verdict.retry ??
          (error instanceof APIConnectionError ||
            (error instanceof APIError &&
              (error.status === 429 ||
                error.status >= 500 ||
                (kind === 'download' && error.status === 408))));
        const delay = canRetry
          ? retryDelay(error instanceof APIError ? error.headers : new Headers(), attempt)
          : undefined;
        if (attempt < retries && delay !== undefined) {
          await sleep(delay, options.signal);
          if (verdict.refresh && download) url = await download.refresh();
          continue;
        }
        if (verdict.error !== undefined) throw verdict.error;
        if (error instanceof UploadError || error instanceof DownloadError) throw error;
        const status = error instanceof APIError ? error.status : undefined;
        if (kind === 'upload')
          throw new UploadError(`Upload failed${status ? ` (${status})` : ''}`, { status, partNumber });
        throw new DownloadError(`Download failed${status ? ` (${status})` : ''}`, { status });
      }
    }
  }
}

/**
 * Read a whole response body through an owned reader, cancelling the stream when the attempt is aborted or times
 * out, so a fetch implementation that ignores the signal cannot leave abandoned streams behind across retries.
 */
export async function readBody(
  response: Response,
  signal: AbortSignal,
  /** Downloads: report progress, and stop with IncompleteDownloadError once more than `limit` bytes arrive. */
  progress?: { limit?: number; onRead?: (total: number) => void },
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(await withSignal(() => response.arrayBuffer(), signal));
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel(signal.reason).catch(() => {});
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await withSignal(() => reader.read(), signal);
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
      progress?.onRead?.(total);
      if (progress?.limit !== undefined && total > progress.limit) {
        cancel();
        throw storedSizeMismatch(total, progress.limit);
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } finally {
    signal.removeEventListener('abort', cancel);
    try {
      reader.releaseLock();
    } catch {
      // Older runtimes throw while a cancelled read is still pending; the stream is already cancelled.
    }
  }
}
