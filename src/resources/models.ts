import type { HTTP, RequestOptions } from '../core/http';
import { ZilAPIError } from '../core/errors';
import type { Model, ModelList } from '../types';
export class Models {
  constructor(private readonly http: HTTP) {}
  /** List the public model catalogue. */
  list(options?: RequestOptions): Promise<ModelList> {
    return this.http.request('GET', '/v1/models', options);
  }
  /** Retrieve a provider/model identifier, such as zilapi/nr-4.1. */
  async get(id: string, options?: RequestOptions): Promise<Model> {
    const slash = id.indexOf('/');
    if (slash < 1 || slash === id.length - 1) throw new ZilAPIError('Model ID must contain provider/model');
    return this.http.request(
      'GET',
      `/v1/models/${encodeURIComponent(id.slice(0, slash))}/${encodeURIComponent(id.slice(slash + 1))}`,
      options,
    );
  }
}
