/**
 * Tests for what `setu add` writes and says when it selects a backend: broker
 * start and test guidance, the README transport section, mail options read from
 * the environment, a bare provider call given the chosen options, the ignore
 * entries a database arm needs, the existing Drizzle config, and the wiring gate
 * for backends that need options.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import { createFakeFs, createRecorder } from '../../fixtures/fake-fs.ts';
import { runCli } from '../../../src/cli.ts';
import { unregisteredPluginFindings } from '../../../src/diagnostics/wiring.ts';
import { parseConfigAst } from '../../../src/diagnostics/config-ast.ts';
import { LOCAL_TRANSPORT_HEADING } from '../../../src/templates/project-files.ts';
import { withServedRoutes } from '../../../src/commands/add-view.ts';
import { CONFIGURED_PROVIDERS, ZERO_CONFIG_WIRINGS } from '../../../src/utils/plugin-wirings.ts';

/** A Node rest project scaffolded into a fake filesystem, and a runner for it. */
async function project(args: readonly string[] = [], template = 'rest', runtime = 'node') {
  const fs = createFakeFs();
  const out = createRecorder();
  const err = createRecorder();
  const run = (argv: readonly string[], cwd = '/work/shop') =>
    runCli(argv, {
      fs,
      cwd,
      log: out.sink,
      error: err.sink,
      now: () => 0,
      secret: () => 's'.repeat(64),
      portAvailable: () => Promise.resolve(true),
    });
  expect(
    await run(
      [
        'new',
        'shop',
        ...(template === 'minimal' ? [] : ['--template', template]),
        '--runtime',
        runtime,
        '--yes',
        ...args,
      ],
      '/work',
    ),
    err.text(),
  ).toBe(0);
  (out.lines as string[]).length = 0;
  return { fs, out, err, run, read: (path: string) => fs.read(`/work/shop/${path}`) };
}

describe('setu add backend guidance', () => {
  // Every connected broker, not Redis alone, as data: the start line names the
  // Compose service the broker's spec declares.
  for (const [broker, label, service] of [
    ['rabbitmq', 'RabbitMQ', 'rabbitmq'],
    ['nats', 'NATS', 'nats'],
    ['kafka', 'Kafka', 'kafka'],
    ['redis', 'Redis', 'redis'],
  ] as const) {
    it(`tells a ${broker} project that its app and tests connect, and how to start it`, async () => {
      const p = await project();
      expect(await p.run(['add', 'messaging', '--broker', broker]), p.err.text()).toBe(0);
      const text = p.out.text();
      expect(text).toContain(`The app and generated tests now connect to ${label} at`);
      expect(text).toContain(
        `Start ${label}: docker compose -f docker/compose.yaml up -d ${service}`,
      );
      expect(text).toContain(
        "createTestApp({ app: await createApp(), without: ['messaging-plugin'], overrides: [MessagingPlugin()] })",
      );
      // The edit is shown where it belongs: the one app-owned file every
      // generated test builds the application through (V12-70).
      expect(text).toContain('test/support/app.ts');
      expect(text).toContain('return createTestApp(');
    });
  }

  it('adds the local transport section to the README once, before ## Run', async () => {
    const p = await project();
    expect(p.read('README.md')).not.toContain(LOCAL_TRANSPORT_HEADING);
    expect(await p.run(['add', 'messaging', '--broker', 'rabbitmq']), p.err.text()).toBe(0);
    const readme = p.read('README.md');
    expect(readme.indexOf(LOCAL_TRANSPORT_HEADING)).toBeGreaterThan(0);
    expect(readme.indexOf(LOCAL_TRANSPORT_HEADING)).toBeLessThan(readme.indexOf('## Run'));
    expect(readme.replace(/\s+/g, ' ')).toContain('A container does not read `.env`');
    expect(p.out.text()).toContain('README.md gains the Local transport services section.');
    expect(await p.run(['add', 'queue', '--queue', 'redis']), p.err.text()).toBe(0);
    expect(p.read('README.md').split(LOCAL_TRANSPORT_HEADING)).toHaveLength(2);
  });

  it('prints the section when the README has no ## Run heading to place it before', async () => {
    const p = await project();
    await p.fs.writeFile('/work/shop/README.md', new TextEncoder().encode('# shop\n'));
    expect(await p.run(['add', 'messaging', '--broker', 'nats']), p.err.text()).toBe(0);
    expect(p.read('README.md')).toBe('# shop\n');
    expect(p.out.text()).toContain('README.md has no "## Run" section; add this one before it:');
  });

  it('writes the same section from setu new --broker', async () => {
    const p = await project(['--broker', 'rabbitmq'], 'microservice');
    expect(p.read('README.md')).toContain(LOCAL_TRANSPORT_HEADING);
    expect(p.read('README.md').replace(/\s+/g, ' ')).toContain('A container does not read `.env`');
  });

  it('prints mail options read from the environment and writes their variables', async () => {
    for (const [provider, variables, line] of [
      [
        'smtp',
        { SMTP_HOST: '127.0.0.1', SMTP_PORT: '1025' },
        "options: { host: process.env.SMTP_HOST || '127.0.0.1', port: Number(process.env.SMTP_PORT || '1025') }",
      ],
      [
        'sendgrid',
        { SENDGRID_API_KEY: '' },
        "options: { apiKey: process.env.SENDGRID_API_KEY || '' }",
      ],
      ['ses', {}, 'options: {}'],
    ] as const) {
      const p = await project();
      expect(await p.run(['add', 'mail', '--provider', provider]), p.err.text()).toBe(0);
      expect(p.out.text()).toContain(
        `MailPlugin({ provider: '${provider}', ${line}, defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } })`,
      );
      for (const [name, value] of Object.entries(variables)) {
        expect(p.read('.env')).toContain(`\n${name}=${value}\n`);
        expect(p.read('.env.example')).toContain(`\n${name}=\n`);
      }
      if (provider === 'ses') expect(p.read('.env')).not.toContain('AWS_REGION');
    }
  });

  it("gives the CLI's own bare provider call the chosen options on a re-add", async () => {
    const p = await project();
    expect(await p.run(['add', 'cache']), p.err.text()).toBe(0);
    expect(p.read('setu.config.ts')).toContain('CachePlugin(),');
    expect(await p.run(['add', 'cache', '--store', 'redis']), p.err.text()).toBe(0);
    const config = p.read('setu.config.ts');
    expect(config).not.toContain('CachePlugin(),');
    expect(config.replace(/\s+/g, ' ')).toMatch(/CachePlugin\(\{ store: 'redis'/);
    expect(p.out.text()).toContain(
      'The CachePlugin call in setu.config.ts now takes the selected options.',
    );
    expect(p.out.text()).not.toContain('the existing call was preserved');
  });

  it('keeps the jobs barrel when it rewrites a bare QueuePlugin() call', async () => {
    const p = await project();
    expect(await p.run(['add', 'queue']), p.err.text()).toBe(0);
    // A config whose QueuePlugin() was written bare, with no jobs barrel import.
    const wired = p.read('setu.config.ts');
    const bare = wired
      .replace(/QueuePlugin\(\{\s*processors: \[\.\.\.QUEUE_PROCESSORS\]\s*\}\)/, 'QueuePlugin()')
      .replace(/import \{ QUEUE_PROCESSORS \} from '[^']+';\n/, '');
    expect(bare).toContain('QueuePlugin(),');
    expect(bare).not.toContain('QUEUE_PROCESSORS');
    await p.fs.writeFile('/work/shop/setu.config.ts', new TextEncoder().encode(bare));
    expect(await p.run(['add', 'queue', '--queue', 'redis']), p.err.text()).toBe(0);
    const config = p.read('setu.config.ts').replace(/\s+/g, ' ');
    expect(config).toMatch(/QueuePlugin\(\{ processors: \[\.\.\.QUEUE_PROCESSORS\], /);
    expect(config).toContain("adapter: 'redis'");
    expect(config).toMatch(/import \{ QUEUE_PROCESSORS \} from '\.\/src\/jobs\/index\.ts';/);
  });

  it('places the jobs barrel import correctly when an import follows createApp', async () => {
    const p = await project();
    expect(await p.run(['add', 'queue']), p.err.text()).toBe(0);
    const bare = p
      .read('setu.config.ts')
      .replace(/QueuePlugin\(\{\s*processors: \[\.\.\.QUEUE_PROCESSORS\]\s*\}\)/, 'QueuePlugin()')
      .replace(/import \{ QUEUE_PROCESSORS \} from '[^']+';\n/, '');
    // A valid config whose last import, a side-effect one, comes after the factory.
    const trailing = `${bare}\nimport './src/polyfill.ts';\nexport const id = 1;\n`;
    await p.fs.writeFile('/work/shop/setu.config.ts', new TextEncoder().encode(trailing));
    expect(await p.run(['add', 'queue', '--queue', 'redis']), p.err.text()).toBe(0);
    const config = p.read('setu.config.ts');
    expect(config).toContain(
      "import './src/polyfill.ts';\nimport { QUEUE_PROCESSORS } from './src/jobs/index.ts';\nexport const id = 1;",
    );
    expect(config.replace(/\s+/g, ' ')).toMatch(
      /QueuePlugin\(\{ processors: \[\.\.\.QUEUE_PROCESSORS\], /,
    );
  });

  it('adds the node-redis import when the rewritten call needs it', async () => {
    const p = await project();
    expect(await p.run(['add', 'cache']), p.err.text()).toBe(0);
    expect(
      await p.run(['add', 'cache', '--store', 'redis', '--redis-client', 'node-redis']),
      p.err.text(),
    ).toBe(0);
    const config = p.read('setu.config.ts');
    expect(config).toContain("import { nodeRedisClient } from './src/node-redis.ts';");
    expect(config).toContain('nodeRedisClient(');
  });

  it('merges the transport into a provider call that already has arguments', async () => {
    const p = await project();
    expect(await p.run(['add', 'cache']), p.err.text()).toBe(0);
    const config = p.read('setu.config.ts').replace('CachePlugin(),', 'CachePlugin({ ttl: 60 }),');
    await p.fs.writeFile('/work/shop/setu.config.ts', new TextEncoder().encode(config));
    expect(await p.run(['add', 'cache', '--store', 'redis']), p.err.text()).toBe(0);
    // §3.3: the plain literal takes the transport's missing properties; the
    // developer's own `ttl` stays, so the call is merged, not replaced or
    // preserved-with-a-printed-option.
    expect(p.read('setu.config.ts').replace(/\s+/g, ' ')).toMatch(
      /CachePlugin\(\{ ttl: 60, store: 'redis', options: \{ url: /,
    );
    expect(p.out.text()).not.toContain('the existing call was preserved');
    expect(p.out.text()).toContain(
      'The CachePlugin call in setu.config.ts now takes the selected options.',
    );
  });

  it('keeps the last property of a one-line literal with no space before its brace', async () => {
    const p = await project();
    expect(await p.run(['add', 'cache']), p.err.text()).toBe(0);
    const config = p.read('setu.config.ts').replace('CachePlugin(),', 'CachePlugin({ ttl: [60]}),');
    await p.fs.writeFile('/work/shop/setu.config.ts', new TextEncoder().encode(config));
    expect(await p.run(['add', 'cache', '--store', 'redis']), p.err.text()).toBe(0);
    expect(p.read('setu.config.ts').replace(/\s+/g, ' ')).toMatch(
      /CachePlugin\(\{ ttl: \[60\], store: 'redis', options: \{ url: /,
    );
  });

  it('ignores the SQLite file and the Drizzle output once', async () => {
    const p = await project();
    for (let run = 0; run < 2; run++)
      expect(
        await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
        p.err.text(),
      ).toBe(0);
    for (const file of ['.gitignore', '.dockerignore']) {
      const lines = p.read(file).split('\n');
      expect(lines.filter((line) => line === 'local.db')).toHaveLength(1);
      expect(lines.filter((line) => line === 'local.db-*')).toHaveLength(1);
    }
    expect(
      p
        .read('.prettierignore')
        .split('\n')
        .filter((line) => line === 'drizzle/'),
    ).toHaveLength(1);
  });

  it('adds only the .env.test exception for a PostgreSQL database', async () => {
    const p = await project();
    const before = p.read('.gitignore');
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'postgresql']),
      p.err.text(),
    ).toBe(0);
    expect(p.read('.gitignore').trimEnd()).toBe(`${before.trimEnd()}\n!/.env.test`);
  });

  it('gives the drizzle PostgreSQL arm a local postgres service, README section and DATABASE_URL', async () => {
    const p = await project();
    expect(p.read('README.md')).not.toContain(LOCAL_TRANSPORT_HEADING);
    expect(await p.run(['add', 'database', '--type', 'drizzle']), p.err.text()).toBe(0);
    const compose = p.read('docker/compose.yaml');
    expect(compose).toContain('  postgres:');
    expect(compose).toContain('image: postgres:16-alpine');
    expect(compose).toContain("'127.0.0.1:${POSTGRES_PORT:-5432}:5432'");
    expect(compose).toContain("test: ['CMD', 'pg_isready', '-U', 'postgres']");
    expect(p.read('README.md')).toContain(LOCAL_TRANSPORT_HEADING);
    expect(p.read('.env')).toContain(
      'DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/app',
    );
    expect(p.out.text()).toContain(
      "The app's database tools connect to PostgreSQL at DATABASE_URL. Start it: docker compose -f docker/compose.yaml up -d postgres",
    );
    expect(p.out.text()).toContain('Schema migrations read src/database/schema.ts. ');
  });

  it('gives the prisma PostgreSQL arm the same local postgres service', async () => {
    const p = await project();
    expect(await p.run(['add', 'database', '--type', 'prisma']), p.err.text()).toBe(0);
    const compose = p.read('docker/compose.yaml');
    expect(compose).toContain('  postgres:');
    expect(compose).toContain('image: postgres:16-alpine');
    expect(compose).toContain("'127.0.0.1:${POSTGRES_PORT:-5432}:5432'");
    expect(p.read('README.md')).toContain(LOCAL_TRANSPORT_HEADING);
    expect(p.read('.env')).toContain(
      'DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/app',
    );
  });

  it('gives the SQLite arm no Compose file and no service', async () => {
    const p = await project();
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
      p.err.text(),
    ).toBe(0);
    expect(p.fs.has('/work/shop/docker/compose.yaml')).toBe(false);
    expect(p.out.text()).not.toContain('up -d postgres');
  });

  it('plans one Compose file with postgres and pgvector for a database and vector-store batch', async () => {
    const p = await project();
    expect(
      await p.run([
        'add',
        'database',
        'vector-store',
        '--type',
        'drizzle',
        '--adapter',
        'pgvector',
      ]),
      p.err.text(),
    ).toBe(0);
    const compose = p.read('docker/compose.yaml');
    expect(compose).toContain('  postgres:');
    expect(compose).toContain('  pgvector:');
    // The two services keep separate host ports: the database on 5432, the
    // vector store on 5433, so neither binding shadows the other.
    expect(compose).toContain("'127.0.0.1:${POSTGRES_PORT:-5432}:5432'");
    expect(compose).toContain("'127.0.0.1:${PGVECTOR_PORT:-5433}:5432'");
    expect(p.out.text()).not.toContain('add this under services:');
  });

  it('follows the kept config dialect: a sqlite project re-added without a dialect gets no postgres service and no @types/pg', async () => {
    const p = await project();
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
      p.err.text(),
    ).toBe(0);
    (p.out.lines as string[]).length = 0;
    expect(await p.run(['add', 'database', '--type', 'drizzle']), p.err.text()).toBe(0);
    // The kept config is the dialect the project runs: the run's missing flag
    // does not turn a file database into a service one.
    expect(p.out.text()).toContain('left drizzle.config.ts unchanged: already present.');
    expect(p.fs.has('/work/shop/docker/compose.yaml')).toBe(false);
    const manifest = JSON.parse(p.read('package.json')) as {
      devDependencies: Record<string, string>;
    };
    expect(manifest.devDependencies['@types/pg']).toBeUndefined();
  });

  it('keeps a kept sqlite config out of the batch Compose list too', async () => {
    const p = await project();
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
      p.err.text(),
    ).toBe(0);
    expect(
      await p.run([
        'add',
        'database',
        'vector-store',
        '--type',
        'drizzle',
        '--adapter',
        'pgvector',
      ]),
      p.err.text(),
    ).toBe(0);
    const compose = p.read('docker/compose.yaml');
    expect(compose).toContain('  pgvector:');
    expect(compose).not.toContain('  postgres:');
    const manifest = JSON.parse(p.read('package.json')) as {
      devDependencies: Record<string, string>;
    };
    expect(manifest.devDependencies['@types/pg']).toBeUndefined();
  });

  // A re-run that keeps the PostgreSQL config changes nothing, so it prints no
  // install line, like any re-run of an installed package; the first run named
  // pg, and the batch case below checks the install line names the kept driver.
  it('keeps the PostgreSQL driver on a re-run whose flag asks for SQLite, and never names the SQLite client', async () => {
    const p = await project();
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'postgresql']),
      p.err.text(),
    ).toBe(0);
    (p.out.lines as string[]).length = 0;
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
      p.err.text(),
    ).toBe(0);
    const out = p.out.text();
    expect(out).toContain('until then the postgresql driver is the one the app needs');
    expect(out).not.toContain('@libsql/client');
    expect(out).not.toContain('npm install');
    expect(p.read('.env')).not.toContain('file:./local.db');
  });

  it('asks for no driver in a batch when the kept one is in the manifest', async () => {
    const p = await project();
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'postgresql']),
      p.err.text(),
    ).toBe(0);
    (p.out.lines as string[]).length = 0;
    expect(
      await p.run(['add', 'database', 'cache', '--type', 'drizzle', '--dialect', 'sqlite']),
      p.err.text(),
    ).toBe(0);
    const next = p.out.text().split('Next:\n')[1] ?? '';
    expect(next).not.toContain('pg');
    expect(next).not.toContain('@libsql/client');
  });

  it('asks for the driver in a batch when the manifest only mentions its name', async () => {
    const p = await project();
    const manifest = JSON.parse(p.read('package.json')) as Record<string, unknown>;
    await p.fs.writeFile(
      '/work/shop/package.json',
      new TextEncoder().encode(JSON.stringify({ ...manifest, keywords: ['pg'] }, null, 2)),
    );
    expect(
      await p.run(['add', 'vector-store', 'cache', '--adapter', 'pgvector']),
      p.err.text(),
    ).toBe(0);
    expect(p.out.text().split('Next:\n')[1]).toMatch(/npm install .*\bpg\b/);
  });

  it('says when an existing drizzle.config.ts is kept, and when its dialect differs', async () => {
    const p = await project();
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
      p.err.text(),
    ).toBe(0);
    (p.out.lines as string[]).length = 0;
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
      p.err.text(),
    ).toBe(0);
    expect(p.out.text()).toContain('left drizzle.config.ts unchanged: already present.');
    (p.out.lines as string[]).length = 0;
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'postgresql']),
      p.err.text(),
    ).toBe(0);
    expect(p.out.text()).toContain(
      "left drizzle.config.ts unchanged: it uses dialect 'sqlite', not 'postgresql'.",
    );
    expect(p.read('drizzle.config.ts')).toContain("dialect: 'sqlite'");
  });

  it.each([
    [['add', 'database', '--type', 'drizzle']],
    [['add', 'database', 'cache', '--type', 'drizzle']],
    [['add', 'cache', 'database', '--type', 'drizzle']],
  ])(
    'refuses before any write when it cannot read the dialect of an existing drizzle.config.ts: %j',
    async (argv) => {
      const p = await project();
      const config = "export default defineConfig({ dialect: 'sqlite', ...override });\n";
      await p.fs.writeFile('/work/shop/drizzle.config.ts', new TextEncoder().encode(config));
      const writes = p.fs.projectWrites.length;
      const mkdirs = p.fs.projectMkdirs.length;
      expect(await p.run(argv)).toBe(1);
      expect(p.err.text()).toContain(
        'drizzle.config.ts already exists, and the CLI cannot read its dialect: pass --dialect postgresql or --dialect sqlite to match it.',
      );
      expect(p.fs.projectWrites.slice(writes)).toEqual([]);
      expect(p.fs.projectMkdirs.slice(mkdirs)).toEqual([]);
      expect(p.read('drizzle.config.ts')).toBe(config);
    },
  );

  it.each([
    [['add', 'database', '--type', 'drizzle']],
    [['add', 'database', '--type', 'drizzle', '--dialect', 'postgresql']],
    [['add', 'cache', 'database', '--type', 'drizzle']],
    [['add', 'database', 'vector-store', '--type', 'drizzle', '--adapter', 'pgvector']],
  ])('refuses before any write a kept dialect the CLI does not scaffold: %j', async (argv) => {
    const p = await project();
    const config = [
      "import { defineConfig } from 'drizzle-kit';",
      "export default defineConfig({ dialect: 'mysql' });",
      '',
    ].join('\n');
    await p.fs.writeFile('/work/shop/drizzle.config.ts', new TextEncoder().encode(config));
    const writes = p.fs.projectWrites.length;
    const mkdirs = p.fs.projectMkdirs.length;
    expect(await p.run(argv)).toBe(1);
    expect(p.err.text()).toContain(
      "drizzle.config.ts runs dialect 'mysql', which the CLI does not scaffold (postgresql or sqlite only), so nothing was added: install @setu-ts/database-plugin and register it by hand with that dialect's Drizzle instance, as DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } })",
    );
    expect(p.err.text()).toContain('packages/database-plugin/#drizzle-on-mysql).');
    expect(p.fs.projectWrites.slice(writes)).toEqual([]);
    expect(p.fs.projectMkdirs.slice(mkdirs)).toEqual([]);
  });

  it('links no README section for a kept dialect the README does not cover', async () => {
    const p = await project();
    const config = [
      "import { defineConfig } from 'drizzle-kit';",
      "export default defineConfig({ dialect: 'turso' });",
      '',
    ].join('\n');
    await p.fs.writeFile('/work/shop/drizzle.config.ts', new TextEncoder().encode(config));
    expect(await p.run(['add', 'database', '--type', 'drizzle'])).toBe(1);
    expect(p.err.text()).toContain(
      "drizzle.config.ts runs dialect 'turso', which the CLI does not scaffold (postgresql or sqlite only), so nothing was added: install @setu-ts/database-plugin and register it by hand with that dialect's Drizzle instance, as DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } }).",
    );
  });

  it('follows --dialect when it cannot read the dialect of an existing drizzle.config.ts', async () => {
    const p = await project();
    const config = "export default defineConfig({ dialect: 'sqlite', ...override });\n";
    await p.fs.writeFile('/work/shop/drizzle.config.ts', new TextEncoder().encode(config));
    expect(
      await p.run(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite']),
      p.err.text(),
    ).toBe(0);
    expect(p.out.text()).toContain(
      'left drizzle.config.ts unchanged: already present; the CLI cannot read its dialect, so this run follows --dialect sqlite.',
    );
    expect(p.read('package.json')).not.toContain('@types/pg');
    expect(p.read('drizzle.config.ts')).toBe(config);
  });

  it('reports an installed database or vector-store plugin that nothing registers', async () => {
    for (const [pkg, symbol] of [
      ['database-plugin', 'DatabasePlugin'],
      ['vector-store-plugin', 'VectorStorePlugin'],
    ] as const) {
      expect(await unregisteredPluginFindings(await parseConfigAst(''), new Set([pkg]))).toEqual([
        { kind: 'plugin-unregistered', pkg, symbol },
      ]);
      expect(
        await unregisteredPluginFindings(
          await parseConfigAst(
            `import { ${symbol} } from '@setu-ts/${pkg}';\nexport const p = ${symbol}({});`,
          ),
          new Set([pkg]),
        ),
      ).toEqual([]);
    }
  });

  it('refuses the decorator plugin in a functional project, naming the class-based scaffold', async () => {
    const p = await project();
    expect(await p.run(['add', 'decorator'])).toBe(1);
    expect(p.err.text()).toContain('This project uses the functional style.');
    expect(p.err.text()).toContain('new <name> --template rest --style class-based');
    expect(p.err.text()).toContain(
      '(or --template microservice; full-stack has no class-based variant)',
    );
    expect(p.read('package.json')).not.toContain('decorator-plugin');
    const classBased = await project(['--style', 'class-based']);
    expect(await classBased.run(['add', 'decorator']), classBased.err.text()).toBe(0);
  });

  for (const [adapter, variable, imports, service, client] of [
    ['qdrant', 'QDRANT_URL', 'QdrantClient', 'qdrant', '@qdrant/js-client-rest@1.20.0'],
    ['pgvector', 'PGVECTOR_URL', "drizzle } from 'drizzle-orm/node-postgres'", 'pgvector', 'pg'],
  ] as const) {
    it(`writes the ${adapter} adapter module, its connection and a Compose service`, async () => {
      const p = await project();
      expect(await p.run(['add', 'vector-store', '--adapter', adapter]), p.err.text()).toBe(0);
      const module = p.read('src/vector-store.ts');
      expect(module).toContain(imports);
      expect(module).toContain(`process.env.${variable} ||`);
      expect(module).toContain('export function vectorStoreAdapter()');
      // pgvector's factory builds the pool from the URL, so it ends it at shutdown.
      if (adapter === 'pgvector') {
        expect(module).toContain('onClose: () => db.$client.end()');
        expect(module).toContain(
          'connection: { connectionString: url, connectionTimeoutMillis: 5_000, query_timeout: 15_000 }',
        );
      }
      expect(p.read('.env')).toContain(`\n${variable}=`);
      expect(p.read('.env.example')).toContain(`\n${variable}=\n`);
      // Tests get a database of their own. Qdrant has none to name.
      if (adapter === 'pgvector')
        expect(p.read('.env.test')).toContain(
          'PGVECTOR_URL=postgresql://postgres:postgres@127.0.0.1:5433/postgres\n',
        );
      expect(p.read('docker/compose.yaml')).toContain(`  ${service}:`);
      // The PostgreSQL database arm keeps host port 5432: pgvector's host
      // port is 5433, and the URL the module falls back to matches it.
      if (adapter === 'pgvector') {
        expect(p.read('docker/compose.yaml')).toContain("'127.0.0.1:${PGVECTOR_PORT:-5433}:5432'");
        expect(p.read('.env')).toContain(
          'PGVECTOR_URL=postgresql://postgres:postgres@127.0.0.1:5433/app',
        );
        expect(module).toContain('postgresql://postgres:postgres@127.0.0.1:5433/app');
      }
      const text = p.out.text();
      expect(text).toContain(
        "In setu.config.ts: VectorStorePlugin({ adapter: vectorStoreAdapter(), collections: [{ name: 'documents', dimensions: 768 }] })",
      );
      expect(text).toContain(
        "Import { VectorStorePlugin } from '@setu-ts/vector-store-plugin' for it.",
      );
      expect(text).toContain("Import { vectorStoreAdapter } from './src/vector-store.ts' for it.");
      expect(text).toContain(client);
      // A second run keeps the module and prints the service the file lacks no more.
      (p.out.lines as string[]).length = 0;
      expect(await p.run(['add', 'vector-store', '--adapter', adapter]), p.err.text()).toBe(0);
      expect(p.out.text()).toContain('left src/vector-store.ts unchanged: already present.');
    });
  }

  it('pins the Qdrant client to the minor release of the Compose image', async () => {
    const p = await project();
    expect(await p.run(['add', 'vector-store', '--adapter', 'qdrant']), p.err.text()).toBe(0);
    const image = /image: qdrant\/qdrant:v(\d+\.\d+)\./.exec(p.read('docker/compose.yaml'))?.[1];
    const client = /@qdrant\/js-client-rest@(\d+\.\d+)\./.exec(p.out.text())?.[1];
    expect(image).toBeDefined();
    expect(client).toBe(image);
  });

  it('adds the service an existing Compose file lacks for the vector store', async () => {
    const p = await project();
    expect(await p.run(['add', 'messaging', '--broker', 'nats']), p.err.text()).toBe(0);
    (p.out.lines as string[]).length = 0;
    expect(await p.run(['add', 'vector-store', '--adapter', 'qdrant']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain('docker/compose.yaml gains the qdrant service.');
    const compose = p.read('docker/compose.yaml');
    expect(compose).toContain('  nats:');
    expect(compose).toContain('  qdrant:');
  });

  it('writes a created Compose file under the project name', async () => {
    const p = await project();
    expect(await p.run(['add', 'messaging', '--broker', 'redis']), p.err.text()).toBe(0);
    const compose = p.read('docker/compose.yaml');
    expect(compose).toContain('name: shop');
    expect(compose.indexOf('name: shop')).toBeLessThan(compose.indexOf('services:'));
  });

  it('keeps every line of an existing Compose file, adds the service, and prints the name: line it lacks', async () => {
    const p = await project();
    const owned = [
      '# mine, keep it',
      'services:',
      '  postgres:',
      '    image: postgres:16',
      '',
    ].join('\n');
    await p.fs.writeFile('/work/shop/docker/compose.yaml', new TextEncoder().encode(owned));
    expect(await p.run(['add', 'messaging', '--broker', 'redis']), p.err.text()).toBe(0);
    const compose = p.read('docker/compose.yaml');
    expect(compose.startsWith(owned)).toBe(true);
    expect(compose).toContain('    image: redis:7');
    // The name: line changes the names of running containers, so it is only printed.
    expect(p.out.text()).toContain('name: shop');
    expect(compose).not.toContain('name:');
  });

  it('prints no name: line when the file already names its project', async () => {
    const p = await project();
    const owned = 'name: mine\nservices:\n  redis:\n    image: redis:7\n';
    await p.fs.writeFile('/work/shop/docker/compose.yaml', new TextEncoder().encode(owned));
    expect(await p.run(['add', 'messaging', '--broker', 'redis']), p.err.text()).toBe(0);
    expect(p.read('docker/compose.yaml')).toBe(owned);
    expect(p.out.text()).not.toContain('no top-level name: line');
  });

  it('gives smtp mail a local Mailpit, its port and the offline test override', async () => {
    const p = await project();
    expect(await p.run(['add', 'mail', '--provider', 'smtp']), p.err.text()).toBe(0);
    expect(p.read('docker/compose.yaml')).toContain('  mailpit:');
    expect(p.read('.env')).toContain('\nSMTP_PORT=1025\n');
    expect(p.out.text()).toContain(
      "createTestApp({ app: await createApp(), without: ['mail-plugin'], overrides: [MailPlugin({ defaults: { from: 'no-reply@example.com' } })] })",
    );
    // The provider is replaced in the one app-owned file every generated test
    // builds the application through (V12-70).
    expect(p.out.text()).toContain('test/support/app.ts');
    expect(p.out.text()).toContain('return createTestApp(');
  });

  it('says nothing is already passed right after writing a Redis lock', async () => {
    const p = await project();
    expect(await p.run(['add', 'scheduler', '--lock', 'redis']), p.err.text()).toBe(0);
    expect(p.read('setu.config.ts')).toContain('distributedLock');
    expect(p.out.text()).not.toContain('already passes these options');
  });

  it('wires zero-config providers on Workers, and refuses an in-memory cache or store there', async () => {
    const p = await project([], 'minimal', 'cloudflare-workers');
    expect(await p.run(['add', 'resilience']), p.err.text()).toBe(0);
    expect(p.read('setu.config.ts')).toContain('ResiliencePlugin(),');
    for (const [pkg, arm, block] of [
      ['cache', "cache: { binding: 'CACHE_KV' }", 'KV'],
      ['storage', "storage: { binding: 'UPLOADS' }", 'R2'],
    ] as const) {
      (p.err.lines as string[]).length = 0;
      const manifest = p.read('package.json');
      expect(await p.run(['add', pkg])).toBe(1);
      expect(p.err.text()).toContain(
        `Cannot add @setu-ts/${pkg}-plugin to a cloudflare-workers project`,
      );
      expect(p.err.text()).toContain(
        `CloudflarePlugin({ env, ${arm} }) (setu add cloudflare registers it`,
      );
      expect(p.err.text()).toContain(`commented ${block} block`);
      expect(p.read('package.json')).toBe(manifest);
    }
  });

  it('refuses the socket vector-store adapters on Workers and does not ask for one there', async () => {
    const p = await project([], 'minimal', 'cloudflare-workers');
    for (const adapter of ['qdrant', 'pgvector']) {
      (p.err.lines as string[]).length = 0;
      expect(await p.run(['add', 'vector-store', '--adapter', adapter])).toBe(1);
      expect(p.err.text()).toContain(`--adapter ${adapter} cannot apply on Cloudflare Workers`);
      expect(p.err.text()).toContain("VectorizeVectorStore from '@setu-ts/cloudflare-plugin'");
      expect(p.read('package.json')).not.toContain('vector-store-plugin');
    }
    (p.out.lines as string[]).length = 0;
    expect(await p.run(['add', 'vector-store', '--adapter', 'memory']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain('new VectorizeVectorStore({ index: env.DOCUMENTS_INDEX })');
  });

  it('installs idempotency on Workers without registering it, and names the Durable Object store', async () => {
    const p = await project([], 'rest', 'cloudflare-workers');
    const before = p.read('setu.config.ts');
    expect(await p.run(['add', 'idempotency']), p.err.text()).toBe(0);
    expect(p.read('package.json')).toContain('@setu-ts/idempotency-plugin');
    expect(p.read('setu.config.ts')).toBe(before);
    expect(p.read('setu.config.ts')).not.toContain('IdempotencyPlugin(');
    expect(p.out.text()).toContain(
      "  On Workers the store must outlive one isolate: export an IdempotencyObject Durable Object and register IdempotencyPlugin({ store: { type: 'custom', store: new DurableObjectIdempotencyStore(env.IDEMPOTENCY, { namespace: '<app>' }) } }) (cloudflare-plugin README, The Durable Object idempotency store).",
    );
  });

  it('leaves a Workers microservice config byte-identical when CloudflarePlugin already serves messaging', async () => {
    const p = await project([], 'microservice', 'cloudflare-workers');
    const config = p.read('setu.config.ts');
    // The scaffold's CloudflarePlugin call carries the messaging arm, past the
    // conditional waitUntil spread.
    expect(config).toContain('messaging:');
    expect(await p.run(['add', 'messaging']), p.err.text()).toBe(0);
    expect(p.read('package.json')).toContain('@setu-ts/messaging-plugin');
    expect(p.read('setu.config.ts')).toBe(config);
    expect(p.out.text()).toContain(
      "  CloudflarePlugin's messaging arm already serves messaging here; nothing to register.",
    );
  });

  it('names the Cloudflare Queues registration for messaging on a Workers rest scaffold', async () => {
    const p = await project([], 'rest', 'cloudflare-workers');
    const before = p.read('setu.config.ts');
    expect(await p.run(['add', 'messaging']), p.err.text()).toBe(0);
    expect(p.read('package.json')).toContain('@setu-ts/messaging-plugin');
    expect(p.read('setu.config.ts')).toBe(before);
    expect(p.out.text()).toContain(
      "  On Workers, messaging runs on Cloudflare Queues: register CloudflarePlugin({ env, messaging: { binding: 'MESSAGES' } }) and export createMessagingHandler(app) as the queue handler (cloudflare-plugin README, Messaging).",
    );
  });

  it('serves the database from D1 on Workers and prints the registration steps', async () => {
    for (const argv of [['database'], ['database', '--type', 'memory']] as const) {
      const p = await project([], 'rest', 'cloudflare-workers');
      const before = p.read('setu.config.ts');
      expect(await p.run(['add', ...argv]), p.err.text()).toBe(0);
      expect(p.read('package.json')).toContain('@setu-ts/database-plugin');
      expect(p.read('setu.config.ts')).toBe(before);
      expect(p.read('setu.config.ts')).not.toContain('DatabasePlugin(');
      const out = p.out.text();
      expect(out).toContain(
        '  On Cloudflare Workers, serve the database from D1 (it needs @setu-ts/cloudflare-plugin: setu add cloudflare):',
      );
      expect(out).toContain(
        "  DatabasePlugin({ type: 'custom', adapter: new D1Adapter(env.DB as ID1Database) })",
      );
      expect(out).toContain("  import { DatabasePlugin } from '@setu-ts/database-plugin';");
      expect(out).toContain(
        "  import { D1Adapter, type ID1Database } from '@setu-ts/cloudflare-plugin';",
      );
      expect(out).toContain(
        '  Uncomment the [[d1_databases]] block in wrangler.toml (binding DB), then manage tables with wrangler d1 migrations create <database> <name> and wrangler d1 migrations apply <database>.',
      );
    }
  });

  it('refuses a socket database driver on Workers before any edit', async () => {
    for (const type of ['drizzle', 'mongodb'] as const) {
      const p = await project([], 'rest', 'cloudflare-workers');
      const before = p.read('setu.config.ts');
      const manifest = p.read('package.json');
      expect(await p.run(['add', 'database', '--type', type])).toBe(1);
      expect(p.err.text()).toContain(
        `--type ${type} cannot apply on Cloudflare Workers: its driver opens a socket connection. Serve the database from D1 instead (setu add database prints the registration).`,
      );
      expect(p.read('setu.config.ts')).toBe(before);
      expect(p.read('package.json')).toBe(manifest);
    }
  });

  it('registers the worker pool on Workers and says every run() rejects there', async () => {
    const p = await project([], 'rest', 'cloudflare-workers');
    expect(await p.run(['add', 'worker-pool']), p.err.text()).toBe(0);
    expect(p.read('setu.config.ts')).toContain('WorkerPoolPlugin()');
    expect(p.out.text()).toContain(
      '  On Cloudflare Workers, WorkerPoolPlugin registers but every run() rejects: a Worker has no threads. The same config still deploys to Node, Deno and Bun.',
    );
  });

  it('names the Durable Object store again when idempotency is re-added on Workers', async () => {
    const p = await project([], 'rest', 'cloudflare-workers');
    expect(await p.run(['add', 'idempotency']), p.err.text()).toBe(0);
    (p.out.lines as string[]).length = 0;
    expect(await p.run(['add', 'idempotency']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain('is already installed');
    expect(p.out.text()).toContain(
      "  On Workers the store must outlive one isolate: export an IdempotencyObject Durable Object and register IdempotencyPlugin({ store: { type: 'custom', store: new DurableObjectIdempotencyStore(env.IDEMPOTENCY, { namespace: '<app>' }) } }) (cloudflare-plugin README, The Durable Object idempotency store).",
    );
    expect(p.out.text()).not.toContain('Register IdempotencyPlugin()');
  });

  it('prints the D1 guidance again when the memory database arm is re-added on Workers', async () => {
    const p = await project([], 'rest', 'cloudflare-workers');
    expect(await p.run(['add', 'database', '--type', 'memory']), p.err.text()).toBe(0);
    (p.out.lines as string[]).length = 0;
    expect(await p.run(['add', 'database', '--type', 'memory']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain('is already installed');
    expect(p.out.text()).toContain(
      '  On Cloudflare Workers, serve the database from D1 (it needs @setu-ts/cloudflare-plugin: setu add cloudflare):',
    );
    expect(p.out.text()).not.toContain("Register DatabasePlugin({ type: 'memory' })");
  });

  it('still writes the memory database call on Node, where a driver opens a socket', async () => {
    const p = await project();
    expect(await p.run(['add', 'database']), p.err.text()).toBe(0);
    expect(p.read('setu.config.ts')).toContain("DatabasePlugin({ type: 'memory' })");
    expect(p.out.text()).toContain(
      "  setu.config.ts now registers DatabasePlugin({ type: 'memory' }).",
    );
  });

  it('names the security guard a marked MCP route needs, and prints di and sdk guidance', async () => {
    const p = await project();
    expect(await p.run(['add', 'mcp']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain('Each marked route also needs a security guard');
    (p.out.lines as string[]).length = 0;
    expect(await p.run(['add', 'di']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain('setu.config.ts now registers DiPlugin().');
    (p.out.lines as string[]).length = 0;
    expect(await p.run(['add', 'sdk']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain('The client script boots the app and writes its typed client');
  });

  it('prints the full-stack auth arm and when JWT_SECRET is read', async () => {
    const p = await project([], 'full-stack');
    expect(await p.run(['add', 'auth']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain('auth: { signIn: { providers: [] }, local: { verify:');
    expect(p.out.text()).toContain('JWT_SECRET (written to the dotenv file) is read only when');
  });

  it('adds the view routes to the README and names the one StaticPlugin', async () => {
    const p = await project();
    expect(await p.run(['add', 'view']), p.err.text()).toBe(0);
    const readme = p.read('README.md');
    expect(readme).toContain('- `/ui` — the example page');
    expect(readme).toContain('- `/assets` — its built CSS');
    expect(p.out.text()).toContain("It is the project's one StaticPlugin");
    expect(withServedRoutes(readme)).toBeUndefined();
    expect(withServedRoutes('# x\n')).toBeUndefined();
    expect(withServedRoutes('# x\n\n## What it serves\n\nNothing yet.\n')).toBeUndefined();
  });

  it('lists /assets only when this run wired the CSS StaticPlugin call', async () => {
    const call = "StaticPlugin({ root: './build/assets', urlPrefix: '/assets' })";
    // Each config already has a StaticPlugin, so `add view` wires nothing; the
    // text cannot tell whether a matching call is a live registration.
    const shapes: readonly (readonly [string, string, string])[] = [
      // A StaticPlugin serving another directory.
      ['', "StaticPlugin({ root: './public' }),", ''],
      // A string naming the call, beside a StaticPlugin serving another directory.
      [`export const NOTE = "${call}";\n`, "StaticPlugin({ root: './public' }),", ''],
      // An unused helper inside the factory holding the exact call.
      [
        '',
        "StaticPlugin({ root: './public' }),",
        `const unused = () => ${call};\n  void unused;\n  `,
      ],
      // The exact call already registered: still not inferred.
      ['', `${call},`, ''],
    ];
    for (const [before, registration, inside] of shapes) {
      const p = await project();
      const config = p
        .read('setu.config.ts')
        .replace(
          '...(devtool?.plugins ?? [])',
          `${registration}\n      ...(devtool?.plugins ?? [])`,
        )
        .replace('  const app = createApplication(', `  ${inside}const app = createApplication(`);
      expect(config).toContain(registration);
      if (inside !== '') expect(config).toContain('const unused = () =>');
      await p.fs.writeFile(
        '/work/shop/setu.config.ts',
        new TextEncoder().encode(
          `import { StaticPlugin } from '@setu-ts/static-plugin';\n${before}${config}`,
        ),
      );
      expect(await p.run(['add', 'view']), p.err.text()).toBe(0);
      expect(p.read('README.md')).toContain('- `/ui` — the example page');
      expect(p.read('README.md')).not.toContain('- `/assets`');
    }
    expect(withServedRoutes('# x\n\n## What it serves\n\n- `/` — hello\n', false)).not.toContain(
      '/assets',
    );
  });

  it('adds the view routes after the last bullet, wrapped or at the end of the file', () => {
    const routes = '- `/ui` — the example page `setu add view` wrote, rendered by ViewPlugin';
    // A last bullet with no line feed after it: the routes follow it, after the heading.
    const unterminated = withServedRoutes('# x\n\n## What it serves\n\n- `/` — hello')!;
    expect(unterminated.indexOf(routes)).toBeGreaterThan(unterminated.indexOf('- `/` — hello'));
    expect(unterminated.startsWith('# x\n\n## What it serves\n\n- `/` — hello\n- `/ui`')).toBe(
      true,
    );
    // A wrapped last bullet keeps its continuation line, and the next section stays after.
    const wrapped = withServedRoutes(
      '# x\n\n## What it serves\n\n- `/` — a long line\n  that wraps here\n\n## Run\n',
    )!;
    expect(wrapped).toContain('- `/` — a long line\n  that wraps here\n- `/ui`');
    expect(wrapped.indexOf('## Run')).toBeGreaterThan(wrapped.indexOf('- `/assets`'));
  });

  it('adds the local services section for Mailpit and Qdrant, and the test override on full-stack too', async () => {
    for (const [args, service] of [
      [['add', 'mail', '--provider', 'smtp'], 'mailpit'],
      [['add', 'vector-store', '--adapter', 'qdrant'], 'qdrant'],
    ] as const) {
      const p = await project();
      expect(await p.run([...args]), p.err.text()).toBe(0);
      const readme = p.read('README.md');
      expect(readme).toContain('## Local transport services');
      expect(readme).toContain('`/health` reports each one down until it is listening');
      expect(readme.indexOf('## Local transport services')).toBeLessThan(readme.indexOf('## Run'));
      expect(p.read('docker/compose.yaml')).toContain(`  ${service}:`);
      expect(p.out.text()).toContain('README.md gains the Local transport services section.');
    }
    const rest = await project();
    expect(await rest.run(['add', 'mail', '--provider', 'smtp']), rest.err.text()).toBe(0);
    expect(rest.out.text()).toContain("without: ['mail-plugin']");
    const fullStack = await project([], 'full-stack');
    expect(await fullStack.run(['add', 'mail', '--provider', 'smtp']), fullStack.err.text()).toBe(
      0,
    );
    expect(fullStack.out.text()).toContain('Local mail goes to Mailpit');
    expect(fullStack.out.text()).toContain("without: ['mail-plugin']");
  });

  it('writes the Mailpit README claims only when the smtp registration was written', async () => {
    const p = await project();
    expect(await p.run(['add', 'mail', '--provider', 'smtp']), p.err.text()).toBe(0);
    expect(p.read('README.md')).toContain(LOCAL_TRANSPORT_HEADING);
    expect(p.out.text()).toContain(
      'the mail health indicator and /health stay up only while it runs.',
    );
  });

  it('leaves the README alone and drops the health clause when smtp is not written', async () => {
    const p = await project();
    const config = p
      .read('setu.config.ts')
      .replace(
        '...(devtool?.plugins ?? []),',
        "MailPlugin({ provider: 'log' }),\n      ...(devtool?.plugins ?? []),",
      );
    await p.fs.writeFile(
      '/work/shop/setu.config.ts',
      new TextEncoder().encode(`import { MailPlugin } from '@setu-ts/mail-plugin';\n${config}`),
    );
    expect(p.read('README.md')).not.toContain(LOCAL_TRANSPORT_HEADING);
    expect(await p.run(['add', 'mail', '--provider', 'smtp']), p.err.text()).toBe(0);
    expect(p.read('README.md')).not.toContain(LOCAL_TRANSPORT_HEADING);
    expect(p.read('docker/compose.yaml')).toContain('  mailpit:');
    expect(p.out.text()).toContain(
      'Mailpit (inbox at http://localhost:8025) receives mail once the existing MailPlugin call uses the smtp provider; the existing call was left as it is.',
    );
    expect(p.out.text()).not.toContain(
      'Local mail goes to Mailpit (inbox at http://localhost:8025).',
    );
    expect(p.out.text()).not.toContain(
      'the mail health indicator and /health stay up only while it runs.',
    );
  });

  it("names the full-stack starter's kept mail option, not a missing MailPlugin call", async () => {
    const p = await project([], 'full-stack');
    const config = p.read('setu.config.ts');
    // The starter's options are the object the config callback returns.
    expect(config.match(/return \{/g)).toHaveLength(1);
    await p.fs.writeFile(
      '/work/shop/setu.config.ts',
      new TextEncoder().encode(
        config.replace('return {', "return {\n        mail: { provider: 'log' },"),
      ),
    );
    expect(await p.run(['add', 'mail', '--provider', 'smtp']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain(
      "once the starter's existing mail option uses the smtp provider",
    );
    expect(p.out.text()).not.toContain('once MailPlugin is registered');
  });

  it('names no existing MailPlugin call when the configuration has none to keep', async () => {
    const p = await project();
    await p.fs.rm('/work/shop/setu.config.ts');
    expect(await p.run(['add', 'mail', '--provider', 'smtp']), p.err.text()).toBe(0);
    expect(p.out.text()).toContain(
      'Mailpit (inbox at http://localhost:8025) receives mail once MailPlugin is registered with the smtp provider.',
    );
    expect(p.out.text()).not.toContain('the existing MailPlugin call');
  });

  it('reports installed providers that require registration', async () => {
    for (const [pkg, { symbol }] of CONFIGURED_PROVIDERS) {
      expect(await unregisteredPluginFindings(await parseConfigAst(''), new Set([pkg]))).toEqual(
        pkg === 'cloudflare-plugin' ? [] : [{ kind: 'plugin-unregistered', pkg, symbol }],
      );
      expect(ZERO_CONFIG_WIRINGS.has(pkg)).toBe(false);
    }
    expect(CONFIGURED_PROVIDERS.has('auth-plugin')).toBe(false);
    expect(
      await unregisteredPluginFindings(
        await parseConfigAst(
          "import { transportPlugins } from './src/transport/index.ts';\nexport const p = [...transportPlugins()];",
        ),
        new Set(['grpc-plugin']),
      ),
    ).toEqual([]);
    const workers = 'export function createApp(env = {}, waitUntil?: () => void) {}';
    expect(
      await unregisteredPluginFindings(
        await parseConfigAst(workers),
        new Set(['cache-plugin', 'storage-plugin']),
      ),
    ).toEqual([]);
    expect(
      await unregisteredPluginFindings(await parseConfigAst(''), new Set(['cache-plugin'])),
    ).toHaveLength(1);
  });

  // A custom broker is the application's own instance, so the command never
  // inserts a MessagingPlugin: the note points at the configuration that
  // already serves messaging, and a second registration would be refused at
  // startup. Which line says so depends on what the configuration holds.
  it('points a custom broker at the existing MessagingPlugin call on a microservice scaffold', async () => {
    const p = await project([], 'microservice');
    expect(await p.run(['add', 'messaging', '--broker', 'custom']), p.err.text()).toBe(0);
    const text = p.out.text();
    expect(text).toContain(
      "  Replace the options of the existing MessagingPlugin(...) call in setu.config.ts with { broker: 'custom', instance: <your ICustomMessageBroker> }; a second MessagingPlugin is refused at startup.",
    );
    expect(text).toContain('#writing-a-custom-broker');
    // The register line would suggest a second registration beside the call
    // the scaffold already holds.
    expect(text).not.toContain('register MessagingPlugin({ broker');
    expect(p.read('setu.config.ts')).toContain('MessagingPlugin(),');
  });

  it('points a custom broker at the starter messaging option on a full-stack scaffold', async () => {
    const p = await project([], 'full-stack');
    expect(await p.run(['add', 'messaging', '--broker', 'custom']), p.err.text()).toBe(0);
    const text = p.out.text();
    expect(text).toContain(
      "  Set the starter's messaging option in setu.config.ts: messaging: { broker: 'custom', instance: <your ICustomMessageBroker> }",
    );
    expect(text).toContain('#writing-a-custom-broker');
    expect(text).not.toContain('register MessagingPlugin({ broker');
    expect(text).not.toContain('Replace the options');
    // The starter owns the registration; the config holds no MessagingPlugin
    // call of its own to replace.
    expect(p.read('setu.config.ts')).not.toContain('MessagingPlugin');
  });

  it('names the custom-broker registration for a rest scaffold with no messaging', async () => {
    const p = await project();
    expect(await p.run(['add', 'messaging', '--broker', 'custom']), p.err.text()).toBe(0);
    const text = p.out.text();
    expect(text).toContain(
      "  A custom broker is your own ICustomMessageBroker instance; register MessagingPlugin({ broker: 'custom', instance: <your broker> }) in setu.config.ts.",
    );
    expect(text).toContain('#writing-a-custom-broker');
  });
});
