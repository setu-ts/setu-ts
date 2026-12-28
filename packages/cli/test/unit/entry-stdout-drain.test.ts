import { spawn } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../test/node-helpers.ts';
import { REST_TEMPLATE } from '../../src/templates/rest.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';

/**
 * The `main.ts` the CLI renders for a standalone Node project.
 *
 * @returns Its contents
 */
function nodeEntry(): string {
  const files = projectFiles('svc', 'node', resolveHost(REST_TEMPLATE, 'node'));
  const main = files.find((file) => file.path === 'main.ts');
  expect(main).toBeDefined();
  return main?.contents ?? '';
}

/**
 * The stdout-drain function, cut out of the rendered entry itself — the test
 * exercises the bytes the template emits, not a copy that can drift.
 *
 * @param entry - The rendered entry
 * @returns The `flushOutput` source text
 */
function flushOutputSource(entry: string): string {
  const start = entry.indexOf('async function flushOutput(): Promise<void> {');
  expect(start).toBeGreaterThan(-1);
  const end = entry.indexOf('\n}\n', start);
  expect(end).toBeGreaterThan(start);
  return entry.slice(start, end + '\n}\n'.length);
}

/**
 * Writes the program the cases run: the template's own drain function, 3,000
 * long lines, and the exit the entry performs.
 *
 * @param root - The directory to write into
 * @param write - Writes one line: as a logger does, or straight to stdout
 * @returns The program's path
 */
async function writeProgram(root: string, write = 'console.log'): Promise<string> {
  const program =
    `${flushOutputSource(nodeEntry())}\n` +
    'for (let line = 0; line < 3000; line++) ' +
    `${write}('line ' + line + ' ' + 'x'.repeat(200) + '\\n');\n` +
    'await flushOutput();\n' +
    'process.exit(0);\n';
  const path = join(root, 'program.ts');
  await writeFile(path, program, 'utf8');
  return path;
}

/**
 * Runs the program and collects everything the pipe delivered before it ended.
 *
 * @param program - Path of the program to run
 * @param read - When, relative to spawn, the parent starts reading the pipe;
 *   `never` never reads; `closed` closes the parent's end immediately and
 *   `leaves` closes it after half a second
 * @returns The delivered output, the exit code and the wall-clock duration
 */
function runProgram(
  program: string,
  read: 'closed' | 'leaves' | 'never' | number,
): Promise<{ output: string; code: number | null; duration: number }> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(process.execPath, ['--experimental-transform-types', program], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    child.on('error', reject);
    const chunks: Buffer[] = [];
    if (read === 'closed') {
      // Close the parent's end at once: the child's writes meet a gone reader.
      child.stdout?.destroy();
    } else if (read === 'leaves') {
      setTimeout(() => child.stdout?.destroy(), 500);
    } else if (read === 'never') {
      // Nothing is attached and nothing is read: the pipe stays full, and the
      // wait's two-second bound is what must end the process.
    } else {
      // The reader starts `read` ms late; everything written before then sits
      // in the pipe and the child's own buffer until the parent consumes it.
      setTimeout(() => child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk)), read);
    }
    child.on('close', (code) => {
      resolve({
        output: Buffer.concat(chunks).toString('utf8'),
        code,
        duration: performance.now() - started,
      });
    });
  });
}

describe('the generated Node entry drains stdout before it exits', () => {
  it('delivers every line to a reader that starts a second late, and still exits 0', async () => {
    const root = await tempDir({ prefix: 'entry-drain-' });
    try {
      const run = await runProgram(await writeProgram(root), 1_000);
      expect(run.code, run.output.slice(-200)).toBe(0);
      expect((run.output.match(/line \d+/g) ?? []).length).toBe(3_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('exits 0 within 1.5 s when the reader is gone', async () => {
    const root = await tempDir({ prefix: 'entry-drain-' });
    try {
      const run = await runProgram(await writeProgram(root), 'closed');
      expect(run.code).toBe(0);
      expect(run.duration).toBeLessThan(1_500);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('exits 0 within 4 s when the reader never reads', async () => {
    const root = await tempDir({ prefix: 'entry-drain-' });
    try {
      const run = await runProgram(await writeProgram(root), 'never');
      expect(run.code).toBe(0);
      expect(run.duration).toBeLessThan(4_000);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('keeps exit code 0 when the reader goes away while raw writes are pending', async () => {
    const root = await tempDir({ prefix: 'entry-drain-' });
    try {
      const run = await runProgram(await writeProgram(root, 'process.stdout.write'), 'leaves');
      expect(run.code).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('logs a failed stop once when a second signal arrives during the wait', async () => {
    const entry = nodeEntry();
    const start = entry.indexOf('let stopRequested = false;');
    expect(start).toBeGreaterThan(-1);
    // The entry's own loop, between stand-ins for what the entry sets up around it.
    const loop = entry.slice(start, entry.indexOf('\n  }\n', start) + '\n  }\n'.length);
    const root = await tempDir({ prefix: 'entry-drain-' });
    const program = join(root, 'signals.ts');
    await writeFile(
      program,
      `${flushOutputSource(entry)}
type ILogger = { error(message: string): void };
const CAPABILITIES = { LOGGER: 'logger' };
const describeError = String;
const startup = Promise.resolve();
const listeners: (() => void)[] = [];
const runtime = {
  exit: (code: number) => process.exit(code),
  onSignal: (_signal: string, listener: () => void) => { listeners.push(listener); },
};
const failed = Promise.reject(new Error('hook failed'));
failed.catch(() => {});
const app = {
  services: {
    has: () => true,
    get: <T,>(_token: string) => ({ error: (message: string) => console.log(message) }) as T,
  },
  stop: () => failed,
};
{
${loop}
}
listeners[0]!();
listeners[1]!();
`,
      'utf8',
    );
    try {
      const run = await runProgram(program, 0);
      expect(run.code, run.output).toBe(1);
      expect(run.output.match(/Graceful shutdown failed/g)).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
