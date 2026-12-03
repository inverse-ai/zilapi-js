import { ZilAPIError } from './errors';
/** One cursor page. Fetching subsequent pages is explicit and lazy. */
export class Page<T> {
  readonly data: T[];
  readonly next_cursor: string | null;
  #fetch: (cursor: string) => Promise<Page<T>>;
  constructor(
    body: {
      data: T[];
      next_cursor: string | null;
    },
    fetchNext: (cursor: string) => Promise<Page<T>>,
  ) {
    this.data = body.data;
    this.next_cursor = body.next_cursor;
    this.#fetch = fetchNext;
  }
  /** Whether the server supplied a next cursor. */
  hasNextPage(): boolean {
    return this.next_cursor !== null;
  }
  /** Fetch the next page, preserving the original filters and request options. */
  async getNextPage(): Promise<Page<T>> {
    if (this.next_cursor === null) throw new ZilAPIError('No next page');
    return this.#fetch(this.next_cursor);
  }
}
/** Await one page, or iterate all its items and lazily fetch subsequent pages. */
export class PagePromise<T> implements PromiseLike<Page<T>>, AsyncIterable<T> {
  #promise: Promise<Page<T>>;
  constructor(promise: Promise<Page<T>>) {
    this.#promise = promise;
  }
  /** Await the initial page. */
  then<TResult1 = Page<T>, TResult2 = never>(
    onfulfilled?: ((value: Page<T>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.#promise.then(onfulfilled, onrejected);
  }
  /** Handle failure while fetching the initial page. */
  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<Page<T> | TResult> {
    return this.#promise.catch(onrejected);
  }
  /** Run cleanup once the initial page settles. */
  finally(onfinally?: (() => void) | null): Promise<Page<T>> {
    return this.#promise.finally(onfinally);
  }
  /** Iterate items across all pages. */
  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    let page = await this.#promise;
    for (;;) {
      yield* page.data;
      if (!page.hasNextPage()) return;
      page = await page.getNextPage();
    }
  }
}
