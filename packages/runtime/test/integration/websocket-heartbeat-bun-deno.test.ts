import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import NodeWebSocket from 'ws';
import { unusedPort } from '../../../../test/node-helpers.ts';
import { bundleWithSources, installed } from '../fixtures/bundle-sources.ts';

const source = fileURLToPath(new URL('../fixtures/websocket-heartbeat-server.ts', import.meta.url));
const fixture = resolve('.tmp/runtime-edge-server/websocket-heartbeat-server.mjs');
let bundle: Promise<unknown> | undefined;

for (const runtime of ['bun', 'deno'] as const) {
  it.runIf(installed(runtime))(
    `uses protocol heartbeats on ${runtime}`,
    async () => {
      bundle ??= bundleWithSources(source, fixture);
      await bundle;
      const port = await unusedPort();
      const args = [...(runtime === 'deno' ? ['run', '-A'] : []), fixture, String(port)];
      const child = spawn(runtime, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const exited = once(child, 'close');
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      const peers: NodeWebSocket[] = [];
      try {
        await expect
          .poll(() => [stdout, stderr].join('\n'), { timeout: 10_000 })
          .toContain('websocket ready');
        const url = `ws://127.0.0.1:${port}/ws`;
        const healthy = new NodeWebSocket(url);
        const silent = new NodeWebSocket(url, { autoPong: false });
        peers.push(healthy, silent);
        const messages: unknown[] = [];
        let pings = 0;
        healthy.on('message', (message) => void messages.push(message));
        healthy.on('ping', () => {
          pings++;
        });
        const done = once(silent, 'close', { signal: AbortSignal.timeout(8000) });
        const [code, reason] = await done;
        expect(code).toBe(1001);
        expect(String(reason)).toBe(
          runtime === 'bun' ? 'Idle timeout' : 'No response from ping frame.',
        );
        await delay(runtime === 'bun' ? 500 : 2200);
        expect(healthy.readyState).toBe(NodeWebSocket.OPEN);
        expect(pings).toBeGreaterThanOrEqual(2);
        expect(messages).toEqual([]);
      } finally {
        for (const peer of peers) peer.terminate();
        child.kill();
        await exited;
      }
    },
    25_000,
  );
}
