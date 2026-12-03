import type { HTTP, RequestOptions } from '../core/http';
import { ZilAPIError } from '../core/errors';
import { uuid } from '../core/uuid';
import type { FileObject, Job } from '../types';
export interface DenoiseParams {
  file: string | FileObject;
  model?: string;
}
export interface RemoveFillersParams {
  /** A ready file ID or `FileObject`; or pass `input_url`. Exactly one of the two. */
  file?: string | FileObject;
  /** An https URL the API downloads the audio from. */
  input_url?: string;
  /** Default on the server: `zilapi/filler-1.0`. */
  model?: string;
  /** Return only the `fillers` report, without the edited audio. Same price. */
  timestamps_only?: boolean;
}
export class Audio {
  constructor(private readonly http: HTTP) {}
  /** Create a denoise job; retries reuse the same idempotency key. */
  async denoise(input: DenoiseParams, options: RequestOptions = {}): Promise<Job> {
    return this.http.request('POST', '/v1/audio/denoise', {
      ...options,
      idempotencyKey: options.idempotencyKey ?? (await uuid()),
      body: {
        file: typeof input.file === 'string' ? input.file : input.file.id,
        ...(input.model !== undefined ? { model: input.model } : {}),
      },
    });
  }
  /**
   * Create a filler removal job (um, uh, er): outputs `audio` (the edited MP3) and `fillers` (a JSON report, also
   * on `job.result.fillers`). Works best on single-speaker speech; with overlapping speakers short words can
   * occasionally be cut. Retries reuse the same idempotency key.
   */
  async removeFillers(input: RemoveFillersParams, options: RequestOptions = {}): Promise<Job> {
    if ((input.file === undefined) === (input.input_url === undefined)) {
      throw new ZilAPIError('Pass exactly one of file or input_url');
    }
    return this.http.request('POST', '/v1/audio/remove-fillers', {
      ...options,
      idempotencyKey: options.idempotencyKey ?? (await uuid()),
      body: {
        ...(input.file !== undefined
          ? { file: typeof input.file === 'string' ? input.file : input.file.id }
          : { input_url: input.input_url }),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.timestamps_only ? { options: { timestamps_only: true } } : {}),
      },
    });
  }
}
