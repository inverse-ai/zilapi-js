import { APIConnectionError, APIError, WaitTimeoutError, ZilAPIError } from './errors';
import { retryableStatus, serverDelay } from './retry';
import { abortReason, sleep, throwIfAborted } from './sleep';
import type { RequestOptions } from './http';
export interface PollOptions extends RequestOptions {
  /** Total wait deadline in milliseconds, including requests and retry sleeps. */
  timeout?: number;
  pollInterval?: number | ((elapsedMs: number, attempt: number) => number);
}
export async function poll<T>(
  fetch: (options: RequestOptions) => Promise<T>,
  done: (value: T) => boolean,
  options: PollOptions,
  defaultTimeout: number,
  cadence: (elapsed: number) => number,
  onPoll?: (value: T) => void,
  initial?: T,
): Promise<T> {
  throwIfAborted(options.signal);
  let last = initial;
  const started = Date.now();
  const timeout = options.timeout ?? defaultTimeout;
  if (!Number.isFinite(timeout) || timeout < 0)
    throw new ZilAPIError('Wait timeout must be a finite non-negative number');
  const controller = new AbortController();
  const abort = () => controller.abort(abortReason(options.signal));
  options.signal?.addEventListener('abort', abort, { once: true });
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    controller.abort(new WaitTimeoutError(last));
  }, timeout);
  let attempt = 0;
  try {
    if (timeout === 0) throw new WaitTimeoutError(last);
    if (last !== undefined && done(last)) return last;
    for (;;) {
      // Transient failures (network, timeout, 408/429/5xx) after the request's own retries do not end a
      // long wait: keep polling on the normal cadence until the wait deadline or the caller's signal.
      let transient: ZilAPIError | undefined;
      try {
        last = await fetch({ ...options, timeout: undefined, signal: controller.signal });
      } catch (error) {
        if (controller.signal.aborted || !isTransient(error)) throw error;
        transient = error;
      }
      attempt++;
      if (!transient) onPoll?.(last as T);
      if (Date.now() - started >= timeout) throw new WaitTimeoutError(last);
      if (!transient && done(last as T)) return last as T;
      const elapsed = Date.now() - started;
      let interval =
        typeof options.pollInterval === 'function'
          ? options.pollInterval(elapsed, attempt)
          : (options.pollInterval ?? cadence(elapsed));
      if (!Number.isFinite(interval) || interval < 0)
        throw new ZilAPIError('pollInterval must be a finite non-negative number');
      if (transient instanceof APIError) interval = Math.max(interval, serverDelay(transient.headers) ?? 0);
      await sleep(Math.min(interval, timeout - elapsed), controller.signal);
      if (Date.now() - started >= timeout) throw new WaitTimeoutError(last);
    }
  } catch (error) {
    if (expired && !options.signal?.aborted) throw new WaitTimeoutError(last);
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}
function isTransient(error: unknown): error is ZilAPIError {
  return error instanceof APIConnectionError || (error instanceof APIError && retryableStatus(error.status));
}
