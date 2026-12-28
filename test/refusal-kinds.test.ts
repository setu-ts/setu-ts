/**
 * Refusals that say which kind of value they received, driven through each
 * package's public surface with a promise in the one wrong option. Only the
 * places without a check of that text in their own package's tests are here.
 *
 * @module
 */
import { expect, it } from 'vitest';
import { assertStorageKey } from '@setu-ts/common';
import { requireScopes } from '@setu-ts/auth-plugin';
import { CommandBus } from '@setu-ts/cqrs-plugin';
import {
  csrfMiddleware,
  ipSecurityMiddleware,
  requestSizeMiddleware,
} from '@setu-ts/http-security-plugin';
import { idempotent, idempotentIngress, IdempotencyPlugin } from '@setu-ts/idempotency-plugin';
import { McpPlugin, type McpPluginOptions, type McpToolDeclaration } from '@setu-ts/mcp-plugin';
import { swaggerUiHtml } from '@setu-ts/openapi-plugin';
import { GcsProvider, S3Provider } from '@setu-ts/storage-plugin';

/** One refused place: `run` puts the value in that one option. */
interface Row {
  /** The package and the option the place refuses. */
  readonly place: string;
  /** Calls the public surface with otherwise correct arguments. */
  readonly run: (value: unknown) => unknown;
}

const TOOL: McpToolDeclaration = {
  name: 'find',
  description: 'Find things',
  route: { method: 'POST', path: '/find' },
};

const signedUpload = (value: unknown, options?: Record<string, unknown>): Promise<unknown> =>
  new GcsProvider({ bucket: 'b' }).getSignedUploadUrl('/a.txt', {
    expiresIn: 3600,
    ...(options === undefined ? { maxBytes: value } : options),
  } as never) as Promise<unknown>;

const rows: readonly Row[] = [
  { place: 'common: storage key', run: (value) => assertStorageKey(value as string) },
  { place: 'auth-plugin: requireScopes scope', run: (value) => requireScopes(value as string) },
  {
    place: 'cqrs-plugin: request type',
    run: (value) => new CommandBus().execute({ type: value } as never),
  },
  {
    place: 'http-security-plugin: csrf acceptNullOriginSameOrigin',
    run: (value) => csrfMiddleware({ enabled: true, acceptNullOriginSameOrigin: value } as never),
  },
  {
    place: 'http-security-plugin: requestSize maxBodySize',
    run: (value) => requestSizeMiddleware({ maxBodySize: value } as never),
  },
  {
    place: 'http-security-plugin: ipSecurity forwardedHeader',
    run: (value) => ipSecurityMiddleware({ forwardedHeader: value } as never),
  },
  {
    place: 'http-security-plugin: ipSecurity trustForwardedHost',
    run: (value) => ipSecurityMiddleware({ trustForwardedHost: value } as never),
  },
  {
    place: 'http-security-plugin: ipSecurity proxyHops',
    run: (value) => ipSecurityMiddleware({ proxyHops: value } as never),
  },
  {
    place: 'idempotency-plugin: key.header',
    run: (value) => idempotent({ key: { header: value } } as never),
  },
  {
    place: 'idempotency-plugin: key.bodyField',
    run: (value) => idempotent({ key: { bodyField: value } } as never),
  },
  {
    place: 'idempotency-plugin: namespace',
    run: (value) => idempotent({ namespace: value } as never),
  },
  {
    place: 'idempotency-plugin: fingerprint',
    run: (value) => idempotent({ fingerprint: value } as never),
  },
  {
    place: 'idempotency-plugin: replayHeaders',
    run: (value) => idempotent({ replayHeaders: value } as never),
  },
  {
    place: 'idempotency-plugin: replayHeaders entry',
    run: (value) => idempotent({ replayHeaders: ['x-ok', value] } as never),
  },
  {
    place: 'idempotency-plugin: topics',
    run: (value) => idempotentIngress({ topics: value } as never),
  },
  {
    place: 'idempotency-plugin: topics entry',
    run: (value) => idempotentIngress({ topics: ['orders', value] } as never),
  },
  {
    place: 'idempotency-plugin: store.namespace',
    run: (value) => IdempotencyPlugin({ store: { type: 'redis', namespace: value } } as never),
  },
  {
    place: 'idempotency-plugin: store.keyPrefix',
    run: (value) =>
      IdempotencyPlugin({ store: { type: 'redis', namespace: 'idem', keyPrefix: value } } as never),
  },
  {
    place: 'idempotency-plugin: store.store',
    run: (value) => IdempotencyPlugin({ store: { type: 'custom', store: value } } as never),
  },
  {
    place: 'idempotency-plugin: transactional.store',
    run: (value) => IdempotencyPlugin({ transactional: { store: value } } as never),
  },
  {
    place: 'idempotency-plugin: store.client',
    run: (value) =>
      IdempotencyPlugin({ store: { type: 'redis', namespace: 'idem', client: value } } as never),
  },
  { place: 'mcp-plugin: options object', run: (value) => McpPlugin(value as McpPluginOptions) },
  { place: 'mcp-plugin: path', run: (value) => McpPlugin({ path: value } as McpPluginOptions) },
  { place: 'mcp-plugin: tools', run: (value) => McpPlugin({ tools: value } as McpPluginOptions) },
  {
    place: 'mcp-plugin: tool name',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, name: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: tool description',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, description: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: tool title',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, title: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: tool route',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, route: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: tool repeatable',
    run: (value) => McpPlugin({ tools: [{ ...TOOL, repeatable: value }] } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: serverInfo',
    run: (value) => McpPlugin({ serverInfo: value } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: instructions',
    run: (value) => McpPlugin({ instructions: value } as McpPluginOptions),
  },
  { place: 'mcp-plugin: legacy', run: (value) => McpPlugin({ legacy: value } as McpPluginOptions) },
  {
    place: 'mcp-plugin: maxResultBytes',
    run: (value) => McpPlugin({ maxResultBytes: value } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: timeoutMs',
    run: (value) => McpPlugin({ timeoutMs: value } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: allowedOrigins',
    run: (value) => McpPlugin({ allowedOrigins: value } as McpPluginOptions),
  },
  {
    place: 'mcp-plugin: origin',
    run: (value) => McpPlugin({ allowedOrigins: [value] } as McpPluginOptions),
  },
  {
    place: 'openapi-plugin: swagger.assets',
    run: (value) =>
      swaggerUiHtml({ specUrl: '/docs/openapi.json', title: 'API', assets: value } as never),
  },
  {
    place: 'storage-plugin: gcs maxBytes',
    run: (value) => signedUpload(value),
  },
  {
    place: 'storage-plugin: s3 maxBytes',
    run: (value) =>
      new S3Provider({ bucket: 'b' }).getSignedUploadUrl('/a.txt', {
        expiresIn: 3600,
        maxBytes: value as number,
      }) as Promise<unknown>,
  },
  {
    place: 'storage-plugin: expiresIn',
    run: (value) => signedUpload(100, { expiresIn: value }),
  },
  {
    place: 'storage-plugin: contentType',
    run: (value) => signedUpload(100, { contentType: value }),
  },
];

it.each(rows)('names the kind of a promise at $place', async ({ run }) => {
  // A synchronous throw and a rejection both arrive here.
  await expect(Promise.resolve().then(() => run(Promise.resolve()))).rejects.toThrow('a promise');
});
