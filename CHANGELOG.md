# Changelog

## Unreleased

- `jobs.wait()` (and every `wait: true` call) checks every 2 seconds for the first 5 minutes, then every minute (was
  every 15 seconds): most jobs finish in 2 to 7 seconds, so a wait used to return up to 15 seconds late.

## 0.6.0

- `audio.enhance()` (Speech Enhancement, `POST /v1/audio/enhance`) and `audio.separate()` (Vocal Separation,
  `POST /v1/audio/separate`, outputs `vocals` and `instrumental`): pass a ready `file` or an https `input_url`.
- `audio.denoise()` accepts `input_url` as well as `file` (exactly one). Calls that pass `file` are unchanged.
- All audio methods take optional `webhook_url` and `end_user`, like `images.removeBackground()`.
- All audio methods check for exactly one of `file` / `input_url` (null counts as missing) before sending a
  request; the parameter types now say so too (`file` or `input_url`, not both, not neither).
- `DenoiseIn` (the wire type) accepts `input_url`. It is now a type alias (a union), so code that did
  `interface X extends DenoiseIn` should use `type X = DenoiseIn & { ... }`.
- A `null` `model` is no longer sent; omitting it gives the same API default.
- New exported types: `AudioInput`, `AudioJobParams`, `EnhanceParams`, `SeparateParams`.

## 0.5.2

No code changes. The README examples use the API's default Noise Removal model (now `zilapi/nr-4.0`) instead
of naming `zilapi/nr-4.1`, which is no longer listed. The SDK never pinned a model.

## 0.5.1

No code changes. Releases now come from GitHub Actions through npm trusted publishing, with provenance; the
README says so.

## 0.5.0

First release on npm.

- The client reads the API key from `ZILAPI_KEY`, the name the ZilAPI docs use. `ZILAPI_API_KEY`, the older
  name, still works when `ZILAPI_KEY` is unset; when both are set, `ZILAPI_KEY` wins. The missing-key error
  names both.
- `downloadTo` writes to a new temporary file with a short random name, created exclusively next to the
  destination, and removes only that file on failure (an existing `<path>.part` is never opened or deleted;
  destination names near the filename length limit work).
- `download` / `downloadTo`: when the first job read has no output (a `payment_required` job, or one that finished
  just after the read), the job is read again after the output link succeeds, so the bytes are checked against the
  stored size of the output the link names.
- `fetching` (a URL being imported) is a pending file state for `files.waitUntilReady`; `FileStatus` type added;
  `FileObject.size_bytes` is `number | null`.
- A base URL ending in `/v1` is trimmed to the host.
- `.wma` is no longer mapped to a content type (the API does not accept it); files whose type cannot be inferred
  fail before any request with the list of supported extensions.

- `JobReceipt.billable_ms`: the billed duration in milliseconds. The API bills audio and video by the millisecond
  with a 1-second minimum since 2026-11-12 (charge = ceil(billable_ms x unit_price_micros_per_minute / 60000));
  `billable_seconds` stays an integer (`billable_ms` rounded up). `JobReceipt.unit` adds `video_second`.

## 0.4.0

- New `images.removeBackground({ image | file | input_url, filename?, contentType?, model?, webhook_url?, end_user? }, options?)`
  for `POST /v1/image/remove-background` (model `zilapi/bgr-1.0`, task `image.remove_background`). A local image is
  sent as one multipart request (read once, so retries resend identical bytes under the same idempotency key); a
  file ID or URL is sent as JSON. Waits by default (1 s polls for a minute, then 5 s; `waitTimeout` 10 minutes);
  `wait: false` returns at once. Local images above 20 MiB are uploaded with `files.create` (key `<key>:file`) and
  passed by file ID instead. Wait options are validated before anything is created.
- New `BackgroundRemoval` result: `job`, `id`, `status`, `succeeded`, `error`, `image` and `mask`
  (`JobOutputFile`), `expiresAt`, and `wait()`, `refresh()`, `download()`, `downloadMask()`, `saveTo()`,
  `saveMaskTo()` (size-checked, like `jobs.download`).
- New `JobFailedError` (`code`, `detail`, `job`), thrown when fetching the output of a job that did not succeed
  (`payment_required` jobs go to the output endpoint, which pays first or returns 402; the paid job is re-read so the
  download stays size-checked).
- API requests accept a `FormData` body (multipart); fetch sets its Content-Type and boundary (a `Content-Type` in
  `defaultHeaders` is dropped for it).
- Types follow the API for image jobs: `JobInput.duration_seconds` and `JobOutput.bitrate_kbps` may be null,
  `JobOutput.deleted`, `JobReceipt.unit` (`audio_second` | `image`), `billable_units`, `unit_price_display`,
  `unit_price_micros_per_minute`, and `unit_price_micros` may be null. `Job` gains `payment` (`JobPayment`), `end_user`,
  `served_by`, `checkpoint`; `JobCost` gains `list_value_micros`. `JobStatus` lists `waiting_for_file` and
  `payment_required`.
- `png`, `jpg`, `jpeg` and `webp` are recognised for uploads.
- Package metadata: description, keywords, homepage, bugs and author for npm; `npm pack` / `npm publish` build first
  (`prepack`).

## 0.3.0

- New `audio.removeFillers({ file | input_url, model?, timestamps_only? })` for `POST /v1/audio/remove-fillers`
  (model `zilapi/filler-1.0`); `timestamps_only: true` returns only the report.
- Types: `Job.result` (`JobResult`) with `fillers` (`FillerReport`, `FillerSegment`), and `Job.options`.
- New `jobs.fillers(job)`: downloads the `fillers` JSON output (size-checked like any download) and parses it.

## 0.2.0

- `jobs.download()` and `jobs.downloadTo()` now check that the downloaded output is complete: the bytes
  received must match the response's `Content-Length` and the job's stored output size
  (`output.files[].size_bytes`, or `output.size_bytes`). `Content-Length` is not compared for compressed
  responses (fetch decodes them) or in browsers. In-memory `download()` stops reading as soon as more bytes
  arrive than the stored size. `downloadTo()` still writes to `path + '.part'` and renames on success, so no
  partial file is left at the destination.
- Retry rules for downloads:
  - A body cut short of its `Content-Length`, or a connection drop, is retried with backoff up to
    `maxRetries` (three attempts by default).
  - A body that matches its `Content-Length` but not the stored size is retried once, with a fresh link.
  - A storage 400/401/403 (usually an expired signature) is retried once with a fresh link, only on the
    first failure or when the link is about to expire; then it is raised as a `DownloadError`.
  - A link about to expire (within 60 seconds) is refreshed before any retry. A refresh is a single
    request with no retries of its own.
- New `IncompleteDownloadError` (a `DownloadError`) with `receivedBytes` and `expectedBytes`. It is thrown
  when every allowed attempt came back short, including a connection drop on the last attempt after some
  bytes had arrived.
- Both download methods accept a `Job` as well as an ID, and `{ name }` to pick one output (for example
  `'instrumental'`); `jobs.output(id, { name })` does the same for the link. Downloading by ID reads the job
  first (one extra GET) to learn the expected size.
- Types: `JobOutput.files` (`JobOutputFile` with `name`, `size_bytes`, optional `format`), `OutputLink.name`,
  and `JobOutput.size_bytes` is now `number | null` (the API returns null for multi-output jobs). New
  `expectedOutputSize(job, name?)` helper.

## 0.1.0

- First release: typed client for accounts, models, credits, files, and audio jobs, with uploads, polling,
  pagination, retries, and signed-link downloads.
