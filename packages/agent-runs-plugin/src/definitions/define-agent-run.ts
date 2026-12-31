import type { IPrincipal, IServiceRegistry } from '@setu-ts/common';
import { AgentRunDefinitionError, describeValueKind } from '@setu-ts/common';
import type { LanguageModel, ToolSet } from 'ai';
import { definitionChecks } from '../option-checks.ts';

/** Server-owned identity supplied on every model and tool call. @since 0.12.0 */
export interface AgentRunContext {
  /** Parent run id. */
  readonly runId: string;
  /** Persisted tenant id; the empty string denotes a tenant-less run. */
  readonly tenantId: string;
  /** Original authenticated subject, or null when absent. */
  readonly principalId: string | null;
  /** Application service registry available after a restart. */
  readonly services: IServiceRegistry;
  /** Abort signal for cancellation, fencing or the configured call deadline. */
  readonly signal: AbortSignal;
}
/** Stable key and transaction scope available to a tool context builder. @since 0.12.0 */
export interface AgentRunToolCall {
  /** SDK tool-call id. */
  readonly toolCallId: string;
  /** Application tool name. */
  readonly toolName: string;
  /** Stable SHA-256 key for this run, model entry and tool call. */
  readonly idempotencyKey: string;
  /**
   * Transaction scope supplied by the idempotency service, for a tool named
   * in the definition's `transactionalTools`. Reading it for any other tool
   * throws, because that tool runs without a transaction. It also throws
   * while a named tool's own `needsApproval` function is asked: when `toolsContext`
   * reads it then, that function gets no context.
   */
  readonly unitOfWork: unknown;
}
/** Durable server-side approval policy. @since 0.12.0 */
export interface AgentRunApprovalOptions {
  /**
   * Approval policy per tool name: always, or a predicate over the call input.
   * A tool's own `needsApproval` makes the call wait, unless an entry here
   * decides instead of it.
   */
  readonly tools: Readonly<
    Record<string, true | ((input: unknown, run: AgentRunContext) => boolean | Promise<boolean>)>
  >;
  /** Approval deadline duration; defaults to one day. */
  readonly timeoutMs?: number;
  /** Custom authorization predicate for an approval decision; only `true` allows. */
  readonly canDecide?: (
    principal: IPrincipal | undefined,
    run: AgentRunContext,
  ) => boolean | Promise<boolean>;
}
/** Immutable application definition for new and recovered runs. @since 0.12.0 */
export interface AgentRunDefinition {
  /** Unique definition name, stored on each run to find its definition on resume. */
  readonly name: string;
  /** Definition version stamped at creation. */
  readonly version: string;
  /** Older definition versions this release can resume. */
  readonly compatibleVersions?: readonly string[];
  /** Factory evaluated for every model call with persisted run identity. */
  readonly model: (run: AgentRunContext) => LanguageModel | Promise<LanguageModel>;
  /** Optional system prompt supplied on each model call. */
  readonly system?: string;
  /**
   * SDK tool definitions, each with an `execute`. A tool's own `needsApproval`
   * makes the call wait, unless an entry in `approval.tools` decides instead.
   */
  readonly tools?: ToolSet;
  /**
   * Tools that run in a database transaction. Such a tool gets
   * `call.unitOfWork`, and its writes commit together with its result, so a
   * resumed run never repeats it. The transaction holds a database connection
   * for as long as the tool runs, and needs IdempotencyPlugin with a
   * transactional store.
   *
   * Any other tool runs without a transaction and can run again, with the same
   * `call.idempotencyKey`, when the process stops before its result is stored.
   * An empty list is the same as none.
   * @since 0.15.0
   */
  readonly transactionalTools?: readonly string[];
  /** Builds context keyed by tool name from server identity and transaction scope. */
  readonly toolsContext?: (
    run: AgentRunContext,
    call: AgentRunToolCall,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Maximum model calls; defaults to twenty. */
  readonly maxSteps?: number;
  /** Required output-token bound supplied to the model. */
  readonly maxOutputTokens: number;
  /** Durable approval configuration. */
  readonly approval?: AgentRunApprovalOptions;
  /**
   * Who may read, list, stream, cancel or retry a run. Defaults to the principal that
   * started it; a run started without a principal is open to its tenant.
   * A refusal is the same 404 as a missing run.
   */
  readonly canAccess?: (
    principal: IPrincipal | undefined,
    run: AgentRunContext,
  ) => boolean | Promise<boolean>;
  /** Per-call deadlines and tool timeout recovery bounds. */
  readonly timeouts?: {
    /** Model deadline in milliseconds; a timeout fails the run. */
    readonly modelMs?: number;
    /**
     * Tool deadline in milliseconds; a timeout defers to sweep recovery. The check of a
     * tool's input and a function that decides on an approval each get the same time: a
     * check that takes longer is a tool error, such a function fails the run.
     */
    readonly toolMs?: number;
    /** Timed-out attempts per call before failure; defaults to 3, used only with toolMs. @since 0.12.0 */
    readonly toolAttempts?: number;
  };
}

const TIMEOUT_KEYS: readonly string[] = ['modelMs', 'toolMs', 'toolAttempts'];
const MAX_COUNT = 2_147_483_647;

/**
 * Validate and freeze a run definition, including its nested configuration.
 * @param definition - Application model, tools, approval policy and version
 * @returns A frozen snapshot
 * @throws {AgentRunDefinitionError} For invalid configuration
 * @since 0.12.0
 */
export function defineAgentRun(definition: AgentRunDefinition): AgentRunDefinition {
  const required = definitionChecks.required;
  const input = required.object('definition', definition);
  const system: unknown = input.system;
  // A prompt may be empty or end in a line break, so only its type is checked.
  if (system !== undefined && typeof system !== 'string')
    throw new AgentRunDefinitionError(
      `agent-runs-plugin: 'system' must be a string; received ${describeValueKind(system)}.`,
    );
  const compatibleVersions = definitionChecks.textList(
    'compatibleVersions',
    input.compatibleVersions,
  );
  const model = required.func('model', input.model);
  const toolsContext = definitionChecks.func('toolsContext', input.toolsContext);
  const canAccess = definitionChecks.func('canAccess', input.canAccess);
  const tools = readTools(input.tools);
  const transactionalTools = readTransactionalTools(input.transactionalTools, tools);
  const timeouts = readTimeouts(input.timeouts);
  const approval = readApproval(input.approval, tools);

  return Object.freeze({
    name: required.text('name', input.name),
    version: required.text('version', input.version),
    // Bound to the object that declares them: a class instance keeps its methods.
    model: model.bind(input),
    maxOutputTokens: required.number('maxOutputTokens', input.maxOutputTokens, {
      min: 1,
      max: MAX_COUNT,
      integer: true,
    }),
    maxSteps:
      definitionChecks.number('maxSteps', input.maxSteps, { min: 1, max: 1000, integer: true }) ??
      20,
    ...(system === undefined ? {} : { system }),
    ...(toolsContext === undefined ? {} : { toolsContext: toolsContext.bind(input) }),
    ...(canAccess === undefined ? {} : { canAccess: canAccess.bind(input) }),
    ...(compatibleVersions === undefined ? {} : { compatibleVersions }),
    ...(transactionalTools === undefined ? {} : { transactionalTools }),
    ...(tools === undefined ? {} : { tools }),
    ...(timeouts === undefined ? {} : { timeouts }),
    ...(approval === undefined ? {} : { approval }),
  });
}

function readTools(value: ToolSet | undefined): ToolSet | undefined {
  const tools = definitionChecks.object('tools', value);
  if (tools === undefined) return undefined;
  const copy = Object.entries(tools).map(([name, entry]) => {
    const tool = definitionChecks.required.object(`tools.${name}`, entry);
    const schema: unknown = tool.inputSchema;
    if (!schema || (typeof schema !== 'object' && typeof schema !== 'function'))
      throw new AgentRunDefinitionError(
        `agent-runs-plugin: 'tools.${name}.inputSchema' must be a schema; received ${describeValueKind(schema)}.`,
      );
    const execute = definitionChecks.required.func(`tools.${name}.execute`, tool.execute);
    // Read by name: a class may declare them as getters, which a spread leaves out.
    const { description, contextSchema, needsApproval } = tool;
    if (
      needsApproval !== undefined &&
      typeof needsApproval !== 'boolean' &&
      typeof needsApproval !== 'function'
    )
      throw new AgentRunDefinitionError(
        `agent-runs-plugin: 'tools.${name}.needsApproval' must be a boolean or a function; received ${describeValueKind(needsApproval)}.`,
      );
    return [
      name,
      Object.freeze({
        ...tool,
        inputSchema: schema,
        execute: execute.bind(tool),
        ...(description === undefined ? {} : { description }),
        ...(contextSchema === undefined ? {} : { contextSchema }),
        ...(needsApproval === undefined
          ? {}
          : {
              needsApproval:
                typeof needsApproval === 'function' ? needsApproval.bind(tool) : needsApproval,
            }),
      }),
    ];
  });
  return Object.freeze(Object.fromEntries(copy)) as ToolSet;
}

function readTransactionalTools(
  value: readonly string[] | undefined,
  tools: ToolSet | undefined,
): readonly string[] | undefined {
  const names = definitionChecks.textList('transactionalTools', value);
  if (names === undefined || names.length === 0) return undefined;
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name))
      throw new AgentRunDefinitionError(
        `agent-runs-plugin: 'transactionalTools' lists '${name}' more than once.`,
      );
    seen.add(name);
    if (!tools || !Object.hasOwn(tools, name))
      throw new AgentRunDefinitionError(
        `agent-runs-plugin: 'transactionalTools' names tool '${name}' that 'tools' does not define.`,
      );
  }
  return names;
}

function readTimeouts(value: AgentRunDefinition['timeouts']): AgentRunDefinition['timeouts'] {
  const timeouts = definitionChecks.object('timeouts', value);
  if (timeouts === undefined) return undefined;
  for (const key of Object.keys(timeouts))
    if (!TIMEOUT_KEYS.includes(key))
      throw new AgentRunDefinitionError(
        `agent-runs-plugin: 'timeouts.${key}' is not a known timeout; use modelMs, toolMs or toolAttempts.`,
      );
  const modelMs = definitionChecks.timerMs('timeouts.modelMs', timeouts.modelMs);
  const toolMs = definitionChecks.timerMs('timeouts.toolMs', timeouts.toolMs);
  const toolAttempts = definitionChecks.number('timeouts.toolAttempts', timeouts.toolAttempts, {
    min: 1,
    max: MAX_COUNT,
    integer: true,
  });
  return Object.freeze({
    ...(modelMs === undefined ? {} : { modelMs }),
    ...(toolMs === undefined ? {} : { toolMs }),
    ...(toolAttempts === undefined ? {} : { toolAttempts }),
  });
}

function readApproval(
  value: AgentRunApprovalOptions | undefined,
  tools: ToolSet | undefined,
): AgentRunApprovalOptions | undefined {
  const approval = definitionChecks.object('approval', value);
  if (approval === undefined) return undefined;
  const policies: AgentRunApprovalOptions['tools'] = definitionChecks.required.record(
    'approval.tools',
    approval.tools,
  );
  for (const [name, policy] of Object.entries(policies)) {
    if (!tools || !Object.hasOwn(tools, name))
      throw new AgentRunDefinitionError(
        `agent-runs-plugin: 'approval.tools.${name}' names a tool that 'tools' does not define.`,
      );
    if (policy !== true && typeof policy !== 'function')
      throw new AgentRunDefinitionError(
        `agent-runs-plugin: 'approval.tools.${name}' must be true or a function; received ${describeValueKind(policy)}.`,
      );
  }
  const timeoutMs = definitionChecks.number('approval.timeoutMs', approval.timeoutMs, {
    min: 1,
    max: 2_592_000_000,
    integer: true,
  });
  const canDecide = definitionChecks.func('approval.canDecide', approval.canDecide);
  return Object.freeze({
    tools: policies,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(canDecide === undefined ? {} : { canDecide: canDecide.bind(approval) }),
  });
}
