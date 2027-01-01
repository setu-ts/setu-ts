/**
 * The OpenTelemetry preload a generated Node project starts with (M131a X88-4).
 *
 * Node projects carry `instrumentation.mjs` and run it with `--import` in every
 * start script and in the production image, ahead of the application, so the
 * ESM loader hook is registered before a plugin's lazy driver import. Deno and
 * Bun carry neither. The generated preload must also start cleanly when
 * `@opentelemetry/instrumentation` is not installed, which is what lets every
 * Node project carry it.
 *
 * @module
 */
import type { InstrumentationKind } from '@setu-ts/telemetry-plugin';
import { execFile } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import * as nodePath from 'node:path';
import { promisify } from 'node:util';
import { tempDir } from '../../../../test/node-helpers.ts';
import { describe, expect, it } from 'vitest';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { runCli } from '../../src/cli.ts';
import { NODE_START_BUILD_CHECK } from '../../src/templates/project-files.ts';
import {
  TELEMETRY_HOOK_MODULES,
  TELEMETRY_PRELOAD_CONTENTS,
  TELEMETRY_PRELOAD_FLAG,
  TELEMETRY_PRELOAD_PATH,
} from '../../src/templates/telemetry-preload.ts';

const run = promisify(execFile);

function harness() {
  const fs = createFakeFs();
  return {
    fs,
    run: (args: readonly string[]) =>
      runCli(args, { fs, cwd: '/work', now: () => 0, log: () => {}, error: () => {} }),
    exists: (path: string): boolean => {
      try {
        fs.read(path);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function scripts(h: ReturnType<typeof harness>, path: string): Record<string, string> {
  return (JSON.parse(h.fs.read(path)) as { scripts: Record<string, string> }).scripts;
}

it('V12-47 scopes the hook to the instrumentation module table', () => {
  const modules = {
    http: ['http', 'https'],
    fetch: [],
    ioredis: ['ioredis'],
    redis: ['redis', '@redis/client', '@node-redis/client'],
    amqplib: ['amqplib'],
    kafkajs: ['kafkajs'],
    pg: [],
    mysql2: [],
    mongodb: [],
  } satisfies Record<InstrumentationKind, readonly string[]>;
  expect(TELEMETRY_HOOK_MODULES).toEqual(Object.values(modules).flat());
  expect(TELEMETRY_PRELOAD_CONTENTS).toContain('data: {\n        include: [');
  for (const name of TELEMETRY_HOOK_MODULES)
    expect(TELEMETRY_PRELOAD_CONTENTS).toContain(`'${name}',`);
});

describe('the OpenTelemetry preload (M131a X88-4)', () => {
  it('a Node project carries the preload and runs it before the application', async () => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node'])).toBe(0);
    expect(h.fs.read(`/work/svc/${TELEMETRY_PRELOAD_PATH}`)).toBe(TELEMETRY_PRELOAD_CONTENTS);
    const s = scripts(h, '/work/svc/package.json');
    expect(s['start']).toBe(
      `${NODE_START_BUILD_CHECK} && node --import "data:text/javascript,process.env.NODE_ENV??='production'" ${TELEMETRY_PRELOAD_FLAG} --env-file-if-exists=.env --env-file-if-exists=.env.local --enable-source-maps dist/main.js`,
    );
    expect(s['start:dev']).toBe(
      `tsx watch ${TELEMETRY_PRELOAD_FLAG} --env-file-if-exists=.env --env-file-if-exists=.env.local main.ts`,
    );
    expect(s['start:debug']).toBe(
      `node ${TELEMETRY_PRELOAD_FLAG} --env-file-if-exists=.env --env-file-if-exists=.env.local --inspect --import tsx main.ts`,
    );
    const dockerfile = h.fs.read('/work/svc/Dockerfile');
    expect(dockerfile).toContain(`COPY --from=build /srv/${TELEMETRY_PRELOAD_PATH} ./`);
    expect(dockerfile).toContain(
      `CMD ["node", "--import", "./${TELEMETRY_PRELOAD_PATH}", "--enable-source-maps", "dist/main.js"]`,
    );
  });

  it('a workspace member image copies the member preload', async () => {
    const h = harness();
    expect(await h.run(['new', 'ws', '--workspace', '--runtime', 'node'])).toBe(0);
    expect(await h.run(['generate', 'app', 'svc', '--dir', '/work/ws'])).toBe(0);
    expect(h.exists(`/work/ws/apps/svc/${TELEMETRY_PRELOAD_PATH}`)).toBe(true);
    const dockerfile = h.fs.read('/work/ws/docker/Dockerfile');
    expect(dockerfile).toContain(
      `COPY --from=build /srv/apps/\${MEMBER}/${TELEMETRY_PRELOAD_PATH} ./`,
    );
    expect(dockerfile).toContain(`"--import", "./${TELEMETRY_PRELOAD_PATH}"`);
  });

  it.each(['bun', 'deno'] as const)('a %s project carries neither file nor flag', async (rt) => {
    const h = harness();
    expect(await h.run(['new', 'svc', '--template', 'microservice', '--runtime', rt])).toBe(0);
    expect(h.exists(`/work/svc/${TELEMETRY_PRELOAD_PATH}`)).toBe(false);
    const manifest = h.fs.read(`/work/svc/${rt === 'deno' ? 'deno.json' : 'package.json'}`);
    expect(manifest).not.toContain(TELEMETRY_PRELOAD_PATH);
  });

  it('registers the hook once, on the main thread, however many workers start', async () => {
    const dir = await tempDir({ prefix: 'setu-preload-' });
    try {
      // A stand-in for the instrumentation's hook that records each registration.
      const hook = nodePath.join(dir, 'node_modules/@opentelemetry/instrumentation');
      await nodeFs.mkdir(hook, { recursive: true });
      await nodeFs.writeFile(
        nodePath.join(hook, 'package.json'),
        '{ "name": "@opentelemetry/instrumentation", "type": "module" }\n',
      );
      await nodeFs.writeFile(
        nodePath.join(hook, 'hook.mjs'),
        `import { appendFileSync } from 'node:fs';
export function initialize(data) {
  appendFileSync(${JSON.stringify(nodePath.join(dir, 'hooks.log'))}, data.include.join(' ') + '\\n');
}
`,
      );
      await nodeFs.writeFile(
        nodePath.join(dir, TELEMETRY_PRELOAD_PATH),
        TELEMETRY_PRELOAD_CONTENTS,
      );
      await nodeFs.writeFile(nodePath.join(dir, 'worker.mjs'), '');
      await nodeFs.writeFile(
        nodePath.join(dir, 'main.mjs'),
        `import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
for (let i = 0; i < 2; i += 1)
  await once(new Worker(new URL('./worker.mjs', import.meta.url)), 'exit');
console.log('started');
`,
      );
      const { stdout } = await run(
        process.execPath,
        ['--import', `./${TELEMETRY_PRELOAD_PATH}`, 'main.mjs'],
        { cwd: dir },
      );
      expect(stdout.trim()).toBe('started');
      const registrations = await nodeFs.readFile(nodePath.join(dir, 'hooks.log'), 'utf8');
      expect(registrations).toBe(`${TELEMETRY_HOOK_MODULES.join(' ')}\n`);
    } finally {
      await nodeFs.rm(dir, { recursive: true, force: true });
    }
  });

  it('starts cleanly without the instrumentation package, in worker threads too', async () => {
    const dir = await tempDir({ prefix: 'setu-preload-' });
    try {
      await nodeFs.writeFile(
        nodePath.join(dir, TELEMETRY_PRELOAD_PATH),
        TELEMETRY_PRELOAD_CONTENTS,
      );
      await nodeFs.writeFile(nodePath.join(dir, 'worker.mjs'), "console.log('worker');\n");
      await nodeFs.writeFile(
        nodePath.join(dir, 'main.mjs'),
        `import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
const [code] = await once(new Worker(new URL('./worker.mjs', import.meta.url)), 'exit');
console.log('started', code);
`,
      );
      const { stdout, stderr } = await run(
        process.execPath,
        ['--import', `./${TELEMETRY_PRELOAD_PATH}`, 'main.mjs'],
        { cwd: dir },
      );
      expect(stdout.trim()).toBe('worker\nstarted 0');
      expect(stderr).toBe('');
    } finally {
      await nodeFs.rm(dir, { recursive: true, force: true });
    }
  });
});
