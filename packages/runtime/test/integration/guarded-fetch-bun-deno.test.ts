/**
 * The guarded fetch on Bun and Deno (plan M151 §6): cases 15–17 of the real
 * listener suite, run in a child process per runtime from
 * `test/fixtures/guarded-fetch-probe.ts`. Each arm runs only when its binary
 * is installed. The fixture is bundled first with the workspace packages
 * taken from source, so no build is needed.
 *
 * @module
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const source = fileURLToPath(new URL('../fixtures/guarded-fetch-probe.ts', import.meta.url));
const fixture = resolve(root, '.tmp/runtime-edge-server/guarded-fetch-probe.mjs');

/**
 * Bundles the fixture once: `@setu-ts/*` from each package's `src` (CI builds
 * no `dist`), other packages external at their resolved paths, so Bun and
 * Deno run one plain module.
 */
let bundled: Promise<unknown> | undefined;
function bundleFixture(): Promise<unknown> {
  bundled ??= mkdir(resolve(root, '.tmp/runtime-edge-server'), { recursive: true }).then(() =>
    build({
      entryPoints: [source],
      outfile: fixture,
      bundle: true,
      platform: 'node',
      format: 'esm',
      logLevel: 'silent',
      tsconfig: resolve(root, 'tsconfig.check.json'),
      plugins: [
        {
          name: 'source-workspace',
          setup(builder) {
            builder.onResolve({ filter: /^@setu-ts\// }, (args) => ({
              path: resolve(root, 'packages', args.path.slice('@setu-ts/'.length), 'src/index.ts'),
            }));
            builder.onResolve({ filter: /^[^./]/ }, async (args) => {
              if (args.pluginData === 'resolve-external') return undefined;
              if (args.path.startsWith('node:')) return { path: args.path, external: true };
              const dependency = await builder.resolve(args.path, {
                resolveDir: args.resolveDir,
                kind: args.kind,
                pluginData: 'resolve-external',
              });
              // An optional peer that is not installed stays a bare import; the
              // runtime's guarded loader reports it if it is ever reached.
              if (dependency.errors.length > 0) return { path: args.path, external: true };
              return { path: dependency.path, external: true };
            });
          },
        },
      ],
    }),
  );
  return bundled;
}

/** Whether a binary runs here. */
function installed(binary: string): boolean {
  return spawnSync(binary, ['--version'], { encoding: 'utf8' }).status === 0;
}

// Set to run the public HTTPS control on each runtime too (see
// guarded-fetch-public.test.ts, which runs it on Node).
const publicUrl = process.env['GUARDED_FETCH_PUBLIC_URL'] ?? '';
const publicArgs = publicUrl === '' ? [] : [publicUrl];

const runtimes = [
  { name: 'bun', command: 'bun', args: () => [fixture, ...publicArgs] },
  { name: 'deno', command: 'deno', args: () => ['run', '--allow-net', fixture, ...publicArgs] },
].filter((runtime) => installed(runtime.command));

describe.runIf(runtimes.length > 0).each(runtimes)('guarded fetch probe on $name', (runtime) => {
  it('refuses every internal target, reaches the trusted and classified controls, and refuses redirects and oversized bodies', async () => {
    await bundleFixture();
    let stdout = '';
    let stderr = '';
    await new Promise<string>((resolveOutput, reject) => {
      // The environment proxy is switched on and points at a closed port: a
      // guard that let the runtime route through it would never run its
      // lookup, so the internal targets would fail to connect instead of
      // being refused 'address', and the trusted origin would not be reached.
      const child: ChildProcess = spawn(runtime.command, runtime.args(), {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: 'http://127.0.0.1:9',
          http_proxy: 'http://127.0.0.1:9',
          HTTPS_PROXY: 'http://127.0.0.1:9',
          https_proxy: 'http://127.0.0.1:9',
          // An inherited NO_PROXY could exempt the probe's targets and hide a
          // bypass, so it is cleared.
          NO_PROXY: '',
          no_proxy: '',
        },
      });
      const timeout = setTimeout(() => {
        child.kill();
        reject(new Error(`${runtime.name} guarded-fetch probe exceeded 60 s: ${stderr}`));
      }, 60_000);
      child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      // `close`, not `exit`: `exit` can fire before stdout has been read to the end.
      child.on('close', (code) => {
        clearTimeout(timeout);
        if (code === 0) resolveOutput(stdout);
        else reject(new Error(`${runtime.name} probe exited ${code}: ${stderr}`));
      });
    });

    const lines = stdout.split('\n').filter((line) => line.startsWith('{'));
    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const byCase = new Map(records.map((record) => [String(record['case']), record]));
    expect(byCase.get('done')).toBeDefined();

    // The runtime services member exists and built a guarded fetch.
    expect(byCase.get('wiring')!['member']).toBe('function');

    // Every internal target refused with reason 'address', zero requests seen.
    for (const name of [
      'localhost',
      '127.0.0.1',
      '127.1',
      '0177.0.0.1',
      '0x7f.1',
      '2130706433',
      'ipv6-loopback',
      'mapped-loopback',
      'pinned-to-10.0.0.1',
    ]) {
      const record = byCase.get(name);
      expect(record, name).toBeDefined();
      expect(record!['refused'], name).toBe(true);
      expect(record!['reason'], name).toBe('address');
      expect(record!['saw'], name).toBe(0);
    }

    // Positive controls: the trusted origin and the classified seam reach
    // the listener — the address check refused the others.
    expect(byCase.get('trusted-origin')!['reached']).toBe(true);
    expect(byCase.get('trusted-origin')!['saw']).toBe(true);
    expect(byCase.get('decided-public')!['reached']).toBe(true);

    // A 302 is refused with the status; a 2 MiB chunked body is refused mid-stream.
    expect(byCase.get('redirect-302')!['refused']).toBe(true);
    expect(byCase.get('redirect-302')!['reason']).toBe('redirect');
    expect(byCase.get('redirect-302')!['status']).toBe(302);
    expect(byCase.get('two-mib-body')!['refused']).toBe(true);
    expect(byCase.get('two-mib-body')!['reason']).toBe('response-too-large');

    // A request body that never ends is stopped at the bound, sending nothing.
    expect(byCase.get('endless-body')!['timedOut']).toBe(true);
    expect(byCase.get('endless-body')!['saw']).toBe(0);

    // A one-mebibyte body of 64-byte chunks buffers whole: the slice yield
    // does not slow a many-chunk body past the bound.
    expect(byCase.get('many-chunk-body')!['sent']).toBe(true);
    expect(byCase.get('many-chunk-body')!['saw']).toBe(1);

    // A synchronously-pulling body cannot starve the bound, and an
    // unparseable URL is rejected with fixed text carrying nothing of the input.
    expect(byCase.get('sync-pull-body')!['timedOut']).toBe(true);
    expect(byCase.get('sync-pull-body')!['saw']).toBe(0);
    expect(byCase.get('invalid-url')!['typeError']).toBe(true);
    expect(byCase.get('invalid-url')!['clean']).toBe(true);
    expect(byCase.get('invalid-url')!['saw']).toBe(0);

    // A FormData body is sized up front, sent as one buffered multipart body
    // under the cap, and refused before anything is constructed over it.
    expect(byCase.get('form-data-under')!['sent']).toBe(true);
    expect(byCase.get('form-data-under')!['multipart']).toBe(true);
    expect(byCase.get('form-data-under')!['saw']).toBe(1);
    expect(byCase.get('form-data-caller-type')!['generated']).toBe(true);
    expect(byCase.get('form-data-caller-type')!['saw']).toBe(1);
    expect(byCase.get('form-data-over')!['refused']).toBe(true);
    expect(byCase.get('form-data-over')!['saw']).toBe(0);
    const exact = byCase.get('form-data-exact-cap')!;
    expect(exact).toMatchObject({
      sent: true,
      received: true,
      sawAt: 1,
      belowRefused: true,
      sawBelow: 0,
    });
    expect(exact['estimate']).toBeLessThanOrEqual(exact['encoded'] as number);

    // The public HTTPS control, when a URL was given: reached, TLS verified.
    if (publicUrl === '') {
      expect(byCase.has('public-https')).toBe(false);
    } else {
      const reached = byCase.get('public-https')!;
      expect(reached['status']).toBeGreaterThanOrEqual(200);
      expect(reached['status']).toBeLessThan(300);
      expect(reached['nonEmpty']).toBe(true);
    }
  }, 90_000);
});
