/** Longest server-requested wait the SDK will honour automatically; longer waits surface the error instead. */
export const MAX_RETRY_AFTER_MS = 60000;
/** Parse seconds or an HTTP date; invalid values are ignored. */
export function retryAfter(headers: Headers): number | undefined {
  const value = headers.get('retry-after');
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value.trim())) return Number(value);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, (date - Date.now()) / 1000) : undefined;
}
/** Server-requested delay in milliseconds (Retry-After-Ms, then Retry-After), uncapped. */
export function serverDelay(headers: Headers): number | undefined {
  const ms = headers.get('retry-after-ms');
  if (ms !== null && ms.trim() !== '' && Number.isFinite(Number(ms)) && Number(ms) >= 0) return Number(ms);
  const seconds = retryAfter(headers);
  return seconds === undefined ? undefined : seconds * 1000;
}
/**
 * Delay before the next attempt, or undefined when the server asked for more than 60 s
 * (for example a quota window): retrying sooner would only fail again, so the error is surfaced.
 */
export function retryDelay(headers: Headers, attempt: number): number | undefined {
  const requested = serverDelay(headers);
  if (requested !== undefined) return requested <= MAX_RETRY_AFTER_MS ? requested : undefined;
  return Math.min(500 * 2 ** attempt, 8000) * (0.75 + Math.random() * 0.5);
}
export function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}
