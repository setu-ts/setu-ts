/**
 * Tests for the terminal prompt `setu add` shows for every option that selects one
 * of several values, driven by the `ADD_CHOICES` table.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { ADD_CHOICES } from '../../../src/commands/add.ts';
import { runCli } from '../../../src/cli.ts';
import { EXIT_INTERRUPTED } from '../../../src/constants.ts';
import { listBrokers } from '../../../src/workspace/transport.ts';
import type { PromptChoice, PromptSelection } from '../../../src/prompt.ts';
import type { IFileSystem } from '@setu-ts/common';

/** A recorded question: the text and the values offered, in order. */
interface Asked {
  readonly question: string;
  readonly values: readonly string[];
}

/** A prompter that records every question and answers from `answer`. */
function recorder(answer: (asked: Asked) => PromptSelection = () => ({ kind: 'unavailable' })): {
  readonly asked: Asked[];
  readonly ask: {
    select: (question: string, choices: readonly PromptChoice[]) => Promise<PromptSelection>;
  };
} {
  const asked: Asked[] = [];
  return {
    asked,
    ask: {
      select: (question, choices) => {
        const entry = { question, values: choices.map((choice) => choice.value) };
        asked.push(entry);
        return Promise.resolve(answer(entry));
      },
    },
  };
}

function deps(fs: IFileSystem, ask?: ReturnType<typeof recorder>['ask'], cwd = '/app') {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    deps: {
      fs,
      cwd,
      now: () => 0,
      log: (line: string) => out.push(line),
      error: (line: string) => err.push(line),
      ...(ask === undefined ? {} : { ask }),
    },
  };
}

/** The CLI name of a package (`cache-plugin` → `cache`). */
const short = (pkg: string): string => pkg.replace(/-plugin$/, '');

describe('setu add choice prompts', () => {
  // Every row of the table, as data: each standalone choice is asked for its first
  // package, with exactly the values the table lists, default first.
  for (const choice of ADD_CHOICES.filter((entry) => entry.after === undefined)) {
    it(`asks --${choice.flag} for ${short(choice.packages[0]!)} with every accepted value`, async () => {
      const fs = createFakeFs({ '/app/package.json': '{}' });
      const prompt = recorder();
      const run = deps(fs, prompt.ask);
      const name = short(choice.packages[0]!);
      // The audit default, `log`, needs the logger.
      const names = name === 'audit' ? ['logger', name] : [name];
      expect(await runCli(['add', ...names], run.deps), run.err.join('\n')).toBe(0);
      // `--backplane messaging` needs the project's message broker, and a bare
      // project has none, so only a project with one is offered it (below).
      const offered = choice
        .values()
        .filter((value) => !(choice.flag === 'backplane' && value === 'messaging'));
      expect(prompt.asked).toContainEqual({
        question: `Choose the ${choice.flag} for ${choice.packages[0]}`,
        values: offered,
      });
      expect(offered.length).toBeGreaterThan(1);
    });
  }

  it('offers the values only setu add accepts, and wires them exactly as the flags do', async () => {
    const brokerValues = ADD_CHOICES.find((choice) => choice.flag === 'broker')!.values();
    expect(brokerValues.at(-1)).toBe('custom');
    // `--broker custom` is offered wherever `setu add messaging` runs.
    const bare = createFakeFs({ '/app/package.json': '{}' });
    const custom = recorder(({ values }) => ({ kind: 'answer', value: values.at(-1)! }));
    const customRun = deps(bare, custom.ask);
    expect(await runCli(['add', 'messaging'], customRun.deps), customRun.err.join('\n')).toBe(0);
    expect(custom.asked).toEqual([
      { question: 'Choose the broker for messaging-plugin', values: brokerValues },
    ]);
    expect(JSON.parse(bare.read('/app/package.json')).dependencies).toHaveProperty(
      '@setu-ts/messaging-plugin',
    );
    expect(customRun.out.join('\n')).toContain(
      "A custom broker is your own ICustomMessageBroker instance; register MessagingPlugin({ broker: 'custom', instance: <your broker> }) in setu.config.ts.",
    );

    // `--backplane messaging` needs the project's broker, so a project with one is asked.
    const fs = createFakeFs();
    const scaffold = deps(fs, undefined, '/work');
    expect(
      await runCli(
        ['new', 'svc', '--template', 'microservice', '--runtime', 'node'],
        scaffold.deps,
      ),
      scaffold.err.join('\n'),
    ).toBe(0);
    const messaging = recorder(({ values }) => ({ kind: 'answer', value: values.at(-1)! }));
    const messagingRun = deps(fs, messaging.ask, '/work/svc');
    expect(
      await runCli(['add', 'realtime-backplane'], messagingRun.deps),
      messagingRun.err.join('\n'),
    ).toBe(0);
    expect(messaging.asked).toEqual([
      {
        question: 'Choose the backplane for realtime-backplane-plugin',
        values: ['memory', 'redis', 'messaging'],
      },
    ]);
    expect(fs.read('/work/svc/setu.config.ts')).toContain(
      "RealtimeBackplanePlugin({ transport: 'messaging', topic: 'app.svc.realtime' })",
    );
    expect(messagingRun.out.join('\n')).toContain(
      "setu.config.ts now registers RealtimeBackplanePlugin({ transport: 'messaging', topic: 'app.svc.realtime' }).",
    );
  });

  it('names the missing NATS topic only while the backplane stays on the broker', async () => {
    const fs = createFakeFs();
    const scaffold = deps(fs, undefined, '/work');
    const argv = ['new', 'svc', '--template', 'microservice', '--runtime', 'node'];
    expect(await runCli([...argv, '--broker', 'nats'], scaffold.deps)).toBe(0);
    const note = async (...flags: readonly string[]): Promise<boolean> => {
      const run = deps(fs, undefined, '/work/svc');
      expect(await runCli(['add', 'realtime-backplane', ...flags], run.deps)).toBe(0);
      return run.out.join('\n').includes('On NATS the realtime backplane needs a topic');
    };
    expect(await note('--backplane', 'messaging')).toBe(false);
    const path = '/work/svc/setu.config.ts';
    const without = fs.read(path).replace(", topic: 'app.svc.realtime'", '');
    await fs.writeFile(path, new TextEncoder().encode(without));
    expect(await note()).toBe(true);
    expect(await note('--backplane', 'messaging')).toBe(true);
    expect(await note('--backplane', 'redis')).toBe(false);
    expect(await note('--backplane', 'memory')).toBe(false);
  });

  it('lists memory (or log, or no) first, so Enter keeps the documented default', () => {
    for (const choice of ADD_CHOICES) {
      const first = choice.values()[0];
      // `--signed-values` is a yes/no choice whose documented
      // default is `no`, so Enter leaves `signedValues` off.
      expect(['memory', 'log', 'postgresql', 'no']).toContain(first);
    }
  });

  it('passes the answer on: --store redis wires the Redis cache store', async () => {
    const fs = createFakeFs({ '/app/package.json': '{}' });
    const prompt = recorder(({ values }) => ({ kind: 'answer', value: values.at(-1)! }));
    const run = deps(fs, prompt.ask);
    expect(await runCli(['add', 'cache'], run.deps), run.err.join('\n')).toBe(0);
    expect(prompt.asked.map((entry) => entry.question)).toEqual([
      'Choose the store for cache-plugin',
    ]);
    expect(fs.read('/app/package.json')).toContain('ioredis');
  });

  it('asks --dialect only after --type drizzle is chosen', async () => {
    for (const [type, expected] of [
      ['drizzle', ['type', 'dialect']],
      ['memory', ['type']],
    ] as const) {
      const fs = createFakeFs({ '/app/package.json': '{}' });
      const prompt = recorder(({ question, values }) =>
        question.startsWith('Choose the type')
          ? { kind: 'answer', value: type }
          : { kind: 'answer', value: values.at(-1)! },
      );
      const run = deps(fs, prompt.ask);
      expect(await runCli(['add', 'database'], run.deps), run.err.join('\n')).toBe(0);
      expect(prompt.asked.map((entry) => entry.question.split(' ')[2])).toEqual(expected);
      // The answer reaches the command: the chosen dialect's driver is in the install line.
      if (type === 'drizzle') expect(run.out.join('\n')).toContain('@libsql/client');
    }
  });

  it('asks a shared flag once for every package that takes it', async () => {
    const fs = createFakeFs({ '/app/package.json': '{}' });
    const prompt = recorder();
    const run = deps(fs, prompt.ask);
    expect(await runCli(['add', 'cache', 'idempotency'], run.deps), run.err.join('\n')).toBe(0);
    expect(prompt.asked.map((entry) => entry.question)).toEqual([
      'Choose the store for cache-plugin and idempotency-plugin',
    ]);
  });

  it('does not ask for a flag already given, and asks nothing with --yes or -y', async () => {
    const given = recorder();
    const run = deps(createFakeFs({ '/app/package.json': '{}' }), given.ask);
    expect(await runCli(['add', 'messaging', '--broker', 'memory'], run.deps)).toBe(0);
    expect(given.asked).toEqual([]);
    for (const yes of ['--yes', '-y']) {
      const prompt = recorder();
      const quiet = deps(createFakeFs({ '/app/package.json': '{}' }), prompt.ask);
      expect(await runCli(['add', 'messaging', 'mail', 'database', yes], quiet.deps)).toBe(0);
      expect(prompt.asked).toEqual([]);
    }
  });

  it('keeps the default when the prompter has no terminal answer', async () => {
    const fs = createFakeFs({ '/app/package.json': '{}' });
    const prompt = recorder(() => ({ kind: 'unavailable' }));
    const run = deps(fs, prompt.ask);
    expect(await runCli(['add', 'mail'], run.deps)).toBe(0);
    expect(prompt.asked).toHaveLength(1);
    expect(fs.read('/app/package.json')).not.toContain('nodemailer');
  });

  it('stops with the interrupted code and writes nothing when a question is cancelled', async () => {
    const fs = createFakeFs({ '/app/package.json': '{}' });
    const prompt = recorder(() => ({ kind: 'cancelled' }));
    const run = deps(fs, prompt.ask);
    expect(await runCli(['add', 'queue'], run.deps)).toBe(EXIT_INTERRUPTED);
    expect(run.err).toEqual(['Cancelled; nothing was written.']);
    expect(fs.read('/app/package.json')).toBe('{}');
  });

  it('does not ask a Workers project for a transport backend or a vector-store adapter, but still asks mail', async () => {
    const fs = createFakeFs({ '/app/package.json': '{}', '/app/wrangler.toml': '' });
    const prompt = recorder();
    const run = deps(fs, prompt.ask);
    expect(
      await runCli(['add', 'idempotency', 'vector-store', 'mail'], run.deps),
      run.err.join('\n'),
    ).toBe(0);
    expect(prompt.asked.map((entry) => entry.question)).toEqual([
      'Choose the provider for mail-plugin',
    ]);
  });

  it('does not ask a workspace member for a transport backend', async () => {
    const fs = createFakeFs();
    const setup = deps(fs);
    expect(await runCli(['new', 'ws', '--workspace'], setup.deps)).toBe(0);
    expect(
      await runCli(['g', 'app', 'api', '--template', 'rest'], { ...setup.deps, cwd: '/app/ws' }),
    ).toBe(0);
    const prompt = recorder();
    const member = deps(fs, prompt.ask, '/app/ws/apps/api');
    expect(await runCli(['add', 'realtime-backplane'], member.deps), member.err.join('\n')).toBe(0);
    expect(prompt.asked).toEqual([]);
  });

  it('asks nothing when the runtime marker cannot be read', async () => {
    const base = createFakeFs({ '/app/package.json': '{}' });
    const fs: IFileSystem = {
      ...base,
      stat: (path: string) =>
        path === '/app/deno.json'
          ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
          : base.stat(path),
    };
    const prompt = recorder();
    const run = deps(fs, prompt.ask);
    expect(await runCli(['add', 'messaging', 'mail'], run.deps)).not.toBe(0);
    expect(prompt.asked).toEqual([]);
  });

  it('asks nothing at a workspace root, which the command refuses for every package', async () => {
    const fs = createFakeFs({ '/app/package.json': '{"workspaces":["apps/*"]}' });
    const prompt = recorder();
    const run = deps(fs, prompt.ask);
    expect(await runCli(['add', 'messaging', 'mail'], run.deps)).not.toBe(0);
    expect(prompt.asked).toEqual([]);
  });

  it('asks nothing in a workspace that names an unknown Redis client', async () => {
    const fs = createFakeFs();
    const setup = deps(fs);
    expect(await runCli(['new', 'ws', '--workspace'], setup.deps)).toBe(0);
    expect(
      await runCli(['g', 'app', 'api', '--template', 'rest'], { ...setup.deps, cwd: '/app/ws' }),
    ).toBe(0);
    const manifest = JSON.parse(fs.read('/app/ws/setu.workspace.json')) as Record<string, unknown>;
    await fs.writeFile(
      '/app/ws/setu.workspace.json',
      new TextEncoder().encode(JSON.stringify({ ...manifest, redisClient: 'bogus' })),
    );
    const prompt = recorder();
    const member = deps(fs, prompt.ask, '/app/ws/apps/api');
    expect(await runCli(['add', 'mail'], member.deps)).not.toBe(0);
    expect(prompt.asked).toEqual([]);
  });

  // Every given-flag refusal is caught by the silent dry run, so none of these asks
  // a question it then refuses. Each row is a command the real run refuses.
  const refusedUpFront: readonly {
    readonly name: string;
    readonly argv: readonly string[];
    /** The refusal the real run reports, so a row refused for another reason fails. */
    readonly refusal: string;
    readonly seed?: Readonly<Record<string, string>>;
  }[] = [
    {
      name: 'an invalid --redis-client',
      argv: ['add', 'mail', 'cache', '--redis-client', 'bogus'],
      refusal: 'Unknown --redis-client "bogus"',
    },
    {
      name: 'a valid --redis-client beside a non-Redis arm',
      argv: ['add', 'mail', 'cache', '--redis-client', 'ioredis', '--store', 'memory'],
      refusal: '--redis-client requires a Redis arm',
    },
    {
      name: 'a --redis-client that disagrees with the project client',
      argv: ['add', 'mail', 'queue', '--redis-client', 'node-redis', '--queue', 'redis'],
      refusal: "--redis-client node-redis disagrees with the project's ioredis client",
      seed: { '/app/package.json': '{"dependencies":{"ioredis":"^5.0.0"}}' },
    },
    {
      name: 'an unknown --dialect',
      // --type drizzle, so the dialect itself is what is refused; mail keeps a choice open.
      argv: ['add', 'mail', 'database', '--type', 'drizzle', '--dialect', 'mysql'],
      refusal:
        '--dialect mysql: the CLI does not scaffold MySQL yet; see the database-plugin README, Drizzle on MySQL.',
    },
    {
      name: '--dialect with a non-drizzle --type',
      argv: ['add', 'mail', 'database', '--type', 'prisma', '--dialect', 'sqlite'],
      refusal:
        '--dialect sqlite is not available for --type prisma: the Prisma arm scaffolds PostgreSQL only; register @prisma/adapter-better-sqlite3@7 (@prisma/adapter-libsql@7 on Bun) by hand (database-plugin README, Prisma 7 setup).',
    },
    {
      name: 'an unknown --provider beside another package',
      argv: ['add', 'cache', 'mail', '--provider', 'bogus'],
      refusal: 'Unknown --provider: bogus',
    },
    {
      name: 'a --redis-client on Workers',
      argv: ['add', 'mail', 'idempotency', '--redis-client', 'ioredis'],
      refusal: '--redis-client cannot apply on Cloudflare Workers',
      seed: { '/app/package.json': '{}', '/app/wrangler.toml': '' },
    },
  ];
  for (const { name, argv, refusal, seed } of refusedUpFront) {
    it(`asks nothing for ${name}, which the command refuses`, async () => {
      const prompt = recorder();
      const run = deps(createFakeFs(seed ?? { '/app/package.json': '{}' }), prompt.ask);
      expect(await runCli([...argv], run.deps)).not.toBe(0);
      expect(prompt.asked).toEqual([]);
      expect(run.err.join('\n')).toContain(refusal);
    });
  }

  // A given flag that works with only one value of an open choice narrows the
  // offer to that value, so the only compatible answer is applied and the run succeeds.
  const narrowed: readonly {
    readonly name: string;
    readonly argv: readonly string[];
    readonly asked: readonly Asked[];
  }[] = [
    {
      name: '--redis-client leaves only redis for the store',
      argv: ['add', 'mail', 'cache', '--redis-client', 'ioredis'],
      asked: [
        {
          question: 'Choose the provider for mail-plugin',
          values: ['log', 'smtp', 'ses', 'sendgrid'],
        },
      ],
    },
    {
      name: '--redis-client leaves only redis for the queue',
      argv: ['add', 'queue', '--redis-client', 'node-redis'],
      asked: [],
    },
    {
      name: '--dialect leaves only drizzle for the type',
      argv: ['add', 'mail', 'database', '--dialect', 'sqlite'],
      asked: [
        {
          question: 'Choose the provider for mail-plugin',
          values: ['log', 'smtp', 'ses', 'sendgrid'],
        },
      ],
    },
    {
      name: '--dialect postgresql leaves drizzle and prisma for the type',
      argv: ['add', 'mail', 'database', '--dialect', 'postgresql'],
      asked: [
        {
          question: 'Choose the provider for mail-plugin',
          values: ['log', 'smtp', 'ses', 'sendgrid'],
        },
        { question: 'Choose the type for database-plugin', values: ['drizzle', 'prisma'] },
      ],
    },
  ];
  for (const { name, argv, asked } of narrowed) {
    it(`applies the default answer and asks only open questions when ${name}`, async () => {
      const prompt = recorder(({ values }) => ({ kind: 'answer', value: values[0]! }));
      const run = deps(createFakeFs({ '/app/package.json': '{}' }), prompt.ask);
      expect(await runCli([...argv], run.deps), run.err.join('\n')).toBe(0);
      expect(prompt.asked).toEqual(asked);
    });
  }

  it('preflights every offered type and applies Prisma without asking when Drizzle conflicts', async () => {
    const prompt = recorder(({ values }) => ({ kind: 'answer', value: values[0]! }));
    const run = deps(
      createFakeFs({ '/app/package.json': '{"devDependencies":{"prisma":"^7.0.0"}}' }),
      prompt.ask,
    );
    expect(
      await runCli(['add', 'mail', 'database', '--dialect', 'postgresql'], run.deps),
      run.err.join('\n'),
    ).toBe(0);
    expect(prompt.asked.map(({ question }) => question)).toEqual([
      'Choose the provider for mail-plugin',
    ]);
  });

  it('dry-runs only the default answers, narrowing nothing, past 32 combinations', async () => {
    const prompt = recorder(({ values }) => ({ kind: 'answer', value: values[0]! }));
    const fs = createFakeFs({
      '/app/package.json': '{"devDependencies":{"drizzle-kit":"^0.31.0"}}',
    });
    let reads = 0;
    const readFile = fs.readFile.bind(fs);
    fs.readFile = (path) => {
      if (path === '/app/package.json') reads++;
      return readFile(path);
    };
    const run = deps(fs, prompt.ask);
    await runCli(
      ['add', 'mail', 'cache', 'queue', 'storage', 'database', '--dialect', 'postgresql'],
      run.deps,
    );
    // Over the cap: Prisma stays offered although it conflicts, and the dry runs stay few.
    expect(prompt.asked).toContainEqual({
      question: 'Choose the type for database-plugin',
      values: ['drizzle', 'prisma'],
    });
    expect(reads).toBeLessThan(200);
  });

  it('asks once for a provider when mail and storage are added together', async () => {
    const prompt = recorder(() => ({ kind: 'answer', value: 'smtp' }));
    const fs = createFakeFs({ '/app/package.json': '{}' });
    const run = deps(fs, prompt.ask);
    expect(await runCli(['add', 'mail', 'storage'], run.deps), run.err.join('\n')).toBe(0);
    expect(prompt.asked.map(({ question }) => question)).toEqual([
      'Choose the provider for mail-plugin',
    ]);
    expect(run.out.join('\n')).toContain("StoragePlugin({ provider: 'memory' })");
  });

  it.each([
    ['local', 0],
    ['nosuch', 2],
  ])('gives --provider %s to the package that has it', async (provider, code) => {
    const run = deps(createFakeFs({ '/app/package.json': '{}' }));
    expect(await runCli(['add', 'mail', 'storage', '--provider', provider], run.deps)).toBe(code);
    if (code === 0) expect(run.out.join('\n')).toContain('rootDir');
  });

  it('never offers the messaging backplane without a broker, however wide the batch', async () => {
    const batch = ['queue', 'cache', 'scheduler', 'realtime-backplane'];
    const offeredTo = async (packages: readonly string[], manifest = '{}') => {
      const prompt = recorder(({ values }) => ({ kind: 'answer', value: values[0]! }));
      const run = deps(createFakeFs({ '/app/package.json': manifest }), prompt.ask);
      expect(await runCli(['add', ...packages], run.deps), run.err.join('\n')).toBe(0);
      return prompt.asked.find(({ question }) => question.startsWith('Choose the backplane'))!
        .values;
    };
    // Past the 32-combination cap nothing is narrowed by the dry run.
    expect(await offeredTo(['mail', 'storage', ...batch])).toEqual(['memory', 'redis']);
    expect(await offeredTo(batch)).toEqual(['memory', 'redis']);
    // An unreadable config stops the add before any question is asked.
    const unreadable = createFakeFs({ '/app/package.json': '{}', '/app/setu.config.ts': 'x' });
    const readFile = unreadable.readFile.bind(unreadable);
    unreadable.readFile = (path) =>
      path.endsWith('setu.config.ts')
        ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
        : readFile(path);
    const prompt = recorder(({ values }) => ({ kind: 'answer', value: values[0]! }));
    const stopped = deps(unreadable, prompt.ask);
    expect(await runCli(['add', ...batch], stopped.deps)).toBe(1);
    expect(prompt.asked).toEqual([]);
    expect(stopped.err.join('\n')).toContain('Cannot read setu.config.ts: Error: EACCES');
    // An installed broker, or one the same batch adds, keeps it.
    expect(
      await offeredTo(batch, '{"dependencies":{"@setu-ts/messaging-plugin":"^0.14.0"}}'),
    ).toEqual(['memory', 'redis', 'messaging']);
    expect(await offeredTo(['messaging', ...batch])).toEqual(['memory', 'redis', 'messaging']);
  });

  it('asks nothing when every offered database arm conflicts with an existing config', async () => {
    const prompt = recorder();
    const run = deps(
      createFakeFs({
        '/app/package.json': '{}',
        '/app/prisma.config.ts': 'export default {};',
        '/app/drizzle.config.ts': 'export default {};',
      }),
      prompt.ask,
    );
    await runCli(['add', 'database', '--dialect', 'postgresql'], run.deps);
    expect(prompt.asked).toEqual([]);
  });

  it('asks nothing for a --redis-client in a workspace member, which the command refuses', async () => {
    const fs = createFakeFs();
    const setup = deps(fs);
    expect(await runCli(['new', 'ws', '--workspace'], setup.deps)).toBe(0);
    expect(
      await runCli(['g', 'app', 'api', '--template', 'rest'], { ...setup.deps, cwd: '/app/ws' }),
    ).toBe(0);
    const prompt = recorder();
    const member = deps(fs, prompt.ask, '/app/ws/apps/api');
    expect(
      await runCli(['add', 'mail', 'cache', '--redis-client', 'ioredis'], member.deps),
    ).not.toBe(0);
    expect(prompt.asked).toEqual([]);
  });

  it('documents every choice in the help text, from the same table', async () => {
    const run = deps(createFakeFs({}));
    expect(await runCli(['add', '--help'], run.deps)).toBe(0);
    const help = run.out.join('\n');
    for (const choice of ADD_CHOICES)
      expect(help).toContain(
        choice.boolean === true
          ? // A plain flag shows no value list: `--signed-values` takes none.
            `--${choice.flag} selects`
          : `--${choice.flag} ${choice.values().join('|')} selects`,
      );
    expect(help).toContain('--yes, -y takes');
    // The two values only `setu add` accepts are listed with the rest.
    expect(help).toContain(`--broker ${[...listBrokers(), 'custom'].join('|')} selects messaging.`);
    expect(help).toContain('--backplane memory|redis|messaging selects realtime-backplane.');
  });
});

it('applies the only Redis queue choice without asking', async () => {
  const fs = createFakeFs({ '/app/package.json': '{}' });
  const prompt = recorder();
  const run = deps(fs, prompt.ask);
  expect(
    await runCli(['add', 'queue', '--redis-client', 'node-redis'], run.deps),
    run.err.join('\n'),
  ).toBe(0);
  expect(prompt.asked).toEqual([]);
  expect(JSON.parse(fs.read('/app/package.json')).dependencies).toHaveProperty('redis');
});

it('asks the vector length on a terminal and wires the memory store with it', async () => {
  const fs = createFakeFs({ '/app/package.json': '{}' });
  const prompt = recorder(({ question, values }) =>
    question.includes('vector length')
      ? { kind: 'answer', value: '768' }
      : { kind: 'answer', value: values[0]! },
  );
  const run = deps(fs, prompt.ask);
  expect(await runCli(['add', 'vector-store'], run.deps), run.err.join('\n')).toBe(0);
  expect(prompt.asked).toContainEqual({
    question: "Choose the vector length for vector-store-plugin (your embedding model's length)",
    values: ['skip', '384', '768', '1536'],
  });
  expect(run.out.join('\n')).toContain('dimensions: 768');
});

it('does not ask the vector length beside a non-memory adapter', async () => {
  const fs = createFakeFs({ '/app/package.json': '{}' });
  const prompt = recorder(({ values }) => ({ kind: 'answer', value: values.at(-1)! }));
  const run = deps(fs, prompt.ask);
  expect(await runCli(['add', 'vector-store'], run.deps), run.err.join('\n')).toBe(0);
  expect(prompt.asked.map((asked) => asked.question)).not.toContain(
    "Choose the vector length for vector-store-plugin (your embedding model's length)",
  );
});

it('names the escaped write target when ENOSPC supplies no path', async () => {
  const path = '/app\u202e/package.json';
  const base = createFakeFs({ [path]: '{}' });
  const fs: IFileSystem = {
    ...base,
    writeFile: (target, bytes) =>
      target === path
        ? Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
        : base.writeFile(target, bytes),
  };
  const run = deps(fs, undefined, '/app\u202e');
  expect(await runCli(['add', 'cache'], run.deps)).toBe(1);
  expect(run.err).toEqual([
    'Failed to update the project files: /app\\u202e/package.json: disk full',
  ]);
  expect(base.read(path)).toBe('{}');
});
