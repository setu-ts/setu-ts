import type {
  AgentRunApprovalRow,
  AgentRunEntryRow,
  AgentRunJson,
  AgentRunRow,
} from '@setu-ts/common';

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

/** Provider metadata carried from a model part's `providerOptions`. */
function providerMetadata(record: JsonRecord): JsonRecord | undefined {
  const value = record['providerOptions'];
  return isRecord(value) ? value : undefined;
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

/** A `file` UI part from a model file part, or `undefined` with no URL form. */
function filePart(record: JsonRecord, fallbackMediaType: string): JsonRecord | undefined {
  const mediaType = stringField(record, 'mediaType') ?? fallbackMediaType;
  const url = fileUrl(record['data'], mediaType);
  if (url === undefined) return undefined;
  const filename = stringField(record, 'filename');
  const metadata = providerMetadata(record);
  return {
    type: 'file',
    mediaType,
    url,
    ...(filename === undefined ? {} : { filename }),
    ...(metadata === undefined ? {} : { providerMetadata: metadata }),
  };
}

/** A `reasoning-file` UI part from a model reasoning-file part. */
function reasoningFilePart(record: JsonRecord): JsonRecord | undefined {
  const mediaType = stringField(record, 'mediaType') ?? 'application/octet-stream';
  const url = fileUrl(record['data'], mediaType);
  if (url === undefined) return undefined;
  const metadata = providerMetadata(record);
  return {
    type: 'reasoning-file',
    mediaType,
    url,
    ...(metadata === undefined ? {} : { providerMetadata: metadata }),
  };
}

/** A `file` UI part from a model image part. */
function imagePart(record: JsonRecord): JsonRecord | undefined {
  const mediaType = stringField(record, 'mediaType') ?? 'image/*';
  const url = fileUrl(record['image'], mediaType);
  if (url === undefined) return undefined;
  const metadata = providerMetadata(record);
  return {
    type: 'file',
    mediaType,
    url,
    ...(metadata === undefined ? {} : { providerMetadata: metadata }),
  };
}

/** A text UI part, marked done when it comes from a committed step. */
function textPart(record: JsonRecord, done: boolean): JsonRecord | undefined {
  const text = stringField(record, 'text');
  if (text === undefined) return undefined;
  const metadata = providerMetadata(record);
  return {
    type: 'text',
    text,
    ...(done ? { state: 'done' } : {}),
    ...(metadata === undefined ? {} : { providerMetadata: metadata }),
  };
}

/** A reasoning UI part, marked done when it comes from a committed step. */
function reasoningPart(record: JsonRecord, done: boolean): JsonRecord | undefined {
  const text = stringField(record, 'text');
  if (text === undefined) return undefined;
  const metadata = providerMetadata(record);
  return {
    type: 'reasoning',
    text,
    ...(done ? { state: 'done' } : {}),
    ...(metadata === undefined ? {} : { providerMetadata: metadata }),
  };
}

/** One input message part in UI form, or `undefined` when it has none. */
function inputPart(record: JsonRecord): JsonRecord | undefined {
  switch (stringField(record, 'type')) {
    case 'text':
      return textPart(record, false);
    case 'reasoning':
      return reasoningPart(record, false);
    case 'file':
      return filePart(record, 'application/octet-stream');
    case 'image':
      return imagePart(record);
    default:
      return undefined;
  }
}

/** One original input message as a UI message with id `<runId>:<index>`. */
function inputMessage(runId: string, index: number, message: AgentRunJson): JsonRecord | undefined {
  if (!isRecord(message)) return undefined;
  const role = stringField(message, 'role');
  if (role !== 'user' && role !== 'assistant' && role !== 'system') return undefined;
  const content = message['content'];
  const parts: JsonRecord[] = [];
  if (typeof content === 'string') {
    const part = textPart({ type: 'text', text: content }, false);
    if (part !== undefined) parts.push(part);
  } else if (Array.isArray(content)) {
    for (const raw of content)
      if (isRecord(raw)) {
        const part = inputPart(raw);
        if (part !== undefined) parts.push(part);
      }
  }
  return { id: `${runId}:${String(index)}`, role, parts };
}

/** A stored tool result, reduced to the UI tool state it settles. */
type ToolResult =
  | { readonly kind: 'available'; readonly output: AgentRunJson }
  | { readonly kind: 'error'; readonly errorText: string }
  | { readonly kind: 'denied'; readonly reason?: string };

/** Error text for an error tool result, from its value. */
function errorTextOf(value: AgentRunJson | undefined): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value ?? null) ?? 'Tool call failed.';
}

/** The UI tool result a stored `tool-result` part settles. */
function resultOf(record: JsonRecord): ToolResult {
  const output = record['output'];
  if (!isRecord(output)) return { kind: 'available', output: output ?? null };
  switch (stringField(output, 'type')) {
    case 'json':
    case 'text':
    case 'content':
      return { kind: 'available', output: output['value'] ?? null };
    case 'error-text':
    case 'error-json':
      return { kind: 'error', errorText: errorTextOf(output['value']) };
    case 'execution-denied': {
      const reason = stringField(output, 'reason');
      return reason === undefined ? { kind: 'denied' } : { kind: 'denied', reason };
    }
    default:
      return { kind: 'available', output: output['value'] ?? null };
  }
}

/** What is stored about one model entry and the tool calls it made. */
interface Step {
  readonly entry: AgentRunEntryRow;
  readonly approvals: readonly AgentRunApprovalRow[];
  readonly results: Map<string, { readonly result: ToolResult; readonly metadata?: JsonRecord }>;
}

/** Add the tool results in an entry's messages to the step that made the calls. */
function collectResults(step: Step, entry: AgentRunEntryRow): void {
  for (const message of entry.messages) {
    if (!isRecord(message) || !Array.isArray(message['content'])) continue;
    for (const raw of message['content']) {
      if (!isRecord(raw) || stringField(raw, 'type') !== 'tool-result') continue;
      const toolCallId = stringField(raw, 'toolCallId');
      if (toolCallId === undefined || step.results.has(toolCallId)) continue;
      const metadata = providerMetadata(raw);
      step.results.set(toolCallId, {
        result: resultOf(raw),
        ...(metadata === undefined ? {} : { metadata }),
      });
    }
  }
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
function toolPart(record: JsonRecord, step: Step): JsonRecord | undefined {
  const toolCallId = stringField(record, 'toolCallId');
  const toolName = stringField(record, 'toolName');
  if (toolCallId === undefined || toolName === undefined) return undefined;
  const callMetadata = providerMetadata(record);
  const settled = step.results.get(toolCallId);
  const approval = step.approvals.find((row) => row.toolCallId === toolCallId);
  const decided = approval === undefined ? undefined : approvalObject(approval);
  const base: JsonRecord = {
    type: `tool-${toolName}`,
    toolCallId,
    input: record['input'] ?? null,
    ...(typeof record['providerExecuted'] === 'boolean'
      ? { providerExecuted: record['providerExecuted'] }
      : {}),
    ...(callMetadata === undefined ? {} : { callProviderMetadata: callMetadata }),
  };
  if (settled !== undefined) {
    const { result, metadata: resultPart } = settled;
    if (result.kind === 'available')
      return {
        ...base,
        state: 'output-available',
        output: result.output,
        ...(resultPart === undefined ? {} : { resultProviderMetadata: resultPart }),
        ...(approval?.status === 'approved' && decided !== undefined ? { approval: decided } : {}),
      };
    if (result.kind === 'error')
      return {
        ...base,
        state: 'output-error',
        errorText: result.errorText,
        ...(resultPart === undefined ? {} : { resultProviderMetadata: resultPart }),
        ...(approval?.status === 'approved' && decided !== undefined ? { approval: decided } : {}),
      };
    const reason = decided !== undefined ? decided['reason'] : result.reason;
    return {
      ...base,
      state: 'output-denied',
      approval: {
        id: approval?.id ?? toolCallId,
        approved: false,
        ...(typeof reason === 'string' ? { reason } : {}),
      },
    };
  }
  if (approval !== undefined && approval.status === 'pending')
    return { ...base, state: 'approval-requested', approval: { id: approval.id } };
  if (approval !== undefined && approval.decidedAt !== null && decided !== undefined)
    return { ...base, state: 'approval-responded', approval: decided };
  return { ...base, state: 'input-available' };
}

/** One assistant part of a committed model entry, in UI form. */
function assistantPart(record: JsonRecord, step: Step): JsonRecord | undefined {
  switch (stringField(record, 'type')) {
    case 'text':
      return textPart(record, true);
    case 'reasoning':
      return reasoningPart(record, true);
    case 'file':
      return filePart(record, 'application/octet-stream');
    case 'reasoning-file':
      return reasoningFilePart(record);
    case 'custom': {
      const kind = stringField(record, 'kind');
      if (kind === undefined) return undefined;
      const metadata = providerMetadata(record);
      return {
        type: 'custom',
        kind,
        ...(metadata === undefined ? {} : { providerMetadata: metadata }),
      };
    }
    case 'tool-call':
      return toolPart(record, step);
    default:
      return undefined;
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
  const messages: JsonRecord[] = [];
  run.input.forEach((message, index) => {
    const converted = inputMessage(run.id, index, message);
    if (converted !== undefined) messages.push(converted);
  });
  // Call ids are matched within one step: a model may use the same id again.
  const steps: Step[] = [];
  for (const entry of entries) {
    if (entry.kind === 'model')
      steps.push({
        entry,
        approvals: approvals.filter((row) => row.seq === entry.seq),
        results: new Map(),
      });
    const step = steps.at(-1);
    if (step !== undefined) collectResults(step, entry);
  }
  if (steps.length === 0) return messages;
  const parts: JsonRecord[] = [];
  for (const step of steps) {
    parts.push({ type: 'step-start' });
    for (const message of step.entry.messages) {
      if (!isRecord(message) || stringField(message, 'role') !== 'assistant') continue;
      const content = message['content'];
      const list = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        const part = isRecord(raw) ? assistantPart(raw, step) : undefined;
        if (part !== undefined) parts.push(part);
      }
    }
  }
  messages.push({ id: run.id, role: 'assistant', parts });
  return messages;
}
