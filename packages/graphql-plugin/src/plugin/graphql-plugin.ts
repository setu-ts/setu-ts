/**
 * GraphQL plugin — the main plugin factory.
 *
 * @module
 */

import { GraphqlSchemaError } from '../errors/graphql-errors.ts';
import {
  checks,
  schemaChecks,
  schemaText,
  subscriptionOptions,
} from '../interfaces/option-checks.ts';
import type {
  ICacheStore,
  IPlugin,
  IPluginContext,
  IRuntimeServices,
  IWebSocketService,
} from '@setu-ts/common';
import { CAPABILITIES as CAP, createRedactionService, serializeError } from '@setu-ts/common';
import type { GraphqlLogger, GraphqlPluginOptions } from '../interfaces/options.ts';
import { adaptGraphqlModule, loadGraphqlModule } from '../runtime/graphql-loader.ts';
import { readResolvers } from '../schema/attach-resolvers.ts';
import { buildSchema } from '../schema/build-schema.ts';
import { GraphqlService, readGraphqlServiceOptions } from '../services/graphql-service.ts';
import { createGraphqlHandler } from '../http/graphql-handler.ts';
import { createActiveSources } from '../transports/active-sources.ts';
import { GRAPHQL_TRANSPORT_WS } from '../transports/ws/ws-protocol.ts';
import { ApqResolver, readApqOptions } from '../apq/apq-resolver.ts';
import { VERSION } from '../version.ts';

/**
 * How long `onShutdown` waits, in milliseconds, for every live subscription
 * source to be released before it moves on and reports what did not settle.
 */
const SUBSCRIPTION_RELEASE_TIMEOUT_MS = 1000;

/**
 * Create a handler logger wrapper from a plugin context logger.
 *
 * The error goes under an `error` key, never as the metadata object itself: a
 * logger serializes (and redacts) an `Error` it finds under a key, but spread
 * as the record a raw `Error` loses its message and stack, and a plain object
 * carrying a URL is written unredacted over the line's own fields.
 *
 * This is extracted as a named function for testability.
 * @internal - exported for testing only
 */
export function createHandlerLogger(logger: NonNullable<IPluginContext['logger']>): {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string, err?: unknown) => void;
} {
  return {
    info: (msg: string) => logger.info(msg),
    warn: (msg: string) => logger.warn(msg),
    error: (msg: string, err?: unknown) => {
      if (err === undefined) {
        logger.error(msg);
      } else {
        logger.error(msg, { error: err });
      }
    },
  };
}

/** Masks URL userinfo in a record written to the runtime's last-resort sink. */
const URL_USERINFO_MASK = createRedactionService({ fields: {} });

/**
 * The service's logger when no LoggerPlugin is registered: one JSON line per
 * call to `runtime.reportError`, URL userinfo masked, as the kernel reports an
 * unhandled request error without a logger. Only the service gets it (masked
 * internal errors, failed subscription releases, subscription payloads
 * `formatError` could not format); the HTTP handler's client-error lines stay
 * unlogged without a logger, as before.
 *
 * @internal - exported for testing only
 * @param runtime - Runtime services carrying the optional `reportError` sink
 * @returns A logger, or `undefined` when the runtime has no sink
 */
export function createReportErrorLogger(runtime: IRuntimeServices): GraphqlLogger | undefined {
  const reportError = runtime.reportError?.bind(runtime);
  if (reportError === undefined) return undefined;
  return {
    error: (msg: string, err?: unknown) => {
      reportError(
        URL_USERINFO_MASK.redactRecord({
          level: 'error',
          msg,
          ...(err === undefined ? {} : serializeError(err)),
        }),
      );
    },
  };
}

/**
 * Create a GraphQL plugin.
 *
 * @param options - The plugin options
 * @returns A GraphQL plugin
 */
export function GraphqlPlugin(options: GraphqlPluginOptions): IPlugin {
  options = checks.required.object('options', options);
  const {
    path: endpoint = '/graphql',
    maxDepth = 10,
    maxNodes = 0,
    maxTokens = 15_000,
    maxNestingDepth = 200,
    maskInternalErrors = true,
    documentCacheSize = 1000,
    validationRules,
    formatError,
    buildContext,
    rootValue,
  } = options;
  // `introspection` and `graphiql` are type-checked here, so a mistyped value
  // is refused before registration; their DEFAULT is resolved in `register`,
  // from the runtime environment.
  const graphiqlOption = checks.boolean('graphiql', options.graphiql);
  const introspectionOption = checks.boolean('introspection', options.introspection);
  const serviceOptions = readGraphqlServiceOptions(
    {
      endpoint,
      // A placeholder satisfied only for the required-boolean check above;
      // the service is built in `register` with the environment-resolved value.
      introspection: introspectionOption ?? true,
      maxDepth,
      maxNodes,
      maxTokens,
      maxNestingDepth,
      maskInternalErrors,
      documentCacheSize,
      rootValue,
      ...(validationRules === undefined ? {} : { validationRules }),
      ...(formatError === undefined ? {} : { formatError }),
      ...(buildContext === undefined ? {} : { buildContext }),
    },
    'path',
    options,
  );
  const path = serviceOptions.endpoint;
  const subscriptions = subscriptionOptions(options.subscriptions);
  const apqOption = options.apq;
  const apq = apqOption === false ? undefined : readApqOptions(apqOption);
  const maxBatchSize =
    checks.number('maxBatchSize', options.maxBatchSize, {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
      integer: true,
    }) ?? 0;
  const graphqlModule = options.graphqlModule;
  const schema = options.schema;
  const typeDefs = schemaText(options.typeDefs);
  const resolvers = readResolvers(options.resolvers);
  if (schema !== undefined && (typeDefs !== undefined || resolvers !== undefined)) {
    throw new GraphqlSchemaError('Supply either schema or typeDefs and resolvers.');
  }
  const schemaOptions =
    schema === undefined
      ? {
          typeDefs: typeDefs ?? schemaChecks.required.text('typeDefs', undefined),
          resolvers: resolvers ?? schemaChecks.required.record('resolvers', undefined),
        }
      : { schema };

  let graphqlService: GraphqlService | null = null;
  let wsService: IWebSocketService | null = null;
  let wsAvailable = false;
  let apqResolver: ApqResolver | null = null;

  return {
    name: 'graphql-plugin',
    version: VERSION,
    provides: [CAP.GRAPHQL],
    optionalDependencies: ['logger', CAP.HEALTH, CAP.WEBSOCKET, CAP.CACHE, CAP.RUNTIME],

    async register(ctx: IPluginContext): Promise<void> {
      const logger = ctx.logger;

      // Both APQ and the subscription transports need runtime services — APQ
      // for `subtle` (hash verification), the transports for their timers.
      // Fail at registration naming the requirement rather than at the first
      // request with a bare TypeError.
      if (apq !== undefined && !ctx.services.has(CAP.RUNTIME)) {
        throw new Error(
          'APQ requires CAPABILITIES.RUNTIME for hash verification. ' +
            'Register the RuntimePlugin or disable APQ.',
        );
      }
      if (subscriptions !== undefined && !ctx.services.has(CAP.RUNTIME)) {
        throw new Error(
          'GraphQL subscription transports require CAPABILITIES.RUNTIME for their timers. ' +
            'Register the RuntimePlugin or disable subscriptions.',
        );
      }

      const runtimeServices = ctx.services.has(CAP.RUNTIME)
        ? ctx.services.get<IRuntimeServices>(CAP.RUNTIME)
        : undefined;
      // An option the caller did not set follows the runtime environment:
      // disabled in production, enabled anywhere else. An explicit value wins.
      const environmentDefault = runtimeServices?.env.NODE_ENV !== 'production';
      const introspection = introspectionOption ?? environmentDefault;
      const graphiql = graphiqlOption ?? environmentDefault;

      // Load graphql runtime
      const runtime = graphqlModule ? adaptGraphqlModule(graphqlModule) : await loadGraphqlModule();

      // Build schema
      let schema;
      try {
        schema = buildSchema(schemaOptions, runtime);
      } catch (error) {
        logger?.error('Failed to build GraphQL schema', { error });
        throw error;
      }

      // Attach resolvers if schema-first
      if (resolvers !== undefined) {
        try {
          const { attachResolvers } = await import('../schema/attach-resolvers.ts');
          attachResolvers(schema, resolvers);
        } catch (error) {
          logger?.error('Failed to attach resolvers', { error });
          throw error;
        }
      }

      // Create service
      const handlerLogger = ctx.logger ? createHandlerLogger(ctx.logger) : undefined;
      const serviceLogger =
        handlerLogger ??
        (runtimeServices !== undefined ? createReportErrorLogger(runtimeServices) : undefined);
      graphqlService = new GraphqlService(runtime, schema, {
        ...serviceOptions,
        introspection,
        ...(serviceLogger && { logger: serviceLogger }),
        serviceRegistry: ctx.services,
      });

      // Register service
      ctx.services.register(CAP.GRAPHQL, graphqlService);

      // B1 — Instantiate ApqResolver when APQ is configured
      if (apq !== undefined) {
        const runtimeServices = ctx.services.get<IRuntimeServices>(CAP.RUNTIME);
        const cacheStore = ctx.services.has(CAP.CACHE)
          ? ctx.services.get<ICacheStore>(CAP.CACHE)
          : null;
        // A persisted query the cache store cannot take is reported through
        // the logger the route handler uses.
        apqResolver = new ApqResolver(cacheStore, runtimeServices.subtle, {
          ...apq,
          ...(logger !== undefined && { logger }),
        });
      }

      // Register HTTP routes
      const { post, get } = createGraphqlHandler(graphqlService, path, {
        graphiql,
        maxBatchSize,
        apqResolver,
      });

      ctx.router.post(path, post);
      ctx.router.get(path, get);

      // Register subscription transports (opt-in)
      if (subscriptions) {
        // The registration guard above refuses subscriptions without runtime
        // services, so they are present here.
        if (runtimeServices === undefined) {
          throw new Error(
            'GraphQL subscription transports require CAPABILITIES.RUNTIME for their timers.',
          );
        }
        const transportRuntime: IRuntimeServices = runtimeServices;
        // The registry both transports report live sources to, and whose
        // release `onShutdown` waits on.
        const activeSources = createActiveSources(transportRuntime);
        // WebSocket transport (optional capability)
        if (subscriptions.websocket !== false) {
          const wsOpt = subscriptions.websocket;
          if (ctx.services.has(CAP.WEBSOCKET)) {
            wsService = ctx.services.get<IWebSocketService>(CAP.WEBSOCKET);
            if (wsService?.available) {
              wsAvailable = true;
              const { createWsHandlers } = await import('../transports/ws/graphql-ws-handler.ts');
              const wsPath = wsOpt?.path ?? transportPath(path, 'ws');
              // C6: thread apqResolver into WS handlers so hash-only subscribe
              // returns PERSISTED_QUERY_NOT_FOUND instead of a parse error.
              const wsHandlers = createWsHandlers(
                graphqlService,
                wsOpt ?? {},
                transportRuntime,
                apqResolver,
                handlerLogger,
                activeSources,
              );
              wsService.route(wsPath, wsHandlers, {
                protocols: [GRAPHQL_TRANSPORT_WS],
                heartbeat: false,
              });
              logger?.info(`GraphQL WS subscriptions registered at ${wsPath}`);
            } else {
              logger?.warn('GraphQL WS subscriptions skipped: WebSocket not available');
            }
          } else {
            logger?.warn('GraphQL WS subscriptions skipped: CAPABILITIES.WEBSOCKET absent');
          }
        }

        // SSE transport (no capability needed)
        if (subscriptions.sse !== false) {
          const sseOpt = subscriptions.sse;
          const { createSseHandler } = await import('../transports/sse/graphql-sse-handler.ts');
          const ssePath = sseOpt?.path ?? transportPath(path, 'stream');
          const sseHeartbeat = sseOpt?.heartbeatMs ?? 0;
          const sseHandler = createSseHandler(
            graphqlService,
            transportRuntime,
            sseHeartbeat,
            apqResolver,
            activeSources,
          );
          ctx.router.post(ssePath, sseHandler.post);
          ctx.router.get(ssePath, sseHandler.get);
          logger?.info(`GraphQL SSE subscriptions registered at ${ssePath}`);
        }

        // Shutdown runs before every `onClose` hook, where databases close:
        // end every live SSE stream with its `complete` frame, release every
        // live SSE and WebSocket source, and wait — at most for the bounded
        // timeout — for those releases.
        ctx.lifecycle?.onShutdown(async () => {
          const notReleased = await activeSources.closeAll(SUBSCRIPTION_RELEASE_TIMEOUT_MS);
          if (notReleased > 0) {
            logger?.warn(
              `GraphQL subscriptions: ${notReleased} source(s) not released within ` +
                `${SUBSCRIPTION_RELEASE_TIMEOUT_MS} ms.`,
            );
          }
        });
      }

      // Register health indicator
      ctx.health.register('graphql', async () => {
        return await Promise.resolve({
          status: 'up',
          data: {
            endpoint: path,
            cachedDocuments: graphqlService!.cachedDocumentCount,
            subscriptions: subscriptions
              ? {
                  websocket: wsAvailable,
                  sse: subscriptions.sse !== false,
                }
              : undefined,
          },
        });
      });

      // A2: Register onClose to clear cache on shutdown (if lifecycle is available)
      if (ctx.lifecycle) {
        ctx.lifecycle.onClose(() => {
          graphqlService?.clearCache();
        });
      }

      logger?.info(`GraphQL plugin registered at ${path}`);
    },
  };
}

/**
 * A subscription transport's default path: the GraphQL endpoint and the
 * transport's segment joined by exactly one `/`. A `path` ending in `/` would
 * otherwise yield `/graphql//ws` — a WebSocket table entry no client path
 * reaches, and an empty segment the kernel router refuses for `/stream`.
 *
 * @param path - The GraphQL endpoint path
 * @param segment - The transport's segment (`ws` or `stream`)
 * @returns The joined path
 */
function transportPath(path: string, segment: string): string {
  return `${path.endsWith('/') ? path.slice(0, -1) : path}/${segment}`;
}
