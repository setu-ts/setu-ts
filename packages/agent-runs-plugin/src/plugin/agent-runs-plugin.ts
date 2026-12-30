import { AgentRunDefinitionError, CAPABILITIES, guardLogger } from '@setu-ts/common';
import type {
  AgentRunPendingApproval,
  IAgentRunStore,
  IIdempotencyService,
  ILogger,
  IPlugin,
  IPluginContext,
  IRequestContext,
  RegistryFactory,
  TimerHandle,
} from '@setu-ts/common';
import type { AgentRunContext } from '../definitions/define-agent-run.ts';
import { defineAgentRun } from '../definitions/define-agent-run.ts';
import type { AgentRunDefinition } from '../definitions/define-agent-run.ts';
import { loadAi } from '../runtime/ai-runtime.ts';
import { AgentRunService } from '../service/agent-run-service.ts';
import { VERSION } from '../version.ts';
import { errorLabel } from '../log/error-label.ts';
import { checks, definitionChecks, resolveOptions } from '../option-checks.ts';

/** Durable run storage, definitions and bounded execution settings. @since 0.12.0 */
export interface AgentRunsPluginOptions {
  /** Run store or registry factory; verified during registration. */
  readonly store: IAgentRunStore | RegistryFactory<IAgentRunStore>;
  /** Nonempty run definitions with unique names. */
  readonly definitions: readonly AgentRunDefinition[];
  /** Lease duration; renewed every third of this interval. */
  readonly leaseMs?: number;
  /** Grace margin before takeover, at most sixty seconds. */
  readonly maxClockSkewMs?: number;
  /** Automatic sweep interval; zero disables scheduling. */
  readonly sweepIntervalMs?: number;
  /** Maximum rows in each sweep query. */
  readonly sweepBatch?: number;
  /** Retention after a terminal transition. */
  readonly retentionMs?: number;
  /** Maximum chunk buffering interval. */
  readonly flushIntervalMs?: number;
  /** Chunk count that triggers a batch flush. */
  readonly flushChunks?: number;
  /** Retained delta budget per run. */
  readonly maxLogBytes?: number;
  /** Polling interval for cross-instance stream tails. */
  readonly pollIntervalMs?: number;
  /** Maximum UTF-8 byte length of the JSON input. */
  readonly maxInputBytes?: number;
  /** Takeovers after a holder stops without handing over before a run fails. @since 0.15.0 */
  readonly maxCrashes?: number;
  /** Optional host callback receiving detached execution promises. */
  readonly background?: (ctx: IRequestContext, work: Promise<void>) => void;
  /**
   * Optional host callback for a pending approval, called once by the
   * instance that stored it, after the approval is stored and its request
   * chunk is emitted. The callback is not awaited by the loop, and a throw
   * or rejection is logged once. `run.signal` is never aborted.
   * @since 0.15.0
   */
  readonly onApprovalPending?: (approval: AgentRunPendingApproval, run: AgentRunContext) => unknown;
}
/**
 * Register durable agent runs. The SDK loads once; storage is verified at startup.
 * @param options - Store, immutable definitions and bounds
 * @returns Single-instance plugin providing IAgentRunService
 * @throws {TypeError} For invalid options
 * @since 0.12.0
 */
export function AgentRunsPlugin(options: AgentRunsPluginOptions): IPlugin {
  const supplied = checks.required.object('options', options);
  const store = supplied.store;
  if (!store || (typeof store !== 'function' && typeof store.verify !== 'function'))
    throw new TypeError(
      "agent-runs-plugin: 'store' must be an IAgentRunStore or a registry factory.",
    );
  if (!Array.isArray(supplied.definitions) || supplied.definitions.length === 0)
    throw new TypeError(
      "agent-runs-plugin: 'definitions' must be a nonempty list of run definitions.",
    );
  const background = checks.func('background', supplied.background);
  const onApprovalPending = checks.func('onApprovalPending', supplied.onApprovalPending);
  const bounds = resolveOptions(supplied);
  const definitions = new Map<string, AgentRunDefinition>();
  for (const [index, entry] of supplied.definitions.entries()) {
    const definition = defineAgentRun(
      definitionChecks.required.object(`definitions[${index}]`, entry),
    );
    if (definitions.has(definition.name))
      throw new TypeError("agent-runs-plugin: 'definitions' must have unique names.");
    definitions.set(definition.name, definition);
  }
  return {
    name: 'agent-runs-plugin',
    version: VERSION,
    provides: [CAPABILITIES.AGENT_RUNS],
    dependencies: [CAPABILITIES.RUNTIME],
    optionalDependencies: [CAPABILITIES.LOGGER, CAPABILITIES.IDEMPOTENCY],
    async register(ctx: IPluginContext): Promise<void> {
      const named = [...definitions.values()].find(
        (definition) => (definition.transactionalTools?.length ?? 0) > 0,
      );
      let idempotency: IIdempotencyService | undefined;
      if (named !== undefined) {
        // `find` only matches a definition with at least one named tool.
        const tool = named.transactionalTools![0]!;
        const refusal = `Agent runs: definition '${named.name}' names '${tool}' in 'transactionalTools'. Register IdempotencyPlugin with a transactional store (transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } }, or register a scheduler) before this plugin.`;
        if (!ctx.services.has(CAPABILITIES.IDEMPOTENCY)) throw new TypeError(refusal);
        idempotency = ctx.services.get<IIdempotencyService>(CAPABILITIES.IDEMPOTENCY);
        if (idempotency.transactional !== true) throw new TypeError(refusal);
      }
      let timer: TimerHandle | undefined;
      // eslint-disable-next-line prefer-const -- Failed startup closes before service construction.
      let service: AgentRunService | undefined;
      ctx.lifecycle.onShutdown(async () => {
        if (timer !== undefined) ctx.runtime.clearInterval(timer);
        await service?.drain();
      });
      ctx.lifecycle.onClose(() => {
        if (timer !== undefined) ctx.runtime.clearInterval(timer);
        service?.close();
      });
      const resolvedStore =
        typeof store === 'function' ? await store.call(supplied, ctx.services) : store;
      await resolvedStore.verify();
      const ai = await loadAi();
      for (const definition of definitions.values())
        for (const [toolName, tool] of Object.entries(definition.tools ?? {})) {
          if (tool.inputSchema === undefined || tool.type === 'provider') continue;
          try {
            await ai.asSchema(tool.inputSchema).jsonSchema;
          } catch (cause) {
            const error = new AgentRunDefinitionError(
              `agent-runs-plugin: definition '${definition.name}' tool '${toolName}' has an inputSchema that cannot be described as JSON Schema.`,
            );
            error.cause = cause;
            throw error;
          }
        }
      const logger = ctx.services.has(CAPABILITIES.LOGGER)
        ? guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER))
        : undefined;
      service = new AgentRunService({
        store: resolvedStore,
        runtime: ctx.runtime,
        services: ctx.services,
        ...(idempotency === undefined ? {} : { idempotency }),
        ai,
        definitions,
        options: bounds,
        ...(background === undefined ? {} : { background }),
        ...(onApprovalPending === undefined ? {} : { onApprovalPending }),
        ...(logger === undefined ? {} : { logger }),
      });
      const registered = service;
      ctx.services.register(CAPABILITIES.AGENT_RUNS, registered);
      if (bounds.sweepIntervalMs > 0)
        timer = ctx.runtime.setInterval(() => {
          void registered.sweep().catch((error: unknown) => {
            logger?.warn('Agent run sweep failed.', {
              error: errorLabel(error),
            });
          });
        }, bounds.sweepIntervalMs);
    },
  };
}
