import { generateSecret } from '../../src/templates/secret.ts';
import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { parseArgs } from '../../src/args.ts';
import { runNewCommand } from '../../src/commands/new.ts';
import { BROKERS, brokerSpec, listBrokers, listQueues } from '../../src/workspace/transport.ts';
import type { BrokerSpec } from '../../src/workspace/transport.ts';
import {
  armFlagValues,
  missingComposeName,
  missingComposeServices,
  readArmFlag,
  withBrokerArgs,
  withQueueArgs,
} from '../../src/templates/broker.ts';
import { workspaceProfile } from '../../src/workspace/runtime-profile.ts';
import { resolveHost } from '../../src/templates/project-files.ts';
import { getTemplate } from '../../src/templates/registry.ts';
import { runCli } from '../../src/cli.ts';

import type { PortProbe } from '../../src/workspace/port-probe.ts';

it('V12-33 full-stack redis queues declare the package and processors so g job succeeds', async () => {
  const h = harness();
  expect(
    await h.run(['shop', '--template', 'full-stack', '--runtime', 'node', '--queue', 'redis']),
  ).toBe(0);
  expect(h.fs.read('/work/shop/package.json')).toContain('@setu-ts/queue-plugin');
  expect(h.fs.read('/work/shop/setu.config.ts')).toContain('processors: [...QUEUE_PROCESSORS]');
  expect(h.fs.has('/work/shop/src/jobs/index.ts')).toBe(true);
  expect(
    await runCli(['g', 'job', 'digest'], {
      fs: h.fs,
      cwd: '/work/shop',
      now: () => 0,
      log: () => {},
      error: () => {},
    }),
  ).toBe(0);
});

it('V12-33 workspace queues declare processors and repeated overlays keep one barrel', async () => {
  const fs = createFakeFs();
  const probes: number[] = [];
  const deps = {
    fs,
    cwd: '/work',
    now: () => 0,
    log: () => {},
    error: () => {},
    interrupt: new AbortController().signal,
    portAvailable: (port: number) => {
      probes.push(port);
      return Promise.resolve(true);
    },
  };
  expect(await runCli(['new', 'ws', '--workspace', '--broker', 'redis'], deps)).toBe(0);
  expect(
    await runCli(['g', 'app', 'portal', '--template', 'full-stack', '--dir', '/work/ws'], deps),
  ).toBe(0);
  expect(probes).toContain(3000);
  expect(fs.read('/work/ws/apps/portal/package.json')).toContain('@setu-ts/queue-plugin');
  expect(fs.read('/work/ws/apps/portal/setu.config.ts')).toContain(
    'processors: [...QUEUE_PROCESSORS]',
  );
  const spec = brokerSpec('redis');
  const host = resolveHost(getTemplate('full-stack')!, 'node');
  const once = withQueueArgs(host, spec, workspaceProfile('node'));
  const twice = withQueueArgs(once, spec, workspaceProfile('node'));
  expect(twice.files.filter((file) => file.path === 'src/jobs/index.ts')).toHaveLength(1);
  expect(twice.localImports.filter((entry) => entry.from === './src/jobs/index.ts')).toHaveLength(
    1,
  );
  expect(twice.extraFrameworkPackages.filter((pkg) => pkg === 'queue-plugin')).toHaveLength(1);
});

interface Harness {
  readonly fs: ReturnType<typeof createFakeFs>;
  run(argv: readonly string[]): Promise<number>;
  errText(): string;
}

function harness(seed: Readonly<Record<string, string>> = {}, portAvailable?: PortProbe): Harness {
  const fs = createFakeFs(seed);
  const err = createRecorder();
  return {
    fs,
    errText: () => err.text(),
    run: (argv) =>
      runNewCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs,
        cwd: '/work',
        log: () => {},
        error: err.sink,
        ...(portAvailable === undefined ? {} : { portAvailable }),
      }),
  };
}

describe('the derived broker and queue lists', () => {
  it('equals the registry arms carrying the matching renderer, plus memory', () => {
    // Derived rather than hand-written: adding an arm without a renderer (or a
    // renderer without an arm) fails this equality instead of drifting.
    const withMessaging = BROKERS.map((name) => brokerSpec(name))
      .filter((spec) => spec.messagingArgs !== undefined)
      .map((spec) => spec.name);
    expect(listBrokers()).toEqual(['memory', ...withMessaging]);

    const withQueue = BROKERS.map((name) => brokerSpec(name))
      .filter((spec) => spec.queueArgs !== undefined)
      .map((spec) => spec.name);
    expect(listQueues()).toEqual(['memory', ...withQueue]);
  });

  it('covers every named MessagingPluginOptions arm except custom', () => {
    // The plugin's union is memory | redis-streams | rabbitmq | nats | kafka |
    // pubsub | service-bus | custom; the registry covers every named arm.
    expect([...listBrokers()].sort()).toEqual(
      ['kafka', 'memory', 'nats', 'pubsub', 'rabbitmq', 'redis', 'service-bus'].sort(),
    );
    // `QueueAdapterType` supports fewer backends; sqs has no arm (plan §9).
    expect(listQueues()).toEqual(['memory', 'redis', 'rabbitmq']);
  });

  it('ends the setu add lists with the values only that command accepts', () => {
    // `--broker custom` and `--backplane messaging` are answered by `setu add`
    // itself, so its help, refusals and prompt name them; `setu new` refuses
    // both and its lists stay the registry's.
    expect(armFlagValues('broker')).toEqual([...listBrokers(), 'custom']);
    expect(armFlagValues('backplane')).toEqual(['memory', 'redis', 'messaging']);
    expect(armFlagValues('broker', 'new')).toEqual(listBrokers());
    expect(armFlagValues('backplane', 'new')).toEqual(['memory', 'redis']);
    for (const flag of ['queue', 'store', 'lock']) {
      expect(armFlagValues(flag, 'add')).toEqual(armFlagValues(flag, 'new'));
      expect(armFlagValues(flag)).not.toContain('custom');
      expect(armFlagValues(flag)).not.toContain('messaging');
    }
    expect(armFlagValues('queue')).toEqual(listQueues());
  });

  it('names custom in a setu add --broker refusal and not in a setu new one', () => {
    const refusal = (argv: readonly string[], command?: 'add' | 'new'): string => {
      const result = readArmFlag(
        parseArgs(argv),
        'broker',
        'messaging',
        'ioredis',
        command === undefined ? {} : { command },
      );
      return result.ok ? '' : result.message;
    };
    const registry = listBrokers().join(', ');
    expect(refusal(['--broker', 'rediss'])).toBe(
      `Unknown broker "rediss". --broker accepts: ${registry}, custom.`,
    );
    expect(refusal(['--broker', 'rediss'], 'new')).toBe(
      `Unknown broker "rediss". --broker accepts: ${registry}.`,
    );
    expect(refusal(['--broker', 'rediss'], 'add')).toBe(refusal(['--broker', 'rediss']));
    const bars = listBrokers().join(' | ');
    expect(refusal(['--broker'])).toBe(`--broker needs a value: ${bars} | custom.`);
    expect(refusal(['--broker'], 'new')).toBe(`--broker needs a value: ${bars}.`);
    // `custom` stays refused by the reader itself: it is no BrokerSpec.
    expect(refusal(['--broker', 'custom'], 'new')).toBe(
      `Unknown broker "custom". --broker accepts: ${registry}.`,
    );
  });
});

describe('a --broker scaffold', () => {
  for (const spec of BROKERS.map((name) => brokerSpec(name))) {
    for (const flag of ['broker', 'queue'] as const) {
      const builder = flag === 'broker' ? spec.messagingArgs : spec.queueArgs;
      if (builder === undefined) continue;
      for (const runtime of ['node', 'deno'] as const) {
        it(`renders full-stack ${flag} ${spec.name} with clients, dotenv and Compose on ${runtime}`, async () => {
          const h = harness();
          expect(
            await h.run([
              'portal',
              '--template',
              'full-stack',
              '--runtime',
              runtime,
              `--${flag}`,
              spec.name,
            ]),
          ).toBe(0);
          const config = h.fs.read('/work/portal/setu.config.ts');
          expect(config).toContain(`${flag === 'broker' ? 'messaging' : 'queue'}: {`);
          expect(config).toContain(`'${spec.connection!.variable}'`);
          expect(config).toContain('config.get<string>(');
          for (const client of (flag === 'broker' ? spec.messagingClients : spec.queueClients) ??
            []) {
            expect(
              h.fs.read(`/work/portal/${runtime === 'deno' ? 'deno.json' : 'package.json'}`),
            ).toContain(client);
          }
          expect(h.fs.read('/work/portal/.env')).toContain(
            `${spec.connection!.variable}=${spec.connection!.localDefault}`,
          );
          expect(h.fs.read('/work/portal/.env.example')).toContain(`${spec.connection!.variable}=`);
          expect(h.fs.read('/work/portal/docker/compose.yaml')).toContain('services:');
        });
      }
    }
  }
  it('renders the redis-streams wiring with the environment read', async () => {
    const h = harness();
    expect(await h.run(['svc', '--template', 'microservice', '--broker', 'redis'])).toBe(0);
    const config = h.fs.read('/work/svc/setu.config.ts');
    expect(config).toContain('{');
    expect(config).toContain("broker: 'redis-streams'");
    expect(config).toContain('process.env.REDIS_URL');
    expect(config).toContain("'redis://127.0.0.1:6379'");
  });

  it('renders the NATS dependencies, stream subjects, and README note', async () => {
    const h = harness();
    expect(
      await h.run(['svc', '--template', 'microservice', '--runtime', 'node', '--broker', 'nats']),
    ).toBe(0);
    const { dependencies } = JSON.parse(h.fs.read('/work/svc/package.json'));
    expect(dependencies).toMatchObject({
      '@nats-io/transport-node': '^3.5.0',
      '@nats-io/jetstream': '^3.5.0',
    });
    expect(dependencies).not.toHaveProperty('nats');
    const config = h.fs.read('/work/svc/setu.config.ts');
    expect(config).toContain("broker: 'nats'");
    expect(config).toContain("streamSubjects: ['app.>', 'rr.req.app.>', 'rr.inbox.>']");
    // Pinned as one exact block, at the indentation the config renderer places a
    // plugin call: the multi-line form is what `deno fmt`/Prettier produce, so a
    // one-line regression is a scaffold that fails its own format check.
    expect(config).toContain(
      [
        '      MessagingPlugin({',
        "        broker: 'nats',",
        "        url: process.env.NATS_URL || 'nats://127.0.0.1:4222',",
        "        streamSubjects: ['app.>', 'rr.req.app.>', 'rr.inbox.>'],",
        '      }),',
      ].join('\n'),
    );
    // The scope is an operational fact the developer cannot guess, so it is in
    // the standalone README as well as the workspace one.
    const readme = h.fs.read('/work/svc/README.md');
    expect(readme).toContain('must start with `app.`');
    expect(readme).toContain('MESSAGING');
    // Wrapped to the generated width with the inline code span kept whole, which
    // is what `deno fmt --check` on a fresh scaffold requires.
    expect(readme).toContain(
      'must set a\n`topic` under `app.`, such as `topic: ' +
        "'app.orders.realtime'" +
        '` — its default `setu-ts.realtime`',
    );
  });

  // §3.16: the rendered Service Bus options pass `adminConnectionString` only
  // for a NON-EMPTY variable — a conditional spread, because an empty row copied
  // from `.env.example` must keep the plugin's fallback to the data connection.
  it.each(['deno', 'node', 'bun'] as const)(
    'treats an empty Service Bus administration string as unset on %s',
    async (runtime) => {
      const h = harness();
      expect(
        await h.run([
          'svc',
          '--template',
          'microservice',
          '--runtime',
          runtime,
          '--broker',
          'service-bus',
        ]),
      ).toBe(0);
      const config = h.fs.read('/work/svc/setu.config.ts');
      // One read on every runtime: the Deno and the Node projects render the
      // same bytes here.
      const read = 'process.env.SERVICE_BUS_ADMIN_CONNECTION_STRING';
      expect(config).toContain(`...(${read}\n`);
      expect(config).not.toContain(`...(${read} !==`);
      expect(config).toContain(`adminConnectionString: ${read}`);
      // No default in source: the read never falls back to a literal.
      expect(config).not.toContain(`adminConnectionString: ${read} ||`);
      // The dotenv pair carries the variable, with the local administration value.
      expect(h.fs.read('/work/svc/.env')).toContain(
        'SERVICE_BUS_ADMIN_CONNECTION_STRING=Endpoint=sb://127.0.0.1:5300;',
      );
      expect(h.fs.read('/work/svc/.env.example')).toContain(
        'SERVICE_BUS_ADMIN_CONNECTION_STRING=\n',
      );
    },
  );

  it('differs from the default microservice scaffold', async () => {
    const plain = harness();
    await plain.run(['svc', '--template', 'microservice']);
    const brokered = harness();
    await brokered.run(['svc', '--template', 'microservice', '--broker', 'redis']);

    const plainConfig = plain.fs.read('/work/svc/setu.config.ts');
    const brokeredConfig = brokered.fs.read('/work/svc/setu.config.ts');
    expect(brokeredConfig).not.toBe(plainConfig);
    expect(plainConfig).toContain('MessagingPlugin()');
    expect(brokeredConfig).toContain("broker: 'redis-streams'");
  });

  it('renders the queue adapter from the same flag family', async () => {
    const h = harness();
    expect(await h.run(['svc', '--template', 'microservice', '--queue', 'redis'])).toBe(0);
    const config = h.fs.read('/work/svc/setu.config.ts');
    expect(config).toContain("adapter: 'redis'");
    expect(config).toContain('process.env.REDIS_URL');
  });

  it('writes the connection variable into the dotenv pair', async () => {
    const h = harness();
    expect(await h.run(['svc', '--template', 'microservice', '--broker', 'redis'])).toBe(0);
    const env = h.fs.read('/work/svc/.env');
    expect(env).toContain('REDIS_URL=redis://127.0.0.1:6379');
    const example = h.fs.read('/work/svc/.env.example');
    expect(example).toContain('REDIS_URL=');
    // The committed example carries no development value.
    expect(example).not.toContain('REDIS_URL=redis://127.0.0.1:6379');
  });

  it('names the standalone stack after the project, ahead of its services', async () => {
    const h = harness();
    expect(await h.run(['svc', '--template', 'microservice', '--broker', 'redis'])).toBe(0);
    const compose = h.fs.read('/work/svc/docker/compose.yaml');
    expect(compose).toContain('name: svc');
    // The line sits where a reader of the file finds a project name: before services.
    expect(compose.indexOf('name: svc')).toBeGreaterThan(0);
    expect(compose.indexOf('name: svc')).toBeLessThan(compose.indexOf('services:'));
    expect(compose).not.toContain('setu-workspace');
  });

  it('emits the broker Compose service and names the command in the README', async () => {
    const h = harness();
    expect(await h.run(['svc', '--template', 'microservice', '--broker', 'redis'])).toBe(0);
    const compose = h.fs.read('/work/svc/docker/compose.yaml');
    expect(compose).toContain('redis:');
    expect(compose).toContain('image: redis:7');
    // ORDER, not just presence: the plugins connect during `register()` and do
    // not retry, so a reader following the README top-to-bottom must be told to
    // start the broker BEFORE the app. Emitting `## Run` first hands them a
    // guaranteed first-run failure — which is the very thing the Compose file
    // was added to prevent.
    const readme = h.fs.read('/work/svc/README.md');
    expect(readme).toContain('docker compose -f docker/compose.yaml up -d');
    expect(readme.indexOf('## Local transport services')).toBeLessThan(readme.indexOf('## Run'));

    // Every broker arm declares a backing service — a selection without one
    // would scaffold a project that cannot boot.
    for (const name of listBrokers()) {
      if (name === 'memory') continue;
      const h2 = harness();
      const code = await h2.run(['svc', '--template', 'microservice', '--broker', name]);
      expect(code).toBe(0);
      expect(h2.fs.read('/work/svc/docker/compose.yaml')).toContain('services:');
    }
  });
});

describe('a broker and queue naming the same arm', () => {
  // One arm can serve BOTH flags. Its Compose service and its dotenv row must
  // appear exactly once — a duplicated `redis:` key makes the stack refuse to
  // start, and a duplicated variable is a file the reader has to reconcile by
  // hand. Both dedups exist in `brokerComposeFiles` and `applyBrokerOverlay`;
  // asserting the presence of a block cannot tell one from two, so these count.
  it('emits its Compose service and dotenv row exactly once', async () => {
    const h = harness();
    expect(
      await h.run(['svc', '--template', 'microservice', '--broker', 'redis', '--queue', 'redis']),
    ).toBe(0);

    const compose = h.fs.read('/work/svc/docker/compose.yaml');
    expect(compose.match(/^ {2}redis:$/gm)?.length).toBe(1);
    expect(h.fs.read('/work/svc/.env').match(/^REDIS_URL=/gm)?.length).toBe(1);
    expect(h.fs.read('/work/svc/.env.example').match(/^REDIS_URL=/gm)?.length).toBe(1);
  });

  it('keeps both services when the two flags name different arms', async () => {
    const h = harness();
    expect(
      await h.run([
        'svc',
        '--template',
        'microservice',
        '--broker',
        'rabbitmq',
        '--queue',
        'redis',
      ]),
    ).toBe(0);

    const compose = h.fs.read('/work/svc/docker/compose.yaml');
    expect(compose.match(/^ {2}rabbitmq:$/gm)?.length).toBe(1);
    expect(compose.match(/^ {2}redis:$/gm)?.length).toBe(1);
    // And each wiring reads its OWN variable, not the other's.
    const config = h.fs.read('/work/svc/setu.config.ts');
    expect(config).toContain("broker: 'rabbitmq'");
    expect(config).toContain('RABBITMQ_URL');
    expect(config).toContain("adapter: 'redis'");
    expect(config).toContain('REDIS_URL');
  });
});

describe('broker and queue refusals', () => {
  it('refuses an unknown broker name', async () => {
    const h = harness();
    expect(await h.run(['svc', '--template', 'microservice', '--broker', 'rediss'])).toBe(2);
    expect(h.errText()).toContain('--broker accepts:');
    expect(h.errText()).toContain('rabbitmq');
    // The refusal lists what setu new can scaffold; `custom` is setu add's alone.
    expect(h.errText()).not.toContain('custom');
  });

  // `http` and `grpc` were `--transport` values before M138; they say how a
  // service is called, so the refusal points at the per-member flag instead.
  for (const style of ['http', 'grpc']) {
    it(`refuses the call style ${style} as a --broker or --queue`, async () => {
      for (const flag of ['--broker', '--queue']) {
        const h = harness();
        expect(await h.run(['svc', '--template', 'microservice', flag, style])).toBe(2);
        expect(h.errText()).toContain(`"${style}" is how a service is called, not a backend`);
        expect(h.errText()).toContain(`generate app <name> --rpc ${style}`);
      }
    });
  }

  it('refuses a queue backend the queue does not support', async () => {
    const h = harness();
    expect(await h.run(['svc', '--template', 'microservice', '--queue', 'nats'])).toBe(2);
    expect(h.errText()).toContain('--queue accepts:');
  });

  it('refuses a template that registers no messaging wiring', async () => {
    // The silent success §3.4 exists to remove: the flag would be accepted and
    // rewrite nothing.
    const h = harness();
    expect(await h.run(['svc', '--template', 'rest', '--broker', 'redis'])).toBe(2);
    expect(h.errText()).toContain('--template microservice');
    expect(h.fs.writes).toEqual([]);
  });

  it('refuses Cloudflare Workers, where the swap removed both wirings', async () => {
    const h = harness();
    expect(
      await h.run([
        'svc',
        '--template',
        'microservice',
        '--runtime',
        'cloudflare-workers',
        '--broker',
        'redis',
      ]),
    ).toBe(2);
    expect(h.errText()).toContain('Cloudflare Workers');
    expect(h.fs.writes).toEqual([]);
  });

  // `custom` and `messaging` are values only `setu add` handles: the custom
  // broker prints its own registration, and the messaging backplane is wired by
  // `add realtime-backplane --backplane messaging`. Neither enters the broker
  // registry, so `setu new` keeps behaving exactly as it does today.
  it('refuses --broker custom, which only setu add messaging accepts', async () => {
    const h = harness();
    expect(await h.run(['svc', '--template', 'microservice', '--broker', 'custom'])).toBe(2);
    expect(h.errText()).toContain('Unknown broker "custom"');
    expect(h.errText()).toContain('--broker accepts:');
    // The refusal does not offer the value it just refused.
    expect(h.errText()).not.toMatch(/--broker accepts:.*custom/);
    expect(h.fs.writes).toEqual([]);
  });

  it('lists no custom in the setu new help', async () => {
    const out = createRecorder();
    expect(
      await runNewCommand(parseArgs(['--help']), {
        warnAboutAncestorManifest: () => {},
        secret: generateSecret,
        fs: createFakeFs(),
        cwd: '/work',
        log: out.sink,
        error: () => {},
      }),
    ).toBe(0);
    expect(out.lines).toContain(
      `  --broker <name>     Message broker: this project's, or with --workspace every member's: ${listBrokers().join(' | ')} (default memory)`,
    );
    expect(out.text()).not.toContain('custom');
  });

  it('refuses --backplane on setu new, which has no such flag', async () => {
    const h = harness();
    const err = createRecorder();
    expect(
      await runCli(['new', 'svc', '--template', 'microservice', '--backplane', 'messaging'], {
        fs: h.fs,
        cwd: '/work',
        now: () => 0,
        log: () => {},
        error: err.sink,
      }),
    ).toBe(2);
    expect(err.text()).toContain('Unknown option `--backplane` for `setu new`');
    // The dispatcher refuses before any command body runs: nothing is created.
    expect(h.fs.has('/work/svc')).toBe(false);
  });

  // A workspace takes --broker for every member (M138); only --queue is refused,
  // because the queue follows the broker.
  it('accepts --broker on --workspace and refuses --queue there', async () => {
    const accepted = harness({});
    expect(await accepted.run(['mono', '--workspace', '--broker', 'redis'])).toBe(0);
    const refused = harness({});
    expect(await refused.run(['mono', '--workspace', '--queue', 'redis'])).toBe(2);
    expect(refused.errText()).toContain('follows its broker');
    expect(refused.fs.writes).toEqual([]);
  });

  it('accepts memory everywhere the flag is accepted and rewrites nothing', async () => {
    const h = harness();
    expect(await h.run(['svc', '--template', 'microservice', '--broker', 'memory'])).toBe(0);
    const config = h.fs.read('/work/svc/setu.config.ts');
    expect(config).toContain('MessagingPlugin()');
    expect(config).not.toContain('broker:');
    expect(h.fs.has('/work/svc/docker/compose.yaml')).toBe(false);
  });
});

describe('the transport note carried by both overlay arms', () => {
  // No registered transport declares a note AND both arms, but both overlays
  // read the same `connection.note`, so a spec that did would print the
  // paragraph twice without the guard. Driven directly rather than left as an
  // assumption about which arms can coexist.
  const spec: BrokerSpec = {
    name: 'redis',
    description: 'synthetic transport with one note and both arms',
    messagingArgs: () => `{ broker: 'redis-streams' }`,
    queueArgs: () => `{ adapter: 'redis' }`,
    connection: {
      variable: 'REDIS_URL',
      localDefault: 'redis://127.0.0.1:6379',
      urlOverridable: true,
      note: 'Start the broker before the app.',
    },
  };

  it('appends the note once when both arms apply', () => {
    const host = resolveHost(getTemplate('microservice')!, 'deno');
    const afterBroker = withBrokerArgs(host, spec, workspaceProfile('deno'));
    expect(afterBroker.transportNotes).toEqual(['Start the broker before the app.']);

    const afterQueue = withQueueArgs(afterBroker, spec, workspaceProfile('deno'));
    expect(afterQueue.transportNotes).toEqual(['Start the broker before the app.']);
  });

  it('treats absent client lists as optional while still rewriting', () => {
    const host = resolveHost(getTemplate('microservice')!, 'deno');
    const afterBroker = withBrokerArgs(host, spec, workspaceProfile('deno'));
    const afterQueue = withQueueArgs(afterBroker, spec, workspaceProfile('deno'));

    expect(afterBroker.plugins.some((wiring) => wiring.pkg === 'messaging-plugin')).toBe(true);
    expect(afterQueue.plugins.some((wiring) => wiring.pkg === 'queue-plugin')).toBe(true);
  });

  it('V12-33 keeps full-stack job generation independent of optional client metadata', () => {
    const profile = workspaceProfile('node');
    const host = resolveHost(getTemplate('full-stack')!, 'node');
    const configured = withQueueArgs(withBrokerArgs(host, spec, profile), spec, profile);
    expect(configured.extraFrameworkPackages).toContain('queue-plugin');
    expect(configured.files.some((file) => file.path === 'src/jobs/index.ts')).toBe(true);
    expect(configured.appFactoryContext?.queue).toContain('processors: [...QUEUE_PROCESSORS]');

    // These overlays must not invent plugin wiring in a host that has neither
    // the composing starter nor either plugin: there is no consumer for an arm.
    const empty = { ...resolveHost(getTemplate('rest')!, 'node'), plugins: [] };
    expect(withBrokerArgs(empty, spec, profile)).toBe(empty);
    expect(withQueueArgs(empty, spec, profile)).toBe(empty);
  });
});

/** Shifts every non-blank line of a Compose block right by `by` spaces. */
function reindented(block: string, by: number): string {
  return block
    .split('\n')
    .map((line) => (line === '' ? '' : ' '.repeat(by) + line))
    .join('\n');
}

describe('missingComposeServices (PR #519 review)', () => {
  for (const spec of BROKERS.map((name) => brokerSpec(name)).filter(
    (arm) => arm.compose !== undefined,
  )) {
    it(`reports ${spec.name} as missing from a file without it, and nothing once present`, () => {
      const block = spec.compose!.services.replace(/\n$/, '');
      expect(missingComposeServices('services:\n  other:\n    image: x\n', spec)).toBe(block);
      expect(missingComposeServices(`services:\n${block}\n`, spec)).toBeUndefined();
    });
  }
  it('reports an arm when only some of its services are present', () => {
    const multi = BROKERS.map((name) => brokerSpec(name))
      .map((arm) => ({
        arm,
        names: [...(arm.compose?.services ?? '').matchAll(/^ {2}([\w-]+):\s*$/gm)].map(
          (m) => m[1]!,
        ),
      }))
      .filter(({ names }) => names.length > 1);
    expect(multi.map(({ arm }) => arm.name)).toContain('service-bus');
    for (const { arm, names } of multi) {
      const partial = `services:\n  ${names[0]}:\n    image: x\n`;
      const printed = missingComposeServices(partial, arm) ?? '';
      // Only the absent services: printing the present one would duplicate its key.
      const keys = [...printed.matchAll(/^ {2}([\w-]+):/gm)].map((m) => m[1]);
      expect(keys, arm.name).toEqual(names.slice(1));
    }
  });
  it('does not count a same-named entry outside services:', () => {
    const redis = BROKERS.map((name) => brokerSpec(name)).find((arm) => arm.name === 'redis')!;
    const lookalike = 'services:\n  other:\n    image: x\nvolumes:\n  redis:\n';
    expect(missingComposeServices(lookalike, redis)).toBeDefined();
    expect(missingComposeServices('volumes:\n  redis:\n', redis)).toBeDefined();
  });
  it('accepts comments, CRLF line endings and any service indentation', () => {
    const redis = BROKERS.map((name) => brokerSpec(name)).find((arm) => arm.name === 'redis')!;
    for (const file of [
      'services: # local backing services\n  redis: # the broker\n    image: redis:7\n',
      'services:\r\n  redis:\r\n    image: redis:7\r\n',
      'services:\n    redis:\n        image: redis:7\n',
      'services:\n# a comment at column 0\n  other:\n    image: x\n  redis:\n    image: redis:7\n',
    ]) {
      expect(missingComposeServices(file, redis), JSON.stringify(file)).toBeUndefined();
    }
    // Anchors and inline values after the key still declare the service.
    for (const file of [
      'services:\n  redis: &redis\n    image: redis:7\n',
      'services:\n  web: &web\n    image: x\n  redis: { image: redis:7 }\n',
    ]) {
      expect(missingComposeServices(file, redis), JSON.stringify(file)).toBeUndefined();
    }
    // Quoted keys name the same service.
    for (const file of [
      'services:\n  "redis":\n    image: x\n',
      "services:\n  'redis':\n    image: x\n",
    ]) {
      expect(missingComposeServices(file, redis), file).toBeUndefined();
    }
    // The block comes back at the file's own service depth.
    const deep = missingComposeServices('services:\n    other:\n        image: x\n', redis)!;
    expect(deep.split('\n')[0]).toBe('    redis:');
    expect(deep).toBe(reindented(redis.compose!.services.replace(/\n$/, ''), 2));
    // An anchored service sets the depth, so a nested `redis:` under it is not a service.
    const anchored = 'services:\n  web: &web\n    redis:\n      image: x\n';
    expect(missingComposeServices(anchored, redis)).toBeDefined();
    // A nested key with the service's name is not a service.
    const nested = 'services:\n  other:\n    redis:\n      image: x\n';
    expect(missingComposeServices(nested, redis)).toBeDefined();
  });
  it('has nothing to report for an arm with no backing service', () => {
    const none = BROKERS.map((name) => brokerSpec(name)).find((arm) => arm.compose === undefined)!;
    expect(missingComposeServices('services:\n', none)).toBeUndefined();
  });
});

describe('missingComposeName', () => {
  it.each(['name: other\n', '"name": other\n', "'name' : other\n", 'name : other\n'])(
    'leaves a file that names its project (%j) alone',
    (text) => {
      expect(missingComposeName(`${text}services: {}\n`, 'shop')).toBeUndefined();
    },
  );

  it('suggests the name line for an unnamed file, and ignores a nested name key', () => {
    expect(missingComposeName('services:\n  web:\n    name: x\n', 'shop')).toBe('name: shop');
  });
});
