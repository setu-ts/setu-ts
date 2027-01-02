/**
 * `CloudflarePlugin` — publishes a Worker's platform bindings under
 * `CAPABILITIES.CLOUDFLARE`, and optionally serves the cache and storage
 * capabilities from KV and R2.
 *
 * @module
 */

import type {
  CapabilityToken,
  ICacheStore,
  IMessageBroker,
  IPlugin,
  IPluginContext,
  IQueue,
  IRealtimeBackplane,
  IStorage,
} from '@setu-ts/common';
import { CAPABILITIES, optionChecks, PLUGIN_PRIORITY, splitWorkerEnv } from '@setu-ts/common';

import type { WaitUntilHost } from '../background/wait-until.ts';
import { markHostlessRegistry, resolveWaitUntil } from '../background/wait-until.ts';
import { instanceToken } from '../instance-token.ts';
import { WorkersBroker } from '../messaging/workers-broker.ts';
import type { ICloudflareBindings } from '../bindings/binding-registry.ts';
import { BindingRegistry } from '../bindings/binding-registry.ts';
import { CloudflareBindingMissingError, CloudflareUnsupportedError } from '../errors.ts';
import { createCloudflareIndicator } from '../health/indicator.ts';
import type { CloudflarePluginOptions } from '../options.ts';
import { readQueueDeliveryOptions, WorkersQueue } from '../queues/workers-queue.ts';
import { DurableObjectBackplane } from '../realtime/durable-object-backplane.ts';
import { readR2Prefix, R2Storage } from '../storage/r2-storage.ts';
import { KvCacheStore } from '../stores/kv-cache-store.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'cloudflare-plugin';
const checks = optionChecks(PLUGIN_NAME);

/** Durable Object name every replica shares when the arm sets no topic. */
const DEFAULT_REALTIME_TOPIC = 'realtime';

/**
 * Creates the Cloudflare Workers plugin.
 *
 * The Worker's `env` is passed in rather than imported, because
 * `cloudflare:workers` is not a specifier any other runtime can resolve. The
 * plugin captures the bindings at `register()` and never calls a method on one
 * there: Cloudflare prohibits I/O outside a request context, so a probe read at
 * startup would throw on a real deployment while passing against every fake.
 *
 * @example
 * ```typescript
 * import { env, waitUntil } from 'cloudflare:workers';
 * import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';
 *
 * const app = createApplication({
 *   plugins: [
 *     RuntimePlugin({ env, waitUntil }),
 *     CloudflarePlugin({
 *       env,
 *       waitUntil,
 *       cache: { binding: 'CACHE_KV', prefix: 'cache:' },
 *     }),
 *   ],
 * });
 *
 * export default { fetch: app.fetch };
 * ```
 * @param options - The Worker `env` plus the capabilities to serve from it
 * @returns The plugin instance
 * @throws {CloudflareBindingMissingError} At `register()`, when a required or
 * configured binding is absent, or is present with the wrong shape
 * @since 0.2.0
 */
export function CloudflarePlugin(options: CloudflarePluginOptions): IPlugin {
  const config = checks.required.object('options', options);
  const env = checks.required.object('env', config.env);
  const requireBindings = checks.textList('requireBindings', config.requireBindings) ?? [];
  const waitUntil = checks.func('waitUntil', config.waitUntil)?.bind(config);

  // Each arm is paired with its token in one value, so a later `undefined`
  // check narrows both at once — carrying them separately would leave a second
  // check that can never fail.
  const cache = checks.object('cache', config.cache);
  const cacheArm =
    cache === undefined
      ? undefined
      : {
          binding: checks.required.text('cache.binding', cache.binding),
          // An empty prefix is no prefix.
          prefix: cache.prefix === '' ? undefined : checks.text('cache.prefix', cache.prefix),
          defaultTtlSeconds: optionChecks(PLUGIN_NAME, {
            error: (message) => new RangeError(message),
          }).number('cache.defaultTtlSeconds', cache.defaultTtlSeconds),
          token: instanceToken(CAPABILITIES.CACHE, cache.name, 'cache.name'),
        };
  const storage = checks.object('storage', config.storage);
  const storageArm =
    storage === undefined
      ? undefined
      : {
          binding: checks.required.text('storage.binding', storage.binding),
          prefix: readR2Prefix(storage.prefix, 'storage.prefix'),
          token: instanceToken(CAPABILITIES.STORAGE, storage.name, 'storage.name'),
        };
  const queue = checks.object('queue', config.queue);
  const queueArm =
    queue === undefined
      ? undefined
      : {
          binding: checks.required.text('queue.binding', queue.binding),
          deadLetterQueue:
            queue.deadLetterQueue === false
              ? (false as const)
              : checks.text('queue.deadLetterQueue', queue.deadLetterQueue),
          ...readQueueDeliveryOptions(queue, 'queue.'),
          token: instanceToken(CAPABILITIES.QUEUE, queue.name, 'queue.name'),
        };
  if (queueArm !== undefined && queueArm.deadLetterQueue === queueArm.binding) {
    refuseSelfDeadLetter(queueArm.binding);
  }
  const messaging = checks.object('messaging', config.messaging);
  const rpc = checks.object('messaging.rpc', messaging?.rpc);
  const messagingArm =
    messaging === undefined
      ? undefined
      : {
          binding: checks.required.text('messaging.binding', messaging.binding),
          rpc:
            rpc === undefined
              ? undefined
              : {
                  binding: checks.required.text('messaging.rpc.binding', rpc.binding),
                  defaultTimeoutMs: checks.timerMs(
                    'messaging.rpc.defaultTimeoutMs',
                    rpc.defaultTimeoutMs,
                  ),
                },
          token: instanceToken(CAPABILITIES.MESSAGING, messaging.name, 'messaging.name'),
        };
  const durableObject = checks.object('durableObject', config.durableObject);
  const durableObjectArm =
    durableObject === undefined
      ? undefined
      : {
          binding: checks.required.text('durableObject.binding', durableObject.binding),
          topic: checks.text('durableObject.topic', durableObject.topic) ?? DEFAULT_REALTIME_TOPIC,
          token: instanceToken(
            CAPABILITIES.REALTIME_BACKPLANE,
            durableObject.name,
            'durableObject.name',
          ),
        };

  // Computed from the options rather than declared statically, so the kernel's
  // duplicate-provider index sees exactly what this instance registers.
  const provides: CapabilityToken[] = [CAPABILITIES.CLOUDFLARE];
  if (cacheArm !== undefined) provides.push(cacheArm.token);
  if (storageArm !== undefined) provides.push(storageArm.token);
  if (queueArm !== undefined) provides.push(queueArm.token);
  if (messagingArm !== undefined) provides.push(messagingArm.token);
  if (durableObjectArm !== undefined) provides.push(durableObjectArm.token);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    optionalDependencies: ['logger'],
    provides,
    priority: PLUGIN_PRIORITY.HIGH,

    register(ctx: IPluginContext): void {
      const { vars, bindings } = splitWorkerEnv(env as Readonly<Record<string, unknown>>);
      const available = Object.keys(bindings).sort();

      // `Object.hasOwn`, not `in`: `in` walks the prototype chain, so
      // `requireBindings: ['toString']` would pass a check whose whole job is
      // to fail fast on a binding the Worker does not carry.
      const missing = requireBindings.filter((name) => !Object.hasOwn(bindings, name));
      if (missing.length > 0) {
        throw CloudflareBindingMissingError.absent(missing.join("', '"), available);
      }

      // The explicit option wins; otherwise the runtime's `waitUntil`, which a
      // Worker entry passes to `RuntimePlugin` once for the kernel and this
      // plugin alike (D12). Read here, at register(): `RuntimePlugin` registers
      // first (HIGHEST priority).
      const runtimeWaitUntil = ctx.runtime.waitUntil;
      const waitUntilHost: WaitUntilHost | undefined =
        waitUntil ??
        (runtimeWaitUntil === undefined
          ? undefined
          : (promise: Promise<unknown>): void => runtimeWaitUntil.call(ctx.runtime, promise));

      const registry = new BindingRegistry(
        bindings,
        vars,
        // A thunk, not `ctx.logger`: the kernel resolves that through a Proxy
        // that answers `undefined` until a logger is registered, and a
        // capability may be registered imperatively without declaring
        // `provides` — which the `optionalDependencies` ordering edge cannot
        // see. Reading it when the failure happens is what makes the reporting
        // this seam promises actually happen.
        resolveWaitUntil(waitUntilHost, () => ctx.logger),
      );
      ctx.services.register<ICloudflareBindings>(CAPABILITIES.CLOUDFLARE, registry);

      // M113d §3.6/§3.7. With no host the registry's sink delegates to
      // nothing, so `store()` must await the edge-cache write itself; and on
      // Workers an application's own background work still needs a sink, so
      // one warning names the remedy. Off Workers nothing is logged: running
      // the promise to completion is correct there (wait-until.ts).
      if (waitUntilHost === undefined) {
        markHostlessRegistry(registry);
        if (ctx.runtime.platform() === 'cloudflare-workers') {
          ctx.logger?.warn(
            'cloudflare: CloudflarePlugin received no waitUntil host; work passed to ' +
              'bindings.waitUntil() may be cut off when the response is sent. Import ' +
              "{ waitUntil } from 'cloudflare:workers' in the Worker entry and pass it to " +
              'RuntimePlugin (CloudflarePlugin falls back to it), or to CloudflarePlugin, ' +
              'through the application factory.',
          );
        }
      }

      if (cacheArm !== undefined) {
        const store = new KvCacheStore(registry.kv(cacheArm.binding), ctx.runtime, {
          ...(cacheArm.prefix === undefined ? {} : { prefix: cacheArm.prefix }),
          ...(cacheArm.defaultTtlSeconds === undefined
            ? {}
            : { defaultTtlSeconds: cacheArm.defaultTtlSeconds }),
        });
        ctx.services.register<ICacheStore>(cacheArm.token, store);
      }

      if (storageArm !== undefined) {
        const storage = new R2Storage(registry.r2(storageArm.binding), {
          ...(storageArm.prefix === undefined ? {} : { prefix: storageArm.prefix }),
        });
        ctx.services.register<IStorage>(storageArm.token, storage);
      }

      if (queueArm !== undefined) {
        // `ctx.runtime` rather than `crypto.randomUUID()`: the id `add` returns
        // travels inside the message envelope, and AI_GUIDELINES §4.2 routes
        // every runtime capability through IRuntimeServices. That requirement is
        // why the queue is built here rather than by the application.
        const queue = new WorkersQueue(registry.queue(queueArm.binding), ctx.runtime, {
          // A thunk, matching the waitUntil seam above: `ctx.logger` reads as
          // `undefined` until a logger is registered, so capturing its value
          // here would silence a logger that registers imperatively later.
          logger: () => ctx.logger,
          // Plan M149 D1: the per-attempt timeout runs on the runtime's
          // timers, the same port the broker takes for its reply timeouts.
          timers: ctx.runtime,
          maxDelaySeconds: queueArm.maxDelaySeconds,
          maxRetries: queueArm.maxRetries,
          ...(queueArm.deadLetterQueue === undefined
            ? {}
            : {
                deadLetter:
                  queueArm.deadLetterQueue === false
                    ? false
                    : registry.queue(queueArm.deadLetterQueue),
              }),
          ...(queueArm.retryDelaySeconds === undefined
            ? {}
            : { retryDelaySeconds: queueArm.retryDelaySeconds }),
          now: () => ctx.runtime.now(),
        });
        ctx.services.register<IQueue>(queueArm.token, queue);
      }

      if (messagingArm !== undefined) {
        const rpc = messagingArm.rpc;
        const broker = new WorkersBroker(
          registry.queue(messagingArm.binding),
          // `ctx.runtime` rather than `crypto.randomUUID()`/`setTimeout`:
          // AI_GUIDELINES §4.2 routes every runtime capability through
          // IRuntimeServices, which is why the broker is built here rather than
          // by the application.
          ctx.runtime,
          {
            // A thunk, matching the waitUntil and queue seams above.
            logger: () => ctx.logger,
            // Resolved when a message is sent or delivered, so a telemetry
            // plugin registered after this one is still found (V13-210).
            telemetry: () =>
              ctx.services.has(CAPABILITIES.TELEMETRY)
                ? ctx.services.get(CAPABILITIES.TELEMETRY)
                : undefined,
            ...(rpc === undefined
              ? {}
              : {
                  replyInbox: {
                    namespace: registry.durableObject(rpc.binding),
                    binding: rpc.binding,
                    ...(rpc.defaultTimeoutMs === undefined
                      ? {}
                      : { defaultTimeoutMs: rpc.defaultTimeoutMs }),
                  },
                }),
          },
        );
        ctx.services.register<IMessageBroker>(messagingArm.token, broker);
        // The reply-inbox socket is opened lazily on the first request, so
        // there is nothing to connect here — but it must be closed, or a
        // shutdown leaves a live WebSocket to the Durable Object and every
        // in-flight caller waiting out its full budget.
        ctx.lifecycle.onShutdown(async () => {
          await broker.disconnect();
        });
      }

      if (durableObjectArm !== undefined) {
        const backplane = new DurableObjectBackplane(
          registry.durableObject(durableObjectArm.binding),
          {
            // `runtime.uuid()` rather than a counter: the origin must be
            // distinct across every replica, and only a UUID is.
            origin: ctx.runtime.uuid(),
            binding: durableObjectArm.binding,
            topic: durableObjectArm.topic,
            // A thunk, matching the waitUntil and queue seams above.
            logger: () => ctx.logger,
            // Links reopen on the runtime's timers; a hub publish from a route
            // is kept alive past the response through the registry's sink.
            timers: ctx.runtime,
            ...(waitUntilHost === undefined
              ? {}
              : { waitUntil: (promise: Promise<unknown>): void => registry.waitUntil(promise) }),
          },
        );
        ctx.services.register<IRealtimeBackplane>(durableObjectArm.token, backplane);
        // Nothing to connect here: each client connection opens its own link,
        // and only an application that subscribes itself calls `connect()`. It
        // must be closed, or a shutdown leaves that application's WebSocket to
        // the Durable Object open with nothing holding a reference.
        ctx.lifecycle.onShutdown(async () => {
          await backplane.close();
        });
      }

      ctx.health.register(
        'cloudflare',
        createCloudflareIndicator({
          bindings: available,
          varCount: Object.keys(vars).length,
          cache: cacheArm !== undefined,
          storage: storageArm !== undefined,
          queue: queueArm !== undefined,
          messaging: messagingArm !== undefined,
          rpc: messagingArm?.rpc !== undefined,
          durableObject: durableObjectArm !== undefined,
          waitUntil: waitUntilHost !== undefined,
          platform: ctx.runtime.platform(),
        }),
      );
    },
  };
}

/**
 * Refuses a dead-letter target that is the queue it serves: each exhausted job
 * would be re-enqueued and run again without end.
 */
function refuseSelfDeadLetter(binding: string): never {
  throw new CloudflareUnsupportedError(
    `The queue arm's deadLetterQueue '${binding}' is the queue it serves; an exhausted job ` +
      'would be re-enqueued and run again without end. Bind a separate dead-letter queue.',
  );
}
