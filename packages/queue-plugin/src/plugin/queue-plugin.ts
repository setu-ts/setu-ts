/**
 * Queue plugin factory.
 *
 * Creates a plugin that registers a QueueService with the specified adapter.
 *
 * @module
 */

import type {
  HealthIndicatorFn,
  IIngressBehavior,
  IMetricsService,
  IPlugin,
  IPluginContext,
  IQueue,
  IQueueDiagnosticsSource,
  IRuntimeServices,
  ITelemetryService,
  JobProcessor,
  ProcessOptions,
  QueueDepthScope,
  RegistryFactory,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createCapabilityToken,
  createConnectionErrorReporter,
  guardLogger,
  resolveRegistryEntry,
} from '@setu-ts/common';
import type {
  IAmqpQueueConnection,
  IRedisQueueClient,
  QueueAdapterType,
  QueuePluginOptions,
  QueueProcessorDefinition,
  QueueProcessorEntry,
  RabbitMqQueueOptions,
  RedisQueueOptions,
} from '../interfaces/index.ts';
import type { QueueAdapter } from '../adapters/queue-adapter.ts';
import { MemoryQueue } from '../adapters/memory-queue.ts';
import { checkRedisQueueOptions, RedisQueue } from '../adapters/redis-queue.ts';
import { checkRabbitMqQueueOptions, RabbitMqQueue } from '../adapters/rabbitmq-queue.ts';
import { resolveSqsQueueOptions, SqsQueue } from '../adapters/sqs-queue.ts';
import {
  QueueService,
  resolveDrainTimeoutMs,
  resolveLimiter,
  resolveQueueServiceOptions,
  resolveTimeoutMs,
} from '../services/queue-service.ts';
import { checkJobName, checkProcessor, checks, MAX_JOB_ATTEMPTS, readList } from '../options.ts';
import { resolveResultsOptions } from '../state/job-record.ts';
import { withIngressBehaviors } from '../processors/job-processor.ts';
import { QueueCollector } from '../metrics/queue-collector.ts';
import { TracedQueue } from '../tracing/traced-queue.ts';
import type { QueueLogger } from '../services/queue-service.ts';
import {
  compileQueueDiagnosticsPolicy,
  createDisabledQueueSource,
  QueueObservationCollector,
} from '../diagnostics/queue-observation-collector.ts';
import { VERSION } from '../version.ts';

/**
 * Checks one entry of `processors`: a declared one, or the one its factory returned.
 *
 * @param definition - The entry
 * @param index - Its declared index
 * @returns The same entry
 * @throws {TypeError} When the entry, its name, processor or an option has the wrong type
 * @throws {RangeError} When `concurrency`, `timeoutMs` or `limiter` is out of its range
 */
function checkDefinition(
  definition: QueueProcessorDefinition,
  index: number,
): QueueProcessorDefinition {
  const at = `processors[${index}]`;
  checks.required.object(at, definition);
  checkJobName(definition.name, `${at}.name`);
  checkProcessor(definition.processor, definition.options, `${at}.`);
  const { timeoutMs, limiter } = definition.options ?? {};
  if (timeoutMs !== undefined) resolveTimeoutMs(timeoutMs, `${at}.options.timeoutMs`);
  if (limiter !== undefined) resolveLimiter(limiter, `${at}.options.limiter`);
  return definition;
}

/**
 * Checks one entry of `behaviors`: a declared one, or the one its factory returned.
 *
 * @param behavior - The entry
 * @param index - Its declared index
 * @returns The same entry
 * @throws {TypeError} When the entry has no `handle` method
 */
function checkBehavior(behavior: IIngressBehavior, index: number): IIngressBehavior {
  // A function that carries a `handle` method works and stays accepted.
  if (typeof behavior !== 'function') {
    checks.required.object(`behaviors[${index}]`, behavior);
  }
  checks.required.func(`behaviors[${index}].handle`, behavior.handle);
  return behavior;
}

/**
 * Creates a queue plugin.
 *
 * @param options - Plugin configuration
 * @returns A plugin that registers a QueueService
 * @throws {TypeError} When an option has the wrong type
 * @throws {RangeError} When a number or a name is out of its range
 * @throws {Error} When the given client lacks a method the adapter uses, or the
 *   adapter does not support an option
 *
 * @example
 * ```typescript
 * app.register(QueuePlugin({ adapter: 'memory' }));
 *
 * // Or with Redis
 * app.register(QueuePlugin({ adapter: 'redis', url: 'redis://localhost:6379' }));
 *
 * // Or with a named instance
 * app.register(QueuePlugin({ adapter: 'memory', name: 'background' }));
 * ```
 * @since 0.1.0
 */
export function QueuePlugin(options?: QueuePluginOptions): IPlugin {
  checks.object('options', options);
  const adapterType: QueueAdapterType =
    checks.oneOf('adapter', options?.adapter, ['memory', 'redis', 'rabbitmq', 'sqs']) ?? 'memory';
  resolveQueueServiceOptions(options);
  const drainTimeoutMs = resolveDrainTimeoutMs(options?.drainTimeoutMs);
  const name = checks.text('name', options?.name);
  const defaultMaxAttempts =
    checks.number('defaultMaxAttempts', options?.defaultMaxAttempts, {
      min: 1,
      max: MAX_JOB_ATTEMPTS,
      integer: true,
    }) ?? 3;
  const pollIntervalMs = checks.timerMs('pollIntervalMs', options?.pollIntervalMs) ?? 1000;
  // A named instance without a prefix gets one from its name. No name contains
  // a colon, so the one at the end keeps the job `b.x` of `a` apart from the
  // job `x` of `a.b`. The checks below see the prefix the store will use, so a
  // name that makes it too long is refused here and not at start().
  const named = options !== undefined && name !== undefined;
  const redisKeyPrefix =
    named && options.keyPrefix === undefined ? `queue@${name}:` : options?.keyPrefix;
  const rabbitPrefix =
    named && options.prefix === undefined ? `he.queue@${name}:` : options?.prefix;
  // Refused here, before any application exists, rather than at `start()`.
  switch (adapterType) {
    case 'redis':
      checkRedisQueueOptions({ ...options, keyPrefix: redisKeyPrefix } as RedisQueueOptions);
      break;
    case 'rabbitmq':
      checkRabbitMqQueueOptions({ ...options, prefix: rabbitPrefix } as RabbitMqQueueOptions);
      break;
    case 'sqs':
      if (options?.sqs === undefined) {
        throw new Error('SQS adapter requires options.sqs configuration');
      }
      resolveSqsQueueOptions(options.sqs);
  }
  // Plan M149 D2 (§4.1): the adapters without a store keep no job records, so
  // a `results` option there is refused at construction instead of silently
  // ignored. The bounds are validated for every adapter here.
  const results = resolveResultsOptions(options?.results);
  if (options?.results !== undefined && (adapterType === 'rabbitmq' || adapterType === 'sqs')) {
    throw new Error(
      `queue-plugin: options.results is not supported by the ${adapterType} adapter, which ` +
        'keeps no job records; keep results from an onCompleted handler instead',
    );
  }

  // The queue-observation policy (M98f) is validated at CONSTRUCTION: an
  // invalid option — including `enabled: false` from a caller the literal
  // type cannot reach — refuses before any application exists, with a fixed,
  // value-free message.
  const diagnosticsPolicy =
    options?.diagnostics === undefined ? null : compileQueueDiagnosticsPolicy(options.diagnostics);

  // The registration arms are split ONCE, here at plugin construction, so
  // `register` and the `onInit` hook each read a single list (the M70d arm
  // pattern). Instance entries keep their pre-arm `register()` timing;
  // factories are resolved in `onInit`, the first phase at which the registry
  // holds every capability. Each factory carries the index it holds in the
  // DECLARED array, not its position among the factories: the index is the
  // only thing the error label has to point a developer at the failing entry,
  // and filtering first made it name a different — working — entry whenever
  // the two arms were mixed.
  const processors: readonly QueueProcessorEntry[] = readList('processors', options?.processors);
  const behaviors: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[] = readList(
    'behaviors',
    options?.behaviors,
  );
  for (const [index, entry] of processors.entries()) {
    if (typeof entry !== 'function') checkDefinition(entry, index);
  }
  for (const [index, entry] of behaviors.entries()) {
    if (typeof entry !== 'function') checkBehavior(entry, index);
  }
  const processorInstances = processors.filter(
    (entry): entry is QueueProcessorDefinition => typeof entry !== 'function',
  );
  const processorFactories = processors
    .map((entry, index) => ({ entry, index }))
    .filter(
      (slot): slot is { entry: RegistryFactory<QueueProcessorDefinition>; index: number } =>
        typeof slot.entry === 'function',
    );
  const behaviorInstances = behaviors.filter(
    (entry): entry is IIngressBehavior => typeof entry !== 'function',
  );
  const behaviorFactories = behaviors
    .map((entry, index) => ({ entry, index }))
    .filter(
      (slot): slot is { entry: RegistryFactory<IIngressBehavior>; index: number } =>
        typeof slot.entry === 'function',
    );
  // The LIVE behaviour list the chain reads on every delivery. Instances are
  // available at registration; when factories exist, `onInit` replaces it
  // with the complete declared sequence before the app serves.
  const behaviorChain: IIngressBehavior[] = [...behaviorInstances];
  const declaredBehaviors = behaviors.length > 0;
  // Held while behaviour FACTORIES are still unresolved. Dispatch waits on it
  // so no job reaches a processor through a partial chain; opened at the end
  // of `onInit`, once `behaviorChain` is final.
  // `withResolvers` rather than a `new Promise` executor with `() => {}`
  // placeholders: those placeholders are never called, so they are dead
  // functions the coverage bar counts.
  //
  // `failChainGate` is called when `onInit` fails, so work held on the gate
  // FAILS into this ingress's own failure path instead of hanging on a promise
  // that can never settle. Running it through the partial chain remains the
  // one thing the gate will not do.
  const {
    promise: chainReady,
    resolve: openChainGate,
    reject: failChainGate,
  } = Promise.withResolvers<void>();
  // The gate is awaited per dispatch, so its rejection is always observed
  // there; this keeps an unobserved rejection from surfacing when nothing is
  // currently held.
  chainReady.catch(() => {});

  // Derive plugin name and token using capability token grammar
  const pluginName = name === undefined ? 'queue-plugin' : `queue-plugin.${name}`;
  const token = name === undefined ? 'queue' : createCapabilityToken(`queue.${name}`);

  return {
    name: pluginName,
    version: VERSION,
    provides: [token],
    // B5: Declare optional logger dependency so kernel ordering resolves
    // LoggerPlugin first when installed, but remains optional. `METRICS` is
    // optional for the same reason: absent it, no collector is built and every
    // call site is optional-chained (X8-4).
    optionalDependencies: [CAPABILITIES.LOGGER, CAPABILITIES.METRICS, CAPABILITIES.TELEMETRY],
    priority: 100,

    async register(ctx) {
      const ignoredPrefixes: string[] = [];
      if (adapterType !== 'rabbitmq' && options?.prefix !== undefined) {
        ignoredPrefixes.push(
          `'prefix' is ignored by the ${adapterType} adapter.` +
            (adapterType === 'redis' ? " Use 'keyPrefix' instead." : ''),
        );
      }
      if (adapterType !== 'redis' && options?.keyPrefix !== undefined) {
        ignoredPrefixes.push(
          `'keyPrefix' is ignored by the ${adapterType} adapter.` +
            (adapterType === 'rabbitmq' ? " Use 'prefix' instead." : ''),
        );
      }
      if (ignoredPrefixes.length > 0) {
        const logger = ctx.logger;
        if (logger !== undefined) {
          guardLogger(logger).warn(`${pluginName}: ${ignoredPrefixes.join(' ')}`);
        }
      }

      // Build adapter based on type
      let adapter: QueueAdapter;

      switch (adapterType) {
        case 'memory':
          adapter = new MemoryQueue({
            // The clock is what timestamps the job records and applies their
            // retention (plan M149 D2); read at call time.
            now: () => ctx.runtime.now(),
            ...(results === undefined ? {} : { results }),
          });
          break;
        case 'redis': {
          const client = options?.client as IRedisQueueClient | undefined;
          adapter = new RedisQueue({
            ...(options?.visibilityTimeoutMs === undefined
              ? {}
              : { visibilityTimeoutMs: options.visibilityTimeoutMs }),
            ...(redisKeyPrefix === undefined ? {} : { keyPrefix: redisKeyPrefix }),
            url: options?.url ?? 'redis://localhost:6379',
            ...(client === undefined ? {} : { client }),
            ...(options?.deadLetterTtlMs === undefined
              ? {}
              : { deadLetterTtlMs: options.deadLetterTtlMs }),
            ...(options?.commandTimeoutMs === undefined
              ? {}
              : { commandTimeoutMs: options.commandTimeoutMs }),
            ...(results === undefined ? {} : { results }),
            // Read at call time, not captured here (the M52b rule): a logger
            // registered after this plugin still receives the warning.
            reportWarning: (message: string) => ctx.logger?.warn(message),
            // The built client's reconnect failures go to the logger (read at
            // call time) rather than being dropped.
            connectionErrorReporter: createConnectionErrorReporter({
              source: `${pluginName}: redis adapter`,
              logger: () => ctx.logger,
            }),
          });
          break;
        }
        case 'rabbitmq': {
          const client = options?.client as IAmqpQueueConnection | undefined;
          adapter = new RabbitMqQueue(ctx.runtime, {
            url: options?.url ?? 'amqp://localhost:5672',
            ...(client === undefined ? {} : { client }),
            ...(rabbitPrefix === undefined ? {} : { prefix: rabbitPrefix }),
            ...(options?.persistentMessages !== undefined
              ? { persistentMessages: options.persistentMessages }
              : {}),
            ...(options?.publishTimeoutMs !== undefined
              ? { publishTimeoutMs: options.publishTimeoutMs }
              : {}),
            // Read at call time, not captured here (the M52b rule): a logger
            // registered after this plugin still receives the warning.
            reportWarning: (message: string) => ctx.logger?.warn(message),
          });
          break;
        }
        case 'sqs': {
          const sqsLogger = resolveLogger(ctx);
          adapter = new SqsQueue(
            ctx.runtime,
            // Checked with the other options: `sqs` has its settings.
            options!.sqs!,
            sqsLogger === undefined ? undefined : { error: sqsLogger.error, warn: sqsLogger.warn },
            { maxAttempts: defaultMaxAttempts },
          );
          break;
        }
      }

      // Create runtime services from context
      const runtime = ctx.runtime;

      // Create queue service. The logger is optional: without it, a failing job
      // or a broken adapter is reported nowhere, which is how the worker loop
      // used to behave unconditionally.
      const logger = resolveLogger(ctx);
      // Present only when the application registered the metrics capability.
      const collector = ctx.services.has(CAPABILITIES.METRICS)
        ? new QueueCollector(
            ctx.services.get<IMetricsService>(CAPABILITIES.METRICS),
            // Read through `ctx` at CALL time, never captured here: a logger
            // registered after this plugin would otherwise be missed for the life
            // of the application (the M52b `waitUntil` lesson).
            (error: Error): void => {
              ctx.logger?.warn('queue metrics write failed', { error: error.message });
            },
          )
        : undefined;
      // M98f: a collector exists only when observation was opted in. Its
      // settlement evidence is the adapter's own property, known here because
      // this plugin constructed the adapter: a RabbitMQ job settles through an
      // AMQP `ack`, which the broker never confirms (its publishes are
      // confirmed since 0.9.0, its acks cannot be). SQS retains its conservative
      // unknown evidence classification; failed claims and forwards now reject.
      const observation =
        diagnosticsPolicy === null
          ? null
          : new QueueObservationCollector(
              diagnosticsPolicy,
              runtime,
              adapterType === 'memory' || adapterType === 'redis',
            );
      const serviceOptions = {
        ...(options?.health === undefined ? {} : { health: options.health }),
        ...(options?.retryDelayMs === undefined ? {} : { retryDelayMs: options.retryDelayMs }),
        ...(results === undefined ? {} : { results }),
        defaultMaxAttempts,
        pollIntervalMs,
        drainTimeoutMs,
        ...(logger !== undefined && { logger }),
        ...(collector === undefined ? {} : { collector }),
        ...(observation === null ? {} : { observer: observation }),
      };
      // With no behaviours declared the service is constructed exactly as
      // before the arms existed — no chain sits in front of any processor
      // (M86 §3.9). With behaviours declared, the subclass routes every
      // registration — declarative arm entries AND imperative `process()`
      // calls — through the ingress behaviour chain.
      const service = declaredBehaviors
        ? new BehaviorChainQueueService(
            adapter,
            runtime,
            serviceOptions,
            behaviorChain,
            behaviorFactories.length === 0 ? undefined : chainReady,
          )
        : new QueueService(adapter, runtime, serviceOptions);

      // Before anything opens: when a later step of the start fails, the kernel runs the close
      // hooks registered so far, and a client a factory made is this plugin's to close. The
      // collector closes FIRST, so a settlement completing past the drain bound is discarded
      // rather than retained.
      ctx.lifecycle.onClose(async () => {
        observation?.close();
        await service.disconnect();
      });

      // Connect the service
      await service.connect();

      // X34-1: with a telemetry capability registered, EVERY reach into the
      // queue goes through the tracing decorator — the registered capability
      // and both processor-registration sites below. Registering the wrapper
      // under the token alone would leave the entire declarative `processors`
      // arm untraced, because those entries are registered against the service
      // object rather than resolved from the registry.
      //
      // Resolved HERE rather than through a call-time thunk because the
      // decorator has to be in place before anything is registered, and the
      // `optionalDependencies` edge above is what makes that safe: the kernel
      // orders a telemetry provider ahead of this plugin. Absent telemetry the
      // registrar IS the service and every path is byte-identical to before.
      const registrar: IQueue = ctx.services.has(CAPABILITIES.TELEMETRY)
        ? new TracedQueue(service, ctx.services.get<ITelemetryService>(CAPABILITIES.TELEMETRY))
        : service;

      // Register the service
      ctx.services.register<IQueue>(token, registrar);

      // Instances keep their register() timing when there are no processor
      // factories. A behavior factory holds dispatch on chainReady until onInit,
      // so registration never runs work through a partial behavior chain.
      // With processor factories, register the WHOLE array in onInit in declared
      // order, so a factory entry is never overtaken by a later-declared
      // instance; a second registration under one job name refuses there.
      if (processorFactories.length === 0) {
        try {
          await Promise.all(
            processorInstances.map((definition) => service.prepare(definition.name)),
          );
        } catch (error) {
          await service.disconnect();
          throw error;
        }
        for (const definition of processorInstances) {
          registrar.process(
            definition.name,
            (job) => definition.processor(job),
            definition.options,
          );
        }
      }

      // Register health indicator using the same token
      const healthIndicator: HealthIndicatorFn = service.createHealthIndicator();
      ctx.health.register(token, healthIndicator);

      // M98f: EVERY instance contributes one queue-diagnostics source as a
      // MULTI provider — never claimed in `provides`, so two named instances
      // cannot collide in the resolver. An unconfigured instance contributes
      // the inert `disabled` source, which observes nothing.
      ctx.services.register<IQueueDiagnosticsSource>(
        CAPABILITIES.QUEUE_DIAGNOSTICS,
        observation ?? createDisabledQueueSource(),
        { multi: true },
      );
      if (observation !== null) {
        const scope: QueueDepthScope =
          adapterType === 'memory' ? 'process-local' : 'shared-backend';
        // Bootstrap, not register: every processor — instance, factory, or a
        // later plugin's imperative registration — exists by now, and the
        // depth cycle counts only approved names that have one.
        ctx.lifecycle.onBootstrap(() => {
          observation.startDepths(service.createDepthReader(scope));
        });
      }

      // Stop intake and wait for in-flight work while the application still
      // serves. The adapter disconnects at onClose, after every onShutdown —
      // the collector closes there too, so a settlement completing past the
      // drain bound is discarded.
      ctx.lifecycle.onStopping(() => service.drain());

      // Drain before resource close hooks on a failed or cancelled start.
      const registerCloseDrain = (): void => ctx.lifecycle.onClose(() => service.drain());
      ctx.lifecycle.onInit(registerCloseDrain);
      ctx.lifecycle.onBootstrap(registerCloseDrain);

      // Factory entries resolve at `onInit` — the first phase at which the
      // registry holds every capability, and still before the application
      // serves. A throwing factory rejects `start()` naming the option and the
      // entry's DECLARED index. The hook is registered only when a factory is
      // configured: with instances alone there is nothing to resolve, so a
      // zero-factory configuration gains no lifecycle hook at all.
      if (processorFactories.length > 0 || behaviorFactories.length > 0) {
        ctx.lifecycle.onInit(async () => {
          try {
            // The chain is completed FIRST, before any factory processor is
            // registered below.
            behaviorChain.splice(
              0,
              behaviorChain.length,
              ...behaviors.map((entry, index) =>
                typeof entry === 'function'
                  ? checkBehavior(
                      resolveRegistryEntry(
                        entry,
                        ctx.services,
                        `QueuePlugin({ behaviors })[${index}]`,
                      ),
                      index,
                    )
                  : entry,
              ),
            );

            // DECLARED order, walking the original array — not instances then
            // factories — so the first entry for a job name stands and a second one
            // stops the start.
            if (processorFactories.length > 0) {
              const definitions = processors.map((entry, index) =>
                typeof entry === 'function'
                  ? checkDefinition(
                      resolveRegistryEntry(
                        entry,
                        ctx.services,
                        `QueuePlugin({ processors })[${index}]`,
                      ),
                      index,
                    )
                  : entry,
              );
              await Promise.all(definitions.map((definition) => service.prepare(definition.name)));
              for (const definition of definitions) {
                registrar.process(
                  definition.name,
                  (job) => definition.processor(job),
                  definition.options,
                );
              }
            }

            // LAST: the chain is final, so any job held during startup may run.
            // A hook that threw above never reaches this, leaving the gate shut
            // — correct, since `start()` has failed.
            openChainGate();
          } catch (error) {
            // Fail the gate so held work rejects into this ingress's own
            // failure path rather than waiting on a promise that can never
            // settle, then surface the startup failure to the caller.
            failChainGate(error);
            throw error;
          }
        });
      }
    },
  };
}

/**
 * Internal {@linkcode QueueService} variant used when the plugin is
 * configured with ingress behaviours: it routes EVERY processor registration
 * — declarative arm entries and imperative `process()` calls alike — through
 * the queue behaviour chain, so a mixed application cannot leave a handler
 * unchained. The wrapper reads the live behaviour list at dispatch, so the
 * full factory-resolved sequence installed in `onInit` also wraps
 * registrations made earlier in `register()`. Not barrel-exported.
 *
 * With no behaviours declared the plugin constructs the plain
 * {@linkcode QueueService}, keeping the zero-configuration dispatch
 * byte-identical.
 */
class BehaviorChainQueueService extends QueueService {
  readonly #behaviors: readonly IIngressBehavior[];
  readonly #chainReady: Promise<void> | undefined;

  constructor(
    adapter: QueueAdapter,
    runtime: IRuntimeServices,
    options: {
      defaultMaxAttempts?: number;
      pollIntervalMs?: number;
      /** The longest a drain waits for in-flight work; the plugin always passes the resolved bound. */
      drainTimeoutMs?: number;
      health?: QueuePluginOptions['health'];
      retryDelayMs?: QueuePluginOptions['retryDelayMs'];
      logger?: QueueLogger | undefined;
      collector?: QueueCollector | undefined;
    },
    behaviors: readonly IIngressBehavior[],
    chainReady?: Promise<void>,
  ) {
    super(adapter, runtime, options);
    this.#behaviors = behaviors;
    this.#chainReady = chainReady;
  }

  /**
   * Registers the processor wrapped in the ingress behaviour chain.
   *
   * @typeParam T - The job payload type
   * @param name - Job name
   * @param processor - The processor being registered
   * @param options - Concurrency and failure callback, passed through
   */
  override process<T>(name: string, processor: JobProcessor<T>, options?: ProcessOptions): void {
    // The wrapper is always a function, so the given processor is checked first.
    checkProcessor(processor, options);
    super.process(
      name,
      withIngressBehaviors(processor, this.#behaviors, this.#chainReady),
      options,
    );
  }
}

/**
 * Resolves the optional logger capability so background failures have somewhere
 * to go. Returns `undefined` when no logger is registered — the queue never
 * requires one (AI_GUIDELINES: no plugin depends on another plugin).
 *
 * @param ctx - The plugin context
 * @returns A logger surface, or `undefined`
 */
function resolveLogger(
  ctx: IPluginContext,
): (QueueLogger & { warn: NonNullable<QueueLogger['warn']> }) | undefined {
  // `ctx.logger` is the kernel's guard. The registered logger itself could end
  // the process: these calls drop the promise an `async` logger returns.
  const logger = ctx.logger;
  if (logger === undefined) return undefined;
  // M139f X88-9: `warn` and `info` too, so a loop outage starts at `warn` and
  // its recovery is logged at `info` instead of an `error` with no recovery.
  return {
    error: (message, metadata) => logger.error(message, metadata),
    warn: (message, metadata) => logger.warn(message, metadata),
    info: (message, metadata) => logger.info(message, metadata),
  };
}
