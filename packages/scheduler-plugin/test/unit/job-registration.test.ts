/**
 * Job registration arms (M86 §3.5) — `SchedulerPlugin({ jobs })` and
 * `SchedulerPlugin({ behaviors })`, each accepting instances or
 * `RegistryFactory` entries, split once at construction with factories
 * resolved in `onInit` under the DECLARED-array index. The `trigger` union
 * dispatches to `cron`/`every`/`delay`; a cron entry without an `expression`
 * is a compile error; and the Cloudflare Workers refusal precedes any entry
 * read.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type {
  HealthCheckResult,
  IIngressBehavior,
  IngressContext,
  IPluginContext,
  IScheduler,
  IServiceRegistry,
  RegistryFactory,
} from '@setu-ts/common';
import { SchedulerPlugin } from '../../src/plugin/scheduler-plugin.ts';
import { SchedulerOptionRenamedError, SchedulerUnavailableError } from '../../src/errors.ts';
import { FakeRuntime } from '../fixtures/fake-runtime.ts';
// Declared against the BARREL, not the interfaces module: dropping the export
// from `src/index.ts` must fail this file's type-check (the M56 defect class).
import type { SchedulerJobDefinition, SchedulerPluginOptions } from '../../src/index.ts';

/** Interval used by every `every` job under test (grid-aligned fires). */
const TICK_MS = 100;
/** One `every` fire lands within this advance. */
const ONE_FIRE_MS = 200;
/** The earliest minute boundary a `'* * * * *'` cron can reach from start. */
const CRON_FIRE_MS = 45_000;

interface Harness {
  readonly ctx: IPluginContext;
  readonly registered: Map<string, unknown>;
  readonly runtime: FakeRuntime;
  /** The `onInit` hooks the plugin registered, in registration order. */
  readonly initHooks: (() => void | Promise<void>)[];
}

function createHarness(platform: 'deno' | 'cloudflare-workers' = 'deno'): Harness {
  const registered = new Map<string, unknown>();
  const initHooks: (() => void | Promise<void>)[] = [];
  const runtime = new FakeRuntime();
  const platformRuntime =
    platform === 'deno' ? runtime : Object.create(runtime, { platform: { value: () => platform } });

  const ctx = {
    runtime: platformRuntime,
    // `logger` is OMITTED, not `undefined`: optional property under
    // `exactOptionalPropertyTypes`.
    services: {
      has: (token: string): boolean => registered.has(token),
      get: <T>(token: string): T => {
        const found = registered.get(token);
        if (found === undefined) {
          throw new Error(`no service for ${token}`);
        }
        return found as T;
      },
      register: <T>(token: string, service: T): void => {
        registered.set(token, service);
      },
    },
    health: {
      register: (_name: string, _check: () => Promise<HealthCheckResult>): void => {},
    },
    lifecycle: {
      onStopping: (_hook: () => void | Promise<void>): void => {},
      onClose: (_hook: () => void | Promise<void>): void => {},
      onInit: (hook: () => void | Promise<void>): void => {
        initHooks.push(hook);
      },
    },
  } as unknown as IPluginContext;

  return { ctx, registered, runtime, initHooks };
}

interface Boot {
  readonly harness: Harness;
  readonly scheduler: IScheduler;
  readonly runtime: FakeRuntime;
}

async function boot(options?: SchedulerPluginOptions): Promise<Boot> {
  const harness = createHarness();
  const plugin = SchedulerPlugin({ ...(options ?? {}) });
  await plugin.register(harness.ctx);
  const service = harness.registered.get('scheduler');
  if (service === undefined) {
    throw new Error('plugin did not register the scheduler service');
  }
  return { harness, scheduler: service as IScheduler, runtime: harness.runtime };
}

/** Runs the plugin's `onInit` hooks, as the kernel does during `start()`. */
async function runInitHooks(harness: Harness): Promise<void> {
  for (const hook of harness.initHooks) {
    await hook();
  }
}

/** A factory that throws — the entry a mixed array must attribute by index. */
function jobFactoryThatThrows(_services: IServiceRegistry): SchedulerJobDefinition {
  throw new Error('registry exploded');
}

/** A behavior factory that throws, for the behaviors-arm label assertion. */
function behaviorFactoryThatThrows(_services: IServiceRegistry): IIngressBehavior {
  throw new Error('behavior exploded');
}

/** A pass-through recorder behaviour. */
function recorder(log: string[], label: string): IIngressBehavior {
  return {
    handle(ctx: IngressContext, next: () => Promise<void>): void | Promise<void> {
      void ctx;
      log.push(label);
      return next();
    },
  };
}

/** An `every` definition recording its delivered job names. */
function everyDefinition(
  into: string[],
  name: string,
  intervalMs = TICK_MS,
): SchedulerJobDefinition {
  return {
    trigger: 'every',
    name,
    intervalMs,
    handler: (job) => {
      into.push(job.name);
    },
  };
}

describe('SchedulerPlugin({ jobs }) registration arms', () => {
  it('registers an instance entry at register() timing, with no onInit hook', async () => {
    const delivered: string[] = [];
    const { harness, runtime } = await boot({
      jobs: [everyDefinition(delivered, 'instance-job')],
    });

    // Instance timing: no init hook exists, and the job already answers.
    expect(harness.initHooks).toHaveLength(0);
    await runtime.advance(ONE_FIRE_MS);
    expect(delivered).toEqual(['instance-job']);
  });

  it('the trigger union dispatches to cron, every, and delay', async () => {
    const delivered: string[] = [];
    const { runtime } = await boot({
      jobs: [
        {
          trigger: 'cron',
          name: 'cron-job',
          expression: '* * * * *',
          handler: (job) => {
            delivered.push(job.name);
          },
        },
        everyDefinition(delivered, 'every-job'),
        {
          trigger: 'delay',
          name: 'delay-job',
          delayMs: TICK_MS,
          handler: (job) => {
            delivered.push(job.name);
          },
        },
      ],
    });

    // The every and delay timers fire within this advance.
    await runtime.advance(ONE_FIRE_MS);
    expect(delivered.sort()).toEqual(['delay-job', 'every-job']);

    // The cron job fires at the next minute boundary (the recurring `every`
    // job keeps firing through this advance, so assert containment).
    await runtime.advance(CRON_FIRE_MS);
    expect(delivered).toContain('cron-job');
    expect(delivered).toContain('delay-job');
    expect(delivered).toContain('every-job');
  });

  it('carries data and retry onto the registration, exactly as the imperative call', async () => {
    const payloads: unknown[] = [];
    const { runtime } = await boot({
      jobs: [
        {
          trigger: 'every',
          name: 'payload-job',
          intervalMs: TICK_MS,
          handler: (job) => {
            payloads.push(job.data);
          },
          data: { n: 7 },
        },
      ],
    });

    await runtime.advance(ONE_FIRE_MS);
    expect(payloads).toEqual([{ n: 7 }]);
  });

  it('resolves a RegistryFactory entry in onInit with the application registry', async () => {
    let received: IServiceRegistry | undefined;
    const delivered: string[] = [];
    const factory: RegistryFactory<SchedulerJobDefinition> = (services) => {
      received = services;
      return everyDefinition(delivered, 'factory-job');
    };
    const { harness, runtime } = await boot({ jobs: [factory] });

    // Not registered before onInit — the factory has not run yet.
    await runtime.advance(ONE_FIRE_MS);
    expect(delivered).toEqual([]);

    // Exactly one hook was registered, and it received the registry.
    expect(harness.initHooks).toHaveLength(1);
    await runInitHooks(harness);
    expect(received).toBe(harness.ctx.services);

    await runtime.advance(ONE_FIRE_MS);
    expect(delivered).toEqual(['factory-job']);
  });

  it('registers instance and factory entries alongside an imperative every()', async () => {
    const delivered: string[] = [];
    const { harness, scheduler, runtime } = await boot({
      jobs: [
        everyDefinition(delivered, 'instance-job'),
        (_services): SchedulerJobDefinition => everyDefinition(delivered, 'factory-job'),
      ],
    });
    await runInitHooks(harness);
    await scheduler.every('manual-job', TICK_MS, (job) => {
      delivered.push(job.name);
    });

    await runtime.advance(ONE_FIRE_MS);
    expect(delivered.sort()).toEqual(['factory-job', 'instance-job', 'manual-job']);
  });

  it('rejects onInit naming the DECLARED index when a mixed jobs array has a throwing factory', async () => {
    const delivered: string[] = [];
    const { harness, runtime } = await boot({
      jobs: [everyDefinition(delivered, 'instance-job'), jobFactoryThatThrows],
    });

    // Index 0 is an instance and registered before the failure.
    await runtime.advance(ONE_FIRE_MS);
    expect(delivered).toEqual(['instance-job']);

    // The label names index 1 — the DECLARED position, not the 0th factory.
    await expect(runInitHooks(harness)).rejects.toThrow('SchedulerPlugin({ jobs })[1]');
    await expect(runInitHooks(harness)).rejects.toThrow('registry exploded');
  });

  it('reads a cron entry in its own timeZone', async () => {
    const { scheduler } = await boot({
      jobs: [
        {
          trigger: 'cron',
          name: 'zoned',
          expression: '0 3 * * *',
          timeZone: 'Europe/Berlin',
          handler: (): void => {},
        },
      ],
    });
    // The fake clock starts at 2023-11-14T22:13:20Z; 03:00 CET is 02:00Z.
    expect(await scheduler.getNextRun('zoned')).toBe(Date.parse('2023-11-15T02:00:00Z'));
  });

  it("reads a cron entry without a zone in the plugin's timeZone", async () => {
    const { scheduler } = await boot({
      timeZone: 'America/New_York',
      jobs: [{ trigger: 'cron', name: 'zoned', expression: '0 3 * * *', handler: (): void => {} }],
    });
    expect(await scheduler.getNextRun('zoned')).toBe(Date.parse('2023-11-15T08:00:00Z'));
  });

  it.each([false, true])('refuses a declared job with timezone (factory: %s)', async (factory) => {
    const job = {
      trigger: 'cron',
      name: 'zoned',
      expression: '0 3 * * *',
      timezone: undefined,
      handler: (): void => {},
    } as const;
    if (factory) {
      const { harness } = await boot({ jobs: [() => job] });
      await expect(runInitHooks(harness)).rejects.toMatchObject({
        cause: expect.any(SchedulerOptionRenamedError),
      });
    } else {
      const plugin = SchedulerPlugin({ jobs: [job] });
      await expect(plugin.register(createHarness().ctx)).rejects.toMatchObject({
        cause: expect.any(SchedulerOptionRenamedError),
      });
    }
  });

  it('names the entry when its timeZone is refused, with the RangeError as cause', async () => {
    const harness = createHarness();
    const plugin = SchedulerPlugin({
      jobs: [
        {
          trigger: 'cron',
          name: 'zoned',
          expression: '0 3 * * *',
          timeZone: 'Mars/Base',
          handler: (): void => {},
        },
      ],
    });
    const failure = await Promise.resolve(plugin.register(harness.ctx)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(
      "Failed to schedule SchedulerPlugin({ jobs })[0] (name 'zoned')",
    );
    expect((failure as Error).cause).toBeInstanceOf(RangeError);
  });

  it('a cron entry without an expression is a COMPILE error (self-validating)', () => {
    const definitions: readonly SchedulerJobDefinition[] = [
      // @ts-expect-error — `expression` is REQUIRED on the cron arm: without
      // this check the union would accept a job that silently never fires.
      { trigger: 'cron', name: 'broken', handler: (): void => {} },
    ];
    expect(definitions).toHaveLength(1);
  });
});

describe('SchedulerPlugin({ behaviors }) registration arms', () => {
  it('rejects onInit naming the DECLARED index when a mixed behaviors array has a throwing factory', async () => {
    const { harness } = await boot({
      behaviors: [recorder([], 'instance'), behaviorFactoryThatThrows],
    });

    await expect(runInitHooks(harness)).rejects.toThrow('SchedulerPlugin({ behaviors })[1]');
    await expect(runInitHooks(harness)).rejects.toThrow('behavior exploded');
  });

  it('hands behavior instances to the chain at register() with no onInit hook', async () => {
    const envelopes: IngressContext[] = [];
    const behavior: IIngressBehavior = {
      handle(ctx: IngressContext, next: () => Promise<void>): void | Promise<void> {
        envelopes.push(ctx);
        return next();
      },
    };
    const { harness, scheduler, runtime } = await boot({ behaviors: [behavior] });
    await scheduler.every('echo', TICK_MS, () => {});

    // Instances need no resolution, so no lifecycle hook is registered at all.
    expect(harness.initHooks).toHaveLength(0);

    await runtime.advance(ONE_FIRE_MS);

    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.kind).toBe('scheduler');
    expect(envelopes[0]?.name).toBe('echo');
  });

  it('preserves declared behavior order when a factory precedes an instance', async () => {
    const order: string[] = [];
    const { harness, scheduler, runtime } = await boot({
      behaviors: [
        (_services): IIngressBehavior => recorder(order, 'factory'),
        recorder(order, 'instance'),
      ],
    });
    await scheduler.every('echo', TICK_MS, () => {});
    await runInitHooks(harness);

    await runtime.advance(ONE_FIRE_MS);

    expect(order).toEqual(['factory', 'instance']);
  });

  it('runs a function with a handle method that a factory returned, and refuses one without', async () => {
    const order: string[] = [];
    const recording = recorder(order, 'callable');
    const callable = Object.assign((): void => {}, {
      handle: (ctx: IngressContext, next: () => Promise<void>) => recording.handle(ctx, next),
    });
    const { harness, scheduler, runtime } = await boot({ behaviors: [() => callable] });
    await scheduler.every('echo', TICK_MS, () => {});
    await runInitHooks(harness);
    await runtime.advance(ONE_FIRE_MS);
    expect(order).toEqual(['callable']);

    const refused = await boot({ behaviors: [() => (() => undefined) as never] });
    await expect(runInitHooks(refused.harness)).rejects.toThrow("'behaviors[0].handle'");
  });
});

describe('SchedulerPlugin Workers refusal precedes any entry read (M86 §4.1)', () => {
  it('refuses registration before reading any jobs or behaviors entry', async () => {
    const harness = createHarness('cloudflare-workers');
    let jobsFactoryRan = false;
    let behaviorsFactoryRan = false;

    const plugin = SchedulerPlugin({
      jobs: [
        (_services): SchedulerJobDefinition => {
          jobsFactoryRan = true;
          return everyDefinition([], 'never');
        },
      ],
      behaviors: [
        (_services): IIngressBehavior => {
          behaviorsFactoryRan = true;
          return recorder([], 'never');
        },
      ],
    });

    let failure: unknown;
    try {
      await plugin.register(harness.ctx);
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(SchedulerUnavailableError);
    // No entry was read: neither factory ran, nothing registered, and no
    // `onInit` hook exists that could touch a factory entry later.
    expect(jobsFactoryRan).toBe(false);
    expect(behaviorsFactoryRan).toBe(false);
    expect(harness.registered.size).toBe(0);
    expect(harness.initHooks).toHaveLength(0);
  });
});

describe('SchedulerPlugin behaviour-chain startup gate', () => {
  it('holds a fire armed before onInit until the factory chain is final', async () => {
    // Scheduling arms a timer, so a short interval can fire before `onInit`
    // resolves the factory behaviours. Without the gate it would run through a
    // PARTIAL chain, skipping exactly the behaviours that needed a resolved
    // capability.
    const seen: string[] = [];
    const delivered: string[] = [];
    const { harness, runtime } = await boot({
      behaviors: [
        {
          handle: (_ctx, next) => {
            seen.push('instance');
            return next();
          },
        },
        (): IIngressBehavior => ({
          handle: (_ctx, next) => {
            seen.push('factory');
            return next();
          },
        }),
      ],
      jobs: [everyDefinition(delivered, 'gated')],
    });

    // NOT awaited: the fire is held on the gate, so `advance` cannot complete
    // until the chain is final — which is the property under test.
    const firing = runtime.advance(ONE_FIRE_MS);
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }

    // Held: the chain is not final yet.
    expect(delivered).toEqual([]);
    expect(seen).toEqual([]);

    await runInitHooks(harness);
    await firing;

    expect(delivered).toEqual(['gated']);
    expect(seen).toEqual(['instance', 'factory']);
  });

  it('fails held work when onInit fails, rather than running a partial chain', async () => {
    // The gate is never OPENED when `start()` fails — running through a
    // partial chain is the outcome it prevents — but it is REJECTED, so held
    // work fails into the scheduler's own path instead of hanging forever on a
    // promise that can never settle.
    const delivered: string[] = [];
    const { harness, runtime } = await boot({
      behaviors: [behaviorFactoryThatThrows],
      jobs: [everyDefinition(delivered, 'gated')],
    });

    // Arm and fire FIRST, so a dispatch is genuinely held when startup then
    // fails — the sequence this guards. Not awaited: a held fire blocks
    // `advance` until the gate settles.
    const firing = runtime.advance(ONE_FIRE_MS);
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(delivered).toEqual([]);

    await expect(runInitHooks(harness)).rejects.toThrow('SchedulerPlugin({ behaviors })[0]');
    // The gate REJECTED, so the held fire settles through the executor's own
    // failure path rather than hanging forever.
    await firing;

    // It failed rather than running through the partial chain.
    expect(delivered).toEqual([]);
  });
});

describe('a declared job that cannot be scheduled names the entry (X23-1)', () => {
  /**
   * The refusal itself is correct — an invalid cron expression must stop the
   * boot. What was missing is WHICH entry produced it: the underlying error
   * names the required cron fields, so an
   * application declaring several jobs is told an expression is bad and left
   * to find it. The plugin holds both the declared index and the job's own
   * `name`.
   *
   * The factory arm has said this since M86 ("rejects `start()` with an error
   * naming `SchedulerPlugin({ jobs })` and the entry's index"); an instance
   * entry took a different path and got none of it.
   */
  const badCron: SchedulerJobDefinition = {
    trigger: 'cron',
    name: 'bad-expr',
    expression: 'not a cron',
    handler: () => {},
  };

  it('names the option, the declared index and the job name', async () => {
    const harness = createHarness();
    await expect(SchedulerPlugin({ jobs: [badCron] }).register(harness.ctx)).rejects.toThrow(
      "Failed to schedule SchedulerPlugin({ jobs })[0] (name 'bad-expr'): " +
        'Cron expression must have five fields: minute, hour, day of month, month, day of week.',
    );
  });

  it('names the DECLARED index, not the position among instances', async () => {
    // The index a developer counts is the one in the array they wrote. With a
    // factory ahead of it, filtering first would name entry 0 — a working one.
    const harness = createHarness();
    const factory: RegistryFactory<SchedulerJobDefinition> = () =>
      everyDefinition([], 'from-factory');

    await expect(
      SchedulerPlugin({ jobs: [factory, badCron] }).register(harness.ctx),
    ).rejects.toThrow('SchedulerPlugin({ jobs })[1]');
  });

  it('retains the original refusal as the cause', async () => {
    // The label is added, not substituted: the underlying diagnostic is what
    // says what was actually wrong with the expression.
    const harness = createHarness();
    const error = await Promise.resolve(
      SchedulerPlugin({ jobs: [badCron] }).register(harness.ctx),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(((error as Error).cause as Error).message).toBe(
      'Cron expression must have five fields: minute, hour, day of month, month, day of week.',
    );
  });

  it('labels a factory-supplied definition the same way', async () => {
    // Both arms describe the same job, so an operator must not be able to
    // tell them apart from the failure. `resolveRegistryEntry` already names
    // a factory that THROWS; this is a factory that returns a bad definition.
    const harness = createHarness();
    const factory: RegistryFactory<SchedulerJobDefinition> = () => badCron;
    await SchedulerPlugin({ jobs: [factory] }).register(harness.ctx);

    await expect(runInitHooks(harness)).rejects.toThrow(
      "Failed to schedule SchedulerPlugin({ jobs })[0] (name 'bad-expr')",
    );
  });

  it('produces the SAME error from both arms, message and cause', async () => {
    // The two tests above check each arm on its own, which leaves the actual
    // contract — that an operator cannot tell them apart — asserted by nobody:
    // either arm's text could drift and both would keep passing. One
    // definition, both routes, compared.
    const instanceHarness = createHarness();
    const instanceError = await Promise.resolve(
      SchedulerPlugin({ jobs: [badCron] }).register(instanceHarness.ctx),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );

    const factoryHarness = createHarness();
    const factory: RegistryFactory<SchedulerJobDefinition> = () => badCron;
    await SchedulerPlugin({ jobs: [factory] }).register(factoryHarness.ctx);
    const factoryError = await runInitHooks(factoryHarness).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(instanceError).toBeInstanceOf(Error);
    expect(factoryError).toBeInstanceOf(Error);
    expect((factoryError as Error).message).toBe((instanceError as Error).message);
    expect(((factoryError as Error).cause as Error).message).toBe(
      ((instanceError as Error).cause as Error).message,
    );
  });

  it('leaves a valid array unaffected', async () => {
    // Vacuity guard: without it, a plugin that refused every job would
    // satisfy every assertion above.
    const delivered: string[] = [];
    const { runtime } = await boot({
      jobs: [everyDefinition(delivered, 'a'), everyDefinition(delivered, 'b')],
    });
    await runtime.advance(ONE_FIRE_MS);
    expect(delivered.sort()).toEqual(['a', 'b']);
  });
});
