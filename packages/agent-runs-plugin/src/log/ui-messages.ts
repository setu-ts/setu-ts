import type {
  AgentRunApprovalRow,
  AgentRunEntryRow,
  AgentRunJson,
  AgentRunRow,
} from '@setu-ts/common';
import { live } from '../approvals/approvals.ts';

/** A JSON object being built as one UI message or one of its parts. */
type JsonRecord = Record<string, AgentRunJson>;

/** Whether a JSON value is a plain object. */
function isRecord(value: AgentRunJson): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A string field of a JSON object, or `undefined` when absent or not a string. */
function stringField(record: JsonRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

/** The part's `providerOptions` under the name its UI part uses, or nothing. */
function metadata(record: JsonRecord, name = 'providerMetadata'): JsonRecord {
  const value = record['providerOptions'];
  return value !== undefined && isRecord(value) ? { [name]: value } : {};
}

/** Whether a string parses as an HTTP, HTTPS or data URL. */
function isUrlString(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'data:';
  } catch {
    return false;
  }
}

/**
 * The UI `url` for file data: a URL string is kept, other data becomes a
 * `data:` URL. Tagged data keeps its `url`, `data` or inline `text` form.
 */
function fileUrl(data: AgentRunJson | undefined, mediaType: string): string | undefined {
  if (typeof data === 'string')
    return isUrlString(data) ? data : `data:${mediaType};base64,${data}`;
  if (data === undefined || !isRecord(data)) return undefined;
  const type = stringField(data, 'type');
  if (type === 'url') return stringField(data, 'url');
  if (type === 'data') return fileUrl(data['data'], mediaType);
  if (type === 'text') {
    const text = stringField(data, 'text');
    return text === undefined ? undefined : `data:${mediaType},${encodeURIComponent(text)}`;
  }
  return undefined;
}

/** A UI part with a `url` from a model file, reasoning-file or image part. */
function filePart(record: JsonRecord): JsonRecord | undefined {
  const image = record['type'] === 'image';
  const mediaType =
    stringField(record, 'mediaType') ?? (image ? 'image/*' : 'application/octet-stream');
  const url = fileUrl(record[image ? 'image' : 'data'], mediaType);
  if (url === undefined) return undefined;
  const filename = stringField(record, 'filename');
  return {
    type: image ? 'file' : record['type']!,
    mediaType,
    url,
    ...(filename === undefined ? {} : { filename }),
    ...metadata(record),
  };
}

/** The parts input messages and committed steps share, or `undefined` for another kind. */
function contentPart(record: JsonRecord, done: boolean): JsonRecord | undefined {
  switch (record['type']) {
    case 'text':
    case 'reasoning':
      return {
        type: record['type'],
        text: record['text']!,
        ...(done ? { state: 'done' } : {}),
        ...metadata(record),
      };
    case 'file':
    case 'image':
      return filePart(record);
    default:
      return undefined;
  }
}

/** A message's content as a list of parts; text alone is one text part. */
function contentOf(message: AgentRunJson): readonly JsonRecord[] {
  const content = isRecord(message) ? message['content'] : undefined;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

/** Leave out what has no UI form. */
function present(parts: readonly (JsonRecord | undefined)[]): JsonRecord[] {
  return parts.filter((part) => part !== undefined);
}

/** A stored tool result, reduced to the UI tool state it settles. */
type ToolResult =
  | { readonly kind: 'available'; readonly output: AgentRunJson }
  | { readonly kind: 'error'; readonly errorText: string }
  | { readonly kind: 'denied' };

/** The UI tool result a stored `tool-result` part settles. */
function resultOf(record: JsonRecord, kind: AgentRunEntryRow['kind']): ToolResult {
  const output = record['output'] as JsonRecord;
  const value = output['value'] ?? null;
  switch (output['type']) {
    case 'error-text':
    case 'error-json':
      // The texts of the stream: an error the model step reports can quote internals.
      return {
        kind: 'error',
        errorText: kind === 'model' ? 'Agent model call failed.' : 'Agent tool failed.',
      };
    case 'execution-denied':
      return { kind: 'denied' };
    default:
      return { kind: 'available', output: value };
  }
}

/** What is stored about one model entry and the tool calls it made. */
interface Step {
  readonly entry: AgentRunEntryRow;
  readonly approvals: readonly AgentRunApprovalRow[];
  readonly results: Map<string, { readonly result: ToolResult; readonly metadata: JsonRecord }>;
  /** Whether the run can still settle a call. */
  readonly live: boolean;
}

/** Add the tool results in an entry's messages to the step that made the calls. */
function collectResults(step: Step, entry: AgentRunEntryRow): void {
  for (const part of entry.messages.flatMap(contentOf))
    if (part['type'] === 'tool-result')
      step.results.set(part['toolCallId'] as string, {
        result: resultOf(part, entry.kind),
        metadata: metadata(part, 'resultProviderMetadata'),
      });
}

/**
 * The UI `approval` object for a decided approval row. Pending rows carry
 * only their id; rows made without a decision carry none.
 */
function approvalObject(approval: AgentRunApprovalRow): JsonRecord | undefined {
  if (approval.status === 'pending') return { id: approval.id };
  if (approval.decidedAt === null) return undefined;
  return {
    id: approval.id,
    approved: approval.status === 'approved',
    ...(approval.reason === null ? {} : { reason: approval.reason }),
  };
}

/** One stored `tool-call` part as a UI tool part. */
function toolPart(record: JsonRecord, step: Step): JsonRecord {
  const toolCallId = record['toolCallId'] as string;
  const settled = step.results.get(toolCallId);
  const row = step.approvals.find((approval) => approval.toolCallId === toolCallId);
  const waits = row?.status === 'pending' && step.live;
  const approval =
    row === undefined || (row.status === 'pending' && !waits) ? undefined : approvalObject(row);
  const base: JsonRecord = {
    type: `tool-${record['toolName'] as string}`,
    toolCallId,
    input: record['input'] ?? null,
    ...(typeof record['providerExecuted'] === 'boolean'
      ? { providerExecuted: record['providerExecuted'] }
      : {}),
    ...metadata(record, 'callProviderMetadata'),
    ...(approval === undefined ? {} : { approval }),
  };
  if (settled === undefined && step.live)
    return {
      ...base,
      state:
        approval === undefined
          ? 'input-available'
          : waits
            ? 'approval-requested'
            : 'approval-responded',
    };
  if (settled === undefined)
    return approval?.['approved'] === false
      ? { ...base, state: 'output-denied' }
      : { ...base, state: 'output-error', errorText: 'The run ended before this tool finished.' };
  if (settled.result.kind === 'denied') return { ...base, state: 'output-denied' };
  return {
    ...base,
    ...settled.metadata,
    ...(settled.result.kind === 'error'
      ? { state: 'output-error', errorText: settled.result.errorText }
      : { state: 'output-available', output: settled.result.output }),
  };
}

/** One assistant part of a committed model entry, in UI form. */
function assistantPart(record: JsonRecord, step: Step): JsonRecord | undefined {
  switch (record['type']) {
    case 'tool-call':
      return toolPart(record, step);
    case 'reasoning-file':
      return filePart(record);
    case 'custom':
      return { type: 'custom', kind: record['kind']!, ...metadata(record) };
    default:
      return contentPart(record, true);
  }
}

/**
 * Build the whole conversation as AI SDK UI messages: each input message
 * under id `<runId>:<index>`, then one assistant message with id `run.id`
 * holding every committed model entry, each opening with `step-start`.
 * A tool call's state comes from its stored result, its approval row, or
 * neither. Pure: it reads only the run, its entries and its approvals.
 * @param run - The run whose input starts the conversation
 * @param entries - Committed entries in stored order
 * @param approvals - All approval rows of the run
 * @returns The UI messages as persisted JSON
 * @internal
 */
export function uiMessages(
  run: AgentRunRow,
  entries: readonly AgentRunEntryRow[],
  approvals: readonly AgentRunApprovalRow[],
): readonly AgentRunJson[] {
  const messages: JsonRecord[] = run.input.map((message, index) => ({
    id: `${run.id}:${String(index)}`,
    role: (message as JsonRecord)['role']!,
    parts: present(contentOf(message).map((part) => contentPart(part, false))),
  }));
  // Call ids are matched within one step: a model may use the same id again.
  const steps: Step[] = [];
  for (const entry of entries) {
    if (entry.kind === 'model')
      steps.push({
        entry,
        approvals: approvals.filter((row) => row.seq === entry.seq),
        results: new Map(),
        live: live(run),
      });
    const step = steps.at(-1);
    if (step !== undefined) collectResults(step, entry);
  }
  if (steps.length === 0) return messages;
  const parts = steps.flatMap((step) => [
    { type: 'step-start' },
    ...present(step.entry.messages.flatMap(contentOf).map((part) => assistantPart(part, step))),
  ]);
  messages.push({ id: run.id, role: 'assistant', parts });
  return messages;
}
