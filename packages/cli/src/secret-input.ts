/** Reads one secret value: hidden in a terminal, whole from a pipe. @module */
import { addAbortSignal, type Readable, Writable } from 'node:stream';
import { createLineReader } from './terminal-line.ts';
import type { TerminalWatch } from './terminal-watch.ts';

/** The streams and hooks a secret is read through. */
export interface SecretInputOptions {
  /** Where the value is read from. */
  readonly input: Readable;
  /** Where the question is written in a terminal; never the value. */
  readonly output: Writable;
  /** Whether the input is an interactive terminal. */
  readonly terminal: boolean;
  /** Called when the user presses Ctrl+C at the question. */
  readonly onInterrupt: () => void;
  /** Notices the terminal closing during the question. */
  readonly watch?: TerminalWatch;
}

/**
 * Reads one value without showing it.
 *
 * In a terminal the question is written and the typed line is not echoed. A pasted text of
 * several lines is refused, because only its first line would be stored. Piped input is read
 * to its end as UTF-8, without its last line break, so a key of several lines arrives whole.
 *
 * @param options - The streams and the interrupt hook
 * @param message - The question
 * @param signal - Aborts the wait
 * @returns The value, or `null` when there is none
 * @throws {Error} When several lines are pasted, or piped input is not UTF-8 text
 */
export async function readSecretValue(
  options: SecretInputOptions,
  message: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!options.terminal) return await readPiped(options.input, signal);
  // The line reader's own output, which would show every key, goes nowhere.
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createLineReader({ ...options, output: nowhere });
  options.output.write(message);
  try {
    const value = await reader.read('', signal);
    if (value !== null) {
      // The lines of one paste arrive together: a second one is already waiting.
      const more = await Promise.race([
        reader.read('', signal),
        new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
      ]);
      if (typeof more === 'string') {
        throw new Error(
          'The pasted value has several lines, so nothing was changed. Pipe it instead: setu credentials set <NAME> < file',
        );
      }
    }
    return value;
  } finally {
    reader.close();
    options.output.write('\n');
  }
}

/** Reads a pipe to its end; an abort answers `null`. */
async function readPiped(input: Readable, signal?: AbortSignal): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  try {
    const stream = signal === undefined ? input : addAbortSignal(signal, input);
    for await (const chunk of stream)
      chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
  } catch (cause) {
    if (signal?.aborted === true) return null;
    throw cause;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new Error('The value on standard input is not UTF-8 text, so nothing was changed.');
  }
  return text.replace(/\r?\n$/, '');
}
