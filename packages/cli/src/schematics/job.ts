/**
 * Job schematic — a job processor usable by the queue or scheduler plugin.
 *
 * Functional projects with queue-plugin emit a processor factory and jobs barrel.
 * Without queue-plugin the same file shape stays standalone: the transport-agnostic
 * function AND a structurally typed processor factory, so `setu add queue` wires the
 * existing file with no migration.
 * A Cloudflare Workers project has no factory at all: Cloudflare Queues deliver
 * the job to `run<Name>Job`, which a plugin in `setu.config.ts` registers, so the file emits only
 * that function.
 * Class-based projects emit a decorated processor through the ingress seam.
 *
 * Class-based projects require queue-plugin; the command refuses before writing
 * when that provider is absent. Functional projects keep the standalone function.
 *
 * @module
 */

import type { DerivedNames, GeneratedFile, SchematicOptions } from './registry.ts';
import { ingressNames, INGRESS_SEAM } from '../seams/ingress.ts';
import { JOBS_SEAM } from '../seams/jobs.ts';
import { renderImport, seamNames } from '../seams/seam-spec.ts';
import { generatorMode } from '../utils/generator-mode.ts';
import { examplePayloadObject, fieldInterfaceMembers } from '../utils/fields.ts';
import { renderEquals, testHarnessFor } from './test-harness.ts';

/**
 * Generates a job module.
 *
 * @param names - Naming forms derived from the user's input
 * @param options - Selects the functional or class-based registration shape
 * @returns One file at `src/jobs/<kebab>.job.ts`
 */
export function generateJob(
  names: DerivedNames,
  options: SchematicOptions,
): readonly GeneratedFile[] {
  const fields = options.fields;
  // With `--fields` the payload is exactly the field list; the example work then
  // resolves the whole payload rather than the default `id` it no longer carries.
  const dataMembers =
    fields === undefined ? '  readonly id: string;' : fieldInterfaceMembers(fields);
  const dataRef = fields === undefined ? 'job.data.id' : 'job.data';
  if (generatorMode(options.plugins) === 'class-based' && options.plugins.has('queue-plugin')) {
    const ingress = ingressNames(names, 'job');
    return [
      {
        path: `${INGRESS_SEAM.dir}/${ingress.kebab}${INGRESS_SEAM.suffix}`,
        contents: `import type { IJob } from '@setu-ts/common';
import { Processor } from '@setu-ts/decorator-plugin';

/** Name the queue address this job consumes. */
export const ${names.screaming}_JOB = '${names.kebab}';

/** Payload accepted by the ${names.kebab} job. */
export interface ${names.pascal}JobData {
${dataMembers}
}

/** Decorated queue processor, registered through the ingress barrel. */
export class ${ingress.pascal}Ingress {
  @Processor(${names.screaming}_JOB)
  async process(job: IJob<${names.pascal}JobData>): Promise<void> {
    await Promise.resolve(${dataRef});
  }
}
`,
      },
      {
        path: INGRESS_SEAM.barrel,
        contents: INGRESS_SEAM.renderBarrel({
          ingress: seamNames(options.artifacts, 'ingress', ingress.kebab),
        }),
        managed: true,
      },
      jobTest(names, options.runtime, 'class-based', fields),
    ];
  }
  if (options.plugins.has('queue-plugin')) {
    return [
      {
        path: `${JOBS_SEAM.dir}/${names.kebab}${JOBS_SEAM.suffix}`,
        contents: `import type { IServiceRegistry } from '@setu-ts/common';
import type { QueueProcessorDefinition } from '@setu-ts/queue-plugin';

/** Name the queue address this job consumes. */
export const ${names.screaming}_JOB = '${names.kebab}';

/** Payload accepted by the ${names.kebab} job. */
export interface ${names.pascal}JobData {
${dataMembers}
}

/** Builds the processor at onInit, after every plugin has registered its services. */
export function create${names.pascal}JobProcessor(
  services: IServiceRegistry,
): QueueProcessorDefinition<${names.pascal}JobData> {
  // Resolve dependencies from services here, before processing begins.
  void services;
  return {
    name: ${names.screaming}_JOB,
    async processor(job): Promise<void> {
      // Replace with the job's real work.
      await Promise.resolve(${dataRef});
    },
  };
}
`,
      },
      {
        path: JOBS_SEAM.barrel,
        contents: JOBS_SEAM.renderBarrel({ job: seamNames(options.artifacts, 'job', names.kebab) }),
        managed: true,
      },
      jobTest(names, options.runtime, 'processor', fields),
    ];
  }
  if (options.runtime === 'cloudflare-workers') {
    return [
      { path: `src/jobs/${names.kebab}.job.ts`, contents: workersJob(names, fields) },
      jobTest(names, options.runtime, 'workers', fields),
    ];
  }
  const contents = `import type { IJob, IServiceRegistry } from '@setu-ts/common';

/** Name the queue or scheduler addresses this job by. */
export const ${names.screaming}_JOB = '${names.kebab}';

/** The payload this job accepts. */
export interface ${names.pascal}JobData {
${fields === undefined ? "  /** Replace with the job's real payload. */\n  readonly id: string;" : fieldInterfaceMembers(fields)}
}

/**
 * Runs the ${names.kebab} job.
 *
 * \`setu add queue\` lists the exported \`create${names.pascal}JobProcessor\` factory in
 * \`src/jobs/index.ts\` — that is the wiring a queue project normally uses, and
 * it is how the CLI wires this job on a socket target (on Workers \`setu add
 * queue\` is refused; Cloudflare Queues deliver there). The inline registration below is for a
 * project that writes its own \`QueuePlugin(...)\` call: register the job under
 * ONE name only, because a second registration of the same name silently
 * replaces the first.
 *
 * \`\`\`typescript
 * import {
 *   ${names.screaming}_JOB,
 *   run${names.pascal}Job,
 *   type ${names.pascal}JobData,
 * } from './src/jobs/${names.kebab}.job.ts';
 *
 * // Queue work — a producer calls queue.add(${names.screaming}_JOB, data) elsewhere.
 * QueuePlugin({
 *   processors: [
 *     {
 *       name: ${names.screaming}_JOB,
 *       processor: (job) => run${names.pascal}Job(job.data as ${names.pascal}JobData),
 *     },
 *   ],
 * }),
 *
 * // Scheduled work — the expression is yours; this one is every day at 02:00 UTC.
 * SchedulerPlugin({
 *   jobs: [
 *     {
 *       trigger: 'cron',
 *       name: ${names.screaming}_JOB,
 *       expression: '0 2 * * *',
 *       handler: () => run${names.pascal}Job(${fields === undefined ? "{ id: '' }" : examplePayloadObject(fields)}),
 *     },
 *   ],
 * }),
 * \`\`\`
 *
 * Register these in \`setu.config.ts\`, in the project's
 * \`QueuePlugin(...)\`/\`SchedulerPlugin(...)\` call. Replace that call rather than
 * adding a second one: the kernel refuses a duplicate plugin name.
 * \`SchedulerPlugin\` is unavailable on Cloudflare Workers (it refuses to start
 * there); use a Cron Trigger through \`@setu-ts/cloudflare-plugin\` instead.
 *
 * @param data - The job payload
 */
export async function run${names.pascal}Job(data: ${names.pascal}JobData): Promise<void> {
  // Replace with the job's real work.
  await Promise.resolve(data);
}

/**
 * Builds the processor at onInit, after every plugin has registered its services.
 *
 * Typed structurally so it is a \`QueueProcessorDefinition<${names.pascal}JobData>\`
 * once queue-plugin is installed, with no import from that package here:
 * \`setu add queue\` lists this factory in \`src/jobs/index.ts\` as it is.
 */
export function create${names.pascal}JobProcessor(services: IServiceRegistry): {
  readonly name: string;
  processor(job: IJob<${names.pascal}JobData>): Promise<void>;
} {
  // Resolve dependencies from services here, before processing begins.
  void services;
  return {
    name: ${names.screaming}_JOB,
    async processor(job): Promise<void> {
      await run${names.pascal}Job(job.data);
    },
  };
}
`;
  return [
    { path: `src/jobs/${names.kebab}.job.ts`, contents },
    jobTest(names, options.runtime, 'socket', fields),
  ];
}

/**
 * The test beside the job: it runs the handler once with an example payload
 * and checks the job name, so a generated job is exercised before its real
 * work is written. The class-based form drives the decorated ingress class;
 * the queue and Workers forms deliver an `IJob`, the plain one takes the payload.
 */
function jobTest(
  names: DerivedNames,
  runtime: SchematicOptions['runtime'],
  shape: 'socket' | 'processor' | 'workers' | 'class-based',
  fields?: SchematicOptions['fields'],
): GeneratedFile {
  const data = fields === undefined ? "{ id: 'example' }" : examplePayloadObject(fields);
  const eq = (actual: string, expected: string): string => renderEquals(runtime, actual, expected);
  if (shape === 'class-based') {
    const ingress = ingressNames(names, 'job');
    return {
      path: `${INGRESS_SEAM.dir}/${ingress.kebab}.test.ts`,
      contents: `${testHarnessFor(runtime).imports}
${renderImport([`${ingress.pascal}Ingress`, `${names.screaming}_JOB`], `./${ingress.kebab}${INGRESS_SEAM.suffix}`)}

describe('${names.kebab} job', () => {
  it('processes the job', async () => {
    ${eq(`${names.screaming}_JOB`, `'${names.kebab}'`)}
    await new ${ingress.pascal}Ingress().process({
      id: 'example',
      name: ${names.screaming}_JOB,
      data: ${data},
      attempts: 1,
      signal: new AbortController().signal,
      updateProgress: () => Promise.resolve(),
    });
  });
});
`,
    };
  }
  if (shape === 'processor') {
    const factory = `create${names.pascal}JobProcessor`;
    return {
      path: `${JOBS_SEAM.dir}/${names.kebab}.job.test.ts`,
      contents: `${testHarnessFor(runtime).imports}
import type { IServiceRegistry } from '@setu-ts/common';
${renderImport([factory, `${names.screaming}_JOB`], `./${names.kebab}.job.ts`)}

describe('${names.kebab} job', () => {
  it('processes the job', async () => {
    // Give this the services the processor resolves.
    const services = {} as IServiceRegistry;
    const definition = ${factory}(services);
    ${eq('definition.name', `'${names.kebab}'`)}
    await definition.processor({
      id: 'example',
      name: ${names.screaming}_JOB,
      data: ${data},
      attempts: 1,
      signal: new AbortController().signal,
      updateProgress: () => Promise.resolve(),
    });
  });
});
`,
    };
  }
  const call =
    shape === 'workers'
      ? `await run${names.pascal}Job({
      id: 'example',
      name: ${names.screaming}_JOB,
      data: ${data},
      attempts: 1,
      signal: new AbortController().signal,
      updateProgress: () => Promise.resolve(),
    });`
      : `await run${names.pascal}Job(${data});`;
  return {
    path: `${JOBS_SEAM.dir}/${names.kebab}.job.test.ts`,
    contents: `${testHarnessFor(runtime).imports}
${renderImport([`${names.screaming}_JOB`, `run${names.pascal}Job`], `./${names.kebab}.job.ts`)}

describe('${names.kebab} job', () => {
  it('runs the job', async () => {
    ${eq(`${names.screaming}_JOB`, `'${names.kebab}'`)}
    ${call}
  });
});
`,
  };
}

/** The job of a Workers project, where Cloudflare Queues deliver and cron triggers schedule. */
function workersJob(names: DerivedNames, fields: SchematicOptions['fields']): string {
  const members =
    fields === undefined
      ? "  /** Replace with the job's real payload. */\n  readonly id: string;"
      : fieldInterfaceMembers(fields);
  return `import type { IJob } from '@setu-ts/common';

/** The name this job is queued under. */
export const ${names.screaming}_JOB = '${names.kebab}';

/** The payload this job accepts. */
export interface ${names.pascal}JobData {
${members}
}

/**
 * Runs the ${names.kebab} job.
 *
 * Cloudflare Queues deliver jobs to a Worker. Nothing runs this one until a plugin
 * registers it. Add this one to \`plugins\` in \`setu.config.ts\`:
 *
 * \`\`\`typescript
 * {
 *   name: '${names.kebab}-job',
 *   version: '1.0.0',
 *   dependencies: [CAPABILITIES.QUEUE],
 *   register(ctx) {
 *     const queue = ctx.services.get(CAPABILITIES.QUEUE);
 *     queue.process<${names.pascal}JobData>(${names.screaming}_JOB, run${names.pascal}Job);
 *   },
 * }
 * \`\`\`
 *
 * It needs two more things:
 *
 * - \`CloudflarePlugin({ env, queue: { binding: 'JOBS', deadLetterQueue: 'JOBS_DLQ' } })\`, with
 *   both queues in \`wrangler.toml\`.
 * - The \`queue\` export in \`src/index.ts\`; the comment in \`wrangler.toml\` shows it.
 *
 * Queue one with \`queue.add(${names.screaming}_JOB, data)\`. To run work on a schedule, use the
 * \`scheduled\` export and a cron trigger instead; \`wrangler.toml\` shows both.
 *
 * @param job - The delivered job
 */
export async function run${names.pascal}Job(job: IJob<${names.pascal}JobData>): Promise<void> {
  // Replace with the job's real work.
  await Promise.resolve(job.data);
}
`;
}
