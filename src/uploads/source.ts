import { nodeImport } from '../core/node';
import { ZilAPIError } from '../core/errors';
import { isNode } from '../core/env';
import { throwIfAborted, withSignal } from '../core/sleep';
/** Node Readable structural type; importing Node modules is deferred until needed. */
export interface NodeReadableInput extends AsyncIterable<unknown> {
  pipe: unknown;
  destroy?: () => unknown;
}
export type UploadInput =
  Blob | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array> | NodeReadableInput | string;
export interface UploadSource {
  size: number;
  slice(start: number, end: number): Promise<Blob | Uint8Array>;
  close(): Promise<void>;
}
export interface SourceInfo {
  source: UploadSource;
  filename?: string;
  contentType?: string;
}
function memory(bytes: Uint8Array): UploadSource {
  return {
    size: bytes.byteLength,
    async slice(start, end) {
      return bytes.subarray(start, end);
    },
    async close() {},
  };
}
function chunkBytes(chunk: unknown): Uint8Array {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw new ZilAPIError('Upload streams must yield strings or byte arrays');
}
function combine(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
export async function openSource(input: UploadInput, signal?: AbortSignal): Promise<SourceInfo> {
  throwIfAborted(signal);
  if (typeof input === 'string') {
    if (!isNode()) throw new ZilAPIError('File paths are supported only in Node.js');
    const { open } = await nodeImport<typeof import('node:fs/promises')>('node:fs/promises');
    const { basename } = await nodeImport<typeof import('node:path')>('node:path');
    const fh = await open(input, 'r');
    try {
      const stat = await fh.stat();
      if (!stat.isFile()) throw new ZilAPIError('Upload path must identify a regular file');
      return {
        filename: basename(input),
        source: {
          size: stat.size,
          async slice(start, end) {
            throwIfAborted(signal);
            const buf = new Uint8Array(end - start);
            let offset = 0;
            while (offset < buf.length) {
              const { bytesRead } = await fh.read(buf, offset, buf.length - offset, start + offset);
              if (bytesRead === 0)
                throw new ZilAPIError('Upload file changed or ended before its declared size');
              offset += bytesRead;
              throwIfAborted(signal);
            }
            return buf;
          },
          async close() {
            await fh.close();
          },
        },
      };
    } catch (error) {
      await fh.close();
      throw error;
    }
  }
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    return {
      filename: 'name' in input && typeof input.name === 'string' ? input.name : undefined,
      contentType: input.type || undefined,
      source: {
        size: input.size,
        async slice(start, end) {
          return input.slice(start, end);
        },
        async close() {},
      },
    };
  }
  if (input instanceof ArrayBuffer) return { source: memory(new Uint8Array(input)) };
  if (ArrayBuffer.isView(input))
    return { source: memory(new Uint8Array(input.buffer, input.byteOffset, input.byteLength)) };
  if ('getReader' in input && typeof input.getReader === 'function') {
    const reader = input.getReader();
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const result = await (signal ? withSignal(() => reader.read(), signal) : reader.read());
        if (result.done) break;
        chunks.push(chunkBytes(result.value).slice());
      }
      return { source: memory(combine(chunks)) };
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  }
  if (Symbol.asyncIterator in input && 'pipe' in input) {
    const chunks: Uint8Array[] = [];
    const iterator = input[Symbol.asyncIterator]();
    try {
      for (;;) {
        const result = await (signal ? withSignal(() => iterator.next(), signal) : iterator.next());
        if (result.done) break;
        chunks.push(chunkBytes(result.value).slice());
      }
      return { source: memory(combine(chunks)) };
    } catch (error) {
      input.destroy?.();
      void iterator.return?.().catch(() => {});
      throw error;
    }
  }
  throw new ZilAPIError('Unsupported upload input');
}
const CONTENT_TYPES: Record<string, string> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/opus',
  webm: 'audio/webm',
  aiff: 'audio/aiff',
  aif: 'audio/aiff',
  amr: 'audio/amr',
  caf: 'audio/x-caf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};
export function inferContentType(filename: string): string | undefined {
  return CONTENT_TYPES[filename.split('.').at(-1)!.toLowerCase()];
}
/** Raised before any upload when the format cannot be inferred (for example .wma, which the API does not accept). */
export function unsupportedType(filename: string): ZilAPIError {
  const extensions = Object.keys(CONTENT_TYPES).join(', ');
  return new ZilAPIError(
    `Unsupported or unknown file type: ${JSON.stringify(filename)}. Supported extensions: ${extensions}; or pass contentType.`,
  );
}
