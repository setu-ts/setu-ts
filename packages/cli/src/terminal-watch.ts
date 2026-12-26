/**
 * Notices that the terminal a question is asked on has gone away.
 *
 * Closing a terminal window reaches the process in several ways at once: a
 * `SIGHUP`, the end of its input, and an `EIO` error from the next raw-mode
 * change or write, thrown or emitted on the stream. Unhandled, the first of
 * those errors ends the process before the command has rolled back. The watch
 * holds a listener for all of them from the start of the run and reports the
 * loss once, and only for a question: a command that is already working when its
 * terminal goes away carries on, as it does without a prompt.
 *
 * Ctrl-D is not an end of input here: in raw mode it arrives as a key.
 *
 * @module
 */

/** The events the watch reads from the terminal's streams. */
export interface WatchedStream {
  on(event: 'error' | 'end' | 'close', listener: () => void): unknown;
}

/** What the question readers ask of the watch. */
export interface TerminalWatch {
  /**
   * Runs one question. A terminal lost during it, or already lost before it,
   * is reported.
   *
   * @param ask - Asks the question; not called when the terminal is gone
   * @param gone - The question's result when it is never asked
   * @returns The question's result
   */
  during<T>(ask: () => Promise<T>, gone: T): Promise<T>;
  /**
   * Touches the terminal, treating a thrown error as the terminal's loss.
   *
   * @param use - The raw-mode change or write
   */
  touch(use: () => unknown): void;
}

/**
 * Watches a terminal's two streams.
 *
 * @param input - The terminal input
 * @param output - The terminal output
 * @param onClosed - Called at most once, when a question loses its terminal
 * @returns The watch
 */
export function watchTerminal(
  input: WatchedStream,
  output: WatchedStream,
  onClosed: () => void,
): TerminalWatch {
  let gone = false;
  let reported = false;
  let asking = 0;
  const report = (): void => {
    if (reported || !gone || asking === 0) return;
    reported = true;
    onClosed();
  };
  const lose = (): void => {
    gone = true;
    report();
  };
  input.on('error', lose);
  input.on('end', lose);
  input.on('close', lose);
  output.on('error', lose);
  return {
    async during(ask, unanswered) {
      asking++;
      try {
        if (gone) {
          report();
          return unanswered;
        }
        return await ask();
      } finally {
        asking--;
      }
    },
    touch(use) {
      try {
        use();
      } catch {
        lose();
      }
    },
  };
}

/** A watch that notices nothing, for input that is not a terminal. */
export const UNWATCHED: TerminalWatch = {
  during: (ask) => ask(),
  touch: (use) => void use(),
};
