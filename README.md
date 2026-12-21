# ZilAPI JavaScript / TypeScript SDK

Website: [zilapi.com](https://zilapi.com/) · Docs: [zilapi.com/docs](https://zilapi.com/docs/) · Quickstart: [zilapi.com/docs/quickstart](https://zilapi.com/docs/quickstart/) · API reference: [zilapi.com/docs/api](https://zilapi.com/docs/api/)

The official, dependency-free SDK for the ZilAPI media AI API (background removal, audio cleanup). Package: `@zilapi/sdk`, version `0.6.0`.

## Install

```sh
npm install @zilapi/sdk
```

Create a key at https://zilapi.com/dashboard/keys. API reference: https://zilapi.com/docs/.

## Requirements

Node.js 18+, or modern browsers and edge runtimes with global `fetch`, `Headers`, `Blob`, and `AbortController`. Supply a compatible `fetch` implementation through configuration if needed. ESM and CommonJS builds include TypeScript declarations. File paths and `downloadTo` require Node.js; Node modules load only when needed.

## Quickstart

Set `ZILAPI_KEY` in your environment (`ZILAPI_API_KEY`, the older name, still works when `ZILAPI_KEY` is unset), then remove a background in one call:

```ts
import { ZilAPI } from '@zilapi/sdk';

const client = new ZilAPI();
await (await client.images.removeBackground({ image: './photo.jpg' })).saveTo('./photo-cutout.png');
```

That uploads the image, waits for the job (images take seconds) and saves the cut-out PNG with a transparent background. See [Background removal](#background-removal).

Audio: denoise a recording:

```ts
import { ZilAPI } from '@zilapi/sdk';

const client = new ZilAPI();
const file = await client.files.create('./recording.wav');
const job = await client.audio.denoise({ file }); // the API's default Noise Removal model
const result = await client.jobs.wait(job.id);
if (result.status === 'succeeded') {
  await client.jobs.downloadTo(result.id, './recording-clean.mp3');
} else {
  throw new Error(result.error?.message ?? `Job ${result.status}`);
}
await client.files.delete(file.id);
```

CommonJS: `const { ZilAPI } = require('@zilapi/sdk');`.

## Configuration

| Option                    | Default                                       | Purpose                                                                                      |
| ------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `apiKey`                  | `ZILAPI_KEY`, then `ZILAPI_API_KEY`           | Required API key                                                                             |
| `baseURL`                 | `ZILAPI_BASE_URL` or `https://api.zilapi.com` | API host; trailing slashes removed                                                           |
| `timeout`                 | `60_000`                                      | Milliseconds per API request attempt, including response consumption                         |
| `transferTimeout`         | `1_800_000`                                   | Milliseconds per attempt for presigned upload PUTs/parts and output downloads (large bodies) |
| `maxRetries`              | `2`                                           | Extra attempts after eligible failures                                                       |
| `fetch`                   | Bound global `fetch`                          | Custom transport                                                                             |
| `defaultHeaders`          | None                                          | Additional API request headers                                                               |
| `dangerouslyAllowBrowser` | `false`                                       | Explicit opt-in to exposing a key in browser code                                            |

The final argument of resource methods accepts `signal`, `timeout`, `transferTimeout`, `maxRetries`, `headers`, and `idempotencyKey` (meaningful on creating POSTs). `timeout` applies to each API request attempt; `transferTimeout` to each presigned upload PUT/part and output download attempt. Wait methods interpret `timeout` as the total polling deadline; `files.create` uses `waitTimeout` for that deadline and `timeout` for each request. All durations are milliseconds unless otherwise specified. API objects keep their wire-format `snake_case` names.

## Test and live keys

Test keys have the `zil_test_` prefix. They complete jobs immediately with canned output (an MP3, or a cut-out and mask), use no GPU, and cost nothing. Test-mode uploads are limited to 25 MB. Live keys have the `zil_live_` prefix and perform paid processing.

Both kinds of key use the same API host, `https://api.zilapi.com`; the key's prefix selects the mode.

```ts
const client = new ZilAPI({ apiKey: process.env.ZILAPI_KEY });
const me = await client.me(); // me.mode is 'test' or 'live'
const models = await client.models.list();
const model = await client.models.get('zilapi/nr-4.0');
const credits = await client.credits.retrieve();
```

## Uploads

`files.create` accepts a Node file path, `Blob`/`File`, `ArrayBuffer`, any `ArrayBufferView` (including `Buffer`), web `ReadableStream`, or Node `Readable`. Provide `filename` unless the input has a file name or path. The content type comes from `contentType`, then the Blob's type, then a recognized audio or image (`png`, `jpg`/`jpeg`, `webp`) extension; unknown types require `contentType`.

```ts
const file = await client.files.create(audioBytes, {
  filename: 'recording.wav',
  contentType: 'audio/wav',
  concurrency: 4,
  partRetries: 3,
  waitTimeout: 600_000,
  pollInterval: 1000,
  onProgress: ({ loaded, total }) => reportProgress(loaded / total),
});
```

The server chooses a single PUT or multipart upload (normally multipart above 100 MB). Multipart parts upload concurrently, default 4 at a time; failed parts receive up to 3 extra attempts. Progress reports completed parts, so it is not a byte-by-byte network progress event. If a part permanently fails, sibling uploads are aborted.

**Streams are buffered in memory** to determine their size; the optional `size` hint is currently ignored. Node paths are read in byte ranges, keeping memory bounded by part size and concurrency during multipart uploads. A single PUT holds that upload's contents in memory. Prefer a path for large local files.

The SDK completes the upload, then polls while the server validates audio. `wait: false` returns the completion response, typically `validating`; later use `files.waitUntilReady(file.id)`. Rejected files throw `FileRejectedError` with `file`, `code`, and `detail`. Other terminal file statuses also throw this error. An idempotent replay may skip the upload when the file was already completed.

Use `files.retrieve(id)` for metadata and `files.delete(id)` to delete a retained file. The server rejects deletion while a job uses the file (`409 file_in_use`).

## Jobs

`audio.denoise({ file | input_url, model?, webhook_url?, end_user? })` (Noise Removal, $0.033 per audio minute, billed by the millisecond with a 1-second minimum) takes a file ID, a `FileObject`, or an https `input_url` the API downloads (exactly one). Every audio method also takes an optional `webhook_url` (where the signed `job.succeeded` / `job.failed` webhook goes) and `end_user` (your ID for the person or tenant the job is for). `jobs.retrieve(id)` returns its current status. `jobs.cancel(id)` cancels queued work; started jobs return `409 job_not_cancelable`. An already-canceled job can be canceled again.

### Filler removal

`audio.removeFillers({ file | input_url, model?, timestamps_only? })` (`POST /v1/audio/remove-fillers`, model `zilapi/filler-1.0`) finds filled pauses (um, uh, er) in speech and cuts them out. It costs $0.020 per audio minute of input, billed by the millisecond with a 1-second minimum; inputs can be up to 30 minutes. Works best on single-speaker speech; with overlapping speakers short words can occasionally be cut.

```ts
const job = await client.audio.removeFillers({ input_url: 'https://example.com/episode-142.wav' });
const done = await client.jobs.wait(job.id);
if (done.status === 'succeeded') {
  const report = done.result?.fillers; // { count, removed_seconds, segments: [{ start_s, end_s, confidence, ... }] }
  console.log(`${report?.count} fillers, ${report?.removed_seconds} s removed`);
  await client.jobs.downloadTo(done, 'episode-no-fillers.mp3', { name: 'audio' });
  await client.jobs.downloadTo(done, 'episode-fillers.json', { name: 'fillers' }); // the report as a file
  const sameReport = await client.jobs.fillers(done); // or download and parse it in one call
}
```

`timestamps_only: true` skips the edited audio: the job has only the `fillers` output, and `output_duration_seconds` is null. The price is the same. In `jobs.list()` the report is a summary (`segments` is null); `jobs.retrieve()` returns every segment.

### Speech enhancement and vocal separation

`audio.enhance({ file | input_url, model?, webhook_url?, end_user? })` (`POST /v1/audio/enhance`, Speech Enhancement, $0.043 per audio minute) turns noisy, echoey, muffled or phone-quality speech into clear speech. Output: `audio`.

`audio.separate({ file | input_url, model?, webhook_url?, end_user? })` (`POST /v1/audio/separate`, Vocal Separation, $0.033 per audio minute) splits a recording into two outputs: `vocals` (the voice) and `instrumental` (everything else). Both are billed by the millisecond with a 1-second minimum; omit `model` to use the API's default model.

```ts
const job = await client.audio.separate({ input_url: 'https://example.com/interview.wav' });
const done = await client.jobs.wait(job.id);
if (done.status === 'succeeded') {
  await client.jobs.downloadTo(done, 'interview-voice.mp3', { name: 'vocals' });
  await client.jobs.downloadTo(done, 'interview-background.mp3', { name: 'instrumental' });
}
```

This example assumes the usual prepaid account. `jobs.wait()` returns once a job has succeeded, failed or been canceled; it does not stop on `payment_required`. On a bill-after account, poll with `jobs.retrieve()` instead and download the outputs when the job is `succeeded` or `payment_required` (the output request pays a `payment_required` job from your credit first, or fails with `402`).

### Background removal

`images.removeBackground(params, options?)` (`POST /v1/image/remove-background`, model `zilapi/bgr-1.0`, $0.01 per image) cuts the subject out of a PNG, JPEG or WebP photo. Pass exactly one input:

- `image`: a local image (a Node file path, `Blob`/`File`, `ArrayBuffer`, `ArrayBufferView`, web `ReadableStream` or Node `Readable`). Up to 20 MiB it is sent in one multipart request; a larger image goes through `files.create` (idempotency key `<key>:file`) and is passed by file ID. Give `filename` for inputs without a name, and `contentType` when the extension is not `png`, `jpg`/`jpeg` or `webp`;
- `file`: an uploaded file's ID or `FileObject` (from `files.create`);
- `input_url`: an https URL the API downloads.

Optional `model`, `webhook_url` and `end_user` are sent as given. The API is asynchronous: it creates a job, which you poll or receive by webhook. By default `removeBackground` waits for it, polling every second for the first minute and every five seconds after that, with a 10-minute deadline (`waitTimeout`; `WaitTimeoutError.last` is the last job). `wait: false` returns the queued job at once; the request `timeout` applies to the creation, and each poll uses the client's timeout. The result is a `BackgroundRemoval` with two outputs:

- `image`: the cut-out, a PNG with an alpha channel (RGBA, straight alpha), the same size as the input after its EXIF orientation is applied;
- `mask`: the alpha matte, an 8-bit greyscale PNG of the same size.

```ts
const result = await client.images.removeBackground({ image: './photo.jpg', end_user: 'user-42' });
if (result.succeeded) {
  await result.saveTo('./photo-cutout.png'); // Node: the cut-out
  await result.saveMaskTo('./photo-mask.png'); // Node: the alpha matte
  const { data } = await result.download(); // Anywhere: the cut-out as a Uint8Array (downloadMask() for the mask)
  console.log(result.job.receipt.unit_price_display); // "$0.01 / image"
} else {
  console.log(result.error?.code ?? result.status); // for example invalid_image
}

// From a URL without waiting: take a webhook, or wait later.
const pending = await client.images.removeBackground(
  { input_url: 'https://example.com/shoe.webp', webhook_url: 'https://example.com/hooks/zilapi' },
  { wait: false },
);
const done = await pending.wait({ timeout: 120_000 });
```

Webhook deliveries are signed. Verify each one before trusting it (signing secret, HMAC-SHA256 over the raw body, constant-time comparison, timestamp window) as described in https://zilapi.com/docs/webhooks/#verify.

`result.job` is the full `Job`; `result.image` / `result.mask` are its `output.files` entries (`name`, `size_bytes`, `format`), and `expiresAt` says when the outputs are deleted (24 hours after the job succeeds). Failed and canceled jobs resolve (check `succeeded` and `error`); `download`, `downloadMask`, `saveTo` and `saveMaskTo` throw `JobFailedError` (with `code`, `detail` and `job`) when the job did not succeed. Downloads are size-checked and retried like `jobs.download`. A `payment_required` job (bill after) can be fetched too: the output endpoint pays it from your credit first, or fails with `402 payment_required`; `result.job.payment` says what is due. The server validates images (format, file size, pixel limits); the SDK does not duplicate those limits. A rejected image usually comes back as a failed job (`invalid_image`, `image_too_large`), but some rejections are request errors thrown at creation, for example `413` for an oversized upload or `422 invalid_image` for an audio `file`. A small local image is read into memory once, so a retried request resends the same bytes under the same idempotency key. The API's `options` field is not exposed: background removal takes no options.

#### Coming from remove.bg

remove.bg answers a request with the image itself; ZilAPI runs a job, and the SDK's wait hides that. A drop-in helper:

```ts
import { ZilAPI } from '@zilapi/sdk';

const client = new ZilAPI(); // reads ZILAPI_KEY; reuse one client for many images

/** Like remove.bg's image_file -> PNG; throws JobFailedError if the image was rejected. */
export async function removeBackground(src: string, dst: string): Promise<void> {
  await (await client.images.removeBackground({ image: src })).saveTo(dst);
}
```

| remove.bg (`POST /v1.0/removebg`)    | ZilAPI                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------- |
| `image_file`                         | `image` (path, Blob, bytes or stream)                                     |
| `image_url`                          | `input_url`                                                               |
| `X-Api-Key` header                   | `ZILAPI_KEY` / `new ZilAPI({ apiKey })`                                   |
| response body (PNG)                  | `result.saveTo(path)` / `result.download()`                               |
| `type`, `size`, `bg_color`, `format` | not supported: the output is always a full-size PNG cut-out plus its mask |

`jobs.wait` checks immediately, then every 15 seconds for its first 5 minutes, and every 60 seconds afterward. Its default timeout is 24 hours. It **returns** all terminal statuses (`succeeded`, `failed`, `canceled`); check the returned status and error. `WaitTimeoutError.last` contains the last observed object (or `undefined` when none was fetched).

```ts
const controller = new AbortController();
const result = await client.jobs.wait(job.id, {
  signal: controller.signal,
  timeout: 30 * 60 * 1000,
  pollInterval: (elapsedMs, attempt) => (elapsedMs < 60_000 ? 2000 : 15_000),
  onPoll: (job) => updateStatus(job.status),
});
// controller.abort() cancels local requests and waits; it does not cancel the server job.
```

A numeric `pollInterval` sets a fixed interval. A function receives elapsed milliseconds and the number of completed polls, starting with 1. The same AbortSignal support is available throughout the SDK.

```ts
// Automatically fetch subsequent pages as iteration advances.
for await (const job of client.jobs.list({ status: 'succeeded', limit: 100 })) {
  useJob(job);
}

// Or request pages explicitly.
const page = await client.jobs.list({ model: 'zilapi/nr-4.0' });
if (page.hasNextPage()) {
  const next = await page.getNextPage();
}
```

`jobs.output(id)` gets a fresh signed link; its `expires_at` says when it stops working (links are short-lived). `jobs.download(id)` returns `{ filename, contentType, data: Uint8Array }` in memory. Node's `jobs.downloadTo(id, path)` streams to a new, uniquely named temporary file next to `path` (created exclusively, so no existing file is touched), then renames it to the destination, removing only its own temporary file after a failure. It returns `{ path, filename, bytes }`. Concurrent downloads should use distinct destination paths. Signed links must not be logged or shared.

Both download methods also accept a `Job` instead of an ID, and `{ name }` (for example `'instrumental'`) to pick one of several outputs; `jobs.output(id, { name })` does the same for the link. Every download is checked for completeness: the bytes received must match the job's stored output size (`output.files[].size_bytes`, or `output.size_bytes`) and the response's `Content-Length`. A short body or a dropped connection is retried with backoff (the `maxRetries` setting, three attempts by default), with a fresh signed link if the old one is about to expire. A body that matches its `Content-Length` but not the stored size, and a storage 400/401/403, are retried only once, with a fresh link. `Content-Length` is not compared for compressed responses or in browsers. When every attempt comes back short, the call fails with `IncompleteDownloadError` (a `DownloadError` with `receivedBytes` and `expectedBytes`), and `downloadTo` leaves nothing at the destination. Downloading by ID reads the job first (one extra GET) to learn the expected size. If that read has no output yet (a `payment_required` job, or one that finished just after the read), the job is read again once the signed link exists, so every download is checked against the stored size.

## Errors

All SDK error classes extend `ZilAPIError`. Caller-provided abort reasons may propagate directly. `APIError` exposes `status`, `code`, `title`, `detail`, `type`, `requestId`, response `headers`, and parsed `body`.

| Status / condition                    | Error                                      |
| ------------------------------------- | ------------------------------------------ |
| 400                                   | `BadRequestError`                          |
| 401                                   | `AuthenticationError`                      |
| 402                                   | `InsufficientCreditError`                  |
| 403                                   | `PermissionDeniedError`                    |
| 404                                   | `NotFoundError`                            |
| 409                                   | `ConflictError`                            |
| 410                                   | `GoneError`                                |
| 413, 415, 422                         | `UnprocessableEntityError`                 |
| 429                                   | `RateLimitError` (`retryAfter` in seconds) |
| 500 and above                         | `InternalServerError`                      |
| Other HTTP errors                     | `APIError`                                 |
| Network / request timeout             | `APIConnectionError` / `APITimeoutError`   |
| Local abort without a supplied reason | `APIUserAbortError`                        |
| Storage transfer failure              | `UploadError` / `DownloadError`            |
| Output still incomplete after retries | `IncompleteDownloadError`                  |
| Rejected or unavailable file          | `FileRejectedError`                        |
| Polling deadline exceeded             | `WaitTimeoutError`                         |
| Output of a job that did not succeed  | `JobFailedError`                           |

```ts
import { RateLimitError, InsufficientCreditError } from '@zilapi/sdk';

try {
  await client.audio.denoise({ file });
} catch (error) {
  if (error instanceof RateLimitError) {
    scheduleRetry(error.retryAfter ?? 5);
  } else if (error instanceof InsufficientCreditError) {
    showTopUpPrompt();
  } else {
    throw error;
  }
}
```

## Retries and idempotency

GET, DELETE, creating POSTs with an `Idempotency-Key`, and naturally idempotent `jobs.cancel` retry network errors, timeouts, HTTP 408, 429, and 5xx. Other 4xx, including 409, are never retried. Creating POSTs automatically receive a random UUID reused for every attempt. Cancel sends no idempotency header.

Retries honor `retry-after-ms` or `Retry-After` (seconds or HTTP date). If the server asks to wait more than 60 seconds (for example an exhausted quota), the SDK does not retry and throws the error at once, so you can read `RateLimitError.retryAfter` and decide. A retried `DELETE` that gets `404` after an earlier attempt's response was lost (network error or 5xx) counts as success. `jobs.wait` and `files.waitUntilReady` keep polling through transient errors (network, timeouts, 408, 429, 5xx) until their own wait timeout or your `AbortSignal`. Otherwise they use exponential backoff starting at 500 ms, capped at 8 seconds before ±25% jitter. A user's abort is never retried. Signed uploads retry network/timeouts, 429, and 5xx independently with `partRetries`.

Reuse your own `idempotencyKey` to retry creation safely across process restarts:

```ts
const job = await client.audio.denoise(
  { file: file.id },
  {
    idempotencyKey: persistedOperationId,
  },
);
```

The server retains keys for **24 hours**; after expiry the same key can create a new operation. Reusing a key with a different request body returns `409 idempotency_key_reused`. File creation and completion use distinct keys.

## Browser use

**WARNING: anything shipped to a browser is public. An API key in browser code is exposed. Use only test keys there, or proxy authenticated requests through your server.**

Browser use requires `dangerouslyAllowBrowser: true`, and live keys (`zil_live_...`) are refused in the browser even with that flag. The same rules apply in browser web, shared, and service workers. The API does not currently send CORS headers for API-key requests from web pages, so calls from a browser page are blocked by the browser; call the API from your server instead. Server-side edge runtimes (for example Cloudflare Workers or Vercel Edge) are not browsers and need no opt-in. Never put a live key into a frontend bundle.

## Security

The SDK never logs keys. The key is stored in an ES private field, and JSON serialization and Node inspection redact it. Errors retain response metadata, never request headers. API authentication and SDK headers are never forwarded to presigned upload/download URLs; single PUTs send only the server-provided upload headers.

Releases are built and published from this repository's GitHub Actions through npm trusted publishing, with [npm provenance](https://docs.npmjs.com/generating-provenance-statements), so you can check that a published version came from this source. The release workflow needs no stored npm token.

## Development

```sh
npm ci
npm run check       # typecheck, lint, format check, tests, build, dual-export smoke test
npm run format      # prettier --write
npm run typecheck
npm run lint
npm test
npm run build
npm run smoke       # requires a build
npm pack --dry-run
```

The unit suite uses mocked fetch and needs no network. Live testing is opt-in:

```sh
ZILAPI_KEY=zil_test_... npm run test:live
```

The live test defaults to `https://api.zilapi.com`, accepts `ZILAPI_BASE_URL`, refuses live keys, and skips without `ZILAPI_KEY` (or `ZILAPI_API_KEY`). CI always clears both.

## License

MIT. See [LICENSE](LICENSE).
