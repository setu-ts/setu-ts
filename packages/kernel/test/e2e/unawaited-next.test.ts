/**
 * A rejected `next()` that nobody awaited stays within its request. The
 * application runs in a child process, so that the test sees the whole process.
 *
 * @module
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { unusedPort } from '../../../../test/node-helpers.ts';
import { bundleWithSources } from '../../../runtime/test/fixtures/bundle-sources.ts';

const FIXTURE = fileURLToPath(new URL('../fixtures/unawaited-next-child.ts', import.meta.url));

interface Child {
  readonly port: number;
  readonly child: ChildProcess;
}

const MODES = ['global', 'route', 'observed'] as const;

let running: Child | undefined;

afterEach(() => {
  running?.child.kill('SIGKILL');
  running = undefined;
});

/** Starts the fixture on its own port and waits for its ready line. */
async function start(mode: (typeof MODES)[number]): Promise<Child> {
  const outfile = fileURLToPath(
    new URL(`../../../../.tmp/kernel-child-apps/unawaited-next-${mode}.mjs`, import.meta.url),
  );
  await bundleWithSources(FIXTURE, outfile);
  const port = await unusedPort();
  const child = spawn(process.execPath, [outfile, String(port), mode], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ready = new Promise<void>((resolve, failed) => {
    child.once('exit', (code) =>
      failed(new Error(`the child ended before it was ready, code ${String(code)}`)),
    );
    for (const output of [child.stdout, child.stderr]) {
      createInterface({ input: output }).on('line', (line) => {
        if (line.includes('"msg":"ready"')) resolve();
      });
    }
  });
  // Known to the clean-up before it is ready, so a start that hangs is stopped too.
  const started = { port, child };
  running = started;
  await ready;
  return started;
}

describe.each(MODES)('a rejected next() that nobody awaited (%s middleware)', (mode) => {
  it('answers 500, and the next request 200', async () => {
    const server = await start(mode);
    const failed = await fetch(`http://127.0.0.1:${server.port}/answers/thrown`);
    expect(failed.status).toBe(500);
    const answered = await fetch(`http://127.0.0.1:${server.port}/answers/ok`);
    expect(answered.status).toBe(200);
    expect(await answered.text()).toBe('answered');
    // The process never ended: the rejection stayed within its request.
    expect(server.child.exitCode).toBeNull();
  }, 30_000);
});
