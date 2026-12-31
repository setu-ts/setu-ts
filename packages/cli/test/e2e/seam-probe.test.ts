import { denoBinary, run as runProcess, tempDir } from '../../../../test/node-helpers.ts';
import * as nodeFs from 'node:fs/promises';
/**
 * The functional bar: a scaffolded project is booted and every wired artifact is
 * observed doing its job.
 *
 * This is the check the milestone exists for. `setu g controller` shipped broken from
 * M34 through five releases — every controller it emitted answered `500`, because
 * `DecoratorPlugin` builds a handler's arguments from parameter metadata alone while the
 * template expected the context positionally. `deno check` passed the whole time and the
 * unit test asserted the broken import was PRESENT. **Compiling is not working.**
 *
 * One boot per host template carrying EVERY artifact, rather than one boot per artifact:
 * eleven subprocess boots of a workspace-source project would add minutes to the suite,
 * and a single booted app carrying all of them is the stronger proof — it shows they
 * coexist, which eleven isolated boots would not.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import type { IFileSystem } from '@setu-ts/common';
import { runCli } from '../../src/cli.ts';
import { bootAndProbe, useWorkspacePackages } from '../fixtures/generated-project.ts';

const runtime = createNodeRuntimeServices();
const fs: IFileSystem = runtime.fs!;

/**
 * Artifacts generated into every host, with DISTINCT names inside each collision group.
 *
 * `route`, `controller` and `module` all mount `/<name>`, and `service` and `module` both
 * claim `<name>-service` — so sharing one name here would exercise the collision guard
 * instead of the wiring. Two names per family, to prove the barrel unions rather than
 * replaces.
 */
const ARTIFACTS: readonly (readonly [schematic: string, name: string])[] = [
  ['route', 'widget-route'],
  ['route', 'gadget-route'],
  ['middleware', 'widget'],
  ['plugin', 'widget'],
  ['plugin', 'gadget'],
  ['health-indicator', 'widget'],
  ['health-indicator', 'gadget'],
  ['metric', 'widget'],
  ['metric', 'gadget'],
];

/**
 * The two families only a class-based project can wire.
 *
 * `controller` is gated on `decorator-plugin`, and `service` emits a barrel only
 * there — in a functional project it is a plain exported function with no
 * registration site, so generating it here would add a file no probe could read
 * through.
 */
/**
 * The module, generated LAST: the first module takes every flat controller and
 * service with it (`--adopt-controllers`), so the probe also proves that adopted
 * artifacts keep their URLs and registrations.
 */
const ADOPTING_MODULE: readonly string[] = ['module', 'widget-mod', '--adopt-controllers'];

const CLASS_BASED_ONLY: readonly (readonly [schematic: string, name: string])[] = [
  ['controller', 'widget-ctl'],
  ['service', 'widget-svc'],
  ['service', 'gadget-svc'],
];

/**
 * The E3 case: a generated `@Injectable` whose constructor injects a FRAMEWORK
 * CAPABILITY rather than another generated class.
 *
 * This is the shape the class-based template's own showcase cannot reach — its service
 * has no dependencies and its controller injects an explicit provider — which is why
 * `DiPlugin()`'s `autoRegister: false` default (through 0.8.0) shipped through five
 * releases with every gate green. `autoRegister` gates BOTH the container's external resolver and its
 * registry fallback, so without it this class cannot be constructed at all and
 * `app.start()` never completes.
 *
 * The file keeps the `GadgetSvcService` export, because the seam scanner admits an
 * artifact only when it exports every symbol the barrel names — dropping it would
 * unwire the service instead of testing it.
 */
const CAPABILITY_INJECTING_SERVICE = `import { Inject, Injectable } from '@setu-ts/decorator-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IConfig } from '@setu-ts/common';

@Injectable({ token: 'gadget-svc-service' })
@Inject(CAPABILITIES.CONFIG)
export class GadgetSvcService {
  constructor(private readonly config: IConfig) {}

  /** Reports through the injected capability, so a stub cannot satisfy it. */
  describe(): string {
    return 'config:' + typeof this.config.get;
  }
}
`;

/** The CQRS and events artifacts, which only the microservice template can host. */
const MICROSERVICE_ONLY: readonly (readonly [schematic: string, name: string])[] = [
  ['command-handler', 'widget'],
  ['query-handler', 'widget'],
  ['event-handler', 'widget'],
];

/**
 * The probe shared by every template host.
 *
 * Every assertion reads through a real request or the real service registry — never the
 * emitted source — so a barrel that compiles but registers nothing fails here.
 */
const PROBE = `import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import { createApp } from './setu.config.ts';

const app = await createApp();
await app.start();
const services: IServiceRegistry = app.services;
const out: Record<string, unknown> = {};

const read = async (url: string) => {
  const r = await app.fetch(new Request(url));
  return { status: r.status, body: await r.text(), widgetHeader: r.headers.get('server-timing') };
};

// route: the generated route group answers. middleware: its header is on that response.
const routed = await read('http://x/widget-route/');
out['route'] = { status: routed.status, body: routed.body };
out['middlewareHeader'] = routed.widgetHeader;

// module: the aggregate is reachable in whichever style this host generates.
const mod = await read('http://x/widget-mod');
out['module'] = { status: mod.status, body: mod.body };

__CLASS__

// plugin: the generated plugin registered its own capability token.
out['pluginToken'] = services.get<{ describe(): string }>('widget').describe();

// health-indicator: both appear in the aggregated report.
const health = await read('http://x/health');
out['healthChecks'] = Object.keys(
  (JSON.parse(health.body) as { checks?: Record<string, unknown> }).checks ?? {},
).sort();

// metric: pre-registered, so it is declared before anything samples it.
const metrics = await read('http://x/metrics');
out['metricDeclared'] = metrics.body.includes('# TYPE widget_total counter');
out['metricSampled'] = /^widget_total/m.test(metrics.body);

__CQRS__

console.log('__PROBE_RESULT__' + JSON.stringify(out));
await app.stop();
`;

/**
 * The decorated half of the probe, appended for the class-based host only.
 *
 * The service assertion resolves through the CONTAINER, not through
 * `services.get(token)`. That is not interchangeable: `DecoratorPlugin`
 * registers an `@Injectable` as a provider ON the container when one is present
 * and does NOT put it in the kernel registry, so the registry call throws — the
 * M61 finding, and the reason this assertion was dropped rather than moved when
 * the host changed from `rest` to `class-based`. The generated service's own
 * JSDoc names exactly this route, so the probe is also what keeps that JSDoc
 * honest.
 */
const CLASS_PROBE = `
// controller: the decorated class reached DecoratorPlugin through its barrel.
const ctl = await read('http://x/widget-ctl');
out['controller'] = { status: ctl.status, body: ctl.body };

// service: the @Injectable reached the container through the services barrel.
const container = services.get<import('@setu-ts/common').IContainer>(CAPABILITIES.DI_CONTAINER);
out['serviceToken'] = container.resolve<{ describe(): string }>('widget-svc-service').describe();

// E3: the service whose constructor injects CAPABILITIES.CONFIG. Reaching it at all
// requires the container to fall back to the kernel registry, which only
// autoRegister: true enables — so this reports the injected capability, not a stub.
out['capabilityInjected'] = container
  .resolve<{ describe(): string }>('gadget-svc-service')
  .describe();
`;

/** The CQRS and events half of the probe, appended for the microservice host only. */
const CQRS_PROBE = `
const cqrs = services.get<import('@setu-ts/common').ICqrsFacade>(CAPABILITIES.CQRS);
const { WIDGET_COMMAND } = await import('./src/cqrs/widget.command-handler.ts');
const { WIDGET_QUERY } = await import('./src/cqrs/widget.query-handler.ts');
const { WIDGET_EVENT } = await import('./src/events/widget.event-handler.ts');
out['commandResult'] = await cqrs.commandBus.execute({
  type: WIDGET_COMMAND,
  data: { id: 'c-1' },
});
out['queryResult'] = await cqrs.queryBus.execute({ type: WIDGET_QUERY, data: { id: 'q-1' } });

const seen: string[] = [];
const bus = services.get<import('@setu-ts/common').IEventBus>(CAPABILITIES.EVENTS);
bus.subscribe(WIDGET_EVENT, () => void seen.push('observer'));
await bus.publish({
  type: WIDGET_EVENT,
  data: { id: 'e-1' },
  id: 'evt-1',
  occurredAt: new Date().toISOString(),
});
// The generated handler resolves without throwing, and the plugin's own health indicator
// reports it — the observer above proves the bus itself delivered.
out['eventDelivered'] = seen.length === 1;
out['eventSubscriptions'] =
  (await services.get<import('@setu-ts/common').IHealthService>(CAPABILITIES.HEALTH).check())
    .checks.events?.data?.handlers ?? 0;
`;

/**
 * The four ingress families the class-based MICROSERVICE host wires, with FOUR
 * DISTINCT names.
 *
 * In class-based mode every family writes `src/ingress/<name>.ingress.ts`, so
 * reusing one name (as `MICROSERVICE_ONLY` does in functional mode) makes the
 * second `setu g` refuse to overwrite — measured during plan verification
 * (`g query-handler widget` exited `1` after `g command-handler widget`).
 */
const CLASS_MICROSERVICE_INGRESS: readonly (readonly [schematic: string, name: string])[] = [
  ['command-handler', 'cmd'],
  ['query-handler', 'qry'],
  ['event-handler', 'evt'],
  ['job', 'job'],
];

/**
 * The generated event handler, rewritten to record deliveries.
 *
 * The generated `@OnEvent` class resolves without throwing, but a probe that
 * only publishes cannot tell "delivered once" from "never delivered" — so, as
 * the scratch probe did, the file is rewritten to push each delivery onto a
 * module-level array the probe then reads. The export name is unchanged, so
 * the ingress barrel still resolves.
 */
const RECORDING_EVENT = `import type { IDomainEvent } from '@setu-ts/common';
import { OnEvent } from '@setu-ts/decorator-plugin';

/** Event type name the bus routes on. */
export const EVT_EVENT = 'evt';

/** Payload carried by the evt event. */
export interface EvtPayload {
  readonly id: string;
}

/** Every delivery the generated handler received. */
export const seen: string[] = [];

/** Decorated event subscriber, registered through the ingress barrel. */
export class EvtEventHandlerIngress {
  @OnEvent(EVT_EVENT)
  async handle(event: IDomainEvent<EvtPayload>): Promise<void> {
    seen.push('event:' + event.data.id);
  }
}
`;

/**
 * The generated job, rewritten to record deliveries — the same route the
 * event handler takes, because an imperative `queue.process()` of the same
 * name would shadow the `@Processor` class.
 */
const RECORDING_JOB = `import type { IJob } from '@setu-ts/common';
import { Processor } from '@setu-ts/decorator-plugin';

/** Name the queue address this job consumes. */
export const JOB_JOB = 'job';

/** Payload accepted by the job job. */
export interface JobJobData {
  readonly id: string;
}

/** Every delivery the generated processor received. */
export const jobSeen: string[] = [];

/** Decorated queue processor, registered through the ingress barrel. */
export class JobJobIngress {
  @Processor(JOB_JOB)
  async process(job: IJob<JobJobData>): Promise<void> {
    jobSeen.push(job.data.id);
  }
}
`;

/**
 * The class-based microservice half of the probe.
 *
 * Every ingress family arrives through `DecoratorPlugin({ ingress })`, so the
 * functional `src/cqrs` and `src/events` barrels are ABSENT — the §3.4
 * correction — and the buses are driven through the same `ICqrsFacade` and
 * `IEventBus` capabilities the functional arm uses.
 */
const CLASS_MICROSERVICE_PROBE = `
const cqrs = services.get<import('@setu-ts/common').ICqrsFacade>(CAPABILITIES.CQRS);
const { CMD_COMMAND } = await import('./src/ingress/cmd-command-handler.ingress.ts');
const { QRY_QUERY } = await import('./src/ingress/qry-query-handler.ingress.ts');
out['commandResult'] = await cqrs.commandBus.execute({ type: CMD_COMMAND, data: { id: 'c-1' } });
out['queryResult'] = await cqrs.queryBus.execute({ type: QRY_QUERY, data: { id: 'q-1' } });

const { EVT_EVENT, seen } = await import('./src/ingress/evt-event-handler.ingress.ts');
const bus = services.get<import('@setu-ts/common').IEventBus>(CAPABILITIES.EVENTS);
await bus.publish({
  type: EVT_EVENT,
  data: { id: 'e-1' },
  id: 'evt-1',
  occurredAt: new Date().toISOString(),
});
// Wait for the delivery to land; the handler is registered through the
// decorator ingress, not the events plugin's handler list.
for (let i = 0; i < 50 && seen.length === 0; i++) {
  await new Promise((r) => setTimeout(r, 20));
}
out['eventDelivered'] = seen.length === 1;
out['eventDeliveredTo'] = seen;

// job: the @Processor class consumes the enqueued job through the queue's
// worker loop (default poll interval 1000ms). An imperative queue.process()
// would be refused as a second processor for the name, so the file is rewritten
// to record, as the event handler was.
const { JOB_JOB, jobSeen } = await import('./src/ingress/job-job.ingress.ts');
const queue = services.get<import('@setu-ts/common').IQueue>(CAPABILITIES.QUEUE);
await queue.add(JOB_JOB, { id: 'j-1' });
for (let i = 0; i < 100 && jobSeen.length === 0; i++) {
  await new Promise((r) => setTimeout(r, 20));
}
out['jobProcessed'] = jobSeen;
`;

/**
 * The three families a no-template project can host, and the probe that drives them.
 *
 * This is the milestone's own claim under test: a project with NO decorators and NO DI
 * container still gets its generated artifacts wired. Before M61 the route module and
 * its barrel were written and the generated `setu.config.ts` imported neither, so the
 * only HTTP handler such a project can generate answered 404.
 */
const MINIMAL_ARTIFACTS: readonly (readonly [schematic: string, name: string])[] = [
  ['route', 'widget-route'],
  // Ungated since M70h/E8. Before it, `g controller` REFUSED in this project and
  // redirected to `g route` in a second directory; now it emits the functional
  // shape into the same `src/controllers/` and is wired by the same barrel.
  ['controller', 'gadget-ctl'],
  ['middleware', 'widget'],
  ['plugin', 'widget'],
];

const MINIMAL_PROBE = `import type { IServiceRegistry } from '@setu-ts/common';
import { createApp } from './setu.config.ts';

const app = await createApp();
await app.start();
const services: IServiceRegistry = app.services;
const out: Record<string, unknown> = {};

const r = await app.fetch(new Request('http://x/widget-route/'));
out['route'] = { status: r.status, body: await r.text() };
out['middlewareHeader'] = r.headers.get('server-timing');

const c = await app.fetch(new Request('http://x/gadget-ctl/'));
out['controller'] = { status: c.status, body: await c.text() };
out['pluginToken'] = services.get<{ describe(): string }>('widget').describe();

console.log('__PROBE_RESULT__' + JSON.stringify(out));
await app.stop();
`;

describe('generated artifacts are wired — end to end', () => {
  let root: string;
  let out: string[];
  let err: string[];

  const run = (argv: readonly string[]) =>
    runCli(argv, {
      fs,
      cwd: root,
      now: () => runtime.now(),
      log: (m) => out.push(m),
      error: (m) => err.push(m),
    });

  beforeEach(async () => {
    root = await tempDir({ prefix: 'setu-seam-' });
    out = [];
    err = [];
  });

  afterEach(async () => {
    await nodeFs.rm(root, { recursive: true });
  });

  it('the added default providers compile and boot', async () => {
    expect(await run(['new', '--runtime', 'deno', 'added'])).toBe(0);
    const project = `${root}/added`;
    for (const plugin of [
      'worker-pool',
      'secrets',
      'storage',
      // `add audit` writes the log storage, which needs the logger.
      'logger',
      'audit',
      'mail',
      'resilience',
      'view',
      'idempotency',
      'database',
      'agent-runs',
    ]) {
      expect(await run(['add', plugin, '--dir', project]), err.join('\n')).toBe(0);
    }
    await useWorkspacePackages(project);
    const checked = await runProcess(denoBinary(), {
      args: ['check', '--config', `${project}/deno.json`, `${project}/setu.config.ts`],
    });
    expect(checked.code, new TextDecoder().decode(checked.stderr)).toBe(0);
    const result = await bootAndProbe(
      project,
      `import { createApp } from './setu.config.ts';
const app = createApp();
await app.start();
console.log('__PROBE_RESULT__' + JSON.stringify({ booted: true }));
await app.stop();
`,
    );
    expect(result['booted']).toBe(true);
  });

  it('a generated functional job runs through the microservice queue seam', async () => {
    expect(await run(['new', '--runtime', 'deno', 'jobs', '--template', 'microservice'])).toBe(0);
    const project = `${root}/jobs`;
    expect(await run(['g', 'job', 'widget', '--dir', project])).toBe(0);
    const path = `${project}/src/jobs/widget.job.ts`;
    const generated = await nodeFs.readFile(path, 'utf8');
    await nodeFs.writeFile(
      path,
      generated.replace('await Promise.resolve(job.data.id);', 'seen.push(job.data.id);') +
        '\nexport const seen: string[] = [];\n',
    );
    await useWorkspacePackages(project);
    const result = await bootAndProbe(
      project,
      `import { CAPABILITIES } from '@setu-ts/common';
import type { IQueue } from '@setu-ts/common';
import { createApp } from './setu.config.ts';
import { WIDGET_JOB, seen } from './src/jobs/widget.job.ts';
const app = createApp();
await app.start();
try {
  await app.services.get<IQueue>(CAPABILITIES.QUEUE).add(WIDGET_JOB, { id: 'delivered' });
  const runtime = app.services.get<import('@setu-ts/common').IRuntimeServices>(CAPABILITIES.RUNTIME);
  for (let attempt = 0; attempt < 100 && seen.length === 0; attempt++) {
    await new Promise<void>((resolve) => runtime.setTimeout(resolve, 20));
  }
  console.log('__PROBE_RESULT__' + JSON.stringify({ seen }));
} finally { await app.stop(); }
`,
    );
    expect(result['seen']).toEqual(['delivered']);
  });

  // The no-template host. AI_GUIDELINES promise "no feature requires decorators", and
  // this is the project shape that has none — so it is the one where the promise is
  // either true or merely documented.
  it('serves every wired artifact in a project scaffolded with no template', async () => {
    expect(await run(['new', '--runtime', 'deno', 'bare'])).toBe(0);
    const project = `${root}/bare`;

    for (const [schematic, name] of MINIMAL_ARTIFACTS) {
      expect(await run(['g', schematic, name, '--dir', project])).toBe(0);
    }

    await useWorkspacePackages(project);
    const result = await bootAndProbe(project, MINIMAL_PROBE);

    // The generated route module was reached through `registerGeneratedRoutes(app.router)`.
    expect(result['route']).toEqual({ status: 200, body: '{"items":[]}' });
    // E8's headline: a DECORATOR-FREE project can generate a controller, and it
    // serves. The same barrel call registers it, because in this mode a
    // Function controllers register their own routes through the controllers barrel.
    expect(result['controller']).toEqual({ status: 200, body: '{"items":[]}' });
    // The generated middleware was added at its own declared priority, and ran.
    expect(result['middlewareHeader']).toMatch(/^widget;dur=\d+\.\d$/);
    // The generated plugin was spread into `createApplication({ plugins })`.
    expect(result['pluginToken']).toBe('widget');
  });

  // `class-based` is the only host with the decorator families; `microservice` is
  // the only one registering `CqrsPlugin` and `EventsPlugin`, so it is the only
  // place the command, query and event handlers are wired at all — and it is
  // FUNCTIONAL since M65, which makes it the proof that the seams work with
  // neither decorators nor a container. `rest` is the DEFAULT template and carries
  // neither extra family; it is here because it is what most projects are, and
  // until it was listed no generated artifact had ever been booted in one.
  for (const template of ['rest', 'class-based', 'microservice'] as const) {
    it(`serves every wired artifact on --template ${template}`, async () => {
      expect(await run(['new', '--runtime', 'deno', 'shop', '--template', template])).toBe(0);
      const project = `${root}/shop`;

      const classBased = template === 'class-based';
      const cqrs = template === 'microservice';
      const wanted = [
        ...ARTIFACTS,
        ...(classBased ? CLASS_BASED_ONLY : []),
        ...(cqrs ? MICROSERVICE_ONLY : []),
      ];
      for (const [schematic, name] of wanted) {
        expect(await run(['g', schematic, name, '--dir', project])).toBe(0);
      }

      if (classBased) {
        // E3. The generated service is the DEVELOPER'S file, so editing it is exactly
        // what a developer does next — and it is the only way to reach the case the
        // template's own showcase cannot: an injected framework capability.
        await nodeFs.writeFile(
          `${project}/src/services/gadget-svc.service.ts`,
          CAPABILITY_INJECTING_SERVICE,
        );
      }
      expect(await run(['g', ...ADOPTING_MODULE, '--dir', project])).toBe(0);

      if (!classBased) {
        expect(
          await nodeFs.readFile(
            `${project}/src/modules/widget-mod/widget-mod.controller.ts`,
            'utf8',
          ),
        ).toContain('registerWidgetModRoutes');
        expect(await nodeFs.readFile(`${project}/src/modules/index.ts`, 'utf8')).toContain(
          'registerWidgetModModule',
        );
      }
      await useWorkspacePackages(project);
      const probe = PROBE.replace('__CLASS__', classBased ? CLASS_PROBE : '').replace(
        '__CQRS__',
        cqrs ? CQRS_PROBE : '',
      );
      const result = await bootAndProbe(project, probe);

      // The generated route module was called with `app.router` from `createApp()`.
      expect(result['route']).toEqual({ status: 200, body: '{"items":[]}' });
      // The generated middleware was added, and ran — its header is on that response.
      expect(result['middlewareHeader']).toMatch(/^widget;dur=\d+\.\d$/);
      // The module answers in whichever style this host generates: the M58
      // decorated aggregate, or the M65 functional route module.
      expect(result['module']).toEqual({ status: 200, body: '{"items":[],"total":0}' });
      // The generated plugin registered its capability token.
      expect(result['pluginToken']).toBe('widget');
      // Both indicators were handed to HealthPlugin({ indicators }).
      expect(result['healthChecks']).toContain('widget');
      expect(result['healthChecks']).toContain('gadget');
      // The metric is DECLARED at boot and has no sample — which is the whole point of
      // pre-registration, and is why a `# TYPE` check rather than a value check is right.
      expect(result['metricDeclared']).toBe(true);
      expect(result['metricSampled']).toBe(false);

      if (classBased) {
        // The standalone controller reached DecoratorPlugin through its own barrel.
        expect(result['controller']).toEqual({ status: 200, body: '{"items":[]}' });
        // The @Injectable service resolves under the token its own JSDoc names —
        // through the container, which is where this composition puts it.
        expect(result['serviceToken']).toBe('widget-svc');
        // E3: a decorated service constructor-injecting a FRAMEWORK CAPABILITY resolves,
        // and what arrived is the live config service rather than a placeholder. This
        // fails outright — `app.start()` never completes — if the template ever emits
        // `autoRegister: false`, because that option gates the container's only route
        // to the kernel registry.
        expect(result['capabilityInjected']).toBe('config:function');
      }
      if (cqrs) {
        // Both buses route to the generated handlers, through the plugin options.
        expect(result['commandResult']).toEqual({ id: 'c-1' });
        expect(result['queryResult']).toEqual({ id: 'q-1' });
        expect(result['eventDelivered']).toBe(true);
        // Exactly one subscription, and it is the generated handler: the observer the
        // probe adds is subscribed AFTER /health is read.
        expect(result['eventSubscriptions']).toBe(1);
      }
    });
  }

  // The class-based MICROSERVICE host: the one that installs the decorator and DI
  // pair AND the CQRS and events plugins. Before §3.4 it would have scaffolded the
  // functional `src/cqrs` and `src/events` barrels alongside `src/ingress`, so any
  // handler placed there would be registered twice. This arm boots it once with
  // every ingress family and asserts the single registration site.
  it('serves every ingress artifact on microservice --style class-based', async () => {
    expect(
      await run([
        'new',
        '--runtime',
        'deno',
        'shop',
        '--template',
        'microservice',
        '--style',
        'class-based',
      ]),
    ).toBe(0);
    const project = `${root}/shop`;

    const wanted = [...ARTIFACTS, ...CLASS_BASED_ONLY, ...CLASS_MICROSERVICE_INGRESS];
    for (const [schematic, name] of wanted) {
      expect(await run(['g', schematic, name, '--dir', project])).toBe(0);
    }

    // E3. The generated service is the DEVELOPER'S file, so editing it is exactly
    // what a developer does next — and it is the only way to reach the case the
    // template's own showcase cannot: an injected framework capability.
    await nodeFs.writeFile(
      `${project}/src/services/gadget-svc.service.ts`,
      CAPABILITY_INJECTING_SERVICE,
    );
    expect(await run(['g', ...ADOPTING_MODULE, '--dir', project])).toBe(0);
    // The event and job handlers are rewritten to record their deliveries, as the
    // scratch probe did — a publish that reaches nothing would be indistinguishable
    // from one that does.
    await nodeFs.writeFile(`${project}/src/ingress/evt-event-handler.ingress.ts`, RECORDING_EVENT);
    await nodeFs.writeFile(`${project}/src/ingress/job-job.ingress.ts`, RECORDING_JOB);

    await useWorkspacePackages(project);
    const probe = PROBE.replace('__CLASS__', CLASS_PROBE).replace(
      '__CQRS__',
      CLASS_MICROSERVICE_PROBE,
    );
    const result = await bootAndProbe(project, probe);

    // The HTTP and DI results the class-based arm already asserts.
    expect(result['route']).toEqual({ status: 200, body: '{"items":[]}' });
    expect(result['middlewareHeader']).toMatch(/^widget;dur=\d+\.\d$/);
    expect(result['module']).toEqual({ status: 200, body: '{"items":[],"total":0}' });
    expect(result['pluginToken']).toBe('widget');
    expect(result['healthChecks']).toContain('widget');
    expect(result['metricDeclared']).toBe(true);
    expect(result['controller']).toEqual({ status: 200, body: '{"items":[]}' });
    expect(result['serviceToken']).toBe('widget-svc');
    expect(result['capabilityInjected']).toBe('config:function');

    // The command and query buses route to the decorated ingress classes.
    expect(result['commandResult']).toEqual({ id: 'c-1' });
    expect(result['queryResult']).toEqual({ id: 'q-1' });
    // The published event reached the generated @OnEvent class exactly once.
    expect(result['eventDelivered']).toBe(true);
    expect(result['eventDeliveredTo']).toEqual(['event:e-1']);
    // The enqueued job reached the @Processor class.
    expect(result['jobProcessed']).toEqual(['j-1']);

    // §3.4: the functional CQRS and events barrels are ABSENT — the handlers
    // arrive only through DecoratorPlugin({ ingress }). Removing the filter
    // makes this assertion fail, which is the negative control.
    const dirGone = async (dir: string): Promise<boolean> => {
      try {
        await nodeFs.stat(dir);
        return false;
      } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'ENOENT';
      }
    };
    expect(await dirGone(`${project}/src/cqrs`)).toBe(true);
    expect(await dirGone(`${project}/src/events`)).toBe(true);
  });

  // A project that generated a middleware or a metric BEFORE that artifact gained its
  // second export has the right filename and the wrong exports. The barrel is
  // regenerated from a directory scan, so it used to name a symbol the old file did not
  // have — `deno check` then failed on a file the CLI had just reported creating.
  //
  // Checked with a real `deno check` rather than a string assertion, because the failure
  // was a type error in the developer's project, which is the only place it shows up.
  describe("an artifact predating its family's second export", () => {
    /** The pre-seam middleware shape: the factory only, no priority constant. */
    const OLD_MIDDLEWARE = `import type { MiddlewareFunction } from '@setu-ts/common';

export function auditLogMiddleware(): MiddlewareFunction {
  return async (ctx, next) => {
    await next();
    void ctx;
  };
}
`;

    it('leaves the regenerated barrel compiling', async () => {
      expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'class-based'])).toBe(0);
      const project = `${root}/shop`;
      await nodeFs.mkdir(`${project}/src/middleware`, { recursive: true });
      await nodeFs.writeFile(`${project}/src/middleware/audit-log.middleware.ts`, OLD_MIDDLEWARE);

      err = [];
      expect(await run(['g', 'middleware', 'request-id', '--dir', project])).toBe(0);

      // Reported, not silently dropped.
      expect(err.join('\n')).toContain('audit-log.middleware.ts');
      expect(err.join('\n')).toContain('AUDIT_LOG_MIDDLEWARE_PRIORITY');

      await useWorkspacePackages(project);
      const barrel = `${project}/src/middleware/index.ts`;
      const command = () =>
        runProcess(denoBinary(), {
          args: ['check', '--node-modules-dir=none', '--config', `${project}/deno.json`, barrel],
          stdout: 'piped',
          stderr: 'piped',
        });
      const { code, stderr } = await command();
      const output = new TextDecoder().decode(stderr);

      // Without the scanner's export check this is TS2305: "has no exported member
      // 'AUDIT_LOG_MIDDLEWARE_PRIORITY'".
      expect(output).not.toContain('TS2305');
      expect(code).toBe(0);
    });
  });

  // The M70d functional bar (X2-2). The barrel is `managed`, so a dependency wired
  // into it is erased by the next unrelated `setu generate`. The factory lives in the
  // developer-owned artifact module, so a dependency wired into it SURVIVES the next
  // unrelated generate and still arrives at boot. This is the property the milestone
  // exists to prove: edit the factory to take `services`, run an UNRELATED generate,
  // boot, and observe the dependency still arriving.
  describe('a factory that takes services survives an unrelated generate (X2-2)', () => {
    // The developer's edit, exactly as the generated factory's JSDoc documents it:
    // the factory takes \`services\`, resolves the event bus, and builds the class
    // with it — the dependency the argument-less \`handle()\` cannot reach.
    const EDITED_FACTORY = `import type { CqrsCommand, ICommandHandler, IEventBus, IServiceRegistry } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';

/** Type name the command bus routes on. */
export const WIDGET_COMMAND = 'Widget';

/** Payload of the Widget command. */
export interface WidgetPayload {
  readonly id: string;
}

/** Result the Widget handler returns. */
export interface WidgetResult {
  readonly id: string;
}

/** The Widget command. */
export interface WidgetCommand extends CqrsCommand<WidgetPayload> {
  readonly type: typeof WIDGET_COMMAND;
}

export class WidgetCommandHandler implements ICommandHandler<WidgetCommand, WidgetResult> {
  constructor(private readonly events: IEventBus) {}
  handle(command: WidgetCommand): Promise<WidgetResult> {
    void this.events.publish({
      type: WIDGET_COMMAND,
      id: 'evt-1',
      occurredOn: new Date(0),
      data: { id: command.data.id },
    });
    return Promise.resolve({ id: command.data.id });
  }
}

/**
 * Builds the handler. The developer wired the event bus into it: the factory
 * takes \`services\`, resolves the bus, and builds the class with it.
 */
export function createWidgetCommandHandler(
  services: IServiceRegistry,
): WidgetCommandHandler {
  const events = services.get<IEventBus>(CAPABILITIES.EVENTS);
  return new WidgetCommandHandler(events);
}
`;

    const DEPENDENCY_PROBE = `import { CAPABILITIES } from '@setu-ts/common';
import type { IEventBus, ICqrsFacade } from '@setu-ts/common';
import { createApp } from './setu.config.ts';

const app = await createApp();
await app.start();
const services = app.services;
const bus = services.get<IEventBus>(CAPABILITIES.EVENTS);
const cqrs = services.get<ICqrsFacade>(CAPABILITIES.CQRS);
const { WIDGET_COMMAND } = await import('./src/cqrs/widget.command-handler.ts');

// An INDEPENDENT subscriber, registered by the probe, not the handler.
const seen: string[] = [];
bus.subscribe(WIDGET_COMMAND, (event) => void seen.push(event.data.id));

const result = await cqrs.commandBus.execute({ type: WIDGET_COMMAND, data: { id: 'c-1' } });
console.log('__PROBE_RESULT__' + JSON.stringify({
  commandResult: result,
  publishedId: seen[0] ?? null,
}));
await app.stop();
`;

    it('the edited factory survives an unrelated generate and its dependency arrives', async () => {
      expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'microservice'])).toBe(0);
      const project = `${root}/shop`;

      // Generate the command handler, then the developer edits its factory.
      expect(await run(['g', 'command-handler', 'widget', '--dir', project])).toBe(0);
      await nodeFs.writeFile(`${project}/src/cqrs/widget.command-handler.ts`, EDITED_FACTORY);

      // The regression X2-2 records: an UNRELATED generate. The barrel is managed and
      // regenerated, but the artifact — and the developer's factory edit — must survive.
      expect(await run(['g', 'query-handler', 'gadget', '--dir', project])).toBe(0);

      // The developer's factory edit survived the unrelated generate.
      const artifact = await nodeFs.readFile(
        `${project}/src/cqrs/widget.command-handler.ts`,
        'utf8',
      );
      expect(artifact).toContain('createWidgetCommandHandler');
      expect(artifact).toContain('CAPABILITIES.EVENTS');

      await useWorkspacePackages(project);
      const result = await bootAndProbe(project, DEPENDENCY_PROBE);

      // The command executed, and the event the factory-built handler published was
      // observed by an independent subscriber: the dependency arrived at boot.
      expect(result['commandResult']).toEqual({ id: 'c-1' });
      expect(result['publishedId']).toBe('c-1');
    });
  });

  // The wiring is what makes these collisions real: before the seams, two artifacts
  // sharing a name were two inert files. Both refusals below were derived from observed
  // failures — a 500 on every module request, and a silently unreachable route.
  describe('the collision refusal', () => {
    it('refuses each colliding pair, and writes nothing', async () => {
      expect(await run(['new', '--runtime', 'deno', 'shop', '--template', 'class-based'])).toBe(0);
      const project = `${root}/shop`;
      expect(await run(['g', 'service', 'widget', '--dir', project])).toBe(0);
      expect(await run(['g', 'controller', 'gizmo', '--dir', project])).toBe(0);

      // A same-named service without its controller cannot be adopted: the
      // module's generated controller imports its CRUD functions (M131c X91-1).
      err = [];
      expect(await run(['g', 'module', 'widget', '--dir', project, '--adopt-controllers'])).toBe(1);
      expect(err.join('\n')).toContain('Cannot adopt a same-named service without its controller');
      await expect(nodeFs.stat(`${project}/src/modules/widget`)).rejects.toThrow();

      // Without adoption the module still refuses to claim the service's token.
      err = [];
      expect(await run(['g', 'module', 'widget', '--dir', project])).toBe(1);
      expect(err.join('\n')).toContain("the injection token 'widget-service'");
      await expect(nodeFs.stat(`${project}/src/modules/widget`)).rejects.toThrow();

      // ...nor the controller's HTTP path.
      err = [];
      expect(await run(['g', 'module', 'gizmo', '--dir', project])).toBe(1);
      expect(err.join('\n')).toContain('the HTTP path /gizmo');
      await expect(nodeFs.stat(`${project}/src/modules/gizmo`)).rejects.toThrow();

      // A free name still works, so the guard is not blanket.
      expect(await run(['g', 'service', 'unrelated', '--dir', project])).toBe(0);
    });
  });
  // Several tests scaffold, install, type-check and boot a Deno project: about 45 s
  // cold on a developer machine, beyond the repository's 30 s Vitest default.
}, 180_000);
