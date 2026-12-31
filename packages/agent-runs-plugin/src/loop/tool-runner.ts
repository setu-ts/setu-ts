import { httpStatusHintOf } from '@setu-ts/common';
import type { AgentRunJson, IIdempotencyService, IRuntimeServices } from '@setu-ts/common';
import type { ModelMessage, ToolExecutionOptions, ToolSet } from 'ai';
import type {
  AgentRunContext,
  AgentRunDefinition,
  AgentRunToolCall,
} from '../definitions/define-agent-run.ts';
import { json } from './messages.ts';
import { UnitOfWorkUnavailableError } from './unit-of-work-unavailable.ts';

/** Private marker preserves rollback and distinguishes application failures. @internal */
class ToolFailure extends Error {
  constructor(cause: unknown) {
    super('Agent tool failed.', { cause });
  }
}
/** A concurrent within holder stops execution for the next sweep. @internal */
export class ToolConflict extends Error {}
/** SHA-256 encodes the run, model entry index and call id without ambiguity. @internal */
export async function toolKey(
  runtime: IRuntimeServices,
  runId: string,
  entry: number,
  call: string,
): Promise<string> {
  const hash = await runtime.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify([runId, entry, call])),
  );
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
/** Validate SDK context via its public Standard Schema / Schema contracts. @internal */
async function contextFor(schema: unknown, value: unknown): Promise<unknown> {
  if (schema === undefined) return value;
  const actual: unknown = typeof schema === 'function' ? (schema as () => unknown)() : schema;
  if (!actual || typeof actual !== 'object') throw new TypeError('Invalid tool context schema.');
  const standard = (actual as { '~standard'?: { validate?: (value: unknown) => unknown } })[
    '~standard'
  ];
  if (standard?.validate) {
    const result = (await standard.validate(value)) as { value?: unknown; issues?: unknown };
    if (result.issues) throw new TypeError('Invalid tool context.');
    return result.value;
  }
  const validate = (actual as { validate?: (value: unknown) => unknown }).validate;
  if (validate) {
    const result = (await validate(value)) as { success: boolean; value?: unknown };
    if (!result.success) throw new TypeError('Invalid tool context.');
    return result.value;
  }
  const safeParse = (
    actual as { safeParseAsync?: (value: unknown) => Promise<{ success: boolean; data?: unknown }> }
  ).safeParseAsync;
  if (safeParse) {
    const result = await safeParse.call(actual, value);
    if (!result.success) throw new TypeError('Invalid tool context.');
    return result.data;
  }
  // SDK Schema.validate is optional: JSON Schema alone describes, rather
  // than validates, context (provider-utils safeValidateTypes semantics).
  if ('jsonSchema' in actual) return value;
  throw new TypeError('Tool context schema has no validator.');
}
/**
 * Build and validate the context for one tool call.
 * @param definition - Definition supplying `toolsContext`
 * @param tool - Tool whose `contextSchema` validates the built context
 * @param run - Server-owned run identity
 * @param call - Stable call identity, including its transaction scope
 * @returns The validated context for the tool, or `undefined` without one
 * @internal
 */
export async function buildToolContext(
  definition: AgentRunDefinition,
  tool: ToolSet[string],
  run: AgentRunContext,
  call: AgentRunToolCall,
): Promise<unknown> {
  const built = definition.toolsContext ? await definition.toolsContext(run, call) : undefined;
  return contextFor(tool.contextSchema, built?.[call.toolName]);
}
/**
 * The `call` handed to `toolsContext` for a tool without a transaction:
 * every member reads normally, but `unitOfWork` throws.
 */
function directCall(
  definition: AgentRunDefinition,
  key: string,
  call: { toolCallId: string; toolName: string },
): AgentRunToolCall {
  return {
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    idempotencyKey: key,
    get unitOfWork(): unknown {
      throw new UnitOfWorkUnavailableError(call.toolName, definition.name);
    },
  };
}

/** Execute one tool once; the caller decides whether a transaction wraps it. */
async function executeTool(
  definition: AgentRunDefinition,
  run: AgentRunContext,
  call: { toolCallId: string; toolName: string; value: unknown },
  history: ModelMessage[],
  toolCall: AgentRunToolCall,
): Promise<AgentRunJson> {
  const tools = definition.tools;
  const tool: ToolSet[string] | undefined =
    tools && Object.hasOwn(tools, call.toolName) ? tools[call.toolName] : undefined;
  if (!tool?.execute) throw new Error('Tool unavailable.');
  const context = await buildToolContext(definition, tool, run, toolCall);
  const options: ToolExecutionOptions<unknown> = {
    toolCallId: call.toolCallId,
    messages: history,
    abortSignal: run.signal,
    context,
  };
  // The deadline may have passed while the context was being built.
  run.signal.throwIfAborted();
  const produced: unknown = await tool.execute(call.value, options);
  let output: unknown = produced;
  if (produced !== null && typeof produced === 'object' && Symbol.asyncIterator in produced) {
    output = null;
    for await (const value of produced as AsyncIterable<unknown>) output = value;
  }
  run.signal.throwIfAborted();
  // Here, so that a result JSON cannot hold is an error of the tool.
  return json(output);
}

/**
 * Run a tool: named tools inside `within`, all others directly. Only tool
 * exceptions become model-visible error results. @internal
 */
export async function runTool(
  deps: { readonly idempotency?: IIdempotencyService; readonly ttlMs?: number },
  definition: AgentRunDefinition,
  run: AgentRunContext,
  key: string,
  call: { toolCallId: string; toolName: string; input: AgentRunJson; value: unknown },
  history: ModelMessage[],
): Promise<{ output: AgentRunJson; error: boolean; cause?: unknown }> {
  const transactional = definition.transactionalTools?.includes(call.toolName) ?? false;
  try {
    if (!transactional) {
      let output: AgentRunJson;
      try {
        output = await executeTool(
          definition,
          run,
          call,
          history,
          directCall(definition, key, call),
        );
      } catch (cause) {
        throw new ToolFailure(cause);
      }
      return { output, error: false };
    }
    const idempotency = deps.idempotency;
    if (idempotency === undefined)
      throw new Error(
        `agent-runs-plugin: definition '${definition.name}' names '${call.toolName}' in 'transactionalTools' but no idempotency service is available.`,
      );
    const result = await idempotency.within(
      {
        namespace: 'setu.agent-runs.tool',
        scope: JSON.stringify([run.tenantId, run.principalId ?? '']),
        key,
        fingerprint: { tool: call.toolName, input: call.input },
        ...(deps.ttlMs === undefined ? {} : { ttlMs: deps.ttlMs }),
      },
      async (unitOfWork: unknown) => {
        try {
          return await executeTool(definition, run, call, history, {
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            idempotencyKey: key,
            unitOfWork,
          });
        } catch (cause) {
          throw new ToolFailure(cause);
        }
      },
    );
    return { output: json(result.value), error: false };
  } catch (error) {
    if (error instanceof ToolFailure)
      return {
        output: 'Agent tool failed.',
        error: true,
        ...(error.cause === undefined ? {} : { cause: error.cause }),
      };
    if (httpStatusHintOf(error)?.status === 409) throw new ToolConflict();
    throw error;
  }
}
