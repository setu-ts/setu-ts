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
import { CAPABILITIES, PLUGIN_PRIORITY, splitWorkerEnv } from '@setu-ts/common';

import type { WaitUntilHost } from '../background/wait-until.ts';
import { markHostlessRegistry, resolveWaitUntil } from '../background/wait-until.ts';
import { instanceToken } from '../instance-token.ts';
import { WorkersBroker } from '../messaging/workers-broker.ts';
import type { ICloudflareBindings } from '../bindings/binding-registry.ts';
import { BindingRegistry } from '../bindings/binding-registry.ts';
import { CloudflareBindingMissingError, CloudflareUnsupportedError } from '../errors.ts';
import { createCloudflareIndicator } from '../health/indicator.ts';
import type { CloudflarePluginOptions } from '../options.ts';
import { WorkersQueue } from '../queues/workers-queue.ts';
import { DurableObjectBackplane } from '../realtime/durable-object-backplane.ts';
import { R2Storage } from '../storage/r2-storage.ts';
import { KvCacheStore } from '../stores/kv-cache-store.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'cloudflare-plugin';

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
  // Each arm is paired with its token in one value, so a later `undefined`
  // check narrows both at once — carrying them separately would leave a second
  // check that can never fail.
  const cacheArm =
    options.cache === undefined
      ? undefined
      : { options: options.cache, token: instanceToken(CAPABILITIES.CACHE, options.cache.name) };
  const storageArm =
    options.storage === undefined
      ? undefined
      : {
          options: options.storage,
          token: instanceToken(CAPABILITIES.STORAGE, options.storage.name),
        };
  const queueArm =
    options.queue === undefined
      ? undefined
      : { options: options.queue, token: instanceToken(CAPABILITIES.QUEUE, options.queue.name) };
  const messagingArm =
    options.messaging === undefined
      ? undefined
      : {
          options: options.messaging,
          token: instanceToken(CAPABILITIES.MESSAGING, options.messaging.name),
        };
  const durableObjectArm =
    options.durableObject === undefined
      ? undefined
      : {
          options: options.durableObject,
          token: instanceToken(CAPABILITIES.REALTIME_BACKPLANE, options.durableObject.name),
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
      const { vars, bindings } = splitWorkerEnv(options.env);
      const available = Object.keys(bindings).sort();

      // `Object.hasOwn`, not `in`: `in` walks the prototype chain, so
      // `requireBindings: ['toString']` would pass a check whose whole job is
      // to fail fast on a binding the Worker does not carry.
      const missing = (options.requireBindings ?? []).filter(
        (name) => !Object.hasOwn(bindings, name),
      );
      if (missing.length > 0) {
        throw CloudflareBindingMissingError.absent(missing.join("', '"), available);
      }

      // The explicit option wins; otherwise the runtime's `waitUntil`, which a
      // Worker entry passes to `RuntimePlugin` once for the kernel and this
      // plugin alike (D12). Read here, at register(): `RuntimePlugin` registers
      // first (HIGHEST priority).
      const runtimeWaitUntil = ctx.runtime.waitUntil;
      const waitUntilHost: WaitUntilHost | undefined =
        options.waitUntil ??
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
        const store = new KvCacheStore(registry.kv(cacheArm.options.binding), ctx.runtime, {
          ...(cacheArm.options.prefix === undefined ? {} : { prefix: cacheArm.options.prefix }),
          ...(cacheArm.options.defaultTtlSeconds === undefined
            ? {}
            : { defaultTtlSeconds: cacheArm.options.defaultTtlSeconds }),
        });
        ctx.services.register<ICacheStore>(cacheArm.token, store);
      }

      if (storageArm !== undefined) {
        const storage = new R2Storage(registry.r2(storageArm.options.binding), {
          ...(storageArm.options.prefix === undefined ? {} : { prefix: storageArm.options.prefix }),
        });
        ctx.services.register<IStorage>(storageArm.token, storage);
      }

      if (queueArm !== undefined) {
        // `ctx.runtime` rather than `crypto.randomUUID()`: the id `add` returns
        // travels inside the message envelope, and AI_GUIDELINES §4.2 routes
        // every runtime capability through IRuntimeServices. That requirement is
        // why the queue is built here rather than by the application.
        const queue = new WorkersQueue(registry.queue(queueArm.options.binding), ctx.runtime, {
          // A thunk, matching the waitUntil seam above: `ctx.logger` reads as
          // `undefined` until a logger is registered, so capturing its value
          // here would silence a logger that registers imperatively later.
          logger: () => ctx.logger,
          // Plan M149 D1: the per-attempt timeout runs on the runtime's
          // timers, the same port the broker takes for its reply timeouts.
          timers: ctx.runtime,
          ...(queueArm.options.maxDelaySeconds === undefined
            ? {}
            : { maxDelaySeconds: queueArm.options.maxDelaySeconds }),
          ...(queueArm.options.maxRetries === undefined
            ? {}
            : { maxRetries: queueArm.options.maxRetries }),
          ...(queueArm.options.deadLetterQueue === undefined
            ? {}
            : queueArm.options.deadLetterQueue === queueArm.options.binding
              ? refuseSelfDeadLetter(queueArm.options.binding)
              : {
                  deadLetter:
                    queueArm.options.deadLetterQueue === false
                      ? false
                      : registry.queue(queueArm.options.deadLetterQueue),
                }),
          ...(queueArm.options.retryDelaySeconds === undefined
            ? {}
            : { retryDelaySeconds: queueArm.options.retryDelaySeconds }),
          now: () => ctx.runtime.now(),
        });
        ctx.services.register<IQueue>(queueArm.token, queue);
      }

      if (messagingArm !== undefined) {
        const rpc = messagingArm.options.rpc;
        const broker = new WorkersBroker(
          registry.queue(messagingArm.options.binding),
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
          registry.durableObject(durableObjectArm.options.binding),
          {
            // `runtime.uuid()` rather than a counter: the origin must be
            // distinct across every replica, and only a UUID is.
            origin: ctx.runtime.uuid(),
            binding: durableObjectArm.options.binding,
            topic: durableObjectArm.options.topic ?? DEFAULT_REALTIME_TOPIC,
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
          rpc: messagingArm?.options.rpc !== undefined,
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
