/** One SDK handler, with a fresh caller-filtered server per request. @module */
import type {
  CallToolResult,
  McpHttpHandler,
  StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';
import type { ILogger, IPluginContext, IRequestContext, TimerHandle } from '@setu-ts/common';
import type { CompiledTool } from '../compile/compile-tools.ts';
import type { JsonSchema } from '../compile/json-schema.ts';
import type { ResolvedOptions } from '../options.ts';
import { UnusableArgumentError } from '../errors.ts';
import { mapResult, toolError } from '../call/result-mapping.ts';
import { isVisible } from '../serve/visibility.ts';
import { loadSdk } from './loader.ts';

/** Request context never travels through authInfo or a fabricated credential. */
export interface CallContext {
  readonly outer: IRequestContext;
}
/** Private Request identity is the only key accepted from the SDK factory. */
export const CALL_CONTEXT: WeakMap<Request, CallContext> = new WeakMap<Request, CallContext>();

/** The SDK's `responseMode: 'json'` start line, dropped by {@linkcode createSdkLogger}. */
export const SDK_RESPONSE_MODE_JSON_WARNING: string =
  "responseMode: 'json' drops mid-call notifications. subscriptions/listen and " +
  'events/stream are always streamed regardless; other notifications emitted ' +
  'before a result are dropped.';

/**
 * What the SDK handler logs through. Declared here because the oldest accepted
 * SDK has neither the option nor its type; that version ignores it.
 */
export interface SdkDiagnostics {
  debug(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

/**
 * Adapts the application logger for the SDK handler.
 *
 * The `responseMode: 'json'` start line is dropped; every other diagnostic is
 * forwarded to the application logger. Without one, `undefined` is returned
 * so the SDK keeps its own default destination.
 *
 * @param logger - The application logger, when one is registered
 * @returns The SDK logger, or `undefined` without an application logger
 * @since 0.15.0
 */
export function createSdkLogger(logger: ILogger | undefined): SdkDiagnostics | undefined {
  if (logger === undefined) return undefined;
  const deliver = (level: 'debug' | 'warn', args: readonly unknown[]): void => {
    const message = args[0];
    if (typeof message !== 'string') return;
    if (level === 'warn' && message === SDK_RESPONSE_MODE_JSON_WARNING) return;
    logger[level](message);
  };
  return {
    debug: (...args: unknown[]): void => deliver('debug', args),
    warn: (...args: unknown[]): void => deliver('warn', args),
  };
}

/** A schema carrier only; route middleware owns input validation. */
export function passThroughSchema(schema: JsonSchema): StandardSchemaWithJSON {
  return {
    '~standard': {
      version: 1,
      vendor: 'setu-ts',
      validate: (value) => ({ value }),
      jsonSchema: { input: () => schema, output: () => schema },
    },
  };
}

/** Internal seams keep SDK loading and the never-throw executor directly testable. */
export interface FactoryDeps {
  readonly loadSdk?: typeof loadSdk;
  readonly innerRequest: (
    tool: CompiledTool,
    args: unknown,
    call: CallContext,
    signal: AbortSignal,
  ) => Promise<Request>;
}

/** Creates a single SDK handler; schema compilation has already finished. */
export async function createServerFactory(
  ctx: IPluginContext,
  tools: readonly CompiledTool[],
  options: ResolvedOptions,
  deps: FactoryDeps,
): Promise<McpHttpHandler> {
  const sdk = await (deps.loadSdk ?? loadSdk)();
  const sdkLogger = createSdkLogger(ctx.logger);
  const warnedOther = new Set<string>();
  return sdk.createMcpHandler(
    ({ requestInfo }) => {
      const call = requestInfo === undefined ? undefined : CALL_CONTEXT.get(requestInfo);
      const server = new sdk.McpServer(options.serverInfo, {
        // The tool set is fixed at bootstrap: say so explicitly, because the SDK
        // advertises `listChanged: true` whenever the bit is left unset.
        capabilities: { tools: { listChanged: false } },
        ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
        cacheHints: { 'tools/list': { ttlMs: 0, cacheScope: 'private' } },
      });
      if (call === undefined) return server;
      for (const tool of tools) {
        if (!isVisible(tool, call.outer.request.user)) continue;
        server.registerTool(
          tool.declaration.name,
          {
            description: tool.declaration.description,
            ...(tool.declaration.title === undefined ? {} : { title: tool.declaration.title }),
            inputSchema: passThroughSchema(tool.schema),
            ...(tool.outputSchema === undefined
              ? {}
              : { outputSchema: passThroughSchema(tool.outputSchema) }),
            annotations: tool.annotations,
          },
          async (args, sdkCtx): Promise<CallToolResult> => {
            let abortedResult: CallToolResult | undefined;
            try {
              const controller = new AbortController();
              const clientSignal = sdkCtx.mcpReq.signal;
              const expired = Promise.withResolvers<CallToolResult>();
              const abort = (message: string): void => {
                if (controller.signal.aborted) return;
                abortedResult = toolError(message);
                // Settle the race before a cooperative route responds to abort.
                expired.resolve(abortedResult);
                controller.abort();
              };
              const onClientAbort = (): void => abort('The tool failed.');
              let timer: TimerHandle | undefined;
              try {
                clientSignal.addEventListener('abort', onClientAbort, { once: true });
                if (clientSignal.aborted) onClientAbort();
                if (abortedResult !== undefined) return abortedResult;
                timer = ctx.runtime.setTimeout(
                  () => abort('The tool timed out.'),
                  options.timeoutMs,
                );
                // Race all work, including the body read: cancellation alone cannot
                // bound a route or response stream that ignores its signal.
                return await Promise.race([
                  (async (): Promise<CallToolResult> => {
                    const request = await deps.innerRequest(tool, args, call, controller.signal);
                    controller.signal.throwIfAborted();
                    const ip = call.outer.request.ip;
                    const response = await ctx.app.dispatch!(request, {
                      route: tool.declaration.route.path,
                      ...(ip === undefined ? {} : { ip }),
                    });
                    const result = await mapResult(
                      response,
                      tool,
                      options.maxResultBytes,
                      controller.signal,
                      (status) => {
                        if (warnedOther.has(tool.declaration.name)) return;
                        warnedOther.add(tool.declaration.name);
                        ctx.logger?.warn(
                          `MCP route ${tool.declaration.route.method} ` +
                            `${tool.declaration.route.path} answered with status ${status}, but ` +
                            'not with the result its response schema declares. Answer with that ' +
                            'result, or declare no response schema.',
                        );
                      },
                    );
                    controller.signal.throwIfAborted();
                    return result;
                  })(),
                  expired.promise,
                ]);
              } finally {
                try {
                  if (timer !== undefined) ctx.runtime.clearTimeout(timer);
                } finally {
                  clientSignal.removeEventListener('abort', onClientAbort);
                }
              }
            } catch (error) {
              // Cleanup failures are contained too: nothing may throw into the SDK.
              return (
                abortedResult ??
                toolError(
                  error instanceof UnusableArgumentError ? error.message : 'The tool failed.',
                )
              );
            }
          },
        );
      }
      return server;
    },
    {
      legacy: options.legacy,
      responseMode: 'json',
      ...(sdkLogger === undefined ? {} : { logger: sdkLogger }),
    },
  );
}
