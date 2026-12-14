import type { HTTP, RequestOptions } from '../core/http';
import { ZilAPIError } from '../core/errors';
import { uuid } from '../core/uuid';
import type { FileObject, Job } from '../types';
/** The input of an audio job: a ready uploaded file, or an https URL the API downloads. Exactly one of the two. */
export type AudioInput =
  | {
      /** A ready file ID or `FileObject`. */
      file: string | FileObject;
      input_url?: never;
    }
  | {
      /** An https URL the API downloads the audio from. */
      input_url: string;
      file?: never;
    };
export type AudioJobParams = AudioInput & {
  /** Omit to use the API's default model for the task. */
  model?: string;
  /** An https URL that receives the signed `job.succeeded` / `job.failed` webhook. */
  webhook_url?: string;
  /** Your own ID for the person or tenant the job is for (letters, digits and `._:@-`, up to 128). */
  end_user?: string;
};
/** Noise Removal (`POST /v1/audio/denoise`). */
export type DenoiseParams = AudioJobParams;
/** Speech Enhancement (`POST /v1/audio/enhance`). */
export type EnhanceParams = AudioJobParams;
/** Vocal Separation (`POST /v1/audio/separate`). */
export type SeparateParams = AudioJobParams;
/** Filler removal (`POST /v1/audio/remove-fillers`); default on the server: `zilapi/filler-1.0`. */
export type RemoveFillersParams = AudioJobParams & {
  /** Return only the `fillers` report, without the edited audio. Same price. */
  timestamps_only?: boolean;
};
function audioBody(input: AudioJobParams | undefined | null): Record<string, unknown> {
  // Plain JavaScript callers can pass nothing, nulls or both inputs; check before reading anything.
  const raw = (input ?? {}) as { file?: string | FileObject | null; input_url?: string | null };
  const hasFile = raw.file !== undefined && raw.file !== null;
  const hasUrl = raw.input_url !== undefined && raw.input_url !== null;
  if (hasFile === hasUrl) {
    throw new ZilAPIError('Pass exactly one of file or input_url');
  }
  const body: Record<string, unknown> = hasFile
    ? { file: typeof raw.file === 'string' ? raw.file : (raw.file as FileObject).id }
    : { input_url: raw.input_url };
  for (const key of ['model', 'webhook_url', 'end_user'] as const) {
    const value = input?.[key];
    if (value !== undefined && value !== null) body[key] = value;
  }
  return body;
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
    const body = audioBody(input);
    if (input.timestamps_only) body.options = { timestamps_only: true };
    return this.create('/v1/audio/remove-fillers', body, options);
  }
}
