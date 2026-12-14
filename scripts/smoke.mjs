import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import process from 'node:process';
const require = createRequire(import.meta.url);
const cjs = require('../dist/index.cjs');
const esm = await import('../dist/index.js');
const errors = [
  'ZilAPIError',
  'APIError',
  'BadRequestError',
  'AuthenticationError',
  'InsufficientCreditError',
  'PermissionDeniedError',
  'NotFoundError',
  'ConflictError',
  'GoneError',
  'UnprocessableEntityError',
  'RateLimitError',
  'InternalServerError',
  'APIConnectionError',
  'APITimeoutError',
  'APIUserAbortError',
  'UploadError',
  'DownloadError',
  'FileRejectedError',
  'WaitTimeoutError',
  'JobFailedError',
  'BackgroundRemoval',
];
for (const sdk of [esm, cjs]) {
  assert.equal(typeof sdk.ZilAPI, 'function');
  for (const name of errors) assert.equal(typeof sdk[name], 'function', name);
  const c = new sdk.ZilAPI({ apiKey: 'x' });
  for (const [resource, methods] of Object.entries({
    models: ['list', 'get'],
    files: ['create', 'retrieve', 'delete', 'waitUntilReady'],
    audio: ['denoise', 'enhance', 'separate', 'removeFillers'],
    images: ['removeBackground'],
    jobs: ['retrieve', 'list', 'cancel', 'wait', 'output', 'download', 'downloadTo'],
    credits: ['retrieve'],
  })) {
    for (const method of methods) assert.equal(typeof c[resource][method], 'function');
  }
  assert.equal(typeof c.me, 'function');
  for (const [status, name] of [
    [400, 'BadRequestError'],
    [401, 'AuthenticationError'],
    [402, 'InsufficientCreditError'],
    [403, 'PermissionDeniedError'],
    [404, 'NotFoundError'],
    [409, 'ConflictError'],
    [410, 'GoneError'],
    [413, 'UnprocessableEntityError'],
    [415, 'UnprocessableEntityError'],
    [422, 'UnprocessableEntityError'],
    [429, 'RateLimitError'],
    [500, 'InternalServerError'],
    [418, 'APIError'],
  ]) {
    const error = sdk.APIError.from(status, { title: 'fixture' });
    assert.ok(error instanceof sdk[name]);
    assert.ok(error instanceof sdk.APIError);
    assert.ok(error instanceof sdk.ZilAPIError);
    assert.equal(error.name, name);
  }
}

// The package must bundle for browsers: Node built-ins may only be loaded lazily at runtime.
const { build } = await import('esbuild');
const result = await build({
  stdin: {
    contents: "import { ZilAPI } from './dist/index.js'; globalThis.ZilAPI = ZilAPI;",
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: 'browser',
  format: 'esm',
  write: false,
  logLevel: 'silent',
});
assert.equal(result.errors.length, 0);
assert.ok(
  !/require\(["']node:/.test(result.outputFiles[0].text),
  'browser bundle must not require node: modules',
);
