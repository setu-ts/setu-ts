import { expect, it } from 'vitest';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { runCli } from '../../src/cli.ts';
import { brokerSpec } from '../../src/workspace/transport.ts';
import { brokerEnvVariables } from '../../src/templates/broker.ts';

it('V13-143 declares the Pub/Sub project and emulator as separate env rows', () => {
  const rows = brokerEnvVariables(brokerSpec('pubsub'));
  expect(rows.map(({ name, develop }) => ({ name, develop }))).toEqual([
    { name: 'PUBSUB_PROJECT_ID', develop: 'setu-local' },
    { name: 'PUBSUB_EMULATOR_HOST', develop: '127.0.0.1:8085' },
  ]);
  expect(rows[1]?.description).toMatch(/authentication/);
});

it('V13-143 new and add write each Pub/Sub row with its own value and print the operational note', async () => {
  for (const add of [false, true]) {
    const fs = createFakeFs();
    const log = createRecorder();
    const deps = { fs, cwd: '/work', now: () => 0, log: log.sink, error: log.sink };
    expect(
      await runCli(
        [
          'new',
          'svc',
          '--template',
          add ? 'rest' : 'microservice',
          ...(add ? [] : ['--broker', 'pubsub']),
        ],
        deps,
      ),
      log.text(),
    ).toBe(0);
    if (add)
      expect(
        await runCli(['add', 'messaging', '--broker', 'pubsub', '--dir', '/work/svc'], deps),
        log.text(),
      ).toBe(0);
    expect(fs.read('/work/svc/.env')).toContain('PUBSUB_PROJECT_ID=setu-local\n');
    expect(fs.read('/work/svc/.env')).toContain('PUBSUB_EMULATOR_HOST=127.0.0.1:8085\n');
    expect(fs.read('/work/svc/.env.example')).toContain('PUBSUB_EMULATOR_HOST=\n');
    const note = brokerSpec('pubsub').connection!.note!;
    expect(note).toContain('local dotenv');
    expect(note).not.toContain('exporting');
    if (add) expect(log.lines).toContain(note);
    else
      expect(fs.read('/work/svc/README.md').replace(/\s+/g, ' ')).toContain(
        note.replace(/\s+/g, ' '),
      );
  }
});

it.each(['node', 'bun', 'deno'])(
  "generated %s workspace members declare an emulator broker's data connection beside its emulator row",
  async (runtime) => {
    for (const broker of ['pubsub', 'service-bus', 'redis', 'memory']) {
      for (const style of ['functional', 'class-based']) {
        const fs = createFakeFs();
        const log = createRecorder();
        const deps = { fs, cwd: '/work', now: () => 0, log: log.sink, error: log.sink };
        expect(
          await runCli(
            ['new', 'ws', '--workspace', '--runtime', runtime, '--broker', broker],
            deps,
          ),
          log.text(),
        ).toBe(0);
        expect(
          await runCli(
            [
              'g',
              'app',
              'api',
              '--template',
              'microservice',
              '--style',
              style,
              '--dir',
              '/work/ws',
            ],
            deps,
          ),
          log.text(),
        ).toBe(0);
        const root = '/work/ws/apps/api';
        for (const suffix of ['', '.example']) {
          const env = fs.read(`${root}/.env${suffix}`);
          const local = (value: string) => (suffix === '' ? value : '');
          // An emulator arm's connection is Compose-only, so the member declares it: a deploy
          // refuses an operator file without it instead of falling back to the emulator string.
          if (broker === 'pubsub') {
            expect(env, `${broker} ${style} ${suffix}`).toContain(
              `PUBSUB_PROJECT_ID=${local('setu-local')}\n`,
            );
            expect(env).toContain(`PUBSUB_EMULATOR_HOST=${local('127.0.0.1:8085')}\n`);
          } else expect(env, `${broker} ${style} ${suffix}`).not.toContain('PUBSUB_');
          if (broker === 'service-bus') {
            expect(env).toMatch(
              suffix === ''
                ? /^SERVICE_BUS_CONNECTION_STRING=Endpoint=sb:\/\/127\.0\.0\.1;.*UseDevelopmentEmulator=true;$/m
                : /^SERVICE_BUS_CONNECTION_STRING=$/m,
            );
            expect(env).toMatch(/^SERVICE_BUS_ADMIN_CONNECTION_STRING=/m);
          } else expect(env).not.toContain('SERVICE_BUS_');
          // A broker whose connection the generated environment sets declares nothing new.
          if (broker === 'redis') expect(env).not.toContain('REDIS_URL=');
        }
        if (broker === 'pubsub') {
          expect(fs.read(`${root}/src/transport/index.ts`)).toContain("'setu-local'");
        }
      }
    }
  },
);

it.each(['node', 'bun', 'deno', 'cloudflare-workers'] as const)(
  'loads the dotenv file in the start scripts and never in the test scripts for %s',
  async (runtime) => {
    for (const custom of [false, true]) {
      if (runtime === 'cloudflare-workers' && custom) continue;
      const fs = createFakeFs();
      const errors = createRecorder();
      const deps = { fs, cwd: '/work', now: () => 0, log: () => {}, error: errors.sink };
      const path = custom ? 'config/local.env' : '.env';
      expect(
        await runCli(
          [
            'new',
            'svc',
            '--template',
            'microservice',
            '--runtime',
            runtime,
            ...(custom ? ['--dotenv', path] : []),
          ],
          deps,
        ),
        errors.text(),
      ).toBe(0);
      const manifest = JSON.parse(
        fs.read(`/work/svc/${runtime === 'deno' ? 'deno.json' : 'package.json'}`),
      );
      const scripts: Record<string, string> = manifest[runtime === 'deno' ? 'tasks' : 'scripts'];
      const expected =
        runtime === 'node'
          ? `--env-file-if-exists=${path}`
          : runtime === 'deno' || (runtime === 'bun' && custom)
            ? `--env-file=${path}`
            : undefined;
      const flag = (name: string) => scripts[name]?.match(/--env-file(?:-if-exists)?=\S+/)?.[0];
      expect(flag('start:dev')).toBe(expected);
      for (const name of ['test', 'test:e2e']) {
        expect(flag(name), name).toBe(runtime === 'bun' ? '--env-file=.env.test' : undefined);
      }
      expect(scripts.test).not.toContain('instrumentation.mjs');
      expect(scripts['test:e2e']).not.toContain('instrumentation.mjs');
    }
  },
);

it.each([
  ['pubsub', ['PUBSUB_PROJECT_ID', 'PUBSUB_EMULATOR_HOST']],
  ['service-bus', ['SERVICE_BUS_CONNECTION_STRING', 'SERVICE_BUS_ADMIN_CONNECTION_STRING']],
  ['redis', []],
] as const)('gives the tests the emulator address of %s', async (broker, names) => {
  const rows = new Map(brokerEnvVariables(brokerSpec(broker)).map((r) => [r.name, r.develop]));
  for (const added of [false, true]) {
    for (const runtime of ['node', 'deno', 'bun'] as const) {
      const fs = createFakeFs();
      const errors = createRecorder();
      const deps = { fs, now: () => 0, log: () => {}, error: errors.sink };
      const create = ['new', 'svc', '--yes', '--runtime', runtime];
      const flags = ['--template', 'microservice', '--broker', broker];
      const run = (argv: readonly string[], cwd: string) => runCli(argv, { ...deps, cwd });
      expect(await run(added ? create : [...create, ...flags], '/work'), errors.text()).toBe(0);
      if (added) expect(await run(['add', 'messaging', '--broker', broker], '/work/svc')).toBe(0);
      const manifest = JSON.parse(
        fs.read(`/work/svc/${runtime === 'deno' ? 'deno.json' : 'package.json'}`),
      );
      const { test } = manifest[runtime === 'deno' ? 'tasks' : 'scripts'];
      const file = await fs.readFile('/work/svc/.env.test').then(
        (bytes) => new TextDecoder().decode(bytes),
        () => undefined,
      );
      if (names.length === 0) {
        expect(file).toBeUndefined();
        if (runtime !== 'bun') expect(test).not.toContain('.env.test');
        continue;
      }
      const assigned = (text: string) =>
        names.map((name) => new RegExp(`^${name}=.+$`, 'm').exec(text)?.[0]);
      expect(assigned(file ?? '')).toEqual(names.map((name) => `${name}=${rows.get(name)}`));
      expect(test).toContain('.env.test');
      expect(fs.read('/work/svc/.gitignore')).toContain('!/.env.test');
    }
  }
});
