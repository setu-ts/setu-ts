/**
 * The stdout-drain wait the generated Node entries install before every exit.
 *
 * On Node, writes to a piped stdout are asynchronous, and `runtime.exit()` ends
 * the process with whatever is still buffered undelivered: a reader that starts
 * late receives only what the pipe buffer already holds. The wait races the
 * callback of an empty write against a two-second bound, so a closed pipe (the
 * write callback fires with the error) and a reader that never reads (the
 * timeout) both end it. It never rejects, and its `error` listener keeps a write
 * that fails during the wait from ending the process with another exit code.
 *
 * The process now lives on while it waits, so the entries also ignore a second
 * stop signal: it would log a failed stop twice.
 *
 * Deno and Bun renders never carry it: their output stays byte-identical, and
 * this is a Node pipe behaviour.
 *
 * @module
 */

/**
 * The `flushOutput` function a Node entry defines once, near the top of the
 * file, and awaits immediately before every `runtime.exit()` that ends the
 * program. Rendered with the blank line that separates it from the text around
 * it, so an insertion site composes as `…;\n\n${NODE_FLUSH_BLOCK}<next>`.
 */
export const NODE_FLUSH_BLOCK = `// On Node, exit() drops output still queued for a pipe, so give stdout up to 2 s to drain.
async function flushOutput(): Promise<void> {
  process.stdout.on('error', () => {});
  await Promise.race([
    new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  ]).catch(() => {});
}

`;

/**
 * One awaited wait, indented to the exit it precedes.
 *
 * @param indent - The spaces before the exit statement the wait precedes
 * @returns The wait line, terminated
 */
export function flushWaitLine(indent: number): string {
  return `${' '.repeat(indent)}await flushOutput();\n`;
}

/**
 * The declaration that precedes the signal loop of a Node entry.
 *
 * @param indent - The spaces before the loop
 * @returns The declaration line, terminated
 */
export function stopRequestedLine(indent: number): string {
  return `${' '.repeat(indent)}let stopRequested = false;\n`;
}

/**
 * The lines that open a Node entry's signal listener, so only the first signal stops it.
 *
 * @param indent - The spaces before the listener's statements
 * @returns The two lines, terminated
 */
export function firstSignalLines(indent: number): string {
  const spaces = ' '.repeat(indent);
  return `${spaces}if (stopRequested) return;\n${spaces}stopRequested = true;\n`;
}

/**
 * Turns the current `dev.ts` render back into the bytes the CLI wrote before
 * the wait existed, so `setu adopt` keeps recognising files those releases
 * wrote. Its exit callbacks were already `async` before this change, so only
 * the function and the awaited waits are removed.
 *
 * @param source - The current render of `dev.ts`
 * @returns The render without the function, the waits and the second-signal guard
 */
export function withoutFlushWait(source: string): string {
  return source
    .replace(
      /\/\/ On Node, exit\(\) drops output still queued for a pipe, so give stdout up to 2 s to drain\.\nasync function flushOutput\(\): Promise<void> \{\n(?:.*\n)*?\}\n\n/,
      '',
    )
    .replaceAll(
      /^[ \t]*(?:await flushOutput\(\)|let stopRequested = false|if \(stopRequested\) return|stopRequested = true);\n/gm,
      '',
    );
}

/**
 * The inverse for the Node socket and devtool entries, where this change also
 * made the two exit callbacks `async` so they could await the wait: the files
 * earlier releases wrote carry the callbacks without it, so recognition of
 * those files removes the wait AND the keyword.
 *
 * @param source - The current render of a socket or devtool entry
 * @returns The render as it was written before this change
 */
export function withoutFlushWaitAndAsyncCatch(source: string): string {
  return withoutFlushWait(source)
    .replace(
      'const startup = boot().catch(async (error: unknown) => {',
      'const startup = boot().catch((error: unknown) => {',
    )
    .replace(
      '        .catch(async (error: unknown) => {\n          if (logger !== undefined) logger.error',
      '        .catch((error: unknown) => {\n          if (logger !== undefined) logger.error',
    );
}
