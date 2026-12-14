/** Wire types matching the public API OpenAPI schemas. Dates are ISO 8601 strings. */
export interface CreateIn {
  content_type: string;
  filename: string;
  size_bytes: number;
}
export interface FileUpload {
  id: string;
  status: string;
  upload: PutUpload | MultipartUpload | null;
}
export interface PutUpload {
  expires_at: string;
  headers: Record<string, string>;
  method: 'PUT';
  url: string;
}
export interface MultipartUpload {
  expires_at: string;
  method: 'multipart';
  part_size: number;
  parts: PartURL[];
}
export interface PartURL {
  part_number: number;
  url: string;
}
export interface PartIn {
  etag: string;
  part_number: number;
}
export interface CompleteIn {
  parts?: PartIn[] | null;
}
export interface FileObject {
  content_type: string;
  created_at: string;
  duration_seconds: number | null;
  error: FileError | null;
  expires_at: string | null;
  filename: string;
  id: string;
  mode: string;
  object?: 'file';
  ready_at: string | null;
  /** Null while a URL is being fetched and its size is not yet known. */
  size_bytes: number | null;
  /** A known FileStatus; other strings are possible if the API adds a state. */
  status: FileStatus | (string & {});
}
/** `fetching` (URL import), `uploading` and `validating` are pending; `ready` is usable. */
export type FileStatus = 'fetching' | 'uploading' | 'validating' | 'ready' | 'rejected' | 'deleted';
export interface FileError {
  code: string;
  message: string;
}
/** The JSON body of `POST /v1/audio/denoise`: exactly one input (enhance and separate take the same shape; remove-fillers also takes `options`). */
export type DenoiseIn = ({ file: string; input_url?: never } | { input_url: string; file?: never }) & {
  model?: string | null;
  webhook_url?: string | null;
  end_user?: string | null;
};
export interface Job {
  cost: JobCost;
  created_at: string;
  error: JobError | null;
  finished_at: string | null;
  id: string;
  input: JobInput;
  mode: 'live' | 'test';
  model: string;
  object?: 'job';
  /** Task options as accepted at creation (filler removal: `timestamps_only`). */
  options?: Record<string, unknown>;
  output: JobOutput | null;
  progress: number;
  receipt: JobReceipt;
  started_at: string | null;
  status: JobStatus;
  task: string;
  /** JSON results of a succeeded job, for tasks that return any (filler removal: `fillers`); null otherwise. */
  result?: JobResult | null;
  /** Only while `status` is `payment_required`: what is due; a top-up pays it, or it expires. */
  payment?: JobPayment | null;
  /** The opaque end-user ID given at creation, or null. */
  end_user?: string | null;
  /** What ran the job: `ml_server`, `serverless` or `sandbox`; null until a provider accepted it. */
  served_by?: string | null;
  /** The model checkpoint (worker version) that ran the job; null until accepted, and for sandbox jobs. */
  checkpoint?: string | null;
}
export interface JobPayment {
  amount_due_micros: number;
  display: string;
  expires_at: string | null;
}
export interface JobResult {
  fillers?: FillerReport;
  [key: string]: unknown;
}
/** One removed filled pause, in seconds on the input's timeline. */
export interface FillerSegment {
  start_s: number;
  end_s: number;
  duration_s: number;
  /** Always `filled_pause`: the model returns no transcript text. */
  label: string;
  /** The model's score, 0 to 1; absent when the model gave no score. */
  confidence?: number;
}
/** The filler removal report: `job.result.fillers` and the `fillers` JSON output. */
export interface FillerReport {
  object: 'filler_removal';
  count: number;
  removed_seconds: number;
  input_duration_seconds: number | null;
  /** null for `timestamps_only` jobs (no edited audio). */
  output_duration_seconds: number | null;
  /** In order; null in job lists, which carry the summary only. */
  segments: FillerSegment[] | null;
}
export interface JobCost {
  charged_micros: number | null;
  display: string;
  estimated_micros: number;
  /** What the measured input costs at the job's list price (internal accounts are not charged it). */
  list_value_micros?: number;
}
export interface JobError {
  code: string;
  message: string;
}
export interface JobInput {
  /** null while the job waits for its file, and for images. */
  duration_seconds: number | null;
  file: string;
}
export interface JobOutputFile {
  /** Format of this output (`mp3`, `json`, `png`), when the API reports it. */
  format?: string;
  name: string;
  size_bytes: number | null;
}
export interface JobOutput {
  /** The MP3 bitrate; null for image tasks. */
  bitrate_kbps: number | null;
  /** True once the outputs were deleted (`DELETE /v1/jobs/{id}/output`, or expiry). */
  deleted?: boolean;
  expires_at: string | null;
  /** Every output in order (`audio`; `vocals`, `instrumental`; or `image`, `mask`). */
  files?: JobOutputFile[];
  /** `mp3` for audio tasks, `png` for image tasks. */
  format: string;
  /** The only output's size; null for multi-output jobs (separation, background removal), which list sizes in `files`. */
  size_bytes: number | null;
}
export interface JobReceipt {
  /**
   * The billed duration in milliseconds (audio and video; 0 for image tasks): the measured duration with a 1-second
   * minimum. Jobs are billed by the millisecond since 2026-11-12: the charge is
   * ceil(billable_ms x unit_price_micros_per_minute / 60000). Absent on receipts from an older API.
   */
  billable_ms?: number;
  /** `billable_ms` rounded up to whole seconds (kept for compatibility); 0 for image tasks. */
  billable_seconds: number;
  /** Whole billable seconds (audio, video; rounded up) or images (image tasks). */
  billable_units?: number;
  charged_micros: number | null;
  ledger_txn_id: string | null;
  minimum_applied: boolean;
  pricing_version: number;
  /** What the job is billed by. */
  unit?: 'audio_second' | 'video_second' | 'image';
  /** For example `$0.043 / audio min` or `$0.01 / image`. */
  unit_price_display?: string;
  /**
   * Image tasks: the price of one image in micro-USD. Audio: deprecated per-second price, null when it is not a whole
   * number of micros (use `unit_price_micros_per_minute`).
   */
  unit_price_micros: number | null;
  /** The price per audio minute in micro-USD (image tasks: 60 x the per-image price; ignore it). */
  unit_price_micros_per_minute?: number;
}
export interface JobPage {
  data: Job[];
  next_cursor: string | null;
}
export interface OutputLink {
  expires_at: string;
  filename: string;
  /** Which output this link is for (`audio`, `vocals`, `instrumental`, `fillers`, `image`, `mask`). */
  name?: string;
  url: string;
}
export interface Credits {
  available_micros: number;
  balance_micros: number;
  currency: string;
  display: string;
  reserved_micros: number;
}
export interface Me {
  account_id: string;
  balance?: Record<string, unknown> | null;
  key_id: string;
  mode: string;
  scopes: string[];
}
export interface ModelList {
  data: Model[];
  object?: 'list';
}
export interface Model {
  description: string;
  id: string;
  limits: Limits;
  name: string;
  object?: 'model';
  output: ModelOutput;
  pricing: Pricing;
  status: string;
  task: string;
}
export interface Pricing {
  currency?: 'usd';
  display: string;
  min_units: number;
  pricing_version: number;
  unit: string;
  unit_price_micros: number;
}
export interface Limits {
  max_bytes?: number | null;
  max_seconds?: number | null;
}
export interface ModelOutput {
  bitrate_kbps: number | null;
  format: string;
}
export type JobStatus =
  'waiting_for_file' | 'queued' | 'processing' | 'succeeded' | 'failed' | 'canceled' | 'payment_required';
