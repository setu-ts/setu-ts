/**
 * `setu add` Redis arm flags (M131a X88-1): `--store redis`, `--lock redis`,
 * `--backplane redis` (and `--store` for idempotency) wire each plugin's Redis
 * arm on `REDIS_URL` through the project's inferred client. A node-redis project
 * gets `client: nodeRedisClient(url)` and no `ioredis` dependency; an ioredis
 * project gets `url`. `--redis-client` is refused when it disagrees with the
 * inferred client.
 *
 * The arm rendering is asserted at the transport-spec level (the unit where the
 * call is actually rendered); the refusal cases are asserted end-to-end.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { runCli } from '../../src/cli.ts';
import { getBroker, listBrokers } from '../../src/workspace/transport.ts';
import { siteUrl } from '../../src/utils/repository-links.ts';

function harness() {
  const fs = createFakeFs();
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    fs,
    logs,
    errors,
    run: (args: readonly string[]) =>
      runCli(args, {
        fs,
        cwd: '/work',
        now: () => 0,
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
      }),
  };
}

describe('setu add Redis arm flags (M131a X88-1)', () => {
  it('renders each arm through the inferred node-redis client, with no ioredis', () => {
    const spec = getBroker('redis', 'node-redis')!;
    // The node-redis arm renders `nodeRedisClient(<read>)` for every arm.
    const read = 'process.env.REDIS_URL || "redis://127.0.0.1:6379"';
    expect(spec.cacheArgs!(read)).toBe(
      `{ store: 'redis', options: { client: nodeRedisClient(${read}) } }`,
    );
    expect(spec.idempotencyArgs!(read, undefined, 'svc')).toBe(
      `{ store: { type: 'redis', namespace: 'svc', client: nodeRedisClient(${read}) } }`,
    );
    expect(spec.schedulerArgs!(read, undefined, 'svc')).toBe(
      `{ distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'svc:', client: nodeRedisClient(${read}) } }`,
    );
    const backplane = spec.backplaneArgs!(read, undefined, 'svc');
    expect(backplane).toContain(`client: nodeRedisClient(${read})`);
    expect(backplane).toContain(`subscriber: nodeRedisClient(${read})`);
    // The node-redis arm records the `redis` package, never `ioredis`.
    expect(spec.queueClients).toContain('redis');
    expect(spec.messagingClients).toContain('redis');
    expect(spec.redisClient).toBe('node-redis');
  });

  it('renders each arm through ioredis as a url, with the ioredis dependency', () => {
    const spec = getBroker('redis', 'ioredis')!;
    const read = 'process.env.REDIS_URL || "redis://127.0.0.1:6379"';
    expect(spec.cacheArgs!(read)).toBe(`{ store: 'redis', options: { url: ${read} } }`);
    expect(spec.idempotencyArgs!(read, undefined, 'svc')).toBe(
      `{ store: { type: 'redis', namespace: 'svc', url: ${read} } }`,
    );
    expect(spec.schedulerArgs!(read, undefined, 'svc')).toBe(
      `{ distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'svc:', url: ${read} } }`,
    );
    expect(spec.queueClients).toContain('ioredis');
    // ioredis is the default client, so the spec carries no explicit `redisClient`.
    expect(spec.redisClient).toBeUndefined();
  });

  it('refuses an arm flag on the wrong plugin', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice']);
    h.errors.length = 0;
    expect(await h.run(['add', 'queue', '--store', 'redis', '--dir', '/work/svc'])).toBe(2);
    expect(h.errors.join('\n')).toContain('--store applies only to setu add cache or idempotency');
  });

  it('refuses --redis-client that disagrees with the inferred client', async () => {
    const h = harness();
    // An ioredis project: its broker already depends on ioredis.
    await h.run(['new', 'svc', '--template', 'microservice', '--broker', 'redis']);
    h.errors.length = 0;
    expect(
      await h.run([
        'add',
        'cache',
        '--store',
        'redis',
        '--redis-client',
        'node-redis',
        '--dir',
        '/work/svc',
      ]),
    ).toBe(1);
    expect(h.errors.join('\n')).toContain(
      "--redis-client node-redis disagrees with the project's ioredis client.",
    );
  });

  it('refuses --redis-client with no Redis arm flag', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice']);
    h.errors.length = 0;
    expect(
      await h.run(['add', 'cache', '--redis-client', 'node-redis', '--dir', '/work/svc']),
    ).toBe(2);
    expect(h.errors.join('\n')).toContain('--redis-client requires a Redis arm');
  });

  /** Flag → the plugin it applies to, and the call it must write per client. */
  const WIRED: ReadonlyArray<{
    readonly plugin: string;
    readonly flag: string;
    readonly nodeRedis: RegExp;
    readonly ioredis: RegExp;
  }> = [
    {
      plugin: 'cache',
      flag: '--store',
      nodeRedis: /client: nodeRedisClient\(/,
      ioredis: /store: 'redis',\s+options: \{ url: /,
    },
    {
      plugin: 'idempotency',
      flag: '--store',
      nodeRedis: /client: nodeRedisClient\(/,
      ioredis: /type: 'redis',\s+namespace: 'svc',\s+url: /,
    },
    {
      plugin: 'scheduler',
      flag: '--lock',
      nodeRedis: /client: nodeRedisClient\(/,
      ioredis: /storage: 'redis',\s+keyPrefix: 'svc:',\s+url: /,
    },
    {
      plugin: 'realtime-backplane',
      flag: '--backplane',
      nodeRedis: /subscriber: nodeRedisClient\(/,
      ioredis: /transport: 'redis'/,
    },
  ];

  it.each(WIRED)(
    'setu add $plugin $flag redis wires a node-redis project end to end',
    async ({ plugin, flag, nodeRedis }) => {
      const h = harness();
      await h.run([
        'new',
        'svc',
        '--template',
        'microservice',
        '--runtime',
        'node',
        '--broker',
        'redis',
        '--redis-client',
        'node-redis',
      ]);
      h.errors.length = 0;
      expect(
        await h.run(['add', plugin, flag, 'redis', '--dir', '/work/svc']),
        h.errors.join('\n'),
      ).toBe(0);
      expect(h.fs.read('/work/svc/setu.config.ts')).toMatch(nodeRedis);
      expect(h.fs.read('/work/svc/package.json')).not.toContain('ioredis');
    },
  );

  it.each(WIRED)(
    'setu add $plugin $flag redis wires an ioredis project end to end',
    async ({ plugin, flag, ioredis }) => {
      const h = harness();
      await h.run([
        'new',
        'svc',
        '--template',
        'microservice',
        '--runtime',
        'node',
        '--broker',
        'redis',
      ]);
      h.errors.length = 0;
      expect(
        await h.run(['add', plugin, flag, 'redis', '--dir', '/work/svc']),
        h.errors.join('\n'),
      ).toBe(0);
      expect(h.fs.read('/work/svc/setu.config.ts')).toMatch(ioredis);
      expect(h.fs.read('/work/svc/package.json')).not.toContain('"redis":');
    },
  );

  it('a project with no Redis yet takes its client from --redis-client', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node']);
    h.errors.length = 0;
    expect(
      await h.run([
        'add',
        'cache',
        '--store',
        'redis',
        '--redis-client',
        'node-redis',
        '--dir',
        '/work/svc',
      ]),
    ).toBe(0);
    expect(h.fs.read('/work/svc/setu.config.ts')).toMatch(/client: nodeRedisClient\(/);
    expect(h.fs.read('/work/svc/package.json')).not.toContain('ioredis');
  });
});

describe('a different backend on re-run is reported', () => {
  it('reports the memory arm over an existing Redis call, and writes nothing', async () => {
    const h = harness();
    await h.run([
      'new',
      'svc',
      '--template',
      'microservice',
      '--runtime',
      'node',
      '--broker',
      'redis',
    ]);
    expect(
      await h.run(['add', 'cache', '--store', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    const config = h.fs.read('/work/svc/setu.config.ts');
    expect(config).toMatch(/store: 'redis'/);
    h.logs.length = 0;
    expect(
      await h.run(['add', 'cache', '--store', 'memory', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.logs.join('\n')).toContain(
      'Set CachePlugin() in setu.config.ts; the existing call was preserved.',
    );
    expect(h.fs.read('/work/svc/setu.config.ts')).toBe(config);
  });

  it('says the same options are already passed', async () => {
    const h = harness();
    await h.run([
      'new',
      'svc',
      '--template',
      'microservice',
      '--runtime',
      'node',
      '--broker',
      'redis',
    ]);
    expect(await h.run(['add', 'cache', '--store', 'redis', '--dir', '/work/svc'])).toBe(0);
    h.logs.length = 0;
    expect(
      await h.run(['add', 'cache', '--store', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.logs.join('\n')).toContain(
      'setu.config.ts already passes these options to CachePlugin.',
    );
  });

  it('reports the memory database call over an existing prisma one', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node']);
    const config = h.fs
      .read('/work/svc/setu.config.ts')
      .replace(
        '...(devtool?.plugins ?? []),',
        "DatabasePlugin({ type: 'prisma', options: { prismaClient } }),\n      ...(devtool?.plugins ?? []),",
      );
    await h.fs.writeFile(
      '/work/svc/setu.config.ts',
      new TextEncoder().encode(
        `import { DatabasePlugin } from '@setu-ts/database-plugin';\n${config}`,
      ),
    );
    h.logs.length = 0;
    expect(
      await h.run(['add', 'database', '--type', 'memory', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.logs.join('\n')).toContain(
      "Set DatabasePlugin({ type: 'memory' }) in setu.config.ts; the existing call was preserved.",
    );
  });

  // The messaging backplane is an arm choice like any other: a re-run against
  // a call the project already has compares the selection instead of passing
  // it silently.
  it('compares a preserved backplane call against the messaging selection', async () => {
    const h = harness();
    await h.run([
      'new',
      'svc',
      '--template',
      'microservice',
      '--runtime',
      'node',
      '--broker',
      'redis',
    ]);
    expect(
      await h.run(['add', 'realtime-backplane', '--backplane', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    const config = h.fs.read('/work/svc/setu.config.ts');
    h.logs.length = 0;
    expect(
      await h.run(['add', 'realtime-backplane', '--backplane', 'messaging', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.logs.join('\n')).toContain(
      "Set RealtimeBackplanePlugin({ transport: 'messaging', topic: 'app.svc.realtime' }) in setu.config.ts; the existing call was preserved.",
    );
    expect(h.fs.read('/work/svc/setu.config.ts')).toBe(config);
  });

  it('says the messaging backplane options are already passed', async () => {
    const h = harness();
    await h.run([
      'new',
      'svc',
      '--template',
      'microservice',
      '--runtime',
      'node',
      '--broker',
      'redis',
    ]);
    expect(
      await h.run(['add', 'realtime-backplane', '--backplane', 'messaging', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    h.logs.length = 0;
    expect(
      await h.run(['add', 'realtime-backplane', '--backplane', 'messaging', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.logs.join('\n')).toContain(
      'setu.config.ts already passes these options to RealtimeBackplanePlugin.',
    );
  });
});

describe('a transport merges into an existing object literal', () => {
  const MERGED =
    "QueuePlugin({ processors: [...QUEUE_PROCESSORS], adapter: 'redis', url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' })";
  // Whitespace and the trailing commas a merged literal carries removed.
  const flat = (text: string): string => text.replace(/\s+/g, ' ').replace(/,(\s*})/g, '$1');

  it('merges the queue transport into the microservice scaffold call', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node']);
    expect(
      await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    const config = flat(h.fs.read('/work/svc/setu.config.ts'));
    expect(config).toContain(flat(MERGED));
    expect(config).toContain("import { QUEUE_PROCESSORS } from './src/jobs/index.ts';");
  });

  it('gives the same call in the reverse order', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node']);
    expect(
      await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    const merged = h.fs.read('/work/svc/setu.config.ts');
    h.logs.length = 0;
    expect(await h.run(['add', 'queue', '--dir', '/work/svc']), h.errors.join('\n')).toBe(0);
    expect(h.fs.read('/work/svc/setu.config.ts')).toBe(merged);
    expect(flat(merged)).toContain(flat(MERGED));
    // A third run with the same flag finds every property already carried.
    h.logs.length = 0;
    expect(
      await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.fs.read('/work/svc/setu.config.ts')).toBe(merged);
    expect(h.logs.join('\n')).toContain(
      'setu.config.ts already passes these options to QueuePlugin.',
    );
  });

  it('merges into a multi-line literal and keeps its entries', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node']);
    const config = h.fs
      .read('/work/svc/setu.config.ts')
      .replace(
        'QueuePlugin({ processors: [...QUEUE_PROCESSORS] })',
        'QueuePlugin({\n        processors: [...QUEUE_PROCESSORS],\n      })',
      );
    await h.fs.writeFile('/work/svc/setu.config.ts', new TextEncoder().encode(config));
    expect(
      await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(flat(h.fs.read('/work/svc/setu.config.ts'))).toContain(
      "QueuePlugin({ processors: [...QUEUE_PROCESSORS], adapter: 'redis', url: ",
    );
  });

  it('imports the barrel a merged key reads, with the key', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node']);
    // A call with one property of its own and no barrel import: the merge must
    // bring the import with the property that reads it, exactly once.
    const config = h.fs
      .read('/work/svc/setu.config.ts')
      .replace("import { QUEUE_PROCESSORS } from './src/jobs/index.ts';\n", '')
      .replace(
        'QueuePlugin({ processors: [...QUEUE_PROCESSORS] })',
        'QueuePlugin({ concurrency: 2 })',
      );
    await h.fs.writeFile('/work/svc/setu.config.ts', new TextEncoder().encode(config));
    expect(
      await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    const after = h.fs.read('/work/svc/setu.config.ts');
    expect(after.split("import { QUEUE_PROCESSORS } from './src/jobs/index.ts';").length - 1).toBe(
      1,
    );
    expect(flat(after)).toContain(
      flat(
        "QueuePlugin({ concurrency: 2, processors: [...QUEUE_PROCESSORS], adapter: 'redis', url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' })",
      ),
    );
  });

  it('treats the same options in another property order as already passed', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node']);
    // The call carries the transport's options with one property of its own
    // between them: the comparison reads keys, not one contiguous substring.
    const config = h.fs
      .read('/work/svc/setu.config.ts')
      .replace(
        'QueuePlugin({ processors: [...QUEUE_PROCESSORS] })',
        "QueuePlugin({ processors: [...QUEUE_PROCESSORS], concurrency: 2, adapter: 'redis', url: process.env.REDIS_URL || 'redis://127.0.0.1:6379' })",
      );
    await h.fs.writeFile('/work/svc/setu.config.ts', new TextEncoder().encode(config));
    h.logs.length = 0;
    expect(
      await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.fs.read('/work/svc/setu.config.ts')).toBe(config);
    expect(h.logs.join('\n')).toContain(
      'setu.config.ts already passes these options to QueuePlugin.',
    );
    expect(h.logs.join('\n')).not.toContain('Set QueuePlugin');
  });

  it('keeps a conflicting adapter and prints the merged call', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node']);
    const config = h.fs
      .read('/work/svc/setu.config.ts')
      .replace(
        'QueuePlugin({ processors: [...QUEUE_PROCESSORS] })',
        "QueuePlugin({ processors: [...QUEUE_PROCESSORS], adapter: 'memory' })",
      );
    await h.fs.writeFile('/work/svc/setu.config.ts', new TextEncoder().encode(config));
    h.logs.length = 0;
    expect(
      await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.fs.read('/work/svc/setu.config.ts')).toBe(config);
    // The env read inside the printed call carries a line break of its own.
    expect(h.logs.join('\n').replace(/\s+/g, ' ')).toContain(
      ` Set ${MERGED} in setu.config.ts; the existing call was preserved.`,
    );
  });

  it('keeps a spread argument and prints the merged call', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node']);
    const config = h.fs
      .read('/work/svc/setu.config.ts')
      .replace('QueuePlugin({ processors: [...QUEUE_PROCESSORS] })', 'QueuePlugin({ ...base })')
      .replace(
        'export function createApp(',
        'const base = { processors: [] };\n\nexport function createApp(',
      );
    await h.fs.writeFile('/work/svc/setu.config.ts', new TextEncoder().encode(config));
    h.logs.length = 0;
    expect(
      await h.run(['add', 'queue', '--queue', 'redis', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.fs.read('/work/svc/setu.config.ts')).toBe(config);
    expect(h.logs.join('\n').replace(/\s+/g, ' ')).toContain(
      ` Set ${MERGED} in setu.config.ts; the existing call was preserved.`,
    );
  });
});

describe('the messaging shapes of the arm flags', () => {
  const MESSAGING_BACKPLANE =
    "RealtimeBackplanePlugin({ transport: 'messaging', topic: 'app.svc.realtime' })";
  // Whitespace and the trailing commas a wrapped literal carries removed.
  const flat = (text: string): string => text.replace(/\s+/g, ' ').replace(/,(\s*})/g, '$1');

  it('writes the messaging backplane when the broker plugin is installed', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node']);
    h.logs.length = 0;
    expect(
      await h.run(['add', 'realtime-backplane', '--backplane', 'messaging', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(flat(h.fs.read('/work/svc/setu.config.ts'))).toContain(flat(MESSAGING_BACKPLANE));
    expect(h.logs.join('\n')).toContain(`  setu.config.ts now registers ${MESSAGING_BACKPLANE}.`);
  });

  it('writes the messaging backplane from one batch that adds the broker too', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node']);
    h.logs.length = 0;
    expect(
      await h.run([
        'add',
        'messaging',
        'realtime-backplane',
        '--backplane',
        'messaging',
        '--dir',
        '/work/svc',
      ]),
      h.errors.join('\n'),
    ).toBe(0);
    const config = flat(h.fs.read('/work/svc/setu.config.ts'));
    expect(config).toContain('MessagingPlugin()');
    expect(config).toContain(flat(MESSAGING_BACKPLANE));
    const manifest = h.fs.read('/work/svc/package.json');
    expect(manifest).toContain('@setu-ts/messaging-plugin');
    expect(manifest).toContain('@setu-ts/realtime-backplane-plugin');
  });

  it('names the missing topic of an existing messaging backplane only on NATS', async () => {
    const TOPIC_LINE = "add topic: 'app.svc.realtime' beside transport: 'messaging'";
    for (const [broker, options, named] of [
      ['nats', "{ transport: 'messaging' }", true],
      ['nats', "{ transport: 'messaging', topic: 'app.rooms' }", false],
      ['redis', "{ transport: 'messaging' }", false],
    ] as const) {
      const h = harness();
      await h.run(['new', 'svc', '--template', 'microservice', '--runtime', 'node']);
      const add = ['add', 'messaging', 'realtime-backplane', '--broker', broker];
      expect(
        await h.run([...add, '--backplane', 'messaging', '--dir', '/work/svc']),
        h.errors.join('\n'),
      ).toBe(0);
      const path = '/work/svc/setu.config.ts';
      const written = h.fs.read(path);
      expect(flat(written)).toContain(flat(MESSAGING_BACKPLANE));
      const existing = written.replace(
        /RealtimeBackplanePlugin\(\{[^}]*\}\)/,
        `RealtimeBackplanePlugin(${options})`,
      );
      await h.fs.writeFile(path, new TextEncoder().encode(existing));
      for (const flags of [[], ['--backplane', 'messaging']]) {
        h.logs.length = 0;
        expect(
          await h.run(['add', 'realtime-backplane', ...flags, '--dir', '/work/svc']),
          h.errors.join('\n'),
        ).toBe(0);
        const out = h.logs.join('\n');
        expect(out.includes(TOPIC_LINE), `${broker} ${options}`).toBe(named);
        expect(out).not.toContain('the existing call was preserved');
        expect(h.fs.read(path)).toBe(existing);
      }
    }
  });

  it('refuses the messaging backplane without a message broker', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node']);
    h.errors.length = 0;
    const before = [...h.fs.projectWrites];
    expect(
      await h.run(['add', 'realtime-backplane', '--backplane', 'messaging', '--dir', '/work/svc']),
    ).toBe(1);
    expect(h.errors.join('\n')).toContain(
      '--backplane messaging needs a message broker: run setu add messaging first, or add both in one call (setu add messaging realtime-backplane --backplane messaging).',
    );
    expect(h.fs.projectWrites).toEqual(before);
    expect(h.fs.read('/work/svc/package.json')).not.toContain('@setu-ts/realtime-backplane-plugin');
  });

  it('installs messaging for a custom broker and prints its registration', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node']);
    h.logs.length = 0;
    expect(
      await h.run(['add', 'messaging', '--broker', 'custom', '--dir', '/work/svc']),
      h.errors.join('\n'),
    ).toBe(0);
    expect(h.fs.read('/work/svc/package.json')).toContain('@setu-ts/messaging-plugin');
    expect(h.fs.read('/work/svc/setu.config.ts')).not.toContain('MessagingPlugin(');
    expect(h.logs.join('\n')).toContain(
      "  A custom broker is your own ICustomMessageBroker instance; register MessagingPlugin({ broker: 'custom', instance: <your broker> }) in setu.config.ts.",
    );
    expect(h.logs.join('\n')).toContain(
      `  See ${siteUrl('docs/messaging-brokers/#writing-a-custom-broker')}`,
    );
  });

  it('names custom and the messaging backplane in a refusal, as the help does', async () => {
    const h = harness();
    await h.run(['new', 'svc', '--template', 'rest', '--runtime', 'node']);
    for (const [argv, message] of [
      [
        ['add', 'messaging', '--broker', 'bogus', '--dir', '/work/svc'],
        `Unknown broker "bogus". --broker accepts: ${listBrokers().join(', ')}, custom.`,
      ],
      [
        ['add', 'realtime-backplane', '--backplane', 'bogus', '--dir', '/work/svc'],
        'Unknown backplane "bogus". --backplane accepts: memory, redis, messaging.',
      ],
    ] as const) {
      h.errors.length = 0;
      expect(await h.run(argv), h.errors.join('\n')).toBe(2);
      expect(h.errors.join('\n')).toContain(message);
    }
  });
});

describe('scheduler Redis key prefix', () => {
  it.each(['ioredis', 'node-redis'] as const)(
    'uses the project name for %s and leaves an existing config alone',
    async (client) => {
      const h = harness();
      expect(
        await h.run([
          'new',
          'svc',
          '--template',
          'microservice',
          '--runtime',
          'node',
          '--broker',
          'redis',
          '--redis-client',
          client,
        ]),
      ).toBe(0);
      const manifest = '/work/svc/package.json';
      await h.fs.writeFile(
        manifest,
        new TextEncoder().encode(
          JSON.stringify({
            ...JSON.parse(h.fs.read(manifest)),
            name: '@teams/application',
          }),
        ),
      );
      const command = ['add', 'scheduler', '--lock', 'redis', '--dir', '/work/svc'];
      expect(await h.run(command), h.errors.join('\n')).toBe(0);
      const config = '/work/svc/setu.config.ts';
      expect(h.fs.read(config)).toContain("keyPrefix: '@teams/application:'");
      const withoutPrefix = h.fs.read(config).replace(/\s*keyPrefix: '@teams\/application:',/, '');
      await h.fs.writeFile(config, new TextEncoder().encode(withoutPrefix));
      const writes = h.fs.projectWrites.length;
      expect(await h.run(command), h.errors.join('\n')).toBe(0);
      expect(h.fs.read(config)).toBe(withoutPrefix);
      expect(h.fs.projectWrites).toHaveLength(writes);
    },
  );

  it.each(['ioredis', 'node-redis'] as const)(
    'uses the workspace and member names for %s and re-runs without writes',
    async (client) => {
      const h = harness();
      expect(
        await h.run([
          'new',
          'ws',
          '--workspace',
          '--runtime',
          'node',
          '--broker',
          'redis',
          '--redis-client',
          client,
        ]),
      ).toBe(0);
      expect(
        await h.run(['generate', 'app', 'svc', '--template', 'rest', '--dir', '/work/ws']),
        h.errors.join('\n'),
      ).toBe(0);
      const command = ['add', 'scheduler', '--lock', 'redis', '--dir', '/work/ws/apps/svc'];
      expect(await h.run(command), h.errors.join('\n')).toBe(0);
      const config = h.fs.read('/work/ws/apps/svc/setu.config.ts');
      expect(config).toContain("keyPrefix: 'ws:svc:'");
      expect(config).toMatch(
        client === 'node-redis' ? /client: nodeRedisClient\(/ : /url: .*REDIS_URL/,
      );
      const writes = h.fs.projectWrites.length;
      expect(await h.run(command), h.errors.join('\n')).toBe(0);
      expect(h.fs.projectWrites).toHaveLength(writes);
    },
  );

  it('says what a member of a workspace on another broker needs for its Redis lock', async () => {
    const h = harness();
    expect(await h.run(['new', 'ws', '--workspace', '--runtime', 'node', '--broker', 'nats'])).toBe(
      0,
    );
    expect(
      await h.run(['generate', 'app', 'svc', '--template', 'rest', '--dir', '/work/ws']),
      h.errors.join('\n'),
    ).toBe(0);
    const said = h.logs.length;
    const command = ['add', 'scheduler', '--lock', 'redis', '--dir', '/work/ws/apps/svc'];
    expect(await h.run(command), h.errors.join('\n')).toBe(0);
    const output = h.logs.slice(said).join('\n');
    expect(output).toContain('Start Redis: docker compose -f docker/compose.yaml up -d redis');
    expect(output).toContain('Run that command in apps/svc.');
    expect(output).toContain("The workspace's docker/compose.yaml and its cluster start no Redis");
    expect(output).toContain('set REDIS_URL to it');
    expect(output).toContain('k8s/secrets/svc/.env');
    expect(h.fs.read('/work/ws/apps/svc/docker/compose.yaml')).toContain('redis:');
    expect(h.fs.read('/work/ws/docker/compose.yaml')).not.toContain('redis');
  });

  it.each([
    ['shop', /^shop$/],
    ['shop_api', /^shop_api$/],
    ['ws:svc', /^ws\.svc$/],
    ['@acme/shop', /^acme-shop-[0-9a-f]{8}$/],
    ['Shop', /^shop-[0-9a-f]{8}$/],
    ['日本', /^[0-9a-f]{8}$/],
    ['a'.repeat(64), /^a{64}$/],
    ['a'.repeat(65), /^a{55}-[0-9a-f]{8}$/],
  ])('gives the idempotency store a namespace it accepts for %s', (name, expected) => {
    const args = getBroker('redis')!.idempotencyArgs!('endpoint', undefined, name);
    const namespace = /namespace: '([^']*)'/.exec(args)![1]!;
    expect(namespace).toMatch(expected);
    // The rule of the store itself.
    expect(namespace).toMatch(/^[a-z0-9][a-z0-9._-]{0,63}$/);
  });

  it('keeps two changed names apart, and needs a name', () => {
    const spec = getBroker('redis')!;
    const of = (name: string) => spec.idempotencyArgs!('endpoint', undefined, name);
    expect(of(`${'a'.repeat(70)}1`)).not.toBe(of(`${'a'.repeat(70)}2`));
    expect(of('Shop')).not.toBe(of('shop'));
    expect(() => spec.idempotencyArgs!('endpoint')).toThrow('needs a project name');
  });

  it('escapes the name as a single-quoted string literal', () => {
    expect(getBroker('redis')!.schedulerArgs!('endpoint', undefined, "a'b\\c")).toContain(
      "keyPrefix: 'a\\'b\\\\c:'",
    );
  });
});
