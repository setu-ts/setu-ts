/**
 * The generated client's multipart body against a real Setu app (M143k §3.15
 * "§3.3 round trip", the F1 pair of halves): a route whose validated form body
 * pairs a `formFile()` field with a `formJson()` field is documented with a
 * JSON `encoding` for the part; the SDK generator wraps a plain-object field
 * value in a typed `Blob`; the server parses that file part back into the
 * object the caller sent, and an inner-schema failure still reports the inner
 * issue's field path rather than the part-level refusal.
 *
 * The app runs on a real listener and the client talks to it over real HTTP:
 * the document comes from the served spec endpoint, and the generated module
 * is bundled with esbuild and imported the `webhooks-guide` way, so the whole
 * path — plugin, document, generator, bundler, runtime client, wire, parser,
 * validator — is the production one.
 *
 * @module
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createApplication, type IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ValidationPlugin, validateBody } from '@setu-ts/validation-plugin';
import { formFile, formJson } from '@setu-ts/validation-plugin/zod';
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';
import {
  createClient,
  generateOpenApiClient,
  HttpClientError,
  type ClientResponse,
  type IHttpClient,
  type SdkOpenApiDocument,
} from '@setu-ts/sdk';
import { unusedPort } from './node-helpers.ts';

/** One entry of the default formatter's `errors` array. */
interface FormattedIssue {
  readonly field: string;
  readonly message: string;
}

/** The default `errorFormat` body of a 400 validation failure. */
interface ValidationFailureBody {
  readonly message: string;
  readonly errors: readonly FormattedIssue[];
}

/**
 * How this test calls the generated factory. The generated `metadata` argument
 * type is the rendered object or a `Blob`; it is widened to `unknown` here so
 * the refusal case can send a value the inner schema rejects through the same
 * generated wrapper the accepted value travels.
 */
interface GeneratedUploadApi {
  postUploads(opts: {
    readonly body: { readonly file: Blob; readonly metadata: unknown } | FormData;
  }): Promise<ClientResponse<void>>;
}

/** Whether a value is one `{ field, message }` entry of the default body. */
function isFormattedIssue(value: unknown): value is FormattedIssue {
  if (typeof value !== 'object' || value === null) return false;
  if (!('field' in value) || !('message' in value)) return false;
  return typeof value.field === 'string' && typeof value.message === 'string';
}

/** Whether a value is the default formatter's failure body. */
function isValidationFailureBody(value: unknown): value is ValidationFailureBody {
  if (typeof value !== 'object' || value === null || !('errors' in value)) return false;
  const errors: unknown = value.errors;
  if (!Array.isArray(errors)) return false;
  return errors.every((issue: unknown) => isFormattedIssue(issue));
}

/** The bytes every case uploads; the echo reports their length. */
const FILE_BYTES = new TextEncoder().encode('hello upload');

const scratch = '.tmp/m143k-p2b-roundtrip';

let app: IKernelApplication | undefined;
let spec: SdkOpenApiDocument;
let api: GeneratedUploadApi;

beforeAll(async () => {
  app = createApplication({
    plugins: [
      RuntimePlugin(),
      ValidationPlugin(),
      OpenApiPlugin({ title: 'Uploads', version: '1', swagger: false }),
    ],
  });
  const body = validateBody(
    z.object({
      file: formFile(),
      metadata: formJson(z.object({ title: z.string(), tags: z.array(z.string()) })),
    }),
    { forms: true },
  );
  app.router.post('/uploads', {
    middleware: [body],
    handler: (ctx) => {
      const value = body.value(ctx);
      return ctx.response.json({
        filename: value.file.filename,
        size: value.file.data.byteLength,
        metadata: value.metadata,
      });
    },
  });
  const port = await unusedPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  await app.start({ hostname: '127.0.0.1', port });

  // The document through the plugin's real surface: the served spec endpoint.
  const served = await fetch(`${baseUrl}/openapi.json`);
  expect(served.status).toBe(200);
  spec = (await served.json()) as SdkOpenApiDocument;

  // Generate, write, bundle and import the client the way a consumer would.
  const source = generateOpenApiClient(spec, {
    sdkImport: resolve('packages/sdk/src/index.ts'),
  });
  await mkdir(scratch, { recursive: true });
  const clientPath = resolve(scratch, 'client.ts');
  await writeFile(clientPath, source);
  const bundlePath = resolve(scratch, 'client.mjs');
  await build({
    entryPoints: [clientPath],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    tsconfig: 'test/fixtures/snippets/tsconfig.json',
  });
  const loaded: unknown = await import(pathToFileURL(bundlePath).href);
  if (
    typeof loaded !== 'object' ||
    loaded === null ||
    !('createApi' in loaded) ||
    typeof loaded.createApi !== 'function'
  ) {
    throw new Error('The generated client module does not export createApi');
  }
  api = (loaded.createApi as (client: IHttpClient) => GeneratedUploadApi)(
    createClient({ baseUrl }),
  );
});

afterAll(async () => {
  await app?.stop();
  await rm(scratch, { recursive: true, force: true });
});

describe('a generated multipart client against a real Setu app', () => {
  it('documents the JSON part with the content type the generator reads', () => {
    const media = spec.paths['/uploads']?.post?.requestBody?.content?.['multipart/form-data'];
    expect(media?.encoding?.['metadata']?.contentType).toBe('application/json');
  });

  it('round-trips a plain-object field as a JSON part the server parses back', async () => {
    const response = await api.postUploads({
      body: {
        file: new Blob([FILE_BYTES], { type: 'text/plain' }),
        metadata: { title: 'Q3', tags: ['a', 'b'] },
      },
    });
    expect(response.status).toBe(200);
    // The echoed metadata is the object the caller sent, read back through the
    // wire: a `Blob` part carries `filename="blob"`, and the server decoded it
    // as JSON rather than refusing the file part.
    expect(response.data).toEqual({
      filename: 'blob',
      size: FILE_BYTES.byteLength,
      metadata: { title: 'Q3', tags: ['a', 'b'] },
    });
  });

  it('reports the inner issue path when the JSON part fails the inner schema', async () => {
    const error = await api
      .postUploads({
        body: {
          file: new Blob([FILE_BYTES], { type: 'text/plain' }),
          metadata: { title: 1 },
        },
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    if (!(error instanceof HttpClientError)) {
      throw new Error(
        `Expected an HttpClientError for the refused part, received ${String(error)}`,
      );
    }
    expect(error.status).toBe(400);
    if (!isValidationFailureBody(error.body)) {
      throw new Error('Expected the default validation error body');
    }
    // The refusal names the inner field, not the part-level "Expected a JSON
    // value": the part parsed, and the object inside it failed the schema.
    expect(error.body.errors.map((issue) => issue.field)).toContain('metadata.title');
    expect(error.body.errors.map((issue) => issue.message)).not.toContain('Expected a JSON value');
  });
});
