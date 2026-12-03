import type { HTTP, RequestOptions } from '../core/http';
import { FileRejectedError, UploadError, ZilAPIError } from '../core/errors';
import { abortReason, throwIfAborted } from '../core/sleep';
import { poll } from '../core/poll';
import { uuid } from '../core/uuid';
import type { FileObject, FileUpload, MultipartUpload, PartIn } from '../types';
import {
  inferContentType,
  openSource,
  unsupportedType,
  type UploadInput,
  type UploadSource,
} from '../uploads/source';
export interface FileCreateOptions extends RequestOptions {
  filename?: string;
  contentType?: string;
  wait?: boolean;
  waitTimeout?: number;
  pollInterval?: number;
  concurrency?: number;
  partRetries?: number;
  /** Reserved size hint. Streams are currently buffered and their actual size is used. */
  size?: number;
  onProgress?: (event: { loaded: number; total: number }) => void;
}
export interface FileWaitOptions extends RequestOptions {
  pollInterval?: number;
}
/** Pending file states: a URL import (`fetching`), an upload in progress, or validation. */
const PENDING: string[] = ['fetching', 'uploading', 'validating'];
function ready(file: FileObject): boolean {
  if (file.status === 'ready') return true;
  if (!PENDING.includes(file.status)) throw new FileRejectedError(file);
  return false;
}
export class Files {
  constructor(private readonly http: HTTP) {}
  /** Upload audio, complete it, and by default wait for asynchronous validation. */
  async create(input: UploadInput, options: FileCreateOptions = {}): Promise<FileObject> {
    const concurrency = options.concurrency ?? 4;
    const retries = options.partRetries ?? 3;
    if (!Number.isInteger(concurrency) || concurrency < 1)
      throw new ZilAPIError('concurrency must be a positive integer');
    if (!Number.isInteger(retries) || retries < 0)
      throw new ZilAPIError('partRetries must be a non-negative integer');
    const { source, filename: sourceName, contentType: sourceType } = await openSource(input, options.signal);
    try {
      const filename = options.filename ?? sourceName;
      if (!filename) throw new ZilAPIError('A filename is required for this upload input');
      const contentType = options.contentType ?? sourceType ?? inferContentType(filename);
      if (!contentType) throw unsupportedType(filename);
      const created = await this.http.request<FileUpload>('POST', '/v1/files', {
        ...options,
        idempotencyKey: options.idempotencyKey ?? (await uuid()),
        body: { filename, size_bytes: source.size, content_type: contentType },
      });
      let parts: PartIn[] | undefined;
      if (created.upload?.method === 'PUT') {
        const body = await source.slice(0, source.size);
        await this.http.signed(
          created.upload.url,
          { method: 'PUT', headers: created.upload.headers, body: body as BodyInit },
          { signal: options.signal, maxRetries: retries, transferTimeout: options.transferTimeout },
          async (response) => {
            await response.body?.cancel();
          },
          'upload',
        );
        options.onProgress?.({ loaded: source.size, total: source.size });
      } else if (created.upload?.method === 'multipart') {
        parts = await this.#multipart(source, created.upload, options, concurrency, retries);
      }
      const completed =
        created.upload === null && created.status !== 'uploading'
          ? await this.retrieve(created.id, options)
          : await this.http.request<FileObject>(
              'POST',
              `/v1/files/${encodeURIComponent(created.id)}/complete`,
              { ...options, idempotencyKey: await uuid(), body: parts ? { parts } : {} },
            );
      if (options.wait === false) return completed;
      return await poll(
        (opts) => this.retrieve(created.id, { ...opts, timeout: options.timeout }),
        ready,
        { ...options, timeout: options.waitTimeout ?? 600000 },
        600000,
        () => 1000,
        undefined,
        completed,
      );
    } finally {
      await source.close();
    }
  }
  async #multipart(
    source: UploadSource,
    upload: MultipartUpload,
    options: FileCreateOptions,
    concurrency: number,
    retries: number,
  ): Promise<PartIn[]> {
    throwIfAborted(options.signal);
    const controller = new AbortController();
    const abort = () => controller.abort(abortReason(options.signal));
    options.signal?.addEventListener('abort', abort, { once: true });
    let index = 0;
    let loaded = 0;
    let failure: unknown;
    let failed = false;
    const results: PartIn[] = [];
    const worker = async () => {
      while (!controller.signal.aborted) {
        const part = upload.parts[index++];
        if (!part) return;
        try {
          const start = (part.part_number - 1) * upload.part_size;
          const end = Math.min(part.part_number * upload.part_size, source.size);
          const body = await source.slice(start, end);
          const etag = await this.http.signed(
            part.url,
            { method: 'PUT', body: body as BodyInit },
            { signal: controller.signal, maxRetries: retries, transferTimeout: options.transferTimeout },
            async (response) => {
              const etag = response.headers.get('etag');
              await response.body?.cancel();
              if (!etag)
                throw new UploadError('Missing ETag: browser bucket CORS must expose ETag', {
                  partNumber: part.part_number,
                });
              return etag;
            },
            'upload',
            part.part_number,
          );
          results.push({ part_number: part.part_number, etag });
          loaded += end - start;
          options.onProgress?.({ loaded, total: source.size });
        } catch (error) {
          if (!failed) {
            failure = error;
            failed = true;
            controller.abort(error);
          }
          return;
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, upload.parts.length) }, worker));
      if (failed) throw failure;
      throwIfAborted(options.signal);
      return results.sort((a, b) => a.part_number - b.part_number);
    } finally {
      options.signal?.removeEventListener('abort', abort);
    }
  }
  /** Retrieve file metadata and validation status. */
  retrieve(id: string, options?: RequestOptions): Promise<FileObject> {
    return this.http.request('GET', `/v1/files/${encodeURIComponent(id)}`, options);
  }
  /** Delete a retained file. The API rejects files used by active jobs. */
  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.http.request('DELETE', `/v1/files/${encodeURIComponent(id)}`, options);
  }
  /** Wait until ready; rejected, deleted, or expired files throw FileRejectedError. */
  waitUntilReady(id: string, options: FileWaitOptions = {}): Promise<FileObject> {
    return poll(
      (opts) => this.retrieve(id, opts),
      ready,
      options,
      600000,
      () => 1000,
    );
  }
}
