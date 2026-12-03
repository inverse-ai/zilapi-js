import { APIConnectionError, APIError, IncompleteDownloadError } from './errors';
import { isBrowser } from './env';

/** Refresh a signed link this close to its expiry before retrying with it. */
export const REFRESH_MARGIN_MS = 60000;
const SIGNATURE_STATUSES = [400, 401, 403];
/** Incomplete-download errors whose body matched its Content-Length but not the job's stored size. */
const storedSizeMismatches = new WeakSet<IncompleteDownloadError>();

/** A body that disagrees with the job's stored output size (Content-Length agreed or was absent). */
export function storedSizeMismatch(received: number, expected: number): IncompleteDownloadError {
  const error = new IncompleteDownloadError(received, expected);
  storedSizeMismatches.add(error);
  return error;
}

/**
 * The Content-Length to compare with the bytes read, or undefined when it cannot be compared: fetch decodes
 * Content-Encoding (so Content-Length counts other bytes), and browsers may report it inconsistently.
 */
export function announcedLength(response: Response): number | undefined {
  if (isBrowser()) return undefined;
  const encoding = (response.headers.get('content-encoding') ?? 'identity').trim().toLowerCase();
  const length = response.headers.get('content-length')?.trim();
  return encoding === 'identity' && length && /^\d+$/.test(length) ? Number(length) : undefined;
}

/**
 * Throw IncompleteDownloadError when a download body is shorter or longer than its own Content-Length or than the
 * stored output (`expected`).
 */
export function verifyLength(response: Response, received: number, expected?: number): void {
  const length = announcedLength(response);
  if (length !== undefined && length !== received) throw new IncompleteDownloadError(received, length);
  if (expected !== undefined && received !== expected) throw storedSizeMismatch(received, expected);
}

/** What the signed transport should do after a failed attempt. `retry` undefined keeps its default rule. */
export interface RetryVerdict {
  retry?: boolean;
  /** Fetch a fresh signed link before the next attempt. */
  refresh?: boolean;
  /** Throw this instead of the transport's own error when giving up. */
  error?: unknown;
}

/**
 * Retry rules for one output download:
 * - Bodies that disagree with their Content-Length, and connection drops: the usual retry limit; the link is
 *   refreshed only when it is about to expire. A drop after bytes arrived on the last attempt is reported as
 *   IncompleteDownloadError.
 * - A body that matches its Content-Length but not the stored size: one retry with a fresh link.
 * - Storage 400/401/403 (usually an expired signature): one retry with a fresh link, and only on the first failure
 *   or when the link is near expiry.
 */
export class DownloadPolicy {
  #signatureRetried = false;
  #sizeRetried = false;
  /** Bytes the current attempt has read so far, and the size it was expected to reach. */
  received = 0;
  announced: number | undefined;
  constructor(
    private readonly retries: number,
    private readonly expiring: () => boolean,
    private readonly expected: number | undefined,
  ) {}
  decide(error: unknown, attempt: number): RetryVerdict {
    const received = this.received;
    const target = this.expected ?? this.announced;
    this.received = 0;
    this.announced = undefined;
    const last = attempt >= this.retries;
    if (error instanceof IncompleteDownloadError) {
      if (!storedSizeMismatches.has(error)) return { retry: !last, refresh: this.expiring() };
      if (last || this.#sizeRetried) return { retry: false };
      this.#sizeRetried = true;
      return { retry: true, refresh: true };
    }
    if (error instanceof APIError && SIGNATURE_STATUSES.includes(error.status)) {
      if (last || this.#signatureRetried || !(attempt === 0 || this.expiring())) return { retry: false };
      this.#signatureRetried = true;
      return { retry: true, refresh: true };
    }
    if (error instanceof APIConnectionError && last && received > 0 && target !== undefined)
      return { retry: false, error: new IncompleteDownloadError(received, target) };
    return { refresh: this.expiring() };
  }
}

export function expiresSoon(expiresAt: string): boolean {
  const expires = Date.parse(expiresAt);
  return Number.isFinite(expires) && expires - Date.now() <= REFRESH_MARGIN_MS;
}
