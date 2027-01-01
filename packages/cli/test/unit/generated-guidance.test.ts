/** Generated code, README text and command guidance the CLI writes for each project shape. @module */
import { describe, expect, it } from 'vitest';
import { format } from 'prettier';
import ts from 'typescript';
import type { z } from 'zod';
import { runCli } from '../../src/cli.ts';
import { commandFlagsFor } from '../../src/flags.ts';
import { generateSchema } from '../../src/schematics/schema.ts';
import { generateEventHandler } from '../../src/schematics/event-handler.ts';
import { generateJob } from '../../src/schematics/job.ts';
import { generateMiddleware } from '../../src/schematics/middleware.ts';
import { moduleService } from '../../src/schematics/module-files.ts';
import { generateService } from '../../src/schematics/service.ts';
import { generateFullStackModule } from '../../src/schematics/module-full-stack.ts';
import { getTemplate } from '../../src/templates/registry.ts';
import { MINIMAL_HOST } from '../../src/templates/minimal.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { withBrokerArgs, withQueueArgs, brokerEnvVariables } from '../../src/templates/broker.ts';
import { BROKERS, brokerSpec } from '../../src/workspace/transport.ts';
import { rpcSpec } from '../../src/workspace/rpc.ts';
import { withWorkspaceMember } from '../../src/workspace/member-host.ts';
import { workspaceProfile } from '../../src/workspace/runtime-profile.ts';
import { PRETTIER_OPTIONS } from '../../src/templates/npm-tooling.ts';
import { ZERO_CONFIG_WIRINGS } from '../../src/utils/plugin-wirings.ts';
import { unregisteredPluginFindings } from '../../src/diagnostics/wiring.ts';
import { parseConfigAst } from '../../src/diagnostics/config-ast.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { gatherFacts } from '../../src/agents/facts.ts';
import { renderBrief } from '../../src/agents/render.ts';
import { BRIEF_BEGIN } from '../../src/agents/brief-file.ts';
import { nodeDevtoolEnvFileFlag, planNodeDevtool } from '../../src/devtool/npm-manifest.ts';
import { envFileDeclaration } from '../../src/diagnostics/env-declaration.ts';
import { FRAMEWORK_RANGE } from '../../src/templates/framework-specifier.ts';
import { CachePlugin } from '@setu-ts/cache-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { agentFacts } from '../fixtures/agent-facts.ts';
import { options } from './schematics/_shared.ts';
import { importSource, tempDir } from '../../../../test/node-helpers.ts';
import { rm } from 'node:fs/promises';

const names = deriveNames('order-created');
const text = (files: readonly { path: string; contents: string }[], path: string): string => {
  const file = files.find((entry) => entry.path === path);
  if (file === undefined) throw new Error(`Missing ${path}`);
  return file.contents;
};
function harness() {
  const fs = createFakeFs();
  const out = createRecorder();
  const err = createRecorder();
  return {
    fs,
    out,
    err,
    run: (args: readonly string[], cwd = '/work') =>
      runCli(args, {
        fs,
        cwd,
        log: out.sink,
        error: err.sink,
        now: () => 0,
        secret: () => 's'.repeat(64),
        portAvailable: () => Promise.resolve(true),
      }),
  };
}

describe('generated code and guidance', () => {
  it('names --api on the --page help line and documents the flag', async () => {
    const h = harness();
    expect(await h.run(['g', '--help'])).toBe(0);
    expect(h.out.lines.find((line) => line.startsWith('  --page'))).toContain('--api');
    expect(h.out.text()).toContain('  --api');
    expect(commandFlagsFor('generate', undefined)!.documented).toContain('api');
  });
  it.each(['pubsub', 'service-bus'] as const)(
    'names every variable %s needs, and no dotenv file a minimal project has not got',
    async (broker) => {
      const h = harness();
      expect(await h.run(['new', 'svc', '--runtime', 'node', '--yes'])).toBe(0);
      expect(h.fs.has('/work/svc/.env.example')).toBe(false);
      const add = ['add', 'messaging', '--broker', broker, '--dir', '/work/svc'];
      expect(await h.run(add), h.err.text()).toBe(0);
      const [connection, emulator] = brokerEnvVariables(brokerSpec(broker));
      expect(h.out.text()).toContain(
        `loads no dotenv file (no envFilePath); set ${connection!.name} and ${emulator!.name} where the app reads them.`,
      );
      expect(h.out.text()).toContain(
        `${emulator!.name} names the local emulator (${emulator!.develop}); leave it unset`,
      );
      const readme = h.fs.read('/work/svc/README.md').replace(/\s+/g, ' ');
      expect(readme).toContain(
        'Connection variables with a local default are listed in the dotenv file; set any others before starting.',
      );
      expect(readme).not.toContain('.env');
    },
  );
  it('names the dotenv file a project does have in its README', async () => {
    const h = harness();
    const flags = ['--template', 'rest', '--dotenv', 'local.env', '--yes'];
    expect(await h.run(['new', 'svc', '--runtime', 'node', ...flags]), h.err.text()).toBe(0);
    expect(await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/svc'])).toBe(0);
    expect(
      await h.run([
        'new',
        'other',
        '--broker',
        'redis',
        '--runtime',
        'node',
        ...flags,
        '--template',
        'microservice',
      ]),
    ).toBe(0);
    for (const project of ['svc', 'other']) {
      const readme = h.fs.read(`/work/${project}/README.md`).replace(/\s+/g, ' ');
      expect(readme).toContain(
        'Connection variables with a local default are listed in `local.env.example`; set any others before starting. A container does not read `local.env`.',
      );
      expect(h.fs.has(`/work/${project}/local.env.example`)).toBe(true);
    }
  });
  it('registers validation on minimal and diagnoses its missing registration', async () => {
    expect(ZERO_CONFIG_WIRINGS.get('validation-plugin')).toEqual({ symbol: 'ValidationPlugin' });
    const installed = new Set(['validation-plugin']);
    expect(await unregisteredPluginFindings(await parseConfigAst(''), installed)).toEqual([
      { kind: 'plugin-unregistered', pkg: 'validation-plugin', symbol: 'ValidationPlugin' },
    ]);
    expect(
      await unregisteredPluginFindings(
        await parseConfigAst(
          `import { createRestApp } from '@setu-ts/rest-starter'; createRestApp({});`,
        ),
        installed,
      ),
    ).toEqual([]);
    const h = harness();
    expect(await h.run(['new', 'api'])).toBe(0);
    expect(await h.run(['add', 'validation'], '/work/api'), h.err.text()).toBe(0);
    expect(h.fs.read('/work/api/setu.config.ts')).toContain(
      "ValidationPlugin({ errorFormat: 'rfc9457' })",
    );
  });

  it('refuses populated bodies until schema fields exist and prints both bindings', async () => {
    const contents = generateSchema(names, options(['validation-plugin']))[0]!.contents;
    expect(contents).toContain('z.strictObject({})');
    expect(contents).toContain('body.value(ctx)');
    expect(contents).toContain('@ValidateBody(OrderCreated)');
    // Execute the emitted expression with the same Zod version as a generated project.
    const source = ts.transpileModule(contents.replace("import { z } from 'zod';", ''), {
      compilerOptions: { module: ts.ModuleKind.ESNext },
    }).outputText;
    const loaded: { OrderCreated: z.ZodType } = await import(
      `data:text/javascript,${encodeURIComponent("import { z } from '" + import.meta.resolve('zod') + "';\n" + source)}`
    );
    expect(loaded.OrderCreated.safeParse({ field: 'refused' }).success).toBe(false);
    for (const template of ['rest', 'class-based']) {
      const h = harness();
      expect(await h.run(['new', 'api', '--template', template])).toBe(0);
      expect(await h.run(['g', 'schema', 'order-created'], '/work/api'), h.err.text()).toBe(0);
      expect(h.out.text()).toContain('Bind src/shared/schemas/order-created.schemas.ts:');
      expect(h.out.text()).toContain(
        template === 'rest'
          ? 'const body = validateBody(OrderCreated)'
          : '@ValidateBody(OrderCreated)',
      );
    }
  });

  it.each([
    ['redis', 'Redis at REDIS_URL'],
    ['rabbitmq', 'RabbitMQ at RABBITMQ_URL'],
    ['nats', 'NATS at NATS_URL'],
    ['kafka', 'Kafka at KAFKA_BROKERS'],
    ['pubsub', 'the Pub/Sub emulator at PUBSUB_EMULATOR_HOST (project PUBSUB_PROJECT_ID)'],
    ['service-bus', 'the Service Bus emulator at SERVICE_BUS_CONNECTION_STRING'],
  ])('names the setting that holds the %s address', async (broker, target) => {
    const h = harness();
    expect(await h.run(['new', 'api', '--template', 'rest'])).toBe(0);
    expect(await h.run(['add', 'messaging', '--broker', broker], '/work/api'), h.err.text()).toBe(
      0,
    );
    expect(h.out.text()).toContain(
      `  The app and generated tests now connect to ${target} during startup.\n`,
    );
  });

  it('covers every broker with a connection in the address table', () => {
    const named = BROKERS.filter((name) => brokerSpec(name)?.connection !== undefined);
    expect(named).toEqual(['redis', 'rabbitmq', 'nats', 'kafka', 'pubsub', 'service-bus']);
  });

  it('names every real Redis provider and its offline replacement', async () => {
    for (const [pkg, factory, flag] of [
      ['cache', CachePlugin, '--store'],
      ['queue', QueuePlugin, '--queue'],
      ['messaging', MessagingPlugin, '--broker'],
      ['scheduler', SchedulerPlugin, '--lock'],
      // Not a cli devDependency: its default name is pinned from the source
      // (`idempotency-plugin/src/plugin/idempotency-plugin.ts`, `name: 'idempotency-plugin'`).
      ['idempotency', undefined, '--store'],
      ['realtime-backplane', RealtimeBackplanePlugin, '--backplane'],
    ] as const) {
      const h = harness();
      expect(await h.run(['new', 'api', '--template', 'rest'])).toBe(0);
      expect(await h.run(['add', pkg, flag, 'redis'], '/work/api'), h.err.text()).toBe(0);
      if (factory !== undefined) expect(factory().name).toBe(`${pkg}-plugin`);
      expect(h.out.text()).toContain(`without: ['${pkg}-plugin']`);
      expect(h.out.text()).toContain(
        `overrides: [${ZERO_CONFIG_WIRINGS.get(`${pkg}-plugin`)!.symbol}()]`,
      );
      expect(h.out.text()).toContain('connect to Redis at REDIS_URL during startup');
      expect(h.out.text()).toContain(
        'Start Redis: docker compose -f docker/compose.yaml up -d redis',
      );
      // The hint names a file this same run wrote.
      expect(await h.fs.readFile('/work/api/docker/compose.yaml')).toBeDefined();
    }
    for (const name of BROKERS) {
      const spec = brokerSpec(name)!;
      const [variable] = brokerEnvVariables(spec);
      if (variable === undefined) continue;
      // Every connection setting is named for what it is (a URL, a broker list, a
      // project id, a connection string), never described as a transport.
      expect(variable.description, name).toContain(
        `${variable.name} configures the ${spec.name} connection.`,
      );
      expect(variable.description, name).not.toContain('transport');
    }
  });

  it('adds redis to an existing Compose file that lacks it', async () => {
    const h = harness();
    expect(await h.run(['new', 'api', '--template', 'rest'])).toBe(0);
    await h.fs.mkdir('/work/api/docker', { recursive: true });
    await h.fs.writeFile(
      '/work/api/docker/compose.yaml',
      new TextEncoder().encode('services:\n  db:\n    image: postgres:17\n'),
    );
    expect(await h.run(['add', 'cache', '--store', 'redis'], '/work/api'), h.err.text()).toBe(0);
    const out = h.out.text();
    expect(out).toContain('docker/compose.yaml gains the redis service.');
    expect(out).toContain('Start Redis: docker compose -f docker/compose.yaml up -d redis');
    const compose = h.fs.read('/work/api/docker/compose.yaml');
    expect(compose).toContain('  db:\n    image: postgres:17\n');
    expect(compose).toMatch(/^ {2}redis:$/m);
  });

  it('writes database URLs per dialect without replacing an existing value', async () => {
    for (const [type, dialect, url] of [
      ['drizzle', 'postgresql', 'postgresql://postgres:postgres@127.0.0.1:5432/app'],
      ['drizzle', 'sqlite', 'file:./local.db'],
      ['prisma', '', 'postgresql://postgres:postgres@127.0.0.1:5432/app'],
    ]) {
      const h = harness();
      expect(await h.run(['new', 'api'])).toBe(0);
      const args = [
        'add',
        'database',
        '--type',
        type!,
        ...(dialect === '' ? [] : ['--dialect', dialect!]),
      ];
      expect(await h.run(args, '/work/api'), h.err.text()).toBe(0);
      expect(h.fs.read('/work/api/.env')).toContain(`DATABASE_URL=${url}\n`);
      expect(h.fs.read('/work/api/.env.example')).toContain('DATABASE_URL=\n');
      await h.fs.writeFile('/work/api/.env', new TextEncoder().encode('DATABASE_URL=mine\n'));
      expect(await h.run(args, '/work/api')).toBe(0);
      expect(h.fs.read('/work/api/.env')).toBe('DATABASE_URL=mine\n');
    }
    const h = harness();
    expect(await h.run(['new', 'api', '--runtime', 'deno'])).toBe(0);
    expect(await h.run(['add', 'database', '--type', 'drizzle'], '/work/api'), h.err.text()).toBe(
      0,
    );
    expect(h.fs.has('/work/api/.env')).toBe(false);
    expect(h.out.text()).toContain(
      'Set DATABASE_URL (local default postgresql://postgres:postgres@127.0.0.1:5432/app) in the environment that runs db:generate/db:migrate.',
    );
  });

  it('evaluates the written Prisma config: an unset DATABASE_URL is left for Prisma to refuse', async () => {
    const h = harness();
    expect(await h.run(['new', 'api'])).toBe(0);
    expect(await h.run(['add', 'database', '--type', 'prisma'], '/work/api'), h.err.text()).toBe(0);
    const config = h.fs.read('/work/api/prisma.config.ts');
    // The config loads .env relative to the working directory it runs in, so
    // an empty temporary directory is a project with no .env and no
    // environment: what it exports is exactly what the environment holds.
    const directory = await tempDir({ prefix: 'prisma-config-' });
    const previous = { cwd: process.cwd(), url: process.env.DATABASE_URL };
    process.chdir(directory);
    try {
      delete process.env.DATABASE_URL;
      const unset = (await importSource(config)) as { default: { datasource: { url?: string } } };
      expect(unset.default.datasource.url).toBeUndefined();
      // An empty value is missing too, so Prisma's own refusal names the command.
      process.env.DATABASE_URL = '';
      const empty = (await importSource(config)) as { default: { datasource: { url?: string } } };
      expect(empty.default.datasource.url).toBeUndefined();
      process.env.DATABASE_URL = 'postgresql://x';
      const loaded = (await importSource(config)) as { default: { datasource: { url: string } } };
      expect(loaded.default.datasource.url).toBe('postgresql://x');
    } finally {
      process.chdir(previous.cwd);
      if (previous.url === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous.url;
      await rm(directory, { recursive: true });
    }
  });

  it('reports each independent development transport and survives Prettier', async () => {
    const section = getTemplate('microservice')!.manifest!.readmeSection;
    if (typeof section !== 'function') throw new Error('Missing development transport renderer');
    expect(section('setu', 'node')).toContain('Messaging is in-memory');
    for (const broker of [false, true])
      for (const queue of [false, true]) {
        let host = resolveHost(getTemplate('microservice')!, 'node');
        if (broker) host = withBrokerArgs(host, brokerSpec('redis')!, workspaceProfile('node'));
        if (queue) host = withQueueArgs(host, brokerSpec('redis')!, workspaceProfile('node'));
        const readme = text(projectFiles('api', 'node', host), 'README.md');
        expect(readme.includes('Messaging is in-memory')).toBe(!broker);
        expect(readme.includes('Queue is in-memory')).toBe(!queue);
        expect(readme).toContain('spans are dropped');
        expect(readme).toContain('Discovery is static and empty');
        expect(await format(readme, { ...PRETTIER_OPTIONS, parser: 'markdown' })).toBe(readme);
      }
  });

  it('tells a workspace member where its transports come from, for both styles', async () => {
    // A member's options come from its CLI-owned transport module, so the call text
    // says nothing about the broker; the section must hold for every workspace broker.
    for (const template of [
      getTemplate('microservice')!,
      getTemplate('microservice')!.classBased!,
    ]) {
      const section = template.manifest!.readmeSection;
      if (typeof section !== 'function') throw new Error('Missing development transport renderer');
      const member = section('setu', 'node', true);
      const prose = member.replace(/\n\s+/g, ' ');
      expect(prose).toContain('`src/transport/index.ts`');
      expect(prose).toContain('With the `memory` broker both are in-memory');
      // The queue-less brokers are named from the broker table, not from memory.
      for (const name of BROKERS)
        if (name !== 'memory')
          expect(prose.includes(`\`${name}\``), name).toBe(
            brokerSpec(name).queueArgs === undefined,
          );
      expect(prose).toContain('`setu workspace broker <name>`');
      expect(member).not.toContain('Messaging is in-memory');
      expect(member).not.toContain('Discovery is static and empty');
      expect(await format(member, { ...PRETTIER_OPTIONS, parser: 'markdown' })).toBe(member);
    }
  });

  it('tells a gRPC member how a proto reaches a caller, and an HTTP member nothing', async () => {
    const member = (rpc: 'http' | 'grpc', name: string): string => {
      const host = withWorkspaceMember(
        resolveHost(MINIMAL_HOST, 'node'),
        brokerSpec('memory')!,
        rpcSpec(rpc),
        name,
        workspaceProfile('node'),
      );
      return text(projectFiles(name, 'node', host), 'README.md');
    };
    const readme = member('grpc', 'billing');
    expect(readme).toContain('## gRPC');
    expect(readme).toContain('This member also serves Connect/gRPC beside its HTTP routes');
    expect(readme).toContain('`npm run proto:gen`');
    expect(readme).toContain('`proto/README.md` shows the call');
    expect(readme).toContain("grpcClient(services, YourService, 'billing')");
    expect(await format(readme, { ...PRETTIER_OPTIONS, parser: 'markdown' })).toBe(readme);
    expect(member('http', 'orders')).not.toContain('## gRPC');
  });

  it('names the devtool launcher and the devtool client in the generated README', () => {
    const host = { ...resolveHost(MINIMAL_HOST, 'node'), devtoolPort: 4919 };
    const readme = text(projectFiles('api', 'node', host), 'README.md');
    expect(readme).toContain('with session credentials from the devtool launcher');
    expect(readme).toContain('enter this port in the devtool client');
    expect(readme).not.toContain('the extension');
  });

  it('renders truthful README guidance and a shutdown fallback', () => {
    const minimal = projectFiles('api', 'node', resolveHost(MINIMAL_HOST, 'node'));
    expect(text(minimal, 'main.ts')).toContain(
      'else console.error(`Graceful shutdown failed: ${describeError(error)}`)',
    );
    const rest = text(
      projectFiles('api', 'node', resolveHost(getTemplate('rest')!, 'node')),
      'README.md',
    );
    expect(rest).toContain('generate module billing');
    expect(rest).not.toContain('DI graph validation happens at boot');
    expect(rest).toContain('are served on the application port');
    expect(rest).toContain('swagger: false');
    const decorated = text(
      projectFiles('api', 'node', resolveHost(getTemplate('class-based')!, 'node')),
      'README.md',
    );
    expect(decorated).toContain('DI graph validation happens at boot');
  });

  it('describes at-most-once delivery in both event arms and how jobs register', () => {
    for (const plugins of [[], ['decorator-plugin']]) {
      const event = generateEventHandler(names, options(plugins))[0]!.contents;
      expect(event).toContain('at-most-once');
      expect(event).toContain('the event is not\n * redelivered');
      // V13-19: logging is conditional on a registered logger in both arms.
      expect(event).toContain('logged when a\n * logger is registered, otherwise dropped silently');
      expect(event).toContain('defineIntegrationEvent');
    }
    expect(generateJob(names, options())[0]!.contents).toContain(
      'Register these in `setu.config.ts`',
    );
  });

  it('routes both event forms on PascalCase names', () => {
    for (const plugins of [[], ['decorator-plugin']])
      expect(generateEventHandler(names, options(plugins))[0]!.contents).toContain(
        "ORDER_CREATED_EVENT = 'OrderCreated'",
      );
  });

  it('measures Server-Timing with the runtime monotonic clock', () => {
    const source = generateMiddleware(names, options())[0]!.contents;
    expect(source).toContain('ctx.services.get(CAPABILITIES.RUNTIME)');
    expect(source).toContain('runtime.hrtime() - ctx.startTime');
    expect(source).toContain("'Server-Timing', `order-created;dur=${ms.toFixed(1)}`");
  });

  it('owns decorated module state per instance and removes dead validation fallbacks', () => {
    const source = moduleService(names, true, true);
    expect(source).toContain('private readonly records = new Map');
    expect(source).toContain('this.records.get(id)');
    expect(source).not.toContain('export function');
    expect(source).not.toContain('query.offset ??');
    expect(source).not.toContain('...current, ...body');
    expect(moduleService(names, false)).toContain('query.offset ?? 0');
  });

  it('tells module consumers to list the provider and inject it by token', () => {
    const source = generateService(names, {
      ...options(['decorator-plugin']),
      targetModule: 'orders',
    })[0]!.contents;
    expect(source).toContain("List it in orders.module.ts's providers");
    expect(source).not.toContain('Registered in');
    expect(source).toContain("@Inject('orders.order-created-service')");
    const showcase = text(
      projectFiles('api', 'node', resolveHost(getTemplate('class-based')!, 'node')),
      'src/controllers/greeting.controller.ts',
    );
    expect(showcase).toContain(
      'TC39 standard decorators carry no parameter type information on any runtime',
    );
  });

  it('makes the optional devtool entry explicit in the config JSDoc', () => {
    expect(
      text(projectFiles('api', 'node', resolveHost(MINIMAL_HOST, 'node')), 'setu.config.ts'),
    ).toContain('written by `--devtool` or `setu devtool enable`');
  });

  it('points login at a request-bound service and keeps nav/guard guidance current', () => {
    const files = projectFiles('api', 'node', resolveHost(getTemplate('full-stack')!, 'node'));
    expect(text(files, 'app/routes/_auth/login.tsx')).toContain('getService(context, <TOKEN>)');
    expect(text(files, 'app/lib/nav-utils.ts')).toContain('add an entry for each signed-in page');
    expect(text(files, 'app/server/require-user.server.ts')).toContain('each guarded');
  });

  it('prints the exact APP_NAV entry after writing a module page', async () => {
    const h = harness();
    expect(await h.run(['new', 'shop', '--template', 'full-stack'])).toBe(0);
    expect(await h.run(['g', 'module', 'orders', '--page'], '/work/shop'), h.err.text()).toBe(0);
    expect(h.out.text()).toContain(
      "Add { to: '/orders', label: 'Orders' } to APP_NAV in app/lib/nav-utils.ts to link the page.",
    );
  });

  it('uses exception factories and a service-only unit test, omitted on Workers', () => {
    const files = generateFullStackModule(names, { runtime: 'node' });
    const controller = text(files, 'src/modules/order-created/order-created.controller.ts');
    expect(controller).toContain("import { badRequest, notFound } from '@setu-ts/exceptions'");
    expect(controller).toContain('throw badRequest(input)');
    expect(controller).toContain("throw notFound('OrderCreated not found.')");
    const unit = text(files, 'src/modules/order-created/order-created.test.ts');
    expect(unit).toContain('withModuleContext((context) => {');
    expect(unit).toContain('orderCreatedService(context)');
    expect(unit).not.toContain('startTestServer');
    const workers = generateFullStackModule(names, { runtime: 'cloudflare-workers' });
    expect(workers.some((file) => file.path.endsWith('/order-created.test.ts'))).toBe(false);
    expect(workers.some((file) => file.path.endsWith('.e2e.test.ts'))).toBe(true);
  });

  it('installs React only as a runtime dependency', () => {
    const files = projectFiles('api', 'node', resolveHost(getTemplate('full-stack')!, 'node'));
    const manifest = JSON.parse(text(files, 'package.json'));
    for (const pkg of ['react', 'react-dom', 'react-router']) {
      expect(manifest.dependencies[pkg]).toBeDefined();
      expect(manifest.devDependencies[pkg]).toBeUndefined();
    }
  });

  it('accepts generate --yes and -y without changing its writes', async () => {
    for (const verb of [undefined, 'custom', 'app', 'library']) {
      const spec = commandFlagsFor('generate', verb)!;
      expect(spec.documented).toContain('yes');
      expect(spec.documented).toContain('y');
    }
    for (const flag of ['--yes', '-y']) {
      const h = harness();
      expect(await h.run(['new', 'api'])).toBe(0);
      expect(await h.run(['g', 'service', 'billing', flag], '/work/api'), h.err.text()).toBe(0);
      expect(h.fs.read('/work/api/src/services/billing.service.ts')).toContain('describeBilling');
    }
  });

  it('reports an unreadable brief without failing a successful generation', async () => {
    const h = harness();
    expect(await h.run(['new', 'api'])).toBe(0);
    await h.fs.writeFile('/work/api/AGENTS.md', new TextEncoder().encode(BRIEF_BEGIN));
    const read = h.fs.readFile;
    h.fs.readFile = (path) =>
      path.endsWith('/AGENTS.md') ? Promise.reject(new Error('blocked')) : read(path);
    expect(await h.run(['g', 'service', 'billing'], '/work/api')).toBe(0);
    expect(h.err.text()).toContain('Cannot inspect AGENTS.md:');
    expect(h.err.text()).toContain('blocked');
  });

  it('reminds brief owners after generate, sync and devtool writes', async () => {
    for (const marker of ['', BRIEF_BEGIN]) {
      for (const command of [['g', 'service', 'billing'], ['sync'], ['devtool', 'enable']]) {
        const h = harness();
        expect(await h.run(['new', 'api'])).toBe(0);
        await h.fs.writeFile('/work/api/AGENTS.md', new TextEncoder().encode(marker));
        if (command[0] === 'sync') {
          // Give sync a stale barrel to rewrite: a sync that changes nothing stays quiet.
          expect(await h.run(['g', 'middleware', 'timing'], '/work/api')).toBe(0);
          await h.fs.writeFile(
            '/work/api/src/middleware/index.ts',
            new TextEncoder().encode('export {};\n'),
          );
        }
        const before = h.out.lines.length;
        expect(await h.run(command, '/work/api'), h.err.text()).toBe(0);
        expect(h.out.lines.slice(before).join('\n').includes('agents --check')).toBe(marker !== '');
        if (command[0] === 'sync') {
          const again = h.out.lines.length;
          expect(await h.run(['sync'], '/work/api')).toBe(0);
          expect(h.out.lines.slice(again).join('\n')).not.toContain('agents --check');
        }
      }
    }
  });

  it('gathers devtool facts and gates validation/start guidance by project facts', async () => {
    const h = harness();
    expect(await h.run(['new', 'api', '--devtool'])).toBe(0);
    const facts = await gatherFacts(h.fs, '/work/api');
    expect(facts.devtool).toBe(true);
    const brief = renderBrief(facts);
    expect(brief).toContain('SETU_DEVTOOL_SESSION_ID');
    expect(brief).toContain('SETU_DEVTOOL_SESSION_KEY');
    expect(brief).toContain('CLI-managed allowlist');
    expect(brief).toContain('launcher credentials required');
    expect(brief).not.toContain('validateBody(');
    expect(renderBrief(agentFacts({ installed: new Set(['validation-plugin']) }))).toContain(
      'validateBody(S)',
    );
    expect(renderBrief(agentFacts({ runtime: 'deno', commands: ['start', 'build'] }))).toContain(
      'production entry; run build first',
    );
  });

  it('reminds workspace brief owners after app and library writes, never dry runs', async () => {
    for (const marker of ['', BRIEF_BEGIN])
      for (const dry of [false, true]) {
        for (const verb of ['app', 'library']) {
          const h = harness();
          expect(await h.run(['new', 'ws', '--workspace'])).toBe(0);
          await h.fs.writeFile('/work/ws/AGENTS.md', new TextEncoder().encode(marker));
          const before = h.out.lines.length;
          expect(
            await h.run(['g', verb, 'orders', ...(dry ? ['--dry-run'] : [])], '/work/ws'),
            h.err.text(),
          ).toBe(0);
          expect(h.out.lines.slice(before).join('\n').includes('agents --check')).toBe(
            marker !== '' && !dry,
          );
        }
      }
  });

  it('reminds workspace devtool owners once when either brief carries the marker', async () => {
    for (const root of [false, true])
      for (const member of [false, true]) {
        const h = harness();
        expect(await h.run(['new', 'ws', '--workspace'])).toBe(0);
        expect(await h.run(['g', 'app', 'orders'], '/work/ws')).toBe(0);
        if (root) await h.fs.writeFile('/work/ws/AGENTS.md', new TextEncoder().encode(BRIEF_BEGIN));
        if (member)
          await h.fs.writeFile(
            '/work/ws/apps/orders/AGENTS.md',
            new TextEncoder().encode(BRIEF_BEGIN),
          );
        const before = h.out.lines.length;
        expect(await h.run(['devtool', 'enable', 'orders'], '/work/ws'), h.err.text()).toBe(0);
        const hints = h.out.lines.slice(before).filter((line) => line.includes('agents --check'));
        expect(hints).toHaveLength(root || member ? 1 : 0);
      }
  });

  it('loads the env file and instrumentation before the Node devtool entry', () => {
    const plan = planNodeDevtool(
      JSON.stringify({
        devDependencies: { tsx: '^4', '@setu-ts/diagnostics-plugin': FRAMEWORK_RANGE },
      }),
      'package.json',
      '--env-file-if-exists=local.env ',
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) throw new Error(plan.message);
    expect(JSON.parse(plan.contents!).scripts.dev).toBe(
      'tsx --import ./instrumentation.mjs --env-file-if-exists=local.env main.dev.ts',
    );
  });

  it('refuses the old dev script and uses custom env declarations in both quote styles', async () => {
    const earlier = planNodeDevtool(
      JSON.stringify({ devDependencies: { tsx: '^4' }, scripts: { dev: 'tsx main.dev.ts' } }),
    );
    expect(earlier.ok).toBe(false);
    if (earlier.ok) throw new Error('expected a refusal');
    expect(earlier.message).toContain('has the shape `setu` writes');
    expect(earlier.message).not.toContain('A script you wrote is yours');
    for (const quote of ["'", '"']) {
      const h = harness();
      expect(await h.run(['new', 'api', '--template', 'rest', '--dotenv', 'local.env'])).toBe(0);
      const config = h.fs
        .read('/work/api/setu.config.ts')
        .replace("envFilePath: 'local.env'", `envFilePath: ${quote}local.env${quote}`);
      await h.fs.writeFile('/work/api/setu.config.ts', new TextEncoder().encode(config));
      expect(await h.run(['devtool', 'enable'], '/work/api'), h.err.text()).toBe(0);
      const manifest = JSON.parse(h.fs.read('/work/api/package.json'));
      expect(manifest.scripts.dev).toBe(
        'tsx --import ./instrumentation.mjs --env-file-if-exists=local.env main.dev.ts',
      );
    }
    const h = harness();
    expect(
      await h.run(['new', 'api', '--template', 'rest', '--dotenv', 'local.env', '--devtool']),
    ).toBe(0);
    expect(JSON.parse(h.fs.read('/work/api/package.json')).scripts.dev).toBe(
      'tsx --import ./instrumentation.mjs --env-file-if-exists=local.env main.dev.ts',
    );
    const layered = harness();
    expect(await layered.run(['new', 'api', '--template', 'rest'])).toBe(0);
    await layered.fs.writeFile(
      '/work/api/setu.config.ts',
      new TextEncoder().encode(
        layered.fs
          .read('/work/api/setu.config.ts')
          .replace("envFilePath: '.env'", "envFilePath: ['local.env', '.env']"),
      ),
    );
    expect(await layered.run(['devtool', 'enable'], '/work/api'), layered.err.text()).toBe(0);
    expect(JSON.parse(layered.fs.read('/work/api/package.json')).scripts.dev).toBe(
      'tsx --import ./instrumentation.mjs --env-file-if-exists=.env --env-file-if-exists=local.env main.dev.ts',
    );
  });

  it('a fresh project and app member write the dev script devtool enable recomputes', async () => {
    const h = harness();
    expect(await h.run(['new', 'api', '--template', 'rest', '--devtool'])).toBe(0);
    const flagFromConfig = async (config: string): Promise<string> => {
      const declaration = await envFileDeclaration(config);
      return nodeDevtoolEnvFileFlag(declaration.kind === 'paths' ? declaration.paths : ['.env']);
    };
    // One function builds the flag for new, app and devtool enable: the manifest
    // each writer produced is already complete for the enable planner.
    expect(
      planNodeDevtool(
        h.fs.read('/work/api/package.json'),
        'package.json',
        await flagFromConfig(h.fs.read('/work/api/setu.config.ts')),
      ),
    ).toEqual({ ok: true });

    expect(await h.run(['new', 'ws', '--workspace'])).toBe(0);
    expect(await h.run(['g', 'app', 'orders', '--devtool'], '/work/ws')).toBe(0);
    expect(
      planNodeDevtool(
        h.fs.read('/work/ws/apps/orders/package.json'),
        'package.json',
        await flagFromConfig(h.fs.read('/work/ws/apps/orders/setu.config.ts')),
      ),
    ).toEqual({ ok: true });
  });
});
