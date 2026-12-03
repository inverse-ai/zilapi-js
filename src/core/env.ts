/** True in browser pages and in browser web/shared/service workers (code there ships to end users). */
export function isBrowser(): boolean {
  if ('Deno' in globalThis || 'Bun' in globalThis) return false;
  if (typeof window !== 'undefined' && typeof document !== 'undefined') return true;
  return isBrowserWorker();
}
/** Browser worker scopes expose WorkerGlobalScope and importScripts; server edge runtimes do not. */
function isBrowserWorker(): boolean {
  const g = globalThis as { WorkerGlobalScope?: unknown; importScripts?: unknown };
  return (
    typeof g.WorkerGlobalScope === 'function' &&
    typeof g.importScripts === 'function' &&
    globalThis instanceof (g.WorkerGlobalScope as new () => object)
  );
}
export function isNode(): boolean {
  return typeof process !== 'undefined' && Boolean(process.versions?.node);
}
export function env(name: string): string | undefined {
  return typeof process !== 'undefined' ? process.env?.[name] : undefined;
}
