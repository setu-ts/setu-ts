/** Bounded response reading and the complete route-to-tool result table. @module */
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { CompiledTool } from '../compile/compile-tools.ts';
import { isRecord } from '../options.ts';

/** A fixed error result; internal exceptions never become SDK callback errors. */
export function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

/** Header the idempotency plugin sets on a stored answer replayed to the caller. */
const REPLAYED_HEADER = 'Idempotent-Replayed';
/** Text appended to a successful result whose answer was replayed. */
const REPLAYED_TEXT =
  'This is the stored answer of an earlier identical call. Nothing ran this time.';
/** Result `_meta` key marking a replayed answer. */
const REPLAYED_META_KEY = 'setu-ts.dev/replayed';

/**
 * Marks a result as a replay of a stored answer.
 *
 * @param result - The result to mark
 * @param replayed - Whether the inner response carried the replay header
 * @returns The result with a replay note and `_meta`, or the result unchanged
 */
function markReplayed(result: CallToolResult, replayed: boolean): CallToolResult {
  if (!replayed) return result;
  return {
    ...result,
    content: [...result.content, { type: 'text', text: REPLAYED_TEXT }],
    _meta: { [REPLAYED_META_KEY]: true },
  };
}

/** The answer for a call that succeeded with a result this plugin cannot pass on. */
function undeliverable(status: number, replayed: boolean): CallToolResult {
  return markReplayed(
    toolError(
      `The call succeeded with status ${status}, but its result cannot be delivered. Do not repeat it.`,
    ),
    replayed,
  );
}

/**
 * Maps an inner response without following redirects or exposing server errors.
 *
 * A tool with an output schema must answer with structured content. A call that
 * succeeded in any other way is answered with an error that says it succeeded, so
 * the caller does not repeat it.
 *
 * @param onOtherSuccess - Called with the status of such a call
 */
export async function mapResult(
  response: Response,
  tool: CompiledTool,
  maxResultBytes: number,
  signal: AbortSignal,
  onOtherSuccess?: (status: number) => void,
): Promise<CallToolResult> {
  const replayed = response.headers.get(REPLAYED_HEADER) === 'true';
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader !== undefined) {
    const cancel = (): void => {
      // Cancellation must not throw from the signal listener or expose a source error.
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      signal.throwIfAborted();
      while (true) {
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maxResultBytes) {
          await reader.cancel();
          return response.ok
            ? undeliverable(response.status, replayed)
            : markReplayed(toolError('The tool result is too large.'), replayed);
        }
        chunks.push(chunk.value);
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  }
  signal.throwIfAborted();
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  const status = response.status;
  if (status >= 500) return markReplayed(toolError('The tool failed.'), replayed);
  if (status >= 300 && status < 400)
    return markReplayed(
      toolError('The tool answered with a redirect, which is not followed.'),
      replayed,
    );
  const media = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const json = media === 'application/json' || media.endsWith('+json');
  let value: unknown;
  if (json && text.length > 0) {
    try {
      value = JSON.parse(text);
    } catch {
      if (status < 400) return undeliverable(status, replayed);
      return markReplayed(toolError(`The request was refused (${status}).`), replayed);
    }
  }
  if (status >= 400) {
    if (json && isRecord(value)) {
      const title =
        typeof value.title === 'string'
          ? value.title
          : typeof value.error === 'string'
            ? value.error
            : undefined;
      if (title !== undefined) {
        let message = title + (typeof value.detail === 'string' ? `: ${value.detail}` : '');
        if (Array.isArray(value.errors))
          for (const error of value.errors) {
            if (
              isRecord(error) &&
              typeof error.field === 'string' &&
              typeof error.message === 'string'
            )
              message += `\n${error.field}: ${error.message}`;
          }
        return markReplayed(toolError(message), replayed);
      }
    }
    return markReplayed(toolError(`The request was refused (${status}).`), replayed);
  }
  if (tool.outputSchema !== undefined) {
    if (
      status !== tool.outputStatus ||
      !isRecord(value) ||
      !tool.outputValidator!.safeParse(value).success
    ) {
      // The store may keep only the status of an answer, so the route is not at fault here.
      if (replayed && text.length === 0) return undeliverable(status, replayed);
      onOtherSuccess?.(status);
      return markReplayed(
        toolError(
          `The call succeeded with status ${status}, but not with the result this tool declares. Do not repeat it.`,
        ),
        replayed,
      );
    }
    return markReplayed(
      { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value },
      replayed,
    );
  }
  if (text.length === 0) return markReplayed({ content: [{ type: 'text', text: '' }] }, replayed);
  if (json)
    return markReplayed({ content: [{ type: 'text', text: JSON.stringify(value) }] }, replayed);
  if (media.startsWith('text/'))
    return markReplayed({ content: [{ type: 'text', text }] }, replayed);
  return undeliverable(status, replayed);
}
