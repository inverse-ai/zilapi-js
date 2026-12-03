import { env, isBrowser } from './core/env';
import { ZilAPIError } from './core/errors';
import { HTTP, type RequestOptions } from './core/http';
import { Models } from './resources/models';
import { Files } from './resources/files';
import { Audio } from './resources/audio';
import { Images } from './resources/images';
import { Jobs } from './resources/jobs';
import { Credits } from './resources/credits';
import type { Me } from './types';
export interface ClientOptions {
  apiKey?: string;
  baseURL?: string;
  /** Per-attempt timeout (ms) for API requests. Default 60 s. */
  timeout?: number;
  /** Per-attempt timeout (ms) for presigned upload parts and output downloads. Default 30 min. */
  transferTimeout?: number;
  maxRetries?: number;
  fetch?: typeof globalThis.fetch;
  defaultHeaders?: Record<string, string>;
  dangerouslyAllowBrowser?: boolean;
}
export class ZilAPI {
  #apiKey: string;
  #http: HTTP;
  readonly baseURL: string;
  readonly models: Models;
  readonly files: Files;
  readonly audio: Audio;
  readonly images: Images;
  readonly jobs: Jobs;
  readonly credits: Credits;
  /** Create an API-key client. Environment variables are read only where process exists. */
  constructor(options: ClientOptions = {}) {
    // ZILAPI_KEY is the name the docs use; ZILAPI_API_KEY is the older name and still read when it is unset.
    const apiKey = options.apiKey ?? (env('ZILAPI_KEY') || env('ZILAPI_API_KEY'));
    if (!apiKey)
      throw new ZilAPIError(
        'Missing API key: pass apiKey or set the ZILAPI_KEY environment variable (ZILAPI_API_KEY, the older name, also works)',
      );
    if (isBrowser()) {
      if (apiKey.startsWith('zil_live_'))
        throw new ZilAPIError(
          'Live API keys cannot be used in browser code, where they are public. Call ZilAPI from your server, or use a test key.',
        );
      if (!options.dangerouslyAllowBrowser)
        throw new ZilAPIError(
          'Shipping an API key to browsers exposes it publicly. Only test keys should be used there; set dangerouslyAllowBrowser: true to opt in.',
        );
    }
    const fetch = options.fetch ?? globalThis.fetch?.bind(globalThis);
    if (!fetch)
      throw new ZilAPIError('No fetch implementation found; pass a fetch option or provide globalThis.fetch');
    this.#apiKey = apiKey;
    // The host only: request paths already start with /v1, so a copied ".../v1" base is trimmed too.
    this.baseURL = (options.baseURL ?? env('ZILAPI_BASE_URL') ?? 'https://api.zilapi.com')
      .replace(/\/+$/, '')
      .replace(/\/v1$/i, '');
    const timeout = options.timeout ?? 60000,
      maxRetries = options.maxRetries ?? 2;
    const transferTimeout = options.transferTimeout ?? 1800000;
    if (!Number.isFinite(timeout) || timeout < 0)
      throw new ZilAPIError('timeout must be a finite non-negative number');
    if (!Number.isFinite(transferTimeout) || transferTimeout < 0)
      throw new ZilAPIError('transferTimeout must be a finite non-negative number');
    if (!Number.isInteger(maxRetries) || maxRetries < 0)
      throw new ZilAPIError('maxRetries must be a non-negative integer');
    this.#http = new HTTP(
      {
        baseURL: this.baseURL,
        fetch,
        timeout,
        transferTimeout,
        maxRetries,
        defaultHeaders: options.defaultHeaders,
      },
      () => this.#apiKey,
    );
    this.models = new Models(this.#http);
    this.files = new Files(this.#http);
    this.audio = new Audio(this.#http);
    this.jobs = new Jobs(this.#http);
    this.images = new Images(this.#http, this.jobs, this.files);
    this.credits = new Credits(this.#http);
  }
  /** Retrieve the current account, API key mode, scopes, and balance. */
  me(options?: RequestOptions): Promise<Me> {
    return this.#http.request('GET', '/v1/me', options);
  }
  /** Serialize configuration without exposing credentials. */
  toJSON(): {
    apiKey: string;
    baseURL: string;
  } {
    return { apiKey: '[redacted]', baseURL: this.baseURL };
  }
  /** Redact credentials in Node's util.inspect and console formatting. */
  [Symbol.for('nodejs.util.inspect.custom')](): {
    apiKey: string;
    baseURL: string;
  } {
    return this.toJSON();
  }
}
