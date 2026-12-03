import type { HTTP, RequestOptions } from '../core/http';
import type { Credits as CreditsObject } from '../types';
export class Credits {
  constructor(private readonly http: HTTP) {}
  /** Retrieve available and reserved credit balances. */
  retrieve(options?: RequestOptions): Promise<CreditsObject> {
    return this.http.request('GET', '/v1/credits', options);
  }
}
