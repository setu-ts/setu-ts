import type { AgentRunJson } from '@setu-ts/common';
import type { AgentRunDefinition } from '../definitions/define-agent-run.ts';
import type { AiRuntime } from '../runtime/ai-runtime.ts';

/** A pending call as extracted from a stored model entry. @internal */
export type PendingCall = {
  readonly toolCallId: string;
  readonly toolName: string;
  /** The raw JSON input the model produced, as stored. */
  readonly input: AgentRunJson;
};

/**
 * A pending call checked against its tool's schema: on success `value` is
 * what the schema produces from the raw input, on failure `cause` is why
 * the check failed. @internal
 */
export type CheckedCall =
  | {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: AgentRunJson;
      readonly ok: true;
      readonly value: unknown;
    }
  | {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: AgentRunJson;
      readonly ok: false;
      readonly cause: unknown;
    };

/**
 * Check each pending call once against its tool's `inputSchema`, validating
 * a copy so a validator cannot mutate the stored raw input. A call whose
 * tool is unknown, has no `inputSchema`, or whose schema has no validator
 * keeps the raw input as its value.
 * @param ai - The runtime supplying the SDK schema seam
 * @param definition - Definition supplying `tools`
 * @param pending - Pending calls in model-entry order
 * @returns One checked call per pending call, in the same order
 * @internal
 */
export async function checkInputs(
  ai: AiRuntime,
  definition: AgentRunDefinition,
  pending: readonly PendingCall[],
): Promise<CheckedCall[]> {
  const checked: CheckedCall[] = [];
  for (const call of pending) {
    const tools = definition.tools;
    const tool = tools && Object.hasOwn(tools, call.toolName) ? tools[call.toolName] : undefined;
    if (!tool || tool.inputSchema === undefined) {
      checked.push({ ...call, ok: true, value: call.input });
      continue;
    }
    const schema = ai.asSchema(tool.inputSchema);
    if (!schema.validate) {
      checked.push({ ...call, ok: true, value: call.input });
      continue;
    }
    try {
      const result = await schema.validate(structuredClone(call.input));
      checked.push(
        result.success
          ? { ...call, ok: true, value: result.value }
          : { ...call, ok: false, cause: result.error },
      );
    } catch (cause) {
      checked.push({ ...call, ok: false, cause });
    }
  }
  return checked;
}
