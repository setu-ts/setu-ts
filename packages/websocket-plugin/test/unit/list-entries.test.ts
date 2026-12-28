/**
 * The entries of `WebSocketPlugin({ behaviors })` are checked when the plugin
 * is created, before anything is registered, and a factory entry's result is
 * checked right after it is resolved at `onInit`, so an entry that can never
 * work stops the start with a message naming the option and the entry's
 * declared index. Every configuration that works keeps working, driven through
 * a real kernel application: an upgrade is accepted, a frame is delivered, and
 * the behaviours run in declared order ahead of the handler.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IHttpAdapter,
  IIngressBehavior,
  IPlugin,
  IngressContext,
  ServerHandle,
  WebSocketUpgradeRouter,
} from '@setu-ts/common';

import { WebSocketPlugin } from '../../src/plugin/websocket-plugin.ts';
import type { WebSocketPluginOptions } from '../../src/interfaces/index.ts';
import {
  createFakeRuntime,
  createFakeTransport,
  upgradeRequest,
} from '../fixtures/fake-runtime.ts';

/** A runtime plugin over the fixture fake, so the kernel's runtime capability is present. */
function fakeRuntimePlugin(): IPlugin {
  const runtime = createFakeRuntime();
  return {
    name: 'fake-runtime',
    version: '1.0.0',
    provides: [CAPABILITIES.RUNTIME],
    register(ctx) {
      ctx.services.register(CAPABILITIES.RUNTIME, runtime);
    },
  };
}

/** An adapter plugin that records the upgrade router the plugin installs. */
function adapterPlugin(recorder: { router: WebSocketUpgradeRouter | null }): IPlugin {
  const adapter: IHttpAdapter = {
    setHandler(): void {},
    setUpgradeRouter(router: WebSocketUpgradeRouter): void {
      recorder.router = router;
    },
    fetch: () => Promise.resolve(new Response(null)),
    listen: () => Promise.resolve({} as ServerHandle),
    close: () => Promise.resolve(),
  };
  return {
    name: 'fake-adapter',
    version: '1.0.0',
    provides: [CAPABILITIES.HTTP_ADAPTER],
    register(ctx) {
      ctx.services.register(CAPABILITIES.HTTP_ADAPTER, adapter);
    },
  };
}

/** Waits until `predicate` holds, so an async dispatch is observed, not raced. */
async function until(predicate: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

/** Observes the plugin-level chain around one delivered frame. */
async function deliverFrame(
  options: { readonly behaviors?: WebSocketPluginOptions['behaviors'] | undefined },
  onMessage: (data: string) => void,
): Promise<void> {
  const recorder: { router: WebSocketUpgradeRouter | null } = { router: null };
  let handled = false;
  const app = createApplication({
    plugins: [
      fakeRuntimePlugin(),
      adapterPlugin(recorder),
      WebSocketPlugin({
        scalingNotice: false,
        ...(options as Pick<WebSocketPluginOptions, 'behaviors'>),
        routes: [
          {
            path: '/ws',
            handlers: {
              onMessage: (_connection, data) => {
                handled = true;
                onMessage(String(data));
              },
            },
          },
        ],
      }),
    ],
  });
  await app.start();
  try {
    const decision = await recorder.router!(upgradeRequest('http://localhost/ws'));
    if (decision?.accept !== true) throw new Error('the upgrade was not accepted');
    decision.sink.onOpen(createFakeTransport());
    decision.sink.onMessage('frame');
    await until(() => handled, 'the frame handler');
  } finally {
    await app.stop();
  }
}

/** One wrong declared entry, and the option and index the refusal must name. */
const wrongEntries: readonly {
  readonly label: string;
  readonly make: () => unknown;
  readonly named: string;
}[] = [
  { label: 'a promise', make: () => Promise.resolve(), named: 'behaviors[0]' },
  { label: '{}', make: () => ({}), named: 'behaviors[0].handle' },
  { label: 'text', make: () => 'nope', named: 'behaviors[0]' },
  { label: 'a number', make: () => 42, named: 'behaviors[0]' },
  { label: 'null', make: () => null, named: 'behaviors[0]' },
];

/** One wrong factory result, and the name its refusal must carry. */
const wrongFactoryResults: readonly {
  readonly label: string;
  readonly make: () => unknown;
  readonly named: string;
}[] = [
  { label: '{}', make: () => ({}), named: 'behaviors[0].handle' },
  { label: 'null', make: () => null, named: 'behaviors[0]' },
  { label: 'a function without handle', make: () => () => undefined, named: 'behaviors[0].handle' },
  { label: 'a promise', make: () => Promise.resolve(), named: 'behaviors[0]' },
];

/** Asserts the build refuses with a message naming `expected`. */
function refusedAtBuild(build: () => unknown, expected: string): void {
  expect(build).toThrow(expected);
}

/** Builds the plugin and asserts `start()` refuses, naming `expected`. */
async function refusedAtStart(behaviors: readonly unknown[], expected: string): Promise<void> {
  const app = createApplication({
    plugins: [
      fakeRuntimePlugin(),
      adapterPlugin({ router: null }),
      WebSocketPlugin({
        scalingNotice: false,
        behaviors: behaviors as NonNullable<WebSocketPluginOptions['behaviors']>,
        routes: [{ path: '/ws', handlers: { onMessage: () => {} } }],
      }),
    ],
  });
  try {
    // The refusal is `start()`'s own, so this application never serves.
    await expect(app.start()).rejects.toThrow(expected);
  } finally {
    await app.stop();
  }
}

describe('WebSocketPlugin behavior entries', () => {
  it.each(wrongEntries)(
    'refuses a declared entry that is $label when the plugin is created, naming $named',
    ({ make, named }) => {
      const value = make();
      refusedAtBuild(
        () =>
          WebSocketPlugin({
            behaviors: [value] as NonNullable<WebSocketPluginOptions['behaviors']>,
          }),
        named,
      );
    },
  );

  it.each(wrongFactoryResults)(
    'refuses a factory entry whose result is $label at start(), naming the declared entry',
    async ({ make, named }) => {
      // The factory is the declared entry; its result is what never works.
      await refusedAtStart([() => make()], named);
    },
  );
});

describe('WebSocketPlugin behavior entries that keep working', () => {
  it('runs a function with a handle method that a factory returned', async () => {
    const seen: string[] = [];
    const callable = Object.assign((): void => {}, {
      handle: (_ctx: IngressContext, next: () => Promise<void>): Promise<void> => {
        seen.push('behavior');
        return next();
      },
    });
    await deliverFrame({ behaviors: [() => callable] }, () => seen.push('handler'));
    expect(seen).toEqual(['behavior', 'handler']);
  });

  it('runs a mixed list of a class instance using this, a factory and a plain object in declared order', async () => {
    const seen: string[] = [];
    class Stamped implements IIngressBehavior {
      readonly #stamp: string;
      constructor(stamp: string) {
        this.#stamp = stamp;
      }
      handle(_ctx: IngressContext, next: () => Promise<void>): void {
        seen.push(this.#stamp);
        void next();
      }
    }
    await deliverFrame(
      {
        behaviors: [
          new Stamped('instance'),
          () => ({
            handle: (_ctx: IngressContext, next: () => Promise<void>): void => {
              seen.push('factory');
              void next();
            },
          }),
          {
            handle: (_ctx: IngressContext, next: () => Promise<void>): void => {
              seen.push('plain');
              void next();
            },
          },
        ],
      },
      () => {
        // The frame reached the handler after every behaviour ran.
      },
    );
    expect(seen).toEqual(['instance', 'factory', 'plain']);
  });

  it.each([
    { label: 'an empty list', options: { behaviors: [] } },
    { label: 'the option left out', options: {} },
    { label: 'the option as undefined', options: { behaviors: undefined } },
  ])('delivers the frame with $label', async ({ options }) => {
    const received: string[] = [];
    await deliverFrame(options, (data) => {
      received.push(data);
    });
    expect(received).toEqual(['frame']);
  });
});
