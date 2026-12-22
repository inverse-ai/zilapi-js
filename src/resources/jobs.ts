import { nodeImport } from '../core/node';
import { readBody, type HTTP, type RequestOptions } from '../core/http';
import { DownloadPolicy, announcedLength, expiresSoon, verifyLength } from '../core/download';
import { DownloadError, ZilAPIError } from '../core/errors';
import { isNode } from '../core/env';
import { Page, PagePromise } from '../core/pagination';
import { poll, type PollOptions } from '../core/poll';
import { throwIfAborted } from '../core/sleep';
import type { FillerReport, Job, JobPage, JobStatus, OutputLink } from '../types';
export interface JobListParams {
  limit?: number;
  status?: JobStatus;
  model?: string;
  cursor?: string;
}
export interface JobWaitOptions extends PollOptions {
  onPoll?: (job: Job) => void;
}
export interface Download {
  filename: string;
  contentType: string | null;
  data: Uint8Array;
}
export interface DownloadTo {
  path: string;
  filename: string;
  bytes: number;
}
export interface OutputOptions extends RequestOptions {
  /** Which output to fetch, from the job's `output.files[].name` (for example `vocals`); default: the first. */
  name?: string;
}
/** The stored size of one output, or undefined when the job does not say. */
export function expectedOutputSize(job: Job, name?: string): number | undefined {
  const output = job.output;
  if (!output) return undefined;
  const files = output.files ?? [];
  const size = files.length
    ? (name === undefined ? files[0] : files.find((f) => f.name === name))?.size_bytes
    : output.size_bytes;
  return typeof size === 'number' && Number.isSafeInteger(size) && size > 0 ? size : undefined;
}
export class Jobs {
  constructor(private readonly http: HTTP) {}
  /** Retrieve a job by ID. */
  retrieve(id: string, options?: RequestOptions): Promise<Job> {
    return this.http.request('GET', `/v1/jobs/${encodeURIComponent(id)}`, options);
  }
  /** Await one page or iterate every job with for-await. Subsequent pages are lazy. */
  list(params: JobListParams = {}, options: RequestOptions = {}): PagePromise<Job> {
    const filters = { ...params };
    const opts = { ...options };
    const fetchPage = async (cursor: string | undefined): Promise<Page<Job>> => {
      const body = await this.http.request<JobPage>('GET', '/v1/jobs', {
        ...opts,
        query: { ...filters, cursor },
      });
      return new Page(body, fetchPage);
    };
    return new PagePromise(fetchPage(filters.cursor));
  }
  /** Cancel a queued job. Naturally idempotent; no Idempotency-Key is sent. */
  cancel(id: string, options?: RequestOptions): Promise<Job> {
    return this.http.request('POST', `/v1/jobs/${encodeURIComponent(id)}/cancel`, {
      ...options,
      idempotent: true,
      omitIdempotencyKey: true,
    });
  }
  /** Wait for succeeded, failed, or canceled. Inspect status/error on the returned job. */
  wait(id: string, options: JobWaitOptions = {}): Promise<Job> {
    return poll(
      (opts) => this.retrieve(id, opts),
      (job) => ['succeeded', 'failed', 'canceled'].includes(job.status),
      options,
      86400000,
      // Most jobs finish in 2-7 s: check every 2 s for 5 minutes, then every minute (was 15 s; night review 12-21).
      (elapsed) => (elapsed < 300000 ? 2000 : 60000),
      options.onPoll,
    );
  }
  /** Request a fresh, short-lived signed output URL (`options.name` picks one of several outputs). */
  async output(id: string, options: OutputOptions = {}): Promise<OutputLink> {
    const { name, ...rest } = options;
    if (name !== undefined && !name) throw new ZilAPIError('name must be a non-empty output name');
    return this.http.request('GET', `/v1/jobs/${encodeURIComponent(id)}/output`, {
      ...rest,
      query: { name },
    });
  }
  /**
   * Download and parse the `fillers` JSON output of a filler removal job (size-checked like any download). The same
   * report is inline on the job as `result.fillers`.
   */
  async fillers(id: string | Job, options: Omit<OutputOptions, 'name'> = {}): Promise<FillerReport> {
    const { data } = await this.download(id, { ...options, name: 'fillers' });
    try {
      return JSON.parse(new TextDecoder().decode(data)) as FillerReport;
    } catch {
      throw new ZilAPIError('The fillers output is not valid JSON');
    }
  }
  /**
   * Resolve the job (to learn the stored output size) and a signed link, and set up the download retry rules. A
   * link refresh is a single request (maxRetries 0) so it does not nest inside the download's own retries.
   */
  async #prepare(target: string | Job, options: OutputOptions) {
    let job =
      typeof target !== 'string' && target.output ? target : await this.retrieve(jobId(target), options);
    let link = await this.output(job.id, options);
    // No output in the first snapshot (payment_required, or the job finished after that read): the link exists
    // now, so read the job again for the stored size of the output the link names.
    if (!job.output) job = await this.retrieve(job.id, options);
    const name = link.name ?? options.name;
    const expected = expectedOutputSize(job, name);
    const policy = new DownloadPolicy(
      options.maxRetries ?? this.http.maxRetries,
      () => expiresSoon(link.expires_at),
      expected,
    );
    const refresh = async (): Promise<string> => {
      link = await this.output(job.id, { ...options, name, maxRetries: 0 });
      return link.url;
    };
    return { link: () => link, expected, policy, hooks: { decide: policy.decide.bind(policy), refresh } };
  }
  /**
   * Download output into memory without forwarding API credentials to storage. The byte count is checked against
   * the job's stored output size and Content-Length; short bodies are retried and end in IncompleteDownloadError.
   */
  async download(id: string | Job, options: OutputOptions = {}): Promise<Download> {
    const { link, expected, policy, hooks } = await this.#prepare(id, options);
    return this.http.signed(
      link().url,
      { method: 'GET' },
      { signal: options.signal, maxRetries: options.maxRetries, transferTimeout: options.transferTimeout },
      async (response, signal) => {
        policy.announced = announcedLength(response);
        const data = await readBody(response, signal, {
          limit: expected,
          onRead: (total) => (policy.received = total),
        });
        verifyLength(response, data.byteLength, expected);
        return { filename: link().filename, contentType: response.headers.get('content-type'), data };
      },
      'download',
      undefined,
      hooks,
    );
  }
  /**
   * Node only: stream output to a new, randomly named temporary file next to path (created exclusively, so no
   * existing file is ever opened or removed), check its size (as `download` does), then atomically rename it to
   * path. A short or failed body is retried; the destination is never left holding a partial file.
   */
  async downloadTo(id: string | Job, path: string, options: OutputOptions = {}): Promise<DownloadTo> {
    if (!isNode()) throw new ZilAPIError('downloadTo is supported only in Node.js');
    throwIfAborted(options.signal);
    const [{ open, rename, rm }, { dirname, join }, { randomBytes }, { Readable }] = await Promise.all([
      nodeImport<typeof import('node:fs/promises')>('node:fs/promises'),
      nodeImport<typeof import('node:path')>('node:path'),
      nodeImport<typeof import('node:crypto')>('node:crypto'),
      nodeImport<typeof import('node:stream')>('node:stream'),
    ]);
    const { link, expected, policy, hooks } = await this.#prepare(id, options);
    // A short random name (not derived from the destination's), so destinations near the filename limit work.
    const temporary = join(dirname(path), `.zilapi-${randomBytes(8).toString('hex')}.part`);
    let handle: import('node:fs/promises').FileHandle | undefined;
    let created = false;
    // Track an active pipeline so cleanup waits for the writer to finish before closing and removing the file.
    let writing: Promise<void> | undefined;
    try {
      // 'wx' fails if the name exists: this invocation owns the file it writes and later removes.
      handle = await open(temporary, 'wx');
      created = true;
      const owned = handle;
      const size = await this.http.signed(
        link().url,
        { method: 'GET' },
        { signal: options.signal, maxRetries: options.maxRetries, transferTimeout: options.transferTimeout },
        async (response, signal) => {
          if (!response.body) throw new DownloadError('Download response has no body');
          if (writing) await writing.catch(() => {});
          await owned.truncate(0);
          const stream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0], {
            signal,
          });
          policy.announced = announcedLength(response);
          policy.received = 0;
          // Write through the owned handle at explicit positions (each attempt starts again at 0).
          writing = (async () => {
            let position = 0;
            for await (const chunk of stream as AsyncIterable<Uint8Array>) {
              policy.received += chunk.byteLength;
              let offset = 0;
              while (offset < chunk.byteLength) {
                const { bytesWritten } = await owned.write(
                  chunk,
                  offset,
                  chunk.byteLength - offset,
                  position,
                );
                offset += bytesWritten;
                position += bytesWritten;
              }
            }
          })();
          await writing;
          const written = (await owned.stat()).size;
          verifyLength(response, written, expected);
          return written;
        },
        'download',
        undefined,
        hooks,
      );
      throwIfAborted(options.signal);
      await owned.close();
      handle = undefined;
      await rename(temporary, path);
      return { path, filename: link().filename, bytes: size };
    } catch (error) {
      await writing?.catch(() => {});
      await handle?.close().catch(() => {});
      // Only this invocation's own temporary file is ever removed.
      if (created) await rm(temporary, { force: true });
      if (options.signal?.aborted) throw options.signal.reason;
      if (error instanceof ZilAPIError) throw error;
      throw new DownloadError('Could not write downloaded output');
    }
  }
}
function jobId(target: string | Job): string {
  return typeof target === 'string' ? target : target.id;
}
