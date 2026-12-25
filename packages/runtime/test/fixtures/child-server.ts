/**
 * Starts a fixture server on each installed runtime, for proofs that need the
 * runtime's own HTTP server.
 *
 * @module
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { basename, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { unusedPort } from '../../../../test/node-helpers.ts';
import { bundleWithSources, installed } from './bundle-sources.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));

/** A runtime whose binary runs here. */
export interface Runtime {
  readonly name: 'node' | 'bun' | 'deno';
  readonly command: string;
  readonly args: readonly string[];
}

const ALL: readonly Runtime[] = [
  { name: 'node', command: process.execPath, args: [] },
  { name: 'bun', command: 'bun', args: [] },
  { name: 'deno', command: 'deno', args: ['run', '-A'] },
];

/** The runtimes installed on this machine. */
export const RUNTIMES: readonly Runtime[] = ALL.filter((runtime) => installed(runtime.command));

/** A running fixture server and the JSON lines it printed on either stream. */
export interface ChildServer {
  readonly port: number;
  readonly lines: Record<string, unknown>[];
  readonly child: ChildProcess;
}

const bundles = new Map<string, Promise<unknown>>();

/**
 * Starts a fixture that takes its port as the first argument and prints a JSON
 * line with `msg: 'ready'` once it listens.
 *
 * @param runtime - The runtime to run it on
 * @param fixture - The fixture's file URL
 * @param args - Further arguments
 * @returns The running server; the caller kills its `child`
 */
export async function startServer(
  runtime: Runtime,
  fixture: URL,
  ...args: string[]
): Promise<ChildServer> {
  const source = fileURLToPath(fixture);
  const outfile = resolve(root, `.tmp/runtime-edge-server/${basename(source, '.ts')}.mjs`);
  let bundle = bundles.get(source);
  if (bundle === undefined) {
    bundle = bundleWithSources(source, outfile);
    bundles.set(source, bundle);
  }
  await bundle;
  const port = await unusedPort();
  const child = spawn(runtime.command, [...runtime.args, outfile, String(port), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: Record<string, unknown>[] = [];
  await new Promise<void>((ready, failed) => {
    child.once('exit', () => failed(new Error(`${runtime.name} exited before listening`)));
    // A record written without a logger goes to stderr, so both are read.
    for (const output of [child.stdout, child.stderr]) {
      createInterface({ input: output }).on('line', (text) => {
        if (!text.startsWith('{')) return;
        const line = JSON.parse(text) as Record<string, unknown>;
        if (line['msg'] === 'ready') ready();
        else lines.push(line);
      });
    }
  });
  return { port, lines, child };
}
