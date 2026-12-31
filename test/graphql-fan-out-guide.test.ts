import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IKernelApplication } from '@setu-ts/kernel';
import {
  InMemoryBroker,
  JsonSerializer,
  type MessagingPluginOptions,
} from '@setu-ts/messaging-plugin';
import { createRuntimeServices } from '@setu-ts/runtime';
import { extractFences } from './fixtures/snippets/fence-engine.ts';

const scratch = '.tmp/graphql-fan-out-guide';

type CreateOrdersApp = (messaging: MessagingPluginOptions) => IKernelApplication;

/** Two copies of the example, as two servers would load it: each has its own subscribers. */
let servers: readonly CreateOrdersApp[];

beforeAll(async () => {
  const markdown = await readFile('packages/graphql-plugin/README.md', 'utf8');
  const fence = extractFences('graphql', markdown).find((candidate) =>
    candidate.code.includes('export function createOrdersApp'),
  );
  if (fence === undefined) throw new Error('Missing the createOrdersApp example');
  await mkdir(scratch, { recursive: true });
  const outfile = `${scratch}/orders.mjs`;
  await build({
    stdin: {
      contents: fence.code,
      loader: 'ts',
      sourcefile: 'orders.ts',
      resolveDir: process.cwd(),
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['graphql', 'ioredis'],
    tsconfig: 'test/fixtures/snippets/tsconfig.json',
  });
  const url = pathToFileURL(resolve(outfile)).href;
  servers = await Promise.all(
    ['one', 'two'].map(async (name) => {
      const module = (await import(`${url}?server=${name}`)) as Record<string, unknown>;
      return module.createOrdersApp as CreateOrdersApp;
    }),
  );
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

describe('the GraphQL README example for several servers', () => {
  it('sends an order placed on one server to a subscriber of the other', async () => {
    const instance = new InMemoryBroker(createRuntimeServices(), new JsonSerializer());
    const [first, second] = servers.map((create) => create({ broker: 'custom', instance }));
    if (first === undefined || second === undefined) throw new Error('Missing a server');
    await first.start();
    await second.start();
    try {
      const query = encodeURIComponent('subscription { orderPlaced { id } }');
      const stream = await second.fetch(
        new Request(`http://localhost/graphql/stream?query=${query}`, {
          headers: { accept: 'text/event-stream' },
        }),
      );
      expect(stream.status).toBe(200);
      const reader = stream.body?.pipeThrough(new TextDecoderStream()).getReader();
      if (reader === undefined) throw new Error('Missing the stream');
      const text = (async () => {
        let seen = '';
        while (!seen.includes('orderPlaced')) {
          const { done, value } = await reader.read();
          if (done) break;
          seen += value;
        }
        return seen;
      })();
      // The subscription attaches while the stream opens.
      await new Promise((done) => setTimeout(done, 50));

      const placed = await first.inject({
        method: 'POST',
        url: '/graphql',
        body: { query: 'mutation { placeOrder(id: "7") { id } }' },
      });
      expect(placed.json()).toEqual({ data: { placeOrder: { id: '7' } } });
      expect(await text).toContain('{"data":{"orderPlaced":{"id":"7"}}}');
      await reader.cancel();
    } finally {
      await first.stop();
      await second.stop();
    }
  });
});
