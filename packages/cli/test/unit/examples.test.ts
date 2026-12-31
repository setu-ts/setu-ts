import { cliInvocation } from '../../src/templates/project-files.ts';
import { access, readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../../src/cli.ts';
import type { CliDependencies } from '../../src/cli.ts';
import { createArgs } from '../../../create/src/index.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import {
  CONSOLE_DEMO_EXAMPLES,
  EXAMPLES,
  EXAMPLES_NEEDING_ENV,
  EXCLUDED_EXAMPLES,
  exampleTemplate,
} from '../../src/examples/catalog.ts';
import { EXAMPLE_MANIFEST } from '../../src/examples/manifest.ts';
import { examplePaths, FETCH_TIMEOUT_MS, runExampleNew } from '../../src/examples/new.ts';
import { parseArgs } from '../../src/args.ts';
import {
  exampleTsconfig,
  rewriteExamplePackage,
  rewriteExampleReadme,
  rewriteExampleSource,
  rewriteSmokeHelper,
} from '../../src/examples/rewrite.ts';
import { VERSION } from '../../src/version.ts';

const root = new URL('../../../../', import.meta.url);

it('X93-8 example new defers missing cards until install', async () => {
  const h = harness();
  expect(await h.run(['new', 'demo', '--example', 'minimal', '--agents'])).toBe(0);
  expect(h.err.lines).toEqual([
    `agent cards resolve after \`npm install\`; then run \`${cliInvocation('node')} agents --check --strict\``,
  ]);
});
const repositoryFetch: typeof fetch = async (input) => {
  const path = String(input).split(`/v${VERSION}/`)[1];
  return new Response(await readFile(new URL(path, root)));
};
function harness(
  seed: Readonly<Record<string, string>> = {},
  fetchFile: typeof fetch | null = repositoryFetch,
) {
  const fs = createFakeFs(seed);
  const out = createRecorder();
  const err = createRecorder();
  return {
    fs,
    out,
    err,
    run: (args: readonly string[], extra: Partial<CliDependencies> = {}) =>
      runCli(args, {
        fs,
        cwd: '/work',
        now: () => 0,
        log: out.sink,
        error: err.sink,
        ...(fetchFile === null ? {} : { fetch: fetchFile }),
        ...extra,
      }),
  };
}
afterEach(() => vi.unstubAllGlobals());

describe('example scaffolding', () => {
  it('downloads the MCP example with standalone SDK ranges, scripts and local smoke imports', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'mcp-tools']), h.err.text()).toBe(0);
    const prefix = '/work/demo/';
    const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
    expect(manifest.dependencies['@setu-ts/mcp-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@modelcontextprotocol/server']).toBe('^2.4.0');
    expect(manifest.devDependencies['@modelcontextprotocol/client']).toBe('^2.4.0');
    expect(manifest.scripts.check).toBe('tsc --noEmit');
    expect(manifest.scripts.start).toContain('dist/main.js');
    expect(manifest.scripts.build).toContain('setu build');
    expect(h.fs.read(`${prefix}instrumentation.mjs`)).toContain('node:module');
    expect(h.fs.read(`${prefix}smoke.ts`)).toContain('./smoke-helpers.ts');
    expect(h.fs.read(`${prefix}smoke-helpers.ts`)).not.toContain('source-register');
    expect(h.fs.read(`${prefix}token.ts`)).toContain('issueDemoToken');
    // Its start runs dist/, so the next steps build before starting.
    const out = h.out.text();
    for (const step of ['npm run smoke', 'npm run build', 'npm start']) expect(out).toContain(step);
    expect(out.indexOf('npm run smoke')).toBeLessThan(out.indexOf('npm run build'));
    expect(out.indexOf('npm run build')).toBeLessThan(out.indexOf('npm start'));
    expect(h.fs.read(`${prefix}tsconfig.json`)).not.toMatch(/extends|paths/);
    expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
      [...examplePaths('mcp-tools')].sort(),
    );
  });
  it('downloads the durable-agent example with the agent-runs and AI SDK ranges', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'durable-agent']), h.err.text()).toBe(0);
    const prefix = '/work/demo/';
    const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
    expect(manifest.dependencies['@setu-ts/agent-runs-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/idempotency-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['ai']).toBe('7.0.159');
    expect(manifest.scripts['db:setup']).toBe('tsx --env-file-if-exists=.env db-setup.ts');
    expect(h.fs.read(`${prefix}.env.example`)).toContain('AI_COMPAT_BASE_URL=');
    expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
      [...examplePaths('durable-agent')].sort(),
    );
  });
  it('downloads the data-retention example with the scheduler and decorator ranges', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'data-retention']), h.err.text()).toBe(0);
    const prefix = '/work/demo/';
    const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
    expect(manifest.dependencies['@setu-ts/scheduler-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/decorator-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/audit-plugin']).toBe(`^${VERSION}`);
    expect(h.fs.read(`${prefix}src/modules/verifications/verifications.job.ts`)).toContain(
      "timeZone: 'Europe/Berlin'",
    );
    expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
      [...examplePaths('data-retention')].sort(),
    );
  });
  it('downloads the accounts example with the auth, mail, secrets and audit ranges', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'accounts']), h.err.text()).toBe(0);
    const prefix = '/work/demo/';
    const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
    expect(manifest.dependencies['@setu-ts/auth-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/mail-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/secrets-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/audit-plugin']).toBe(`^${VERSION}`);
    expect(h.fs.read(`${prefix}src/audit/verify.ts`)).toContain('verifyAuditEntries');
    expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
      [...examplePaths('accounts')].sort(),
    );
  });
  it('downloads the background-jobs example with the queue, messaging and notification ranges', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'background-jobs']), h.err.text()).toBe(0);
    const prefix = '/work/demo/';
    const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
    expect(manifest.dependencies['@setu-ts/storage-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/queue-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/messaging-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/notification-plugin']).toBe(`^${VERSION}`);
    expect(h.fs.read(`${prefix}src/modules/imports/imports.job.ts`)).toContain('updateProgress');
    expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
      [...examplePaths('background-jobs')].sort(),
    );
  });
  it('downloads the webhooks example with the messaging, queue and signing ranges', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'webhooks']), h.err.text()).toBe(0);
    const prefix = '/work/demo/';
    const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
    expect(manifest.dependencies['standardwebhooks']).toBe('1.4.2');
    expect(manifest.dependencies['@setu-ts/messaging-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/queue-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/scheduler-plugin']).toBe(`^${VERSION}`);
    expect(h.fs.read(`${prefix}.env.example`)).toContain('WEBHOOKS_RECEIVER_SECRET=');
    expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
      [...examplePaths('webhooks')].sort(),
    );
  });
  it('downloads the teams example with the scoped RBAC, mail and audit ranges', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'teams']), h.err.text()).toBe(0);
    const prefix = '/work/demo/';
    const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
    expect(manifest.dependencies['@setu-ts/auth-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/database-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/mail-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/audit-plugin']).toBe(`^${VERSION}`);
    expect(h.fs.read(`${prefix}.env.example`)).toContain('TEAMS_INVITE_TTL=');
    expect(h.fs.read(`${prefix}src/modules/catalogue.ts`)).toContain('CATALOGUE_ROLES');
    expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
      [...examplePaths('teams')].sort(),
    );
  });
  it('downloads the teams-class-based example with the decorator and DI ranges', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'teams-class-based']), h.err.text()).toBe(0);
    const prefix = '/work/demo/';
    const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
    expect(manifest.dependencies['@setu-ts/auth-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/di-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/decorator-plugin']).toBe(`^${VERSION}`);
    expect(h.fs.read(`${prefix}src/modules/members/members.controller.ts`)).toContain(
      '@ScopedPermissions',
    );
    expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
      [...examplePaths('teams-class-based')].sort(),
    );
  });
  it('downloads the semantic-search example with the vector store and AI SDK ranges', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'semantic-search']), h.err.text()).toBe(0);
    const prefix = '/work/demo/';
    const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
    expect(manifest.dependencies['@setu-ts/vector-store-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['@setu-ts/multi-tenancy-plugin']).toBe(`^${VERSION}`);
    expect(manifest.dependencies['ai']).toBe('7.0.159');
    expect(manifest.dependencies['drizzle-orm']).toBe('0.45.2');
    expect(manifest.scripts.check).toBe('tsc --noEmit');
    expect(h.fs.read(`${prefix}.env.example`)).toContain('EMBED_DIMENSIONS=1024');
    expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
      [...examplePaths('semantic-search')].sort(),
    );
  });
  it('downloads version-tagged sources, rewrites manifests and prints runnable next steps through both entry points', async () => {
    for (const argv of [['new', 'demo'], createArgs(['demo'])]) {
      const h = harness();
      expect(
        await h.run([...argv, '--example', 'grpc', '--runtime', 'node', '--dir', 'examples']),
        h.err.text(),
      ).toBe(0);
      const prefix = '/work/examples/demo/';
      const manifest = JSON.parse(h.fs.read(`${prefix}package.json`));
      expect(manifest.name).toBe('demo');
      expect(manifest.dependencies['@setu-ts/kernel']).toBe(`^${VERSION}`);
      expect(manifest.scripts.start).toBe('tsx main.ts');
      expect(manifest.scripts.check).toBe('tsc --noEmit');
      expect(manifest.devDependencies.typescript).toBe('~6.0.3');
      expect(manifest.devDependencies['@types/node']).toBe('^24.0.0');
      expect(h.fs.read(`${prefix}tsconfig.json`)).not.toMatch(/extends|paths/);
      expect(h.fs.read(`${prefix}smoke.ts`)).toContain('./smoke-helpers.ts');
      expect(h.fs.read(`${prefix}smoke-helpers.ts`)).not.toContain('source-register');
      expect(h.fs.read(`${prefix}README.md`)).toContain('https://setu-ts.dev/examples/grpc/');
      expect(h.fs.read(`${prefix}.gitignore`)).toBe('node_modules\n/dist/\n/apps/*/dist/\n.env\n');
      expect(h.out.text()).toContain('cd examples/demo && npm install');
      // The smoke check exits; `npm start` serves until stopped, so it comes last.
      expect(h.out.text().indexOf('npm run smoke')).toBeLessThan(h.out.text().indexOf('npm start'));
      // A tsx start needs no build step.
      expect(h.out.text()).not.toContain('npm run build');
      expect(h.fs.projectWrites.map((path) => path.slice(prefix.length)).sort()).toEqual(
        [...examplePaths('grpc')].sort(),
      );
    }
  });
  it('keeps binary assets byte-identical', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'static-site'])).toBe(0);
    expect(await h.fs.readFile('/work/demo/public/assets/app-a1b2c3d4.js.br')).toEqual(
      new Uint8Array(
        await readFile(new URL('apps/static-site/public/assets/app-a1b2c3d4.js.br', root)),
      ),
    );
  });
  it('uses the default global fetch and bypasses interactive template questions', async () => {
    const fetchFile = vi.fn(repositoryFetch);
    vi.stubGlobal('fetch', fetchFile);
    const ask = { select: vi.fn() };
    const h = harness({}, null);
    expect(await h.run(['new', 'demo', '--example', 'minimal'], { ask })).toBe(0);
    expect(fetchFile).toHaveBeenCalled();
    expect(ask.select).not.toHaveBeenCalled();
  });
  it('lists exactly every output path without fetching or writing', async () => {
    for (const example of EXAMPLES) {
      const fetchFile = vi.fn();
      const h = harness({}, fetchFile);
      expect(await h.run(['new', 'demo', '--example', example, '--dry-run'])).toBe(0);
      expect(fetchFile).not.toHaveBeenCalled();
      expect(h.fs.writes).toEqual([]);
      const paths = h.out.lines
        .filter((line) => line.startsWith('would create '))
        .map((line) => line.slice('would create /work/demo/'.length));
      expect(paths.sort()).toEqual([...examplePaths(example)].sort());
    }
  });
  it('lists the brief --agents adds without fetching or writing, as the real run writes it', async () => {
    const fetchFile = vi.fn();
    const dry = harness({}, fetchFile);
    expect(await dry.run(['new', 'demo', '--example', 'minimal', '--agents', '--dry-run'])).toBe(0);
    expect(fetchFile).not.toHaveBeenCalled();
    expect(dry.fs.writes).toEqual([]);
    const planned = dry.out.lines
      .filter((line) => line.startsWith('would create '))
      .map((line) => line.slice('would create /work/demo/'.length));
    expect(planned.sort()).toEqual([...examplePaths('minimal'), 'AGENTS.md'].sort());
    const real = harness();
    expect(
      await real.run(['new', 'demo', '--example', 'minimal', '--agents']),
      real.err.text(),
    ).toBe(0);
    expect(real.out.lines).toContain('created /work/demo/AGENTS.md');
    expect(real.fs.projectWrites.map((path) => path.slice('/work/demo/'.length)).sort()).toEqual(
      planned.sort(),
    );
  });
  it('refuses every incompatible flag by name before downloading', async () => {
    const flags = [
      '--template=rest',
      '--workspace',
      '--style=functional',
      '--runtime=bun',
      '--runtime=deno',
      '--runtime=cloudflare-workers',
      '--broker=redis',
      '--queue=redis',
      '--redis-client=node-redis',
      '--devtool',
      '--devtool-port=4500',
      '--logger=console',
      '--dotenv=.env',
      '--transport=http',
      '--transport-url=x',
      '--port=3000',
      '--depends-on=x',
      '--di',
    ];
    for (const flag of flags) {
      const fetchFile = vi.fn();
      const h = harness({}, fetchFile);
      expect(await h.run(['new', 'demo', '--example', 'minimal', flag])).toBe(2);
      expect(h.err.text()).toContain(flag.split('=')[0]);
      expect(h.err.text()).toContain('--example');
      expect(fetchFile).not.toHaveBeenCalled();
      expect(h.fs.writes).toEqual([]);
    }
  });
  it('reports unknown, missing and prototype-key example names, and every excluded reason', async () => {
    for (const value of ['unknown', 'constructor', 'toString', undefined]) {
      const h = harness();
      expect(
        await h.run(['new', 'demo', '--example', ...(value === undefined ? [] : [value])]),
      ).toBe(2);
      if (value === undefined) expect(h.err.text()).toContain('Option --example needs a value');
      else for (const offered of EXAMPLES) expect(h.err.text()).toContain(offered);
      expect(h.fs.writes).toEqual([]);
    }
    const direct = harness();
    expect(
      await runExampleNew('demo', parseArgs(['--example']), {
        warnAboutAncestorManifest: () => {},
        fs: direct.fs,
        cwd: '/work',
        log: direct.out.sink,
        error: direct.err.sink,
        secret: () => 'a'.repeat(64),
      }),
    ).toBe(2);
    for (const offered of EXAMPLES) expect(direct.err.text()).toContain(offered);
    for (const [name, reason] of Object.entries(EXCLUDED_EXAMPLES)) {
      const h = harness();
      expect(await h.run(['new', 'demo', '--example', name])).toBe(2);
      expect(h.err.text()).toContain(reason);
      // It already names the supported way to start.
      expect(h.err.text()).not.toContain('Did you mean');
    }
  });
  it('suggests the nearest example for a typo, and none for a name far from all', async () => {
    const near = harness();
    expect(await near.run(['new', 'demo', '--example', 'rest-apii'])).toBe(2);
    expect(near.err.text()).toContain('Did you mean `rest-api`?');
    const far = harness();
    expect(await far.run(['new', 'demo', '--example', 'zzzzzzzzzz'])).toBe(2);
    expect(far.err.text()).not.toContain('Did you mean');
  });
  it.each([
    { example: 'accounts', setup: true, env: false, exits: false },
    { example: 'teams', setup: false, env: true, exits: false },
    { example: 'webhooks', setup: false, env: true, exits: false },
    { example: 'cqrs', setup: false, env: false, exits: true },
    { example: 'minimal', setup: false, env: false, exits: false },
  ])('prints the steps $example needs before npm start', async ({ example, setup, env, exits }) => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', example]), h.err.text()).toBe(0);
    const lines = h.out.lines;
    const at = (step: string): number => lines.findIndex((line) => line.startsWith(`  ${step}`));
    const start = at('npm start');
    expect(start).toBe(lines.length - 1);
    expect(lines[start]).toContain(exits ? 'runs the demo and exits' : 'serves until stopped');
    expect(at('npm run setup') !== -1).toBe(setup);
    expect(at('cp .env.example .env') !== -1).toBe(env);
    if (env) expect(h.fs.projectWrites).toContain('/work/demo/.env.example');
  });
  it('lists only examples whose repository files bear the start steps out', async () => {
    for (const example of EXAMPLES_NEEDING_ENV) {
      expect(examplePaths(example), example).toContain('.env.example');
      await access(new URL(`apps/${example}/.env.example`, root));
    }
    for (const example of CONSOLE_DEMO_EXAMPLES) {
      // A demo stops what it started, so its process ends by itself.
      const main = await readFile(new URL(`apps/${example}/main.ts`, root), 'utf8');
      expect(main, example).toContain('.stop()');
    }
    for (const example of ['accounts', 'accounts-decorators']) {
      const manifest = JSON.parse(
        await readFile(new URL(`apps/${example}/package.json`, root), 'utf8'),
      );
      expect(manifest.scripts.setup, example).toBeDefined();
    }
  });
  it('does not write even when a late download fails, with URL and closest-template guidance', async () => {
    for (const failure of [
      new Response('missing', { status: 404 }),
      new Error('offline'),
      'offline',
    ]) {
      let calls = 0;
      const fetchFile: typeof fetch = (input, options) => {
        calls++;
        if (calls < 3) return repositoryFetch(input, options);
        return failure instanceof Response ? Promise.resolve(failure) : Promise.reject(failure);
      };
      const h = harness({}, fetchFile);
      expect(await h.run(['new', 'demo', '--example', 'minimal'])).toBe(1);
      expect(h.err.text()).toContain(
        `https://raw.githubusercontent.com/setu-ts/setu-ts/v${VERSION}/apps/minimal/package.json`,
      );
      expect(h.err.text()).toContain('npx @setu-ts/cli new demo --template rest');
      expect(h.fs.writes).toEqual([]);
      expect(h.fs.mkdirs).toEqual([]);
    }
    expect(exampleTemplate('microservices')).toBe('microservice');
    expect(exampleTemplate('microservices-decorators')).toBe('microservice');
  });
  it('appends a nested fetch cause and its code, escaped (X93-3)', async () => {
    const nested = Object.assign(new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com'), {
      code: 'ENOTFOUND',
    });
    let calls = 0;
    const fetchFile: typeof fetch = (input, options) => {
      calls++;
      if (calls < 3) return repositoryFetch(input, options);
      return Promise.reject(new Error('fetch failed', { cause: nested }));
    };
    const h = harness({}, fetchFile);
    expect(await h.run(['new', 'demo', '--example', 'minimal'])).toBe(1);
    expect(h.err.text()).toContain(
      'Cause: getaddrinfo ENOTFOUND raw.githubusercontent.com (code ENOTFOUND).',
    );
    expect(h.err.text()).toContain('npx @setu-ts/cli new demo --template rest');
    expect(h.fs.writes).toEqual([]);
  });
  it('X93-3 reads the deepest proxy cause, masks credentials, and terminates cycles', async () => {
    const deepest = Object.assign(
      new Error('proxy refused https://alice:password@proxy.example/.'),
      { code: 'ECONNRESET' },
    );
    const proxy = Object.assign(new Error('proxy connection failed', { cause: deepest }), {
      code: 'EWRAPPER',
    });
    const cycle = new Error('cycle.');
    cycle.cause = cycle;
    for (const [cause, expected] of [
      [
        new Error('fetch failed', { cause: proxy }),
        'Cause: proxy refused https://***@proxy.example/ (code ECONNRESET).',
      ],
      [new Error('fetch failed', { cause: cycle }), 'Cause: cycle.'],
    ] as const) {
      const h = harness({}, () => Promise.reject(cause));
      expect(await h.run(['new', 'demo', '--example', 'minimal'])).toBe(1);
      expect(h.err.text()).toContain(expected);
      expect(h.err.text()).not.toContain('password');
    }
  });
  it('L9 stops safely at throwing getters and revoked proxies', async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const nested of [
      Object.defineProperty({}, 'message', {
        get() {
          throw new Error('getter');
        },
      }),
      Object.defineProperty({ message: 'safe' }, 'cause', {
        get() {
          throw new Error('getter');
        },
      }),
      revoked.proxy,
    ]) {
      const h = harness({}, () => Promise.reject(new Error('fetch failed', { cause: nested })));
      expect(await h.run(['new', 'demo', '--example', 'minimal'])).toBe(1);
      expect(h.err.text()).toContain('Failed to fetch');
      expect(h.fs.writes).toEqual([]);
    }
  });
  it('names a refused connection from its first attempt, and a nested cause with no code', async () => {
    const refused = Object.assign(
      new AggregateError([new Error('connect ECONNREFUSED 127.0.0.1:443')], ''),
      { code: 'ECONNREFUSED' },
    );
    for (const [nested, expected] of [
      [refused, 'Cause: connect ECONNREFUSED 127.0.0.1:443 (code ECONNREFUSED).'],
      [new Error('socket hang up'), 'Cause: socket hang up.'],
      [
        Object.assign(new AggregateError([], ''), { code: 'ETIMEDOUT' }),
        'Cause: (code ETIMEDOUT).',
      ],
    ] as const) {
      let calls = 0;
      const fetchFile: typeof fetch = (input, options) => {
        calls++;
        if (calls < 3) return repositoryFetch(input, options);
        return Promise.reject(new Error('fetch failed', { cause: nested }));
      };
      const h = harness({}, fetchFile);
      expect(await h.run(['new', 'demo', '--example', 'minimal'])).toBe(1);
      expect(h.err.text()).toContain(expected);
      expect(h.err.text()).not.toContain('Cause:  ');
    }
  });
  it('prints no cause line for an empty nested error', async () => {
    let calls = 0;
    const fetchFile: typeof fetch = (input, options) => {
      calls++;
      if (calls < 3) return repositoryFetch(input, options);
      return Promise.reject(new Error('fetch failed', { cause: new AggregateError([], '') }));
    };
    const h = harness({}, fetchFile);
    expect(await h.run(['new', 'demo', '--example', 'minimal'])).toBe(1);
    expect(h.err.text()).not.toContain('Cause:');
  });
  it('refuses unsafe names and collisions, including dry-run collisions', async () => {
    for (const name of ['../escape', '.', 'bad\nname', 'café', 'a..b']) {
      const h = harness();
      expect(await h.run(['new', name, '--example', 'minimal'])).toBe(2);
      expect(h.fs.writes).toEqual([]);
      if (name === 'café') expect(h.err.text()).toContain(' `é` is not ASCII; try `cafe`.');
    }
    for (const dry of [[], ['--dry-run']]) {
      const fetchFile = vi.fn();
      const h = harness({ '/work/demo/main.ts': 'keep me' }, fetchFile);
      expect(await h.run(['new', 'demo', '--example', 'minimal', ...dry])).toBe(1);
      expect(fetchFile).not.toHaveBeenCalled();
      expect(h.fs.read('/work/demo/main.ts')).toBe('keep me');
    }
  });
  it('reports write failures and interruptions with no completed scaffold', async () => {
    for (const failure of [new Error('disk full'), 'disk full']) {
      const h = harness();
      h.fs.writeFile = () => Promise.reject(failure);
      expect(await h.run(['new', 'demo', '--example', 'minimal'])).toBe(1);
      expect(h.err.text()).toContain('Failed to write');
    }
    const h = harness();
    expect(
      await h.run(['new', 'demo', '--example', 'minimal'], { interrupt: AbortSignal.abort() }),
    ).toBe(130);
    expect(h.fs.writes).toEqual([]);
    // Interrupted while a download is in flight: fetch rejects with its own AbortError.
    const controller = new AbortController();
    const midway = harness({}, (_input, init) => {
      controller.abort();
      return Promise.reject(init?.signal?.reason ?? new Error('aborted'));
    });
    expect(
      await midway.run(['new', 'demo', '--example', 'minimal'], { interrupt: controller.signal }),
    ).toBe(130);
    expect(midway.err.text()).toContain('Interrupted; nothing was written.');
    expect(midway.err.text()).not.toContain('Failed to fetch');
    expect(midway.fs.writes).toEqual([]);
  });
  it('bounds every download with a timeout signal combined with the interrupt', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const h = harness({}, (input, init) => {
      signals.push(init?.signal);
      return repositoryFetch(input, init);
    });
    expect(
      await h.run(['new', 'demo', '--example', 'minimal'], {
        interrupt: new AbortController().signal,
      }),
    ).toBe(0);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal instanceof AbortSignal && !signal.aborted)).toBe(true);
    const timedOut = harness({}, () =>
      Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    );
    expect(await timedOut.run(['new', 'demo', '--example', 'minimal'])).toBe(1);
    expect(timedOut.err.text()).toContain('due to timeout');
    expect(timedOut.err.text()).toContain('Nothing was written');
    expect(FETCH_TIMEOUT_MS).toBe(30_000);
  });
  it('supports optional agents and the help inventory', async () => {
    const h = harness();
    expect(await h.run(['new', 'demo', '--example', 'minimal', '--agents'])).toBe(0);
    expect(h.fs.has('/work/demo/AGENTS.md')).toBe(true);
    expect(await h.run(['new', '--help'])).toBe(0);
    expect(h.out.text()).toContain('--example <app>');
  });
  it('rewrites only workspace ranges, helper import paths and README repository references', async () => {
    const source = JSON.stringify({
      name: 'old',
      dependencies: { a: 'workspace:^', b: '^1' },
      peerDependencies: { a: 'workspace:^' },
      optionalDependencies: { c: 'workspace:^' },
    });
    const manifest = JSON.parse(rewriteExamplePackage(source, 'new-name'));
    expect(manifest.dependencies).toEqual({ a: `^${VERSION}`, b: '^1' });
    expect(manifest.peerDependencies.a).toBe(`^${VERSION}`);
    expect(manifest.optionalDependencies.c).toBe(`^${VERSION}`);
    expect(JSON.parse(exampleTsconfig()).compilerOptions.types).toEqual(['node']);
    expect(rewriteExampleSource("import '../smoke-helpers.ts'; import './other.ts';")).toBe(
      "import './smoke-helpers.ts'; import './other.ts';",
    );
    expect(rewriteSmokeHelper('no loader')).toBe('no loader');
    const readme = rewriteExampleReadme(
      [
        '# rest-api',
        '',
        'Run from the repository root after installing dependencies:',
        '',
        'pnpm --dir apps/rest-api run start',
        'REDIS_URL=x pnpm --dir apps/rest-api run smoke',
        '',
        'See the [deep dive](../../docs/examples.md#rest-api) and [CLI](../../docs/cli.md).',
        '',
      ].join('\n'),
      'rest-api',
    );
    expect(readme).toContain('Run after `npm install`:');
    expect(readme).toContain('\nnpm run start\nREDIS_URL=x npm run smoke\n');
    expect(readme).toContain('](https://setu-ts.dev/docs/examples/#rest-api)');
    expect(readme).toContain('](https://setu-ts.dev/docs/cli/)');
    expect(readme).not.toMatch(/apps\/rest-api|\.\.\/\.\.\//);
    expect(readme.endsWith('Walkthrough: https://setu-ts.dev/examples/rest-api/\n')).toBe(true);
    // Every offered README comes out free of repository commands and repository-relative links.
    for (const example of EXAMPLES) {
      const text = rewriteExampleReadme(
        await readFile(new URL(`apps/${example}/README.md`, root), 'utf8'),
        example,
      );
      expect(text, example).not.toMatch(/pnpm --dir apps\/|\]\(\.\.?\//);
    }
    expect(EXAMPLE_MANIFEST.minimal.smokeHelper).toBe(false);
  });
  it('reports an agents write failure and rolls back an interrupted file batch', async () => {
    const agents = harness();
    const original = agents.fs.writeFile;
    agents.fs.writeFile = (path, bytes) =>
      path.endsWith('/AGENTS.md')
        ? Promise.reject(new Error('agents write refused'))
        : original(path, bytes);
    expect(await agents.run(['new', 'demo', '--example', 'minimal', '--agents'])).toBe(1);
    const h = harness();
    const controller = new AbortController();
    const write = h.fs.writeFile;
    h.fs.writeFile = async (path, bytes) => {
      await write(path, bytes);
      controller.abort();
    };
    expect(
      await h.run(['new', 'demo', '--example', 'minimal'], { interrupt: controller.signal }),
    ).toBe(130);
    expect(h.fs.has('/work/demo/main.ts')).toBe(false);
  });
});
