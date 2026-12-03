import type { FileObject, Job } from '../types';
import { retryAfter } from './retry';
export class ZilAPIError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ZilAPIError';
  }
}
function record(body: unknown): Record<string, unknown> {
  return body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
}
/** Keep messages readable when a proxy returns a large non-JSON page; the full text stays on `.body`. */
const MAX_MESSAGE_BODY = 200;
function truncate(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_MESSAGE_BODY ? `${flat.slice(0, MAX_MESSAGE_BODY)}... [truncated]` : flat;
}
function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
export class APIError extends ZilAPIError {
  override name = 'APIError';
  readonly status: number;
  readonly code: string | undefined;
  readonly title: string | undefined;
  readonly detail: string | undefined;
  readonly type: string | undefined;
  readonly requestId: string | undefined;
  readonly headers: Headers;
  readonly body: unknown;
  constructor(status: number, body: unknown, headers: Headers = new Headers()) {
    const p = record(body);
    const code = string(p.code),
      title = string(p.title),
      detail = string(p.detail);
    const requestId = string(p.request_id) ?? headers.get('x-request-id') ?? undefined;
    super(
      `${status} ${code ?? 'unknown_error'}: ${detail ?? title ?? (typeof body === 'string' ? truncate(body) : 'Request failed')}${requestId ? ` (request_id: ${requestId})` : ''}`,
    );
    this.status = status;
    this.code = code;
    this.title = title;
    this.detail = detail;
    this.type = string(p.type);
    this.requestId = requestId;
    this.headers = headers;
    this.body = body;
  }
  /** Build the status-specific error for an API response. */
  static from(status: number, body: unknown, headers: Headers = new Headers()): APIError {
    const ErrorClass =
      (
        {
          400: BadRequestError,
          401: AuthenticationError,
          402: InsufficientCreditError,
          403: PermissionDeniedError,
          404: NotFoundError,
          409: ConflictError,
          410: GoneError,
          413: UnprocessableEntityError,
          415: UnprocessableEntityError,
          422: UnprocessableEntityError,
          429: RateLimitError,
        } as Record<number, typeof APIError>
      )[status] ?? (status >= 500 ? InternalServerError : APIError);
    return new ErrorClass(status, body, headers);
  }
}
export class BadRequestError extends APIError {
  override name = 'BadRequestError';
}
export class AuthenticationError extends APIError {
  override name = 'AuthenticationError';
}
export class InsufficientCreditError extends APIError {
  override name = 'InsufficientCreditError';
}
export class PermissionDeniedError extends APIError {
  override name = 'PermissionDeniedError';
}
export class NotFoundError extends APIError {
  override name = 'NotFoundError';
}
export class ConflictError extends APIError {
  override name = 'ConflictError';
}
export class GoneError extends APIError {
  override name = 'GoneError';
}
export class UnprocessableEntityError extends APIError {
  override name = 'UnprocessableEntityError';
}
export class RateLimitError extends APIError {
  override name = 'RateLimitError';
  readonly retryAfter: number | undefined;
  constructor(status: number, body: unknown, headers: Headers = new Headers()) {
    super(status, body, headers);
    this.retryAfter = retryAfter(headers);
  }
}
export class InternalServerError extends APIError {
  override name = 'InternalServerError';
}
export class APIConnectionError extends ZilAPIError {
  override name = 'APIConnectionError';
  constructor(message = 'Connection failed', options?: ErrorOptions) {
    super(message, options);
  }
}
export class APITimeoutError extends APIConnectionError {
  override name = 'APITimeoutError';
  constructor(message = 'Request timed out') {
    super(message);
  }
}
export class APIUserAbortError extends ZilAPIError {
  override name = 'APIUserAbortError';
  constructor(message = 'Request aborted') {
    super(message);
  }
}
export class UploadError extends ZilAPIError {
  override name = 'UploadError';
  readonly partNumber?: number;
  readonly status?: number;
  constructor(
    message: string,
    options: {
      partNumber?: number;
      status?: number;
    } = {},
  ) {
    super(stripURLQueries(message));
    this.partNumber = options.partNumber;
    this.status = options.status;
  }
}
export class DownloadError extends ZilAPIError {
  override name = 'DownloadError';
  readonly status?: number;
  constructor(
    message: string,
    options: {
      status?: number;
    } = {},
  ) {
    super(stripURLQueries(message));
    this.status = options.status;
  }
}
/** A download kept ending short of (or past) its expected size; nothing was written at the destination. */
export class IncompleteDownloadError extends DownloadError {
  override name = 'IncompleteDownloadError';
  constructor(
    readonly receivedBytes: number,
    readonly expectedBytes: number,
  ) {
    super(`Download incomplete: received ${receivedBytes} of ${expectedBytes} bytes`);
  }
}
function stripURLQueries(message: string): string {
  return message.replace(/https?:\/\/[^\s]+/g, (value) => value.split(/[?#]/)[0]!);
}
export class FileRejectedError extends ZilAPIError {
  override name = 'FileRejectedError';
  readonly code: string | undefined;
  readonly detail: string;
  constructor(readonly file: FileObject) {
    const detail = file.error?.message ?? `File entered status ${file.status}`;
    super(detail);
    this.code = file.error?.code;
    this.detail = detail;
  }
}
export class WaitTimeoutError<T = unknown> extends ZilAPIError {
  override name = 'WaitTimeoutError';
  constructor(
    readonly last: T,
    message = 'Timed out waiting for completion',
  ) {
    super(message);
  }
}
/** The output of a job was requested, but the job did not succeed (failed, canceled, or not finished). */
export class JobFailedError extends ZilAPIError {
  override name = 'JobFailedError';
  readonly code: string;
  readonly detail: string;
  constructor(readonly job: Job) {
    const detail = job.error?.message ?? `Job ${job.id} is ${job.status}`;
    super(detail);
    this.code = job.error?.code ?? job.status;
    this.detail = detail;
  }
}
