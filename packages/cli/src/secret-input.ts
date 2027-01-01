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

/** How long the terminal must stay quiet after the first line before the value is taken. */
const QUIET_MS = 200;

/** The same inside a paste, for a terminal whose end marker never arrives whole. */
const PASTE_QUIET_MS = 5_000;

/** Switches the terminal's bracketed paste on and off. */
const PASTE_ON = '\x1b[?2004h';
const PASTE_OFF = '\x1b[?2004l';

/** The markers a terminal wraps a pasted text in when bracketed paste is on. */
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/**
 * Notices keys that arrive after the first line: the rest of a pasted text, which may
 * come in later reads and may end without a line break. A bracketed paste is held
 * until its end marker, or until nothing arrived for {@linkcode PASTE_QUIET_MS};
 * without markers, the quiet wait applies as before.
 */
function watchForMore(input: Readable): { quiet(signal?: AbortSignal): Promise<boolean> } {
  let previous: string | undefined;
  let ended = false;
  let more = false;
  let pasting = false;
  let onPasteEnd: (() => void) | undefined;
  let onKey = (): void => {};
  input.on('keypress', (_text: string | undefined, key: { readonly sequence?: string }) => {
    if (key.sequence === PASTE_START) {
      pasting = true;
      onKey();
      return;
    }
    if (key.sequence === PASTE_END) {
      pasting = false;
      onPasteEnd?.();
      return;
    }
    const lineEnd = key.sequence === '\r' || key.sequence === '\n';
    // `\r\n` is one line end.
    const second = key.sequence === '\n' && previous === '\r';
    previous = key.sequence;
    if (second) return;
    if (!ended) ended = lineEnd;
    // Empty lines after the value are not part of it.
    else if (!lineEnd) more = true;
    onKey();
  });
  return {
    async quiet(signal) {
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
          onPasteEnd = undefined;
          onKey = () => {};
          input.off('end', done);
          input.off('close', done);
          resolve();
        };
        const arm = (): void => {
          timer = setTimeout(done, pasting ? PASTE_QUIET_MS : QUIET_MS);
        };
        onPasteEnd = done;
        // Every further key starts the wait again, so none of a paste reaches
        // the shell. Inside a bracketed paste the end marker ends the wait.
        onKey = () => {
          if (timer !== undefined) clearTimeout(timer);
          arm();
        };
        arm();
        input.once('end', done);
        input.once('close', done);
        signal?.addEventListener('abort', done, { once: true });
      });
      return !more;
    },
  };
}

/**
 * Reads one value without showing it.
 *
 * In a terminal the question is written and the typed line is not echoed, with bracketed
 * paste on for the read and off again on every ending. A pasted text of several lines is
 * refused, because only its first line would be stored, and the terminal is held until the
 * paste has ended, so no line of it runs in the shell. Piped input is read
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
  const paste = watchForMore(options.input);
  options.output.write(PASTE_ON);
  options.output.write(message);
  try {
    const value = await reader.read('', signal);
    const complete = value === null || (await paste.quiet(signal));
    if (signal?.aborted === true) return null;
    if (!complete)
      throw new Error(
        'The pasted value has several lines, so nothing was changed. Pipe it instead: setu credentials set <NAME> < file',
      );
    return value;
  } finally {
    reader.close();
    options.output.write(PASTE_OFF);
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
