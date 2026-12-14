import type { HTTP, RequestOptions } from '../core/http';
import { ZilAPIError } from '../core/errors';
import { uuid } from '../core/uuid';
import type { FileObject, Job } from '../types';
/** The input of an audio job: a ready uploaded file, or an https URL the API downloads. Exactly one of the two. */
export interface AudioJobParams {
  /** A ready file ID or `FileObject`; or pass `input_url`. Exactly one of the two. */
  file?: string | FileObject;
  /** An https URL the API downloads the audio from. */
  input_url?: string;
  /** Omit to use the API's default model for the task. */
  model?: string;
}
/** Noise Removal (`POST /v1/audio/denoise`). */
export type DenoiseParams = AudioJobParams;
/** Speech Enhancement (`POST /v1/audio/enhance`). */
export type EnhanceParams = AudioJobParams;
/** Vocal Separation (`POST /v1/audio/separate`). */
export type SeparateParams = AudioJobParams;
export interface RemoveFillersParams extends AudioJobParams {
  /** Default on the server: `zilapi/filler-1.0`. */
  model?: string;
  /** Return only the `fillers` report, without the edited audio. Same price. */
  timestamps_only?: boolean;
}
function audioBody(input: AudioJobParams): Record<string, unknown> {
  if ((input.file === undefined) === (input.input_url === undefined)) {
    throw new ZilAPIError('Pass exactly one of file or input_url');
  }
  return {
    ...(input.file !== undefined
      ? { file: typeof input.file === 'string' ? input.file : input.file.id }
      : { input_url: input.input_url }),
    ...(input.model !== undefined ? { model: input.model } : {}),
  };
}
export class Audio {
  constructor(private readonly http: HTTP) {}
  private async create(path: string, body: Record<string, unknown>, options: RequestOptions): Promise<Job> {
    return this.http.request('POST', path, {
      ...options,
      idempotencyKey: options.idempotencyKey ?? (await uuid()),
      body,
    });
  }
  /**
   * Create a Noise Removal job from a ready `file` or an https `input_url`: removes background noise and keeps the
   * voice and the room's natural sound. Output: `audio`. Retries reuse the same idempotency key.
   */
  async denoise(input: DenoiseParams, options: RequestOptions = {}): Promise<Job> {
    return this.create('/v1/audio/denoise', audioBody(input), options);
  }
  /**
   * Create a Speech Enhancement job from a ready `file` or an https `input_url`: turns noisy, echoey, muffled or
   * phone-quality speech into clear speech. Output: `audio`. Retries reuse the same idempotency key.
   */
  async enhance(input: EnhanceParams, options: RequestOptions = {}): Promise<Job> {
    return this.create('/v1/audio/enhance', audioBody(input), options);
  }
  /**
   * Create a Vocal Separation job from a ready `file` or an https `input_url`: splits the recording into two
   * outputs, `vocals` (the voice) and `instrumental` (everything else). Retries reuse the same idempotency key.
   */
  async separate(input: SeparateParams, options: RequestOptions = {}): Promise<Job> {
    return this.create('/v1/audio/separate', audioBody(input), options);
  }
  /**
   * Create a filler removal job (um, uh, er): outputs `audio` (the edited MP3) and `fillers` (a JSON report, also
   * on `job.result.fillers`). Works best on single-speaker speech; with overlapping speakers short words can
   * occasionally be cut. Retries reuse the same idempotency key.
   */
  async removeFillers(input: RemoveFillersParams, options: RequestOptions = {}): Promise<Job> {
    return this.create(
      '/v1/audio/remove-fillers',
      { ...audioBody(input), ...(input.timestamps_only ? { options: { timestamps_only: true } } : {}) },
      options,
    );
  }
}
