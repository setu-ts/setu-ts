import { denoBinary, run as runProcess, tempDir } from '../../../../test/node-helpers.ts';
import * as nodeFs from 'node:fs/promises';
/**
 * The e2e bar for the standalone broker flags (M72): a `--broker`/`--queue`
 * scaffold is formatted, linted, type-checked against this workspace, and —
 * where a real broker backs it — BOOTED and asked for `/health`.
 *
 * The type-check half is deliberately UNGUARDED: `Wiring.args` is a rendered
 * STRING, invisible to the CLI's own `deno check`, so a malformed literal is a
 * compile error only in the GENERATED project — the M50b trap. The boot half is
 * guarded on `REDIS_URL`, which CI's job-level env sets against a real
 * `redis:7` service container; locally without a broker it skips rather than
 * failing on a connection the machine never promised.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import type { IFileSystem } from '@setu-ts/common';
import { runCli } from '../../src/cli.ts';
import {
  bootWithGeneratedPermissions,
  collectSources,
  denoCheck,
  useWorkspacePackages,
} from '../fixtures/generated-project.ts';

const runtime = createNodeRuntimeServices();
const fs: IFileSystem = runtime.fs!;

/** Whether a real broker backs the boot half: CI sets this at job level. */
const REDIS_AVAILABLE = process.env['REDIS_URL'] !== undefined;

/**
 * Whether a Service Bus emulator pair backs the Service Bus half: the DATA
 * connection for the traffic and the ADMINISTRATION connection (5300) through
 * which the broker creates its reply inboxes. CI has neither, so the half
 * skips there; locally the running emulator's ports are pointed at by the two
 * variables.
 */
const SERVICE_BUS_AVAILABLE =
  process.env['SERVICE_BUS_CONNECTION_STRING'] !== undefined &&
  process.env['SERVICE_BUS_ADMIN_CONNECTION_STRING'] !== undefined;

let root = '';

beforeEach(async () => {
  root = await tempDir({ prefix: 'setu-broker-scaffold-' });
});

afterEach(async () => {
  await nodeFs.rm(root, { recursive: true }).catch(() => {});
});

/**
 * Runs the CLI with the temp root as its working directory.
 *
 * @param args - Arguments after the program name
 * @returns The exit code
 */
async function run(args: readonly string[]): Promise<number> {
  return await runCli(args, {
    fs,
    cwd: root,
    now: () => runtime.now(),
    log: () => {},
    error: () => {},
  });
}

/**
 * Runs one Deno subcommand inside a project.
 *
 * @param project - The project directory
 * @param args - The subcommand and its flags
 * @returns Its exit code and combined output
 */
async function denoRun(
  project: string,
  args: readonly string[],
): Promise<{ code: number; output: string }> {
  const command = () =>
    runProcess(denoBinary(), {
      args: [...args],
      cwd: project,
      stdout: 'piped',
      stderr: 'piped',
    });
  const { code, stdout, stderr } = await command();
  return {
    code,
    output: `${new TextDecoder().decode(stdout)}${new TextDecoder().decode(stderr)}`,
  };
}

describe('a --broker redis --queue redis scaffold', () => {
  it(
    'node-redis on deno installs, checks and boots with generated permissions and Redis health up',
    { skip: !REDIS_AVAILABLE, timeout: 180_000 },
    async () => {
      expect(
        await run([
          'new',
          '--runtime',
          'deno',
          'svc',
          '--template',
          'microservice',
          '--broker',
          'redis',
          '--queue',
          'redis',
          '--redis-client',
          'node-redis',
        ]),
      ).toBe(0);
      const project = `${root}/svc`;
      await useWorkspacePackages(project);
      const installed = await denoRun(project, ['install', '--node-modules-dir=none']);
      expect(installed.code, installed.output).toBe(0);
      const checked = await denoCheck(project, await collectSources(project));
      expect(checked.code, checked.stderr).toBe(0);
      const outcome = await bootWithGeneratedPermissions(project, ['/health']);
      expect(outcome.statuses['/health'], outcome.output).toBe(200);
      expect(JSON.parse(outcome.bodies['/health']!)).toMatchObject({
        checks: { messaging: { status: 'up' }, queue: { status: 'up' } },
      });
    },
  );

  it('renders a config that differs from the default one', async () => {
    await run(['new', '--runtime', 'deno', 'plain', '--template', 'microservice']);
    expect(
      await run([
        'new',
        '--runtime',
        'deno',
        'svc',
        '--template',
        'microservice',
        '--broker',
        'redis',
        '--queue',
        'redis',
      ]),
    ).toBe(0);

    const plain = await nodeFs.readFile(`${root}/plain/setu.config.ts`, 'utf8');
    const brokered = await nodeFs.readFile(`${root}/svc/setu.config.ts`, 'utf8');
    expect(brokered).not.toBe(plain);
    expect(plain).toContain('MessagingPlugin()');
    expect(brokered).toContain("broker: 'redis-streams'");
    expect(brokered).toContain("adapter: 'redis'");
    // The dotenv pair names the variable; the Compose file starts the broker.
    expect(await nodeFs.readFile(`${root}/svc/.env`, 'utf8')).toContain('REDIS_URL=');
    expect(await nodeFs.readFile(`${root}/svc/docker/compose.yaml`, 'utf8')).toContain(
      'image: redis:7',
    );
  });

  it('is formatted, lints clean, and type-checks against this workspace', async () => {
    expect(
      await run([
        'new',
        '--runtime',
        'deno',
        'svc',
        '--template',
        'microservice',
        '--broker',
        'redis',
        '--queue',
        'redis',
      ]),
    ).toBe(0);
    const project = `${root}/svc`;
    await useWorkspacePackages(project);

    const formatted = await denoRun(project, ['fmt', '--check']);
    expect(formatted.code, formatted.output).toBe(0);
    const linted = await denoRun(project, ['lint']);
    expect(linted.code, linted.output).toBe(0);
    const checked = await denoCheck(project, await collectSources(project));
    expect(checked.code, checked.stderr).toBe(0);
  });

  // KAFKA specifically, because it is the ONE arm that nests the connection
  // inside a bracket (`brokers: [...]`), where `deno fmt` lays out a multi-line
  // connection differently from a plain option value. A wrong continuation
  // indent there fails this scaffold's OWN `deno fmt --check` — the M63 bar,
  // and invisible to every other arm.
  it('emits a --broker kafka scaffold that passes its own deno fmt --check', async () => {
    expect(
      await run([
        'new',
        '--runtime',
        'deno',
        'kf',
        '--template',
        'microservice',
        '--broker',
        'kafka',
      ]),
    ).toBe(0);
    const project = `${root}/kf`;
    await useWorkspacePackages(project);

    const formatted = await denoRun(project, ['fmt', '--check']);
    expect(formatted.code, formatted.output).toBe(0);
    const checked = await denoCheck(project, await collectSources(project));
    expect(checked.code, checked.stderr).toBe(0);
  });

  it('type-checks a --broker rabbitmq scaffold too', async () => {
    expect(
      await run([
        'new',
        '--runtime',
        'deno',
        'mq',
        '--template',
        'microservice',
        '--broker',
        'rabbitmq',
      ]),
    ).toBe(0);
    const project = `${root}/mq`;
    await useWorkspacePackages(project);
    const checked = await denoCheck(project, await collectSources(project));
    expect(checked.code, checked.stderr).toBe(0);
  });

  // Guarded, not skipped silently: CI sets REDIS_URL at job level against a
  // real redis:7 service container, so the boot half runs there every time.
  // Locally without a broker it reports `ignored` with its reason, never a
  // false pass.
  it(
    'boots under its own permissions and answers /health once the broker runs',
    {
      skip: !REDIS_AVAILABLE,
    },
    async () => {
      expect(
        await run([
          'new',
          '--runtime',
          'deno',
          'svc',
          '--template',
          'microservice',
          '--broker',
          'redis',
          '--queue',
          'redis',
        ]),
      ).toBe(0);
      const project = `${root}/svc`;
      await useWorkspacePackages(project);
      const outcome = await bootWithGeneratedPermissions(project, ['/health']);
      expect(outcome.statuses['/health'], outcome.output).toBe(200);
    },
  );
});

describe('a --broker service-bus scaffold against the emulator', () => {
  // §3.16, the guarded half: the scaffolded project's OWN rendered options —
  // the conditional `adminConnectionString` spread included — must complete
  // request() against the real emulator, and /health must read the broker
  // reachable. The scaffold reads its variables from the process environment
  // (`--env-file` never overrides what the process already carries), so
  // pointing the two variables at the running emulator is the whole setup.
  it(
    'completes three request() round trips and reports the broker reachable',
    { skip: !SERVICE_BUS_AVAILABLE, timeout: 600_000 },
    async () => {
      expect(
        await run([
          'new',
          '--runtime',
          'deno',
          'svc',
          '--template',
          'microservice',
          '--broker',
          'service-bus',
        ]),
      ).toBe(0);
      const project = `${root}/svc`;
      await useWorkspacePackages(project);
      const installed = await denoRun(project, ['install', '--node-modules-dir=none']);
      expect(installed.code, installed.output).toBe(0);
      const checked = await denoCheck(project, await collectSources(project));
      expect(checked.code, checked.stderr).toBe(0);

      // The probe drives the scaffold's OWN createApp() — the rendered options
      // with the conditional spread — and declares its request channel through
      // the administration endpoint, the same way the config declares the
      // reply topic: the emulator creates no entities at run time.
      const probe = `import { ServiceBusAdministrationClient } from '@azure/service-bus';
import { createApp } from './setu.config.ts';
import { CAPABILITIES, type IMessageBroker } from '@setu-ts/common';

const adminConnectionString = Deno.env.get('SERVICE_BUS_ADMIN_CONNECTION_STRING');
if (adminConnectionString === null) throw new Error('missing administration connection');
const admin = new ServiceBusAdministrationClient(adminConnectionString);
const topic = 'm143d-' + crypto.randomUUID();
const channel = 'rr.req.' + topic;
let createdChannel = false;
try {
  await admin.createTopic(channel);
  // Recorded as soon as the topic exists: a failed subscription still deletes it.
  createdChannel = true;
  await admin.createSubscription(channel, 'messaging-consumers');
  const app = await createApp();
  // The app is stopped however the start, the responder or its teardown fails;
  // the subscription is released first, inside.
  try {
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
    const subscription = await broker.respond<{ id: number }, { id: number }>(
      topic,
      (message) => ({ id: message.id }),
    );
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const reply = await broker.request<{ id: number }, { id: number }>(
          topic,
          { id: attempt },
          { timeoutMs: 15000 },
        );
        if (reply.id !== attempt) throw new Error('request ' + attempt + ' answered with ' + reply.id);
      }
      console.log('M143D_REQUEST_TRIPS=3');
    } finally {
      await subscription.unsubscribe();
    }
  } finally {
    await app.stop();
  }
} finally {
  if (createdChannel) await admin.deleteTopic(channel);
}
`;
      await nodeFs.writeFile(`${project}/m143d-probe.ts`, probe);
      // --allow-sys: the Azure SDK's tracing policy calls os.release() while building its
      // user-agent, which Deno gates behind the sys permission.
      const probed = await denoRun(project, [
        'run',
        '--allow-read',
        '--allow-env',
        '--allow-net',
        '--allow-sys',
        'm143d-probe.ts',
      ]);
      expect(probed.code, probed.output).toBe(0);
      expect(probed.output).toContain('M143D_REQUEST_TRIPS=3');

      const outcome = await bootWithGeneratedPermissions(project, ['/health']);
      expect(outcome.statuses['/health'], outcome.output).toBe(200);
      // `status: 'up'` is the scaffold's /health view: HealthPlugin is registered without
      // `details: true`, so the body carries only per-check statuses (the committed M117
      // convention in this file). For the service-bus broker, `up` requires `isReady()` AND a
      // reachability probe that did not resolve `false` (messaging-plugin health indicator) —
      // and the three round trips above already proved the data plane answers.
      expect(JSON.parse(outcome.bodies['/health']!)).toMatchObject({
        checks: { messaging: { status: 'up' } },
      });
    },
  );
});
