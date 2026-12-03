/**
 * Load a Node.js built-in at runtime only.
 *
 * The specifier is deliberately non-literal so browser bundlers (esbuild, Vite, webpack, Rollup) do not try to
 * resolve `node:*` modules when the SDK is bundled for the web. Only Node-only code paths (file paths,
 * `downloadTo`, the Node 18 UUID fallback) call this.
 */
export function nodeImport<T>(specifier: string): Promise<T> {
  return import(/* webpackIgnore: true */ /* @vite-ignore */ specifier) as Promise<T>;
}
