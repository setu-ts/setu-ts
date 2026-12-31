/**
 * `setu add` writes the whole registration of a package that needs nothing from
 * the application, and prints it only where the configuration cannot be edited.
 */
import { MemoryVectorStore, VectorStorePlugin } from '@setu-ts/vector-store-plugin';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const CONFIG = '/work/svc/setu.config.ts';
const ERROR_HANDLER =
  "app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });";

/** A scaffolded project and a runner inside it. */
async function project(...options: readonly string[]) {
  const fs = createFakeFs();
  const out: string[] = [];
  const err: string[] = [];
  const run = (argv: readonly string[], cwd = '/work/svc') => {
    out.length = 0;
    err.length = 0;
    return runCli(argv, {
      fs,
      cwd,
      now: () => 0,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    });
  };
  expect(await run(['new', 'svc', '--yes', ...options], '/work'), err.join('\n')).toBe(0);
  return {
    fs,
    out,
    err,
    run,
    read: (path: string) => fs.read(`/work/svc/${path}`),
    write: (path: string, text: string) =>
      fs.writeFile(`/work/svc/${path}`, new TextEncoder().encode(text)),
    config: () => fs.read(CONFIG),
  };
}

/** Source without line breaks, spaces and the trailing commas a wrapped call carries. */
const unwrapped = (source: string): string =>
  source.replace(/\s+/g, '').replace(/,(?=[)}\]])/g, '');

describe('setu add writes complete calls', () => {
  const CALLS: readonly [string, string][] = [
    ['http-security', 'HttpSecurityPlugin({ requestSize: { maxBodySize: 1_048_576 } })'],
    ['config', "ConfigPlugin({ envFilePath: '.env', envFileOptional: true })"],
    ['session', 'SessionPlugin()'],
    ['di', 'DiPlugin()'],
    [
      'feature-flags',
      "FeatureFlagsPlugin({ provider: 'static', options: { flags: { example: { enabled: false } } } })",
    ],
  ];

  it.each(CALLS)('registers %s, and changes nothing on a second run', async (pkg, call) => {
    const h = await project('--runtime', 'node');
    expect(await h.run(['add', pkg]), h.err.join('\n')).toBe(0);
    // A call longer than the line is written wrapped.
    expect(unwrapped(h.config())).toContain(unwrapped(call));
    expect(h.config()).toContain(` from '@setu-ts/${pkg}-plugin';`);
    expect(h.out).toContain(`  setu.config.ts now registers ${call}.`);
    const after = h.config();
    expect(await h.run(['add', pkg]), h.err.join('\n')).toBe(0);
    expect(h.config()).toBe(after);
    expect(h.out.join('\n')).not.toContain('Register ');
  });

  it.each(CALLS)('prints %s for a configuration it cannot edit', async (pkg, call) => {
    const h = await project('--runtime', 'node');
    const own = 'export const createApp = () => buildMyApp();\n';
    await h.write('setu.config.ts', own);
    expect(await h.run(['add', pkg]), h.err.join('\n')).toBe(0);
    expect(h.config()).toBe(own);
    expect(h.out).toContain(`  Register ${call} in setu.config.ts.`);
  });

  it('keeps the options of a call the project already has', async () => {
    const h = await project('--runtime', 'node', '--template', 'rest');
    const before = h.config();
    for (const pkg of ['http-security', 'config', 'exceptions']) {
      expect(await h.run(['add', pkg]), h.err.join('\n')).toBe(0);
      expect(h.config()).toBe(before);
      expect(h.out.join('\n')).not.toMatch(/Register |Set \w+Plugin|errorHandler/);
    }
  });

  it('writes the Workers form, where configuration comes from the env binding', async () => {
    const h = await project('--runtime', 'cloudflare-workers');
    for (const [pkg, call] of CALLS) {
      expect(await h.run(['add', pkg]), h.err.join('\n')).toBe(0);
      expect(h.config().replace(/\s+/g, ' ').replaceAll(', }', ' }')).toContain(
        pkg === 'http-security'
          ? "HttpSecurityPlugin({ ipSecurity: { trustProxy: true, ipHeader: 'CF-Connecting-IP' }, requestSize: { maxBodySize: 1_048_576 } })"
          : pkg === 'config'
            ? 'ConfigPlugin()'
            : call,
      );
    }
  });

  it('writes the session lifetime on Workers too', async () => {
    const h = await project('--runtime', 'cloudflare-workers');
    expect(await h.run(['add', 'session', '--remember', '86400']), h.err.join('\n')).toBe(0);
    expect(h.config()).toContain('SessionPlugin({ rememberMaxAge: 86400 })');
  });

  it('states the plan of a dry run in the future tense and writes nothing', async () => {
    const h = await project('--runtime', 'node');
    const before = h.config();
    expect(await h.run(['add', 'exceptions', '--dry-run'])).toBe(0);
    expect(h.config()).toBe(before);
    expect(h.out).toContain('  setu.config.ts would add the errorHandler middleware.');
  });
});

describe('setu add session and an unusable secret', () => {
  it('prints the registration while the dotenv file holds a short secret', async () => {
    const h = await project('--runtime', 'node');
    await h.write('.env', 'SESSION_SECRET=short\n');
    const before = h.config();
    expect(await h.run(['add', 'session'])).toBe(0);
    expect(h.config()).toBe(before);
    expect(h.out).toContain('  Register SessionPlugin() in setu.config.ts.');
    expect(h.out.join('\n')).toContain('to at least 32 characters');
  });

  it('leaves a registration it cannot confirm alone', async () => {
    const h = await project('--runtime', 'node');
    await h.write(
      'setu.config.ts',
      `import { SessionPlugin } from '@setu-ts/session-plugin';\n${h.config()}`
        .replace(
          'const app = createApplication({',
          'const session = SessionPlugin();\n  const app = createApplication({',
        )
        .replace('...GENERATED_PLUGINS,', '...GENERATED_PLUGINS,\n      session,'),
    );
    const before = h.config();
    expect(await h.run(['add', 'session'])).toBe(0);
    expect(h.config()).toBe(before);
  });
});

describe('setu add exceptions', () => {
  it('adds the middleware before the generated routes, with its import', async () => {
    const h = await project('--runtime', 'node');
    expect(await h.run(['add', 'exceptions']), h.err.join('\n')).toBe(0);
    expect(h.config()).toContain("import { errorHandler } from '@setu-ts/exceptions';");
    expect(h.config()).toContain(`  ${ERROR_HANDLER}\n  registerGeneratedRoutes(`);
    expect(h.out).toContain('  setu.config.ts now adds the errorHandler middleware.');
    const after = h.config();
    expect(await h.run(['add', 'exceptions'])).toBe(0);
    expect(h.config()).toBe(after);
    expect(h.out.join('\n')).not.toContain('In setu.config.ts');
  });

  it('joins an import the project already has from the package', async () => {
    const h = await project('--runtime', 'node');
    await h.write(
      'setu.config.ts',
      `import { NotFoundException } from '@setu-ts/exceptions';\n${h.config()}`,
    );
    expect(await h.run(['add', 'exceptions'])).toBe(0);
    expect(h.config()).toMatch(/import \{ errorHandler, NotFoundException \} from/);
    expect(h.config().match(/from '@setu-ts\/exceptions'/g)).toHaveLength(1);
  });

  it.each([
    ['a factory it does not recognise', 'export const createApp = () => buildMyApp();\n'],
    ['a configuration that registers no generated routes', undefined],
  ])('prints the line for %s, on a re-run too', async (_name, own) => {
    const h = await project('--runtime', 'node');
    const text = own ?? h.config().replace(/^ {2}registerGeneratedRoutes\(.*\n/m, '');
    await h.write('setu.config.ts', text);
    for (let run = 0; run < 2; run += 1) {
      expect(await h.run(['add', 'exceptions'])).toBe(0);
      expect(h.config()).toBe(text);
      expect(h.out).toContain(`  In setu.config.ts, before your routes: ${ERROR_HANDLER}`);
      expect(h.out).toContain("  Import { errorHandler } from '@setu-ts/exceptions' for it.");
    }
  });
});

describe('the read permission on Deno', () => {
  it('gives every start task the permission ConfigPlugin needs for .env', async () => {
    const h = await project('--runtime', 'deno', '--devtool');
    expect(await h.run(['add', 'config']), h.err.join('\n')).toBe(0);
    const { tasks } = JSON.parse(h.read('deno.json')) as { tasks: Record<string, string> };
    for (const task of ['start', 'start:dev', 'start:debug', 'dev'])
      expect(tasks[task], task).toContain(' --allow-env --allow-read main');
  });

  it('names a start task changed by hand', async () => {
    const h = await project('--runtime', 'deno');
    await h.write(
      'deno.json',
      h.read('deno.json').replace(/ main\.ts"/, ' --unstable-kv main.ts"'),
    );
    expect(await h.run(['add', 'config']), h.err.join('\n')).toBe(0);
    expect(h.out).toContain(
      '  Check that the start task in deno.json may read .env (--allow-read): without read access ConfigPlugin treats the file as missing.',
    );
    const { tasks } = JSON.parse(h.read('deno.json')) as { tasks: Record<string, string> };
    expect(tasks['start']).not.toContain('--allow-read');
    expect(tasks['start:dev']).toContain('--allow-read');
  });

  it('leaves the tasks of a project that already registers ConfigPlugin', async () => {
    const h = await project('--runtime', 'deno');
    await h.write(
      'setu.config.ts',
      `import { ConfigPlugin } from '@setu-ts/config-plugin';\n${h
        .config()
        .replace('...GENERATED_PLUGINS,', '...GENERATED_PLUGINS,\n      ConfigPlugin(),')}`,
    );
    expect(await h.run(['add', 'config']), h.err.join('\n')).toBe(0);
    expect(h.read('deno.json')).not.toMatch(/"start": "[^"]*--allow-read/);
  });

  it.each([
    ['session', 'SessionPlugin('],
    ['auth', 'AuthPlugin('],
  ])('writes %s only once start can read the secret', async (pkg, call) => {
    const h = await project('--runtime', 'deno');
    expect(await h.run(['add', 'config'])).toBe(0);
    await h.write('deno.json', h.read('deno.json').replaceAll(' --allow-read main.ts', ' main.ts'));
    const before = h.config();
    expect(await h.run(['add', pkg]), h.err.join('\n')).toBe(0);
    expect(h.config()).toBe(before);
    expect(h.out).toContain(
      'The start task in deno.json cannot read .env: add --allow-read to it, then run this again.',
    );
    await h.write(
      'deno.json',
      h.read('deno.json').replace(' --allow-env main.ts', ' --allow-env --allow-read main.ts'),
    );
    expect(await h.run(['add', pkg]), h.err.join('\n')).toBe(0);
    expect(h.config()).toContain(call);
  });

  it.each([
    ['session', 'SessionPlugin('],
    ['auth', 'AuthPlugin('],
  ])('writes %s beside a start task it cannot read, and asks to check it', async (pkg, call) => {
    const h = await project('--runtime', 'deno');
    expect(await h.run(['add', 'config'])).toBe(0);
    await h.write(
      'deno.json',
      h.read('deno.json').replace(/"start": "[^"]*"/, '"start": "deno run -RNE main.ts"'),
    );
    expect(await h.run(['add', pkg]), h.err.join('\n')).toBe(0);
    expect(h.config()).toContain(call);
    expect(h.out).toContain(
      'Check that the start task in deno.json may read .env: without read access the app starts as if the file were missing.',
    );
  });
});

describe('setu add vector-store --dimensions', () => {
  const call = (dimensions: number) =>
    `VectorStorePlugin({ adapter: new MemoryVectorStore(), collections: [{ name: 'documents', dimensions: ${dimensions} }] })`;

  it.each([
    ['minimal', []],
    ['full-stack', ['--template', 'full-stack']],
  ])('registers the memory store in a %s project', async (_name, options) => {
    const h = await project('--runtime', 'node', ...options);
    expect(await h.run(['add', 'vector-store', '--dimensions', '384']), h.err.join('\n')).toBe(0);
    expect(h.out).toContain(`  setu.config.ts now registers ${call(384)}.`);
    expect(h.config()).toContain('dimensions: 384');
    expect(h.config()).toContain(
      "import { MemoryVectorStore, VectorStorePlugin } from '@setu-ts/vector-store-plugin';",
    );
    const after = h.config();
    expect(await h.run(['add', 'vector-store', '--dimensions', '1536'])).toBe(0);
    expect(h.config()).toBe(after);
    expect(h.out.join('\n')).toContain('the existing call was preserved');
  });

  it('prints the call without the option, and names the option', async () => {
    const h = await project('--runtime', 'node');
    const before = h.config();
    expect(await h.run(['add', 'vector-store'])).toBe(0);
    expect(h.config()).toBe(before);
    expect(h.out.join('\n')).toContain(`this is the one step left: ${call(768)}`);
    expect(h.out.join('\n')).toContain('--dimensions <n>');
  });

  it('prints the length given for a configuration it cannot edit', async () => {
    const h = await project('--runtime', 'node');
    await h.write('setu.config.ts', 'export const createApp = () => buildMyApp();\n');
    expect(await h.run(['add', 'vector-store', '--dimensions', '384'])).toBe(0);
    expect(h.out.join('\n')).toContain(call(384));
    expect(h.out.join('\n')).not.toContain('--dimensions <n>');
  });

  it('accepts every length the plugin does, and no longer one', () => {
    const create = (dimensions: number) => () =>
      VectorStorePlugin({
        adapter: new MemoryVectorStore(),
        collections: [{ name: 'documents', dimensions }],
      });
    expect(create(4096)).not.toThrow();
    expect(create(4097)).toThrow();
  });

  it.each(['0', '-1', '1.5', 'many', ' ', '4097'])('refuses the length %j', async (value) => {
    const h = await project('--runtime', 'node');
    const before = h.read('package.json');
    expect(await h.run(['add', 'vector-store', `--dimensions=${value}`])).toBe(2);
    expect(h.err.join('\n')).toContain('--dimensions needs a whole number from 1 to 4096');
    expect(h.read('package.json')).toBe(before);
  });

  it('refuses another adapter, another package and Workers before writing', async () => {
    const node = await project('--runtime', 'node');
    const before = node.read('package.json');
    expect(
      await node.run(['add', 'vector-store', '--adapter', 'qdrant', '--dimensions', '384']),
    ).toBe(2);
    expect(node.err.join('\n')).toContain('--dimensions applies only to the memory adapter');
    expect(await node.run(['add', 'cache', '--dimensions', '384'])).toBe(2);
    expect(node.err.join('\n')).toContain('--dimensions applies only to setu add vector-store.');
    expect(node.read('package.json')).toBe(before);
    const worker = await project('--runtime', 'cloudflare-workers');
    expect(await worker.run(['add', 'vector-store', '--dimensions', '384'])).toBe(1);
    expect(worker.err.join('\n')).toContain('cannot apply on Cloudflare Workers');
  });

  it('is in the usage text', async () => {
    const h = await project('--runtime', 'node');
    expect(await h.run(['add', '--help'])).toBe(0);
    expect(h.out.join('\n')).toContain('--dimensions <n> registers the memory vector store');
  });
});
