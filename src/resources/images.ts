import type { HTTP, RequestOptions } from '../core/http';
import { JobFailedError, WaitTimeoutError, ZilAPIError } from '../core/errors';
import { sha256Hex, uuid } from '../core/uuid';
import type { FileObject, Job, JobError, JobOutputFile } from '../types';
import { inferContentType, openSource, unsupportedType, type UploadInput } from '../uploads/source';
import type { Files } from './files';
import type { Download, DownloadTo, Jobs, JobWaitOptions } from './jobs';

/** Images finish in seconds: poll every second for the first minute, then every five seconds. */
const imageCadence = (elapsed: number): number => (elapsed < 60000 ? 1000 : 5000);
/** Default wait deadline (ms); it leaves room for a queue. WaitTimeoutError carries the last job. */
const WAIT_TIMEOUT = 600000;
/**
 * Local images up to this size go in one multipart request, held in memory so a retry resends the same bytes. Larger
 * ones go through `files.create` (ranged reads for paths and Blobs) and are passed by file ID, so the multipart body
 * cap (25 MB with a test key) never applies. This picks a transport only: the server enforces the image limits.
 */
const INLINE_MAX_BYTES = 20 * 1024 * 1024;
const TERMINAL: readonly string[] = ['succeeded', 'failed', 'canceled'];
/** Outputs can be fetched once the job succeeded, or while it awaits payment (the output endpoint pays first). */
const FETCHABLE: readonly string[] = ['succeeded', 'payment_required'];

function checkWait(timeout: number | undefined, pollInterval: JobWaitOptions['pollInterval']): void {
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0))
    throw new ZilAPIError('Wait timeout must be a finite non-negative number');
  if (typeof pollInterval === 'number' && (!Number.isFinite(pollInterval) || pollInterval < 0))
    throw new ZilAPIError('pollInterval must be a finite non-negative number');
}

export interface RemoveBackgroundParams {
  /**
   * A local image sent in one multipart request: a Node file path, `Blob`/`File`, `ArrayBuffer`, `ArrayBufferView`,
   * web `ReadableStream` or Node `Readable`. Pass exactly one of `image`, `file` or `input_url`.
   */
  image?: UploadInput;
  /** A ready uploaded file's ID or `FileObject`. */
  file?: string | FileObject;
  /** An https URL the API downloads the image from. */
  input_url?: string;
  /** The image's file name; required for inputs without one (bytes, streams, unnamed Blobs). */
  filename?: string;
  /** Overrides the content type (otherwise the Blob's type, then the extension: png, jpg/jpeg, webp). */
  contentType?: string;
  /** Default on the server: `zilapi/bgr-1.0`. */
  model?: string;
  /** Receives this job's `job.succeeded` / `job.failed` / `job.canceled` events. */
  webhook_url?: string;
  /** An opaque (never a raw email) ID of your end user, 1-128 characters of `[A-Za-z0-9._:@-]`. */
  end_user?: string;
}

export type BackgroundRemovalWaitOptions = JobWaitOptions;

export interface RemoveBackgroundOptions extends RequestOptions {
  /** Wait for the job to finish (default `true`); `false` returns the queued job at once. */
  wait?: boolean;
  /** Total wait deadline in milliseconds (default 10 minutes). `timeout` stays per request. */
  waitTimeout?: number;
  /** Poll interval in ms, or a function of elapsed ms; default 1 s for a minute, then 5 s. */
  pollInterval?: JobWaitOptions['pollInterval'];
  onPoll?: (job: Job) => void;
}

/**
 * A background removal job with helpers to wait for it and fetch its two outputs: `image`, the cut-out (PNG, RGBA,
 * straight alpha, the input's upright size) and `mask`, the alpha matte (8-bit greyscale PNG, same size).
 */
export class BackgroundRemoval {
  readonly #jobs: Jobs;
  constructor(
    readonly job: Job,
    jobs: Jobs,
  ) {
    this.#jobs = jobs;
  }
  /** The job ID (`job_…`). */
  get id(): string {
    return this.job.id;
  }
  get status(): Job['status'] {
    return this.job.status;
  }
  /** Whether the cut-out and mask are ready to download. */
  get succeeded(): boolean {
    return this.job.status === 'succeeded';
  }
  /** Why the job failed (for example `invalid_image` or `image_too_large`), else null. */
  get error(): JobError | null {
    return this.job.error;
  }
  /** The `image` output (the cut-out PNG), once the job succeeded. */
  get image(): JobOutputFile | undefined {
    return this.job.output?.files?.find((f) => f.name === 'image');
  }
  /** The `mask` output (the greyscale alpha matte PNG), once the job succeeded. */
  get mask(): JobOutputFile | undefined {
    return this.job.output?.files?.find((f) => f.name === 'mask');
  }
  /** When the outputs are deleted (24 hours after success). */
  get expiresAt(): string | null {
    return this.job.output?.expires_at ?? null;
  }
  /**
   * Poll until the job finishes (every second for a minute, then every five seconds; 10-minute deadline). A job that
   * already finished resolves at once. `timeout` here is the total deadline; each poll uses the client's timeout.
   */
  async wait(options: BackgroundRemovalWaitOptions = {}): Promise<BackgroundRemoval> {
    checkWait(options.timeout, options.pollInterval);
    if (TERMINAL.includes(this.job.status)) return this;
    try {
      const job = await this.#jobs.wait(this.job.id, {
        ...options,
        timeout: options.timeout ?? WAIT_TIMEOUT,
        pollInterval: options.pollInterval ?? imageCadence,
      });
      return new BackgroundRemoval(job, this.#jobs);
    } catch (error) {
      // Before the first poll returned, the last known state is this job.
      if (error instanceof WaitTimeoutError && error.last === undefined)
        throw new WaitTimeoutError(this.job, error.message);
      throw error;
    }
  }
  /** Fetch the job's current state once. */
  async refresh(options?: RequestOptions): Promise<BackgroundRemoval> {
    return new BackgroundRemoval(await this.#jobs.retrieve(this.job.id, options), this.#jobs);
  }
  /** Download the cut-out PNG into memory (size-checked like `jobs.download`). */
  download(options: RequestOptions = {}): Promise<Download> {
    return this.#download('image', options);
  }
  /** Download the mask PNG into memory. */
  downloadMask(options: RequestOptions = {}): Promise<Download> {
    return this.#download('mask', options);
  }
  /** Node only: save the cut-out PNG to `path` (written to `path.part`, then renamed). */
  saveTo(path: string, options: RequestOptions = {}): Promise<DownloadTo> {
    return this.#saveTo('image', path, options);
  }
  /** Node only: save the mask PNG to `path`. */
  saveMaskTo(path: string, options: RequestOptions = {}): Promise<DownloadTo> {
    return this.#saveTo('mask', path, options);
  }
  /** Serialize as the underlying job. */
  toJSON(): Job {
    return this.job;
  }
  #require(name: string): void {
    if (!FETCHABLE.includes(this.job.status)) throw new JobFailedError(this.job);
    const files = this.job.output?.files;
    if (files?.length && !files.some((f) => f.name === name))
      throw new ZilAPIError(`Job ${this.job.id} has no ${name} output`);
  }
  /** The job to download from; a payment_required job is paid first, then re-read for its stored sizes. */
  async #ready(name: string, options: RequestOptions): Promise<Job> {
    this.#require(name);
    if (this.job.status !== 'payment_required') return this.job;
    await this.#jobs.output(this.job.id, { ...options, name }); // pays from credit, or throws 402
    const job = await this.#jobs.retrieve(this.job.id, options);
    if (!job.output) throw new JobFailedError(job);
    return job;
  }
  async #download(name: string, options: RequestOptions): Promise<Download> {
    return this.#jobs.download(await this.#ready(name, options), { ...options, name });
  }
  async #saveTo(name: string, path: string, options: RequestOptions): Promise<DownloadTo> {
    return this.#jobs.downloadTo(await this.#ready(name, options), path, { ...options, name });
  }
}

export class Images {
  constructor(
    private readonly http: HTTP,
    private readonly jobs: Jobs,
    private readonly files: Files,
  ) {}
  /**
   * Remove an image's background (`zilapi/bgr-1.0`, $0.01 per image). The server validates the image (PNG, JPEG or
   * WebP, size and pixel limits). By default the job is awaited; failed jobs resolve (check `succeeded` and
   * `error`), and fetching their outputs throws `JobFailedError`. Retries reuse the same idempotency key, and a local
   * image is read once, so a retry resends identical bytes.
   */
  async removeBackground(
    input: RemoveBackgroundParams,
    options: RemoveBackgroundOptions = {},
  ): Promise<BackgroundRemoval> {
    const given = [input.image, input.file, input.input_url].filter((v) => v !== undefined).length;
    if (given !== 1) throw new ZilAPIError('Pass exactly one of image, file or input_url');
    const { wait = true, waitTimeout, pollInterval, onPoll, ...request } = options;
    if (wait) checkWait(waitTimeout, pollInterval); // before anything is uploaded or created
    const idempotencyKey = request.idempotencyKey ?? (await uuid());
    const fields: Record<string, string> = {};
    for (const key of ['model', 'webhook_url', 'end_user'] as const)
      if (input[key] !== undefined) fields[key] = input[key];
    let body: Record<string, unknown> | FormData;
    if (input.image !== undefined) {
      body = await this.#imageBody(input, fields, { ...request, idempotencyKey });
    } else {
      body = {
        ...(input.file !== undefined
          ? { file: typeof input.file === 'string' ? input.file : input.file.id }
          : { input_url: input.input_url }),
        ...fields,
      };
    }
    const job = await this.http.request<Job>('POST', '/v1/image/remove-background', {
      ...request,
      idempotencyKey,
      body,
    });
    const result = new BackgroundRemoval(job, this.jobs);
    if (!wait) return result;
    // Polls are GETs: they must not carry the creation's idempotency key.
    const { idempotencyKey: _key, ...polling } = request;
    void _key;
    return result.wait({ ...polling, timeout: waitTimeout, pollInterval, onPoll });
  }
  /** A multipart body for a small local image; a large one is uploaded first and sent as `{ file }` JSON. */
  async #imageBody(
    input: RemoveBackgroundParams,
    fields: Record<string, string>,
    request: RequestOptions & { idempotencyKey: string },
  ): Promise<FormData | Record<string, unknown>> {
    const image = input.image!;
    const { source, filename: sourceName, contentType: sourceType } = await openSource(image, request.signal);
    let upload: UploadInput | undefined;
    try {
      const filename = input.filename ?? sourceName;
      if (!filename) throw new ZilAPIError('A filename is required for this image input');
      const contentType = input.contentType ?? sourceType ?? inferContentType(filename);
      if (!contentType) throw unsupportedType(filename);
      if (source.size <= 0) throw new ZilAPIError('The image is empty');
      if (source.size > INLINE_MAX_BYTES) {
        // Paths and Blobs are re-read in ranges by files.create; streams were already buffered by openSource.
        const rereadable =
          typeof image === 'string' || (typeof Blob !== 'undefined' && image instanceof Blob);
        upload = rereadable ? image : await source.slice(0, source.size);
        const key = request.idempotencyKey;
        const file = await this.files.create(upload, {
          ...request,
          filename,
          contentType,
          wait: false,
          // Derived from the job's key, so a retried call reuses the same upload and the job replays.
          // A key too long for the suffix is hashed whole, so distinct keys never share an upload.
          idempotencyKey: key.length <= 250 ? `${key}:file` : `${await sha256Hex(key)}:file`,
        });
        return { file: file.id, ...fields };
      }
      const data = await source.slice(0, source.size);
      const form = new FormData();
      for (const [key, value] of Object.entries(fields)) form.append(key, value);
      form.append('file', new Blob([data as BlobPart], { type: contentType }), filename);
      return form;
    } finally {
      await source.close();
    }
  }
}
