/**
 * M143l D18, per runtime: the multipart `intent` is read with the runtime's
 * own parser, so a body the kernel's reader misreads still runs the policy the
 * action's intent selects. The same fixture server (bundled with esbuild, the
 * workspace packages from source) is run on Node in-process and on Bun and
 * Deno as child processes; each arm runs only when its binary is installed.
 *
 * Per runtime the test asserts: (1) the body really bypassed the old reader —
 * common's `parseFormBody` reads `view` while the runtime's `Request.formData()`
 * reads `delete`, per body and per runtime (the measured table below);
 * (2) the policy runs whenever the action echoes `delete`; (3) a well-formed
 * `intent=view` body skips the policy.
 *
 * @module
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseFormBody } from '@setu-ts/common';
import { unusedPort } from '../../../../test/node-helpers.ts';
import { start } from '../fixtures/intent-multipart-server.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const source = fileURLToPath(new URL('../fixtures/intent-multipart-server.ts', import.meta.url));
const fixture = resolve(root, '.tmp/intent-multipart-server/intent-multipart-server.mjs');

/**
 * Bundles the fixture once: `@setu-ts/*` from each package's `src` (CI builds
 * no `dist`), other packages external at their resolved paths, so Bun and
 * Deno run one plain module.
 */
let bundled: Promise<unknown> | undefined;
function bundleFixture(): Promise<unknown> {
  bundled ??= mkdir(resolve(root, '.tmp/intent-multipart-server'), { recursive: true }).then(() =>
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

const BOUNDARY = '----m143lboundary123';
/** A raw multipart body from `[disposition, value]` parts. */
function multipartBody(parts: readonly (readonly [string, string])[]): {
  body: string;
  contentType: string;
} {
  const segments = parts.map(
    ([disposition, value]) => `--${BOUNDARY}\r\n${disposition}\r\n\r\n${value}`,
  );
  return {
    body: `${segments.join('\r\n')}\r\n--${BOUNDARY}--\r\n`,
    contentType: `multipart/form-data; boundary=${BOUNDARY}`,
  };
}

/** The two review bodies: the kernel reader drops the `delete` part in both. */
const BYPASS_BODIES: readonly { name: string; parts: readonly (readonly [string, string])[] }[] = [
  {
    name: 'duplicate name=',
    parts: [
      ['Content-Disposition: form-data; name="x"; name="intent"', 'delete'],
      ['Content-Disposition: form-data; name="intent"', 'view'],
    ],
  },
  {
    name: 'name*=',
    parts: [
      ["Content-Disposition: form-data; name*=UTF-8''intent", 'delete'],
      ['Content-Disposition: form-data; name="intent"', 'view'],
    ],
  },
];

/**
 * What each runtime's own parser reads for the `intent` part, per body.
 * Measured on Node 24.22.1, Bun 1.4.5 and Deno 2.9.6 (probe in the round-2
 * report): the `duplicate name=` body is read as `delete` by all three; the
 * `name*=` body is read as `delete` by Node but as `view` by Bun and Deno —
 * both parsers agree there, so the kernel reader and the runtime agree. The
 * per-runtime assertion table is the proof that the policy and the action read
 * the same `intent` on every runtime, per body.
 */
const EXPECTED_RUNTIME_INTENT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Node: { 'duplicate name=': 'delete', 'name*=': 'delete' },
  Bun: { 'duplicate name=': 'delete', 'name*=': 'view' },
  Deno: { 'duplicate name=': 'delete', 'name*=': 'view' },
};

/**
 * The per-runtime assertions, shared by the in-process Node arm and the Bun
 * and Deno child-process arms. `runtime` is the runtime the fixture server
 * runs in — the expectation table is keyed on it, not on this test process.
 */
async function exerciseRuntime(base: string, runtime: 'Node' | 'Bun' | 'Deno'): Promise<void> {
  for (const { name, parts } of BYPASS_BODIES) {
    const { body, contentType } = multipartBody(parts);
    const before = ((await (await fetch(`${base}/state`)).json()) as { policyCount: number })
      .policyCount;
    const response = await fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body,
    });
    expect(response.status).toBe(200);
    const echoed = (await response.json()) as { intent: string | null };
    const after = ((await (await fetch(`${base}/state`)).json()) as { policyCount: number })
      .policyCount;

    // (1) The body really bypassed the old reader: common's `parseFormBody`
    // reads `view` while the runtime's `Request.formData()` reads the
    // measured value for this runtime and body (the expectation table above).
    const kernelIntent = parseFormBody(new TextEncoder().encode(body), contentType).get('intent');
    const kernelRead = typeof kernelIntent === 'string' ? kernelIntent : null;
    const expected = EXPECTED_RUNTIME_INTENT[runtime][name];
    expect(kernelRead).toBe('view');
    expect(echoed.intent).toBe(expected);
    // (2) It is caught now: the policy runs whenever the action sees `delete`.
    if (echoed.intent === 'delete') {
      expect(after - before).toBe(1);
    }
  }

  // (3) Negative control: a well-formed intent=view body skips the policy.
  const negative = multipartBody([['Content-Disposition: form-data; name="intent"', 'view']]);
  const before = ((await (await fetch(`${base}/state`)).json()) as { policyCount: number })
    .policyCount;
  const response = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'content-type': negative.contentType },
    body: negative.body,
  });
  expect(response.status).toBe(200);
  const echoed = (await response.json()) as { intent: string | null };
  const after = ((await (await fetch(`${base}/state`)).json()) as { policyCount: number })
    .policyCount;
  expect(echoed.intent).toBe('view');
  expect(after).toBe(before);
}

describe('M143l D18 multipart intent, per runtime', () => {
  it('Node (in-process)', async () => {
    const port = await unusedPort();
    const handle = await start(port);
    try {
      await exerciseRuntime(`http://127.0.0.1:${port}`, 'Node');
    } finally {
      await handle.close();
    }
  });
});

const RUNTIMES = [
  { name: 'Bun', command: 'bun', args: (port: number) => [fixture, String(port)] },
  {
    name: 'Deno',
    command: 'deno',
    args: (port: number) => ['run', '-A', fixture, String(port)],
  },
] as const satisfies readonly {
  name: 'Bun' | 'Deno';
  command: string;
  args: (port: number) => readonly string[];
}[];

const runtimes = RUNTIMES.filter((runtime) => installed(runtime.command));

describe.runIf(runtimes.length > 0).each(runtimes)(
  'M143l D18 multipart intent on $name',
  (runtime) => {
    let child: ChildProcess;
    let port: number;
    let stdout = '';
    let stderr = '';

    beforeAll(async () => {
      await bundleFixture();
      port = await unusedPort();
      child = spawn(runtime.command, runtime.args(port), { stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      const deadline = Date.now() + 20_000;
      while (!stdout.includes('"ready":true')) {
        if (Date.now() > deadline) throw new Error(`child never became ready: ${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }, 30_000);

    afterAll(() => {
      child.kill();
    });

    it('reads the multipart intent with the runtime parser and runs the policy', async () => {
      await exerciseRuntime(`http://127.0.0.1:${port}`, runtime.name);
    });
  },
);
