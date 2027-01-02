/**
 * DatabasePlugin — registers an {@linkcode IDatabaseService} under
 * `CAPABILITIES.DATABASE`.
 *
 * Supports Prisma, Drizzle, and Memory adapters. The Memory adapter is
 * the default and requires zero external dependencies.
 *
 * @module
 */
import type {
  HealthCheckResult,
  IDataChangeSource,
  ILogger,
  IPlugin,
  IPluginContext,
  IServiceRegistry,
  IRuntimeServices,
  ITransactionScope,
  TimerHandle,
} from '@setu-ts/common';
import {
  attachPoolErrorListener,
  CAPABILITIES,
  createCachedProbe,
  createCapabilityToken,
  describeError,
  guardLogger,
  PLUGIN_PRIORITY,
  resolveProbeTiming,
} from '@setu-ts/common';
import type {
  BigtableAdapterOptions,
  CosmosAdapterOptions,
  CustomDatabaseOptions,
  DatabaseAdapterOptions,
  DatabaseAdapterType,
  DatabasePluginOptions,
  DynamoAdapterOptions,
  IDatabaseService,
  MongoAdapterOptions,
} from '../interfaces/index.ts';
import {
  applyFieldEncryption,
  DatabaseService,
  entityKeyFunctionOf,
  indexPlansByEntityKey,
} from '../services/database-service.ts';
import { DataChangeHooks } from '../services/data-change-hooks.ts';
import { checkWriteStampOptions, compileWriteStamps } from '../services/write-stamps.ts';
import type { DatabaseServiceEncryption } from '../services/database-service.ts';
import {
  isTransactionOpen,
  onSettled,
  openTransactions,
} from '../services/transaction-scope-registry.ts';
import { compileEncryptionPlans, FieldCipher } from '../encryption/field-encryption.ts';
import type { EntityEncryptionPlan } from '../encryption/field-encryption.ts';
import { MemoryAdapter } from '../adapters/memory/memory-adapter.ts';
import { PrismaAdapter } from '../adapters/prisma/prisma-adapter.ts';
import { readDrizzleDatabase } from '../query/drizzle-database.ts';
import type { DrizzleAdapterOptions } from '../interfaces/index.ts';
import { DrizzleAdapter } from '../adapters/drizzle/drizzle-adapter.ts';
import { MongoAdapter } from '../adapters/mongo/mongo-adapter.ts';
import { DynamoAdapter } from '../adapters/dynamo/dynamo-adapter.ts';
import { CosmosAdapter } from '../adapters/cosmos/cosmos-adapter.ts';
import { BigtableAdapter } from '../adapters/bigtable/bigtable-adapter.ts';
import type { IDatabaseAdapter } from '@setu-ts/common';
import {
  hasPoolCapacitySource,
  isSaturated,
  probeHitAcquireTimeout,
  QueryProgressTracker,
  readLastProbeError,
  readPoolCapacity,
  hasUncountedQueries,
  readQueryProgress,
} from '../health/database-capacity.ts';
import type { IDataSource } from '@setu-ts/common';
import { observePoolReleases } from '../health/pool-progress.ts';
import { clearQueuedCallers, hasQueuedCallers, observePoolQueue } from '../health/pool-queue.ts';
import { VERSION } from '../version.ts';
import {
  createMigrationReadiness,
  validateMigrationReadiness,
} from '../migrations/migration-readiness.ts';
import { bindLedgerEntity } from '../migrations/migration-ledger.ts';

/** Default adapter when none is specified. */
const DEFAULT_ADAPTER: DatabaseAdapterType = 'memory';

/** Reachability outcome cache lifetime for the health probe (M90b), in ms. */
const PROBE_TTL_MS = 5000;

/** Per-probe timeout (M90b), in milliseconds. A slower probe counts as unreachable. */
const PROBE_TIMEOUT_MS = 2000;

/** How long a failed start waits for the adapter, and its `onClose`, to close. */
const FAILED_START_CLOSE_TIMEOUT_MS = 5000;

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'database-plugin';

/**
 * The logger shape the construction path and the per-tenant services accept.
 * Internal — not exported from the package barrel.
 *
 * @internal
 * @since 0.14.1
 */
export interface ConstructionLogger {
  /** One debug line, with optional metadata. */
  debug(msg: string, meta?: Record<string, unknown>): void;
  /** One warning line, with optional metadata. */
  warn(msg: string, meta?: Record<string, unknown>): void;
}

/**
 * What {@linkcode constructDatabaseService} built: the connected adapter, the
 * service over it, and the pool-progress stopper the caller's close hook runs.
 * Internal — not exported from the package barrel.
 *
 * @internal
 * @since 0.14.1
 */
export interface ConstructedDatabaseService {
  /** The adapter the service reads and writes through. */
  readonly adapter: IDatabaseAdapter;
  /** The connected service over that adapter. */
  readonly service: DatabaseService;
  /** The Drizzle pool observation to stop at close, when one was attached. */
  readonly stopPoolProgress: (() => void) | undefined;
  /**
   * The compiled field encryption with its key→plan index, when the caller
   * passed encryption: the pair {@linkcode applyFieldEncryption} stores — the
   * index built BEFORE the adapter connected.
   */
  readonly fieldEncryption:
    | {
        encryption: DatabaseServiceEncryption;
        plansByKey: ReadonlyMap<string, EntityEncryptionPlan>;
      }
    | undefined;
}

/**
 * The ONE construction path: turns {@linkcode DatabasePluginOptions}
 * into a connected {@linkcode DatabaseService} — `createAdapter`, `connect`,
 * the Drizzle pool listeners, the ambient-context factory and the logger.
 * `DatabasePlugin.register` calls it for the plugin instance (and keeps the
 * health indicator, the data-change hooks, the encryption and the close hook
 * around the result); the tenant data store's `TenantDatabases` calls it per
 * tenant with the registered hooks, and without them when none is registered.
 *
 * @param options - The plugin options for this connection
 * @param runtime - The runtime services the service's timers and ambient
 *   context ride (never detached — the factory is bound to this runtime)
 * @param logger - The resolved logger, when one is registered
 * @param hooks - The data-change hook registry the service emits through; the
 *   tenant data store passes the `DataChangeHooks` its factory resolved
 * @param encryption - The compiled field encryption, when the connection
 *   configures it: its plans are indexed by the adapter's entity key BEFORE
 *   the adapter connects, so two configured names the adapter keys alike
 *   refuse with `FieldEncryptionConfigError` and never open a connection
 * @returns The connected adapter, the service, the pool-progress stopper,
 *   and the compiled encryption with its key→plan index, when encryption was
 *   given
 * @throws {FieldEncryptionConfigError} When `encryption` names two entities
 *   whose names the adapter keys alike
 * @since 0.14.1
 */
export async function constructDatabaseService(
  options: DatabasePluginOptions | undefined,
  runtime: IRuntimeServices,
  logger: ConstructionLogger | undefined,
  hooks?: DataChangeHooks | undefined,
  encryption?: DatabaseServiceEncryption | undefined,
): Promise<ConstructedDatabaseService> {
  // Validate before allocating an adapter or connecting.
  if (options?.stamps !== undefined) checkWriteStampOptions(options.stamps);
  const adapterType = options?.type ?? DEFAULT_ADAPTER;
  const adapterOptions = buildAdapterOptions(options?.options);
  // The Bigtable SDK reads both variables itself; the lazy arm needs to
  // know of them to keep its emulator defaults from overriding them.
  const runtimeOptions =
    adapterType === 'bigtable'
      ? {
          ...adapterOptions,
          ...(runtime.env['BIGTABLE_EMULATOR_HOST'] ? { emulatorFromEnvironment: true } : {}),
          ...(runtime.env['GOOGLE_CLOUD_UNIVERSE_DOMAIN'] ? { universeFromEnvironment: true } : {}),
        }
      : adapterOptions;
  const adapter = await createAdapter(
    options,
    adapterType,
    runtimeOptions,
    (message) => logger?.warn(message),
    // Where I/O ends with the request that started it, adapters keep settled
    // answers instead of shared in-flight promises.
    runtime.platform() === 'cloudflare-workers',
  );
  // Everything after the adapter exists is inside the clean-up. The Drizzle
  // arm's `onClose` callback must run on any failed start after construction,
  // including before connect() and when connect() itself rejects; other
  // adapters keep their previous behaviour when connect() rejects.
  let stopPoolProgress: (() => void) | undefined;
  let connected = false;
  try {
    // Keyed by the adapter's entity key, which works before connect(). Stamps
    // use the wall clock, while the service measures query durations
    // monotonically.
    const writeStamps = compileWriteStamps(
      options?.stamps,
      () => runtime.now(),
      entityKeyFunctionOf(adapter),
    );

    // The per-entity encryption index is built BEFORE the adapter connects:
    // two configured names the adapter keys alike refuse here — with
    // the adapter's key function, which `entityKey` contract guarantees works
    // before connect() — so a refused configuration never opens a connection
    // and `applyFieldEncryption` reuses this index instead of rebuilding it.
    // One value, defined exactly when encryption is: the caller's single
    // defined check decides.
    const fieldEncryption =
      encryption === undefined
        ? undefined
        : { encryption, plansByKey: indexPlansByEntityKey(adapter, encryption.plans) };

    // Connect the adapter.
    await adapter.connect();
    connected = true;

    // Every adapter — built-in or custom — exposes `createDataSource` on the
    // promoted port, so there is no per-type switch and no cast to a concrete
    // adapter class. That cast is what kept the seam closed.
    const createDataSource = (entity: string): IDataSource => adapter.createDataSource(entity);

    if (adapterType === 'drizzle') {
      const identity = (adapterOptions as DrizzleAdapterOptions).drizzleInstance;
      const database = readDrizzleDatabase(identity).database;
      attachPoolErrorListener(database, (message, meta) => logger?.warn(message, meta));
      // pg-pool releases are progress for every query, the native handle's
      // included, so they keep a hung database observable. mysql2 publishes no
      // counters, but its events tell a probe that waits in a full pool's queue
      // from one the database did not answer.
      stopPoolProgress =
        observePoolReleases(database, adapter) ?? observePoolQueue(database, adapter);
    }

    const now = (): number => runtime.hrtime();

    const service = new DatabaseService(
      adapter,
      createDataSource,
      adapterType,
      adapterOptions,
      logger,
      now,
      // Use the runtime's timers for the reachability bound and cached probes.
      (fn, ms) => runtime.setTimeout(fn, ms),
      (handle) => runtime.clearTimeout(handle as TimerHandle),
      runtime.createAsyncContext === undefined
        ? undefined
        : <T>() => runtime.createAsyncContext!<T>(),
      hooks,
      writeStamps,
    );
    return { adapter, service, stopPoolProgress, fieldEncryption };
  } catch (error) {
    // A Drizzle adapter's onClose also runs when connect() itself failed.
    if (connected || adapter instanceof DrizzleAdapter) {
      let timer: TimerHandle | undefined;
      try {
        try {
          stopPoolProgress?.();
        } finally {
          // A pool that never finishes closing must not hide the error below.
          await Promise.race([
            adapter.disconnect(),
            new Promise<never>((_resolve, reject) => {
              timer = runtime.setTimeout(
                () => reject(new Error('The database adapter did not close in time.')),
                FAILED_START_CLOSE_TIMEOUT_MS,
              );
            }),
          ]);
        }
      } catch {
        try {
          logger?.warn('A database adapter failed to clean up after service construction failed.');
        } catch {
          // A failing logger must not replace the original construction error.
        }
      } finally {
        if (timer !== undefined) runtime.clearTimeout(timer);
      }
    }
    throw error;
  }
}

/**
 * Creates the DatabasePlugin.
 *
 * The plugin registers an {@linkcode IDatabaseService} under the
 * `CAPABILITIES.DATABASE` token (or `database.<name>` when a custom name
 * is provided for multi-database setups).
 *
 * @example
 * ```typescript
 * import { DatabasePlugin } from '@setu-ts/database-plugin';
 *
 * // Memory adapter (default, zero deps)
 * app.register(DatabasePlugin());
 *
 * // Prisma adapter with an application-generated Prisma v7 client. A v7 client
 * // needs a driver adapter:
 * //   new PrismaClient({
 * //     adapter: new PrismaPg({ connectionString }),
 * //     queryPlanCacheMaxSize: 100, // Prisma 7.8 or later
 * //   })
 * app.register(DatabasePlugin({
 *   type: 'prisma',
 *   options: {
 *     prismaClient,
 *     logQueries: true,
 *   },
 * }));
 *
 * // Named connection for multi-database
 * app.register(DatabasePlugin({
 *   type: 'prisma',
 *   name: 'analytics',
 *   options: { prismaClient: analyticsPrismaClient },
 * }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @since 0.1.0
 */
export function DatabasePlugin(options?: DatabasePluginOptions): IPlugin {
  // The validated, frozen copy is the only one register() reads (audit F2).
  const readinessOptions =
    options?.readiness === undefined ? undefined : validateMigrationReadiness(options.readiness);
  checkAdapterOptionNames(options?.options);
  const adapterType = options?.type ?? DEFAULT_ADAPTER;
  const connectionName = options?.name ?? 'default';
  // Validated now, so a malformed field map fails construction, not a request.
  const encryptionOptions = options?.encryption;
  const encryptionPlans =
    encryptionOptions === undefined ? undefined : compileEncryptionPlans(encryptionOptions);
  // Validated now, so a malformed `stamps` option — a bad member, a `*By`
  // field without its `actor`, two enabled fields on one column — fails
  // construction, not a request, and no forged stamp is stored; the same
  // precedent as the encryption plans. `constructDatabaseService` recompiles
  // and re-checks per-tenant `databases(tenant)` options under the same rule.
  if (options?.stamps !== undefined) checkWriteStampOptions(options.stamps);
  // Without its own keyring, encryption depends on the capability: start fails
  // by name when nothing provides it, and the provider registers first.
  const needsKeyringCapability =
    encryptionOptions !== undefined && encryptionOptions.keyring === undefined;

  // Determine the registration token using dot-notation (colon forbidden by createCapabilityToken).
  const token =
    connectionName === 'default'
      ? CAPABILITIES.DATABASE
      : createCapabilityToken(`database.${connectionName}`);

  // The data-change source's token, derived exactly like the database
  // token above — the bare capability for the default instance, the derived
  // `data-changes.<name>` for a named one — so a named instance never claims
  // the default's source.
  const dataChangesToken =
    connectionName === 'default'
      ? CAPABILITIES.DATA_CHANGES
      : createCapabilityToken(`data-changes.${connectionName}`);

  // The transaction-scope token, derived exactly like the two
  // above — the bare capability for the default instance, the derived
  // `transaction-scope.<name>` for a named one — so two instances never
  // provide the same token (the kernel's provider index refuses that).
  const transactionScopeToken =
    connectionName === 'default'
      ? CAPABILITIES.TRANSACTION_SCOPE
      : createCapabilityToken(`transaction-scope.${connectionName}`);

  // Plugin name: default stays 'database-plugin'; named gets 'database-plugin.<name>'.
  const pluginName =
    connectionName === 'default' ? PLUGIN_NAME : `database-plugin.${connectionName}`;

  return {
    name: pluginName,
    version: VERSION,
    optionalDependencies: ['logger'],
    ...(needsKeyringCapability ? { dependencies: [CAPABILITIES.FIELD_KEYRING] } : {}),
    provides: [token, dataChangesToken, transactionScopeToken],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      const logger = resolveLogger(ctx.services);
      const encryption =
        encryptionOptions === undefined || encryptionPlans === undefined
          ? undefined
          : {
              plans: encryptionPlans,
              cipher: new FieldCipher(
                encryptionOptions.keyring ?? ctx.services.get(CAPABILITIES.FIELD_KEYRING),
                {
                  subtle: ctx.runtime.subtle,
                  randomBytes: (length: number) => ctx.runtime.randomBytes(length),
                },
                encryptionOptions.plaintextReads ?? 'refuse',
              ),
            };
      // Nested transaction() calls join their caller through the
      // runtime's ambient context. The factory is bound to `ctx.runtime`
      // (never detached — a detached call would run unbound) and handed to
      // the service only when the runtime provides one; without it the
      // service opens its own transaction for every nested call and the application loses the
      // join, so it is told once, here, at registration.
      if (ctx.runtime.createAsyncContext === undefined) {
        logger?.warn(
          'Nested transaction() calls cannot join their caller: the runtime has no createAsyncContext',
          { hint: 'Use a runtime from @setu-ts/runtime, or pass the unit of work down' },
        );
      }

      // ONE hook registry per plugin instance — the default instance
      // serves `CAPABILITIES.DATA_CHANGES`, a named instance the derived
      // `data-changes.<name>` — handed to the service so its writes emit.
      const hooks = new DataChangeHooks();

      // The ONE construction path — adapter, connect, Drizzle pool
      // listeners, ambient context and logger — shared with the per-tenant
      // services the tenant data store builds. The compiled encryption rides
      // along, so the duplicate-table refusal runs BEFORE the adapter
      // connects and the key→plan index is built exactly once.
      const { adapter, service, stopPoolProgress, fieldEncryption } =
        await constructDatabaseService(options, ctx.runtime, logger, hooks, encryption);
      // Registered before the remaining steps: a start that fails in one of
      // them runs the close hooks, which must close this connection.
      ctx.lifecycle.onClose(async () => {
        stopPoolProgress?.();
        await service.close();
      });
      if (fieldEncryption !== undefined) {
        applyFieldEncryption(service, fieldEncryption.encryption, fieldEncryption.plansByKey);
      }

      hooks.attach(adapter);

      // Register the database service.
      ctx.services.register<IDatabaseService>(token, service);
      // The data-change source beside it, under the same derived name.
      ctx.services.register<IDataChangeSource>(dataChangesToken, hooks);
      // The transaction scope beside it, under the same derived
      // name. An equivalent object on every instance — each registers its
      // own, the same behaviour: `onSettled` registers the caller's callback
      // on every open transaction across the live services through the
      // module-level registry, so a deferred cache write or background
      // refresh waits for the caller's transaction to settle instead of
      // running inside it. `isOpen` reports that same state
      // without registering anything, so `getOrSet` picks its path before
      // it reads.
      ctx.services.register<ITransactionScope>(transactionScopeToken, {
        onSettled,
        isOpen: isTransactionOpen,
        openTransactions,
      });
      // A ledger created for this connection without an explicit entity — the
      // generated run.ts — writes where readiness reads (PR #475 review).
      if (readinessOptions?.ledgerEntity !== undefined) {
        bindLedgerEntity(service, readinessOptions.ledgerEntity);
      }

      // Register health indicator. M90b: the LIFECYCLE gate is uncached, so
      // a closed service reads down immediately — never from an outcome
      // cached before close. It reads `service.isClosed`, which reaches no
      // adapter: gating on `isHealthy()` also called `IDatabaseAdapter
      // .isReady()`, so the one read deliberately OUTSIDE the bound was an
      // adapter call, and every poll paid for two readiness reads. The
      // cached, bounded probe (5-second TTL on the runtime's monotonic
      // clock, 2-second bound on the runtime's timers) now owns every
      // adapter call and coalesces concurrent polls, so a driver that
      // answers readiness slowly cannot hold `/health` past the bound. A
      // Drizzle registration publishes a capacity snapshot from `poolStats`,
      // or from pg-pool's public counters; the saturation rule below
      // reads it.
      const probe = createCachedProbe({
        probe: () => service.isHealthy(),
        ttlMs: PROBE_TTL_MS,
        timeoutMs: PROBE_TIMEOUT_MS,
        ...resolveProbeTiming(ctx.runtime),
      });

      // M95b §3.5: the adapter's OWN liveness probe, cached and bounded like
      // the lifecycle probe above. Consulted only when the adapter carries
      // `isHealthy?()`; the mapping gives "an answerable probe that did not
      // answer" `degraded` — never `up`, which is the claim that put a
      // dead-database pod back in rotation.
      //
      // A probe that the adapter SKIPPED because of a full pool answered
      // nothing, and that must not stay cached after the pool has drained. So
      // the next check starts a new cached probe.
      let skipped = false;
      const newProbe = (): (() => Promise<boolean | undefined>) =>
        createCachedProbe<boolean | undefined>({
          probe: async () => {
            clearQueuedCallers(adapter);
            const capacity = readPoolCapacity(adapter);
            const answer = await service.reachability();
            skipped = answer === undefined && capacity !== undefined && isSaturated(capacity);
            return answer;
          },
          fallback: undefined,
          ttlMs: PROBE_TTL_MS,
          timeoutMs: PROBE_TIMEOUT_MS,
          ...resolveProbeTiming(ctx.runtime),
        });
      let cachedProbe = newProbe();
      const reachabilityProbe = (): Promise<boolean | undefined> => {
        if (skipped) {
          skipped = false;
          cachedProbe = newProbe();
        }
        return cachedProbe();
      };

      // M101a review fix: a saturated pool reads `up` only while queries are
      // still completing, so a hung database behind a full pool — which shows
      // the same `idle === 0 && waiting > 0` — reads `degraded`.
      const progress = new QueryProgressTracker();

      // One line per outage says why the check fails; the report does not.
      let failureLogged = false;
      const noteProbeState = (down: boolean): void => {
        if (!down) failureLogged = false;
        if (!down || failureLogged) return;
        const failure = readLastProbeError(adapter);
        if (failure === undefined) return;
        failureLogged = true;
        logger?.warn('database health check failed', {
          check: token,
          adapter: adapterType,
          name: connectionName,
          error: describeError(failure),
        });
      };

      const indicator = async (): Promise<HealthCheckResult> => {
        progress.observe(readQueryProgress(adapter), ctx.runtime.hrtime());
        const capacity = readPoolCapacity(adapter);
        const data = {
          adapter: adapterType,
          name: connectionName,
          ...(capacity !== undefined && { capacity }),
        };
        if (service.isClosed) {
          return { status: 'down', data };
        }
        // M95b §3.5 row (d) — the deliberate no-change row: an adapter with
        // no probe is evidence of nothing. Byte-identical to 0.6.0 — status
        // from the lifecycle read alone and `reachable` OMITTED — so a
        // healthy probe-less application (for example D1, a Drizzle
        // instance without `execute()`, a DynamoDB or Bigtable adapter with
        // no entity mapped, a minimal injected client) never leaves rotation
        // on upgrade.
        // Mapping a MISSING probe to `degraded` would fail `/ready` for
        // every one of them: a guaranteed outage, strictly worse than the
        // finding.
        if (!service.hasReachabilityProbe) {
          const healthy = await probe();
          // Read the gate AGAIN. `close()` sets its flag synchronously and
          // only then awaits `disconnect()`, so a poll that passed the gate
          // and then awaited can be holding an answer the probe computed —
          // or cached — BEFORE the close, and would publish `up` for a
          // database that has begun closing. The re-read costs one field
          // and reaches no adapter.
          if (service.isClosed) {
            return { status: 'down', data };
          }
          noteProbeState(!healthy);
          return { status: healthy ? 'up' : 'down', data };
        }
        // The LIFECYCLE read still gates the probe. It is free — it reaches
        // no adapter — and dropping it would mean an adapter whose own probe
        // does not re-derive `isReady()` reports `up` for a connection it
        // has already torn down. Every bundled probe re-derives it; the
        // contract does not require that of an implementor, so
        // the gate belongs here where it holds for every adapter.
        const healthy = await probe();
        if (!healthy) {
          noteProbeState(true);
          return { status: 'down', data: { ...data, reachable: false } };
        }
        const reachable = await reachabilityProbe();
        if (service.isClosed) {
          return { status: 'down', data };
        }
        if (reachable === false) {
          noteProbeState(true);
          return { status: 'down', data: { ...data, reachable: false } };
        }
        if (reachable === undefined) {
          // M101a V8-3: a probe that did not answer while the pool reports
          // every connection busy with callers waiting, AND queries are still
          // completing, is SATURATION — data, not an outage. Failing `/ready`
          // there would pull every saturated replica at once. `'unknown'`
          // rather than `true`, because the database did not answer; the
          // capacity rides beside it. A full pool whose queries have stopped
          // completing is a hung database and falls through to `degraded`.
          // Both are re-read here: the probe above awaited, and the snapshot
          // taken before it may be stale.
          // When some queries go uncounted (a native handle on a client without
          // pg-pool release events), a count that does not move proves nothing,
          // so a saturated pool reads `up` rather than pulling every busy
          // replica at once. That needs a capacity snapshot: without one, a
          // refusal looks the same on a frozen database, so only counted
          // progress keeps the replica ready.
          const now = ctx.runtime.hrtime();
          progress.observe(readQueryProgress(adapter), now);
          const current = readPoolCapacity(adapter);
          // M139f V8-3: pg-pool drops a timed-out waiter before rejecting it,
          // so with `connectionTimeoutMillis` under the probe bound `waiting`
          // already reads 0; the probe's own acquire timeout is the evidence.
          // mysql2 exposes no counters, so without `poolStats` the evidence that
          // the pool was full is its refusal, or a caller that had to queue in it
          // since the probe started. A
          // `poolStats` callback that throws or returns a malformed shape is a
          // broken source, which the documented rule reads as `degraded`.
          const saturated =
            current === undefined
              ? !hasPoolCapacitySource(adapter) &&
                (probeHitAcquireTimeout(adapter) || hasQueuedCallers(adapter))
              : isSaturated(current) || probeHitAcquireTimeout(adapter);
          if (
            saturated &&
            (progress.progressedWithin(now) ||
              (current !== undefined && hasUncountedQueries(adapter)))
          ) {
            return { status: 'up', data: { ...data, reachable: 'unknown' } };
          }
          // A probe that EXISTS and did not answer is evidence of trouble:
          // `degraded`, and `/ready` fails with it (`degraded` is not 'up').
          return { status: 'degraded', data: { ...data, reachable: 'unknown' } };
        }
        noteProbeState(false);
        return { status: 'up', data: { ...data, reachable: true } };
      };
      const readiness =
        readinessOptions === undefined
          ? undefined
          : createMigrationReadiness(service, readinessOptions, resolveProbeTiming(ctx.runtime));
      ctx.health.register(
        `${token}`,
        readiness === undefined
          ? indicator
          : async () => {
              const result = await readiness(await indicator());
              // Closing while the ledger read awaits must not revive this connection.
              return service.isClosed ? indicator() : result;
            },
      );
    },
  };
}

/**
 * Create the appropriate adapter for the configured arm.
 *
 * The `'custom'` arm returns the application's own adapter verbatim — it is
 * never constructed or replaced here, only connected by the caller. That is
 * what lets a backend live in another package (`cloudflare-plugin`'s
 * `D1Adapter` is the first) without any package importing another plugin.
 *
 * @param options - The plugin options, needed to reach the custom arm's adapter
 * @param adapterType - Which adapter arm was selected
 * @param adapterOptions - Adapter-specific options for the built-in arms
 * @returns The adapter to use
 */
function createAdapter(
  options: DatabasePluginOptions | undefined,
  adapterType: DatabaseAdapterType,
  adapterOptions: DatabaseAdapterOptions,
  warn?: (message: string) => void,
  requestBound?: boolean,
): Promise<IDatabaseAdapter> {
  switch (adapterType) {
    case 'custom':
      // The union guarantees `adapter` is present whenever type is 'custom',
      // so this narrowing cannot fail for a type-checked caller.
      return Promise.resolve((options as CustomDatabaseOptions).adapter);
    case 'prisma':
      return Promise.resolve(
        new PrismaAdapter(
          adapterOptions as import('../interfaces/index.ts').PrismaAdapterOptions,
          warn,
        ),
      );
    case 'drizzle':
      return Promise.resolve(new DrizzleAdapter(adapterOptions, warn));
    case 'cosmos':
      // The Cosmos arm's options ride the same shared bag; `buildAdapterOptions`
      // carries them through, so the arm is built from `adapterOptions` exactly
      // as the others are — no cast to a concrete adapter. `requestBound` is
      // the internal argument `CosmosAdapter` shares with `BigtableAdapter`'s
      // trailing internal arguments.
      return Promise.resolve(
        new CosmosAdapter(adapterOptions as unknown as CosmosAdapterOptions, requestBound),
      );
    case 'bigtable':
      // Bigtable's options ride the same shared bag `buildAdapterOptions`
      // carries through, so the arm is built from `adapterOptions` exactly as
      // the others are — no cast to a concrete adapter.
      return Promise.resolve(
        new BigtableAdapter(adapterOptions as unknown as BigtableAdapterOptions, undefined, warn),
      );
    case 'mongodb':
      // Mongo's options share the `DatabaseAdapterOptions` bag the other built-in
      // arms use; `buildAdapterOptions` carries them through, so the arm is built
      // from `adapterOptions` just like the others — no cast to a concrete adapter.
      return Promise.resolve(new MongoAdapter(adapterOptions as MongoAdapterOptions));
    case 'dynamodb':
      // Dynamo mirrors Mongo: the options ride the same shared bag
      // `buildAdapterOptions` carries through, so the arm is built from
      // `adapterOptions` just like the others.
      return Promise.resolve(new DynamoAdapter(adapterOptions as DynamoAdapterOptions, warn));
    case 'memory':
    default:
      return Promise.resolve(new MemoryAdapter());
  }
}

/** Refuses the retired adapter option at construction and at per-tenant registration. */
function checkAdapterOptionNames(options: DatabaseAdapterOptions | undefined): void {
  if (options != null && 'transactionTimeout' in Object(options)) {
    throw new TypeError(
      "database-plugin: 'transactionTimeout' was renamed to 'transactionTimeoutMs'.",
    );
  }
}

/**
 * Build a `DatabaseAdapterOptions` object without ever assigning `undefined`
 * to optional properties (required by `exactOptionalPropertyTypes`).
 *
 * @param opts - Raw adapter options from the plugin options
 * @returns Normalized adapter options
 */
function buildAdapterOptions(opts?: DatabaseAdapterOptions): DatabaseAdapterOptions {
  checkAdapterOptionNames(opts);
  const result: Record<string, unknown> = {};
  const anyOpts = opts as Record<string, unknown> | undefined;
  // Carry every known key from either arm onto the shared bag. The `'mongodb'`
  // arm's `client`/`objectIdCtor`/`database`/`collections` keys are absent from
  // `DatabaseAdapterOptions`, so they are read through the index signature the
  // same way the other arm-specific keys are; the arm's adapter reads only what
  // it needs.
  const carry = (key: string): void => {
    if (anyOpts?.[key] !== undefined) {
      result[key] = anyOpts[key];
    }
  };
  carry('url');
  carry('logQueries');
  carry('prismaClient');
  carry('provider');
  // The Prisma arm's relationMode assertion; without it an unreadable schema
  // keeps the conditional writes refused.
  carry('relationMode');
  carry('drizzleInstance');
  carry('drizzleTables');
  // The Drizzle arm's close callback is carried through bound to the options
  // object the application gave, so a method that reads `this` still sees the
  // original object rather than this copied bag.
  const onClose = anyOpts?.['onClose'];
  if (onClose !== undefined) {
    result['onClose'] = typeof onClose === 'function' ? onClose.bind(opts) : onClose;
  }
  // The Drizzle arm's explicit SQL dialect. Without this carry the option was
  // dropped at the plugin boundary and the class-name detection decided alone,
  // so `dialect: 'mysql'` on an undetectable instance never selected the MySQL
  // `contains` escape or the offset-only `LIMIT`.
  carry('dialect');
  // The Drizzle arm's per-entity key bag (T5). Without this carry a
  // `DatabasePlugin({ type: 'drizzle', options: { entities } })` silently lost
  // the composite-key mapping at the plugin boundary — the adapter kept its
  // default `['id']`, so a composite table refused its first query as if it
  // had never been configured.
  carry('entities');
  carry('transactionTimeoutMs');
  // The Drizzle arm's application-owned pool callback (M90b). Without this
  // carry the option would be dropped at the plugin boundary and the
  // health indicator would silently lose its capacity data.
  carry('poolStats');
  carry('client');
  carry('objectIdCtor');
  carry('database');
  carry('collections');
  // The DynamoDB arm's keys ride the same bag: the injected arm reuses
  // `client`, and the lazy arm's `region`/`credentials` plus the `findPage`
  // fetch bound are carried so the adapter reads what the application
  // supplied. `endpoint` is carried once below — DynamoDB reads it as the
  // emulator address and Cosmos as the account URL, and each adapter reads
  // only the shape it understands.
  carry('region');
  carry('credentials');
  carry('maxPageFetches');
  // The `'cosmos'` arm's keys. `client` and `database` are already carried
  // above and are shared with the `'mongodb'` arm.
  carry('endpoint');
  carry('key');
  carry('containers');
  // The `'bigtable'` arm's keys. `client`, `maxPageFetches` and `logQueries`
  // are already carried above and are shared with other arms.
  carry('projectId');
  carry('instance');
  carry('apiEndpoint');
  carry('tables');
  carry('requestTimeoutMs');
  carry('readinessEntity');
  carry('clientOptions');
  return result as DatabaseAdapterOptions;
}

/**
 * Resolve an optional logger from a service registry.
 *
 * The call is made **on the logger**, never through a detached reference.
 * Both loggers `logger-plugin` ships (`ConsoleLogger`, `PinoLogger`) implement
 * `debug` in terms of a private `#` field, and a private field access on an
 * unbound method throws `TypeError` — so extracting `logger.debug` into a
 * local and invoking it made `logQueries: true` fail on every repository call
 * whenever a real logger was registered.
 *
 * A logger that throws or rejects loses the line and nothing else: a log call
 * runs after the write it reports, so its failure must not fail that call, and
 * an unhandled rejection would end the process.
 *
 * Internal — not exported from the package barrel. The tenant data-store
 * factory resolves the per-tenant services' logger through this same function.
 *
 * @param services - The registry to read `'logger'` from
 * @returns The logger if available, otherwise `undefined`
 * @since 0.14.1
 */
export function resolveLogger(services: IServiceRegistry): ConstructionLogger | undefined {
  return services.has(CAPABILITIES.LOGGER)
    ? guardLogger(services.get<ILogger>(CAPABILITIES.LOGGER))
    : undefined;
}
