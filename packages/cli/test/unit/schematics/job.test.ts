import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deriveNames } from '../../../src/utils/names.ts';
import { generateJob } from '../../../src/schematics/job.ts';
import { JOBS_SEAM } from '../../../src/seams/jobs.ts';
import { readArtifactNames } from '../../../src/utils/artifact-scanner.ts';
import { parseFields } from '../../../src/utils/fields.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { assertSeamContract, options } from './_shared.ts';
import defaults from '../../fixtures/fields-default-output.json' with { type: 'json' };

/** The repository root, from this file rather than the working directory. */
const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));

/** What the type checker says about the given files of a project at `/app`. */
function typeErrors(virtual: ReadonlyMap<string, string>): string[] {
  const configured = ts.readConfigFile(resolve(ROOT, 'tsconfig.check.json'), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configured.config, ts.sys, ROOT);
  const compilerOptions: ts.CompilerOptions = {
    ...parsed.options,
    composite: false,
    isolatedDeclarations: false,
    declaration: false,
    declarationMap: false,
    noEmit: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    paths: {
      ...Object.fromEntries(
        Object.entries(parsed.options.paths ?? {}).map(([key, paths]) => [
          key,
          paths.map((path) => resolve(ROOT, path)),
        ]),
      ),
      '*': [resolve(ROOT, 'node_modules/*')],
    },
    typeRoots: [
      resolve(ROOT, 'node_modules/@types'),
      resolve(ROOT, 'packages/runtime/node_modules/@types'),
    ],
    types: ['node', 'deno'],
  };
  const host = ts.createCompilerHost(compilerOptions);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (path) => virtual.get(path) ?? readFile(path);
  host.fileExists = (path) => virtual.has(path) || fileExists(path);
  host.directoryExists = (path) =>
    path === '/app' || path.startsWith('/app/') || ts.sys.directoryExists(path);
  host.getSourceFile = (path, languageVersion) => {
    const source = host.readFile(path);
    return source === undefined
      ? undefined
      : ts.createSourceFile(path, source, languageVersion, true);
  };
  const program = ts.createProgram([...virtual.keys()], compilerOptions, host);
  return ts
    .getPreEmitDiagnostics(program)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
}

describe('job schematic', () => {
  it.each([
    { runtime: 'node', plugins: ['common'] },
    { runtime: 'node', plugins: ['common', 'queue-plugin'] },
    { runtime: 'node', plugins: ['common', 'decorator-plugin', 'di-plugin', 'queue-plugin'] },
    { runtime: 'cloudflare-workers', plugins: ['common'] },
  ] as const)(
    'writes a test that compiles against the job it is for ($runtime, $plugins)',
    ({ runtime, plugins }) => {
      const generated = generateJob(deriveNames('order-item'), {
        ...options(plugins),
        runtime,
      });
      const sources = generated.filter((file) => file.path.includes('order-item'));
      expect(sources).toHaveLength(2);
      expect(
        typeErrors(new Map(sources.map((file) => [`/app/${file.path}`, file.contents]))),
      ).toEqual([]);
    },
    30_000,
  );

  it('emits a functional queue processor factory and managed barrel with queue installed', () => {
    const files = generateJob(deriveNames('widget'), options(['queue-plugin']));
    expect(files.map((file) => file.path)).toEqual([
      'src/jobs/widget.job.ts',
      'src/jobs/index.ts',
      'src/jobs/widget.job.test.ts',
    ]);
    expect(files[0]!.contents).toContain(
      'createWidgetJobProcessor(\n  services: IServiceRegistry,\n): QueueProcessorDefinition<WidgetJobData>',
    );
    expect(files[0]!.contents).toContain("WIDGET_JOB = 'widget'");
    expect(files[0]!.contents).toContain('async processor(job)');
    expect(files[1]!.contents).toContain('createWidgetJobProcessor');
    expect(files[1]!.managed).toBe(true);
    assertSeamContract('job', 'widget', ['zebra', 'alpha'], { plugins: ['queue-plugin'] });
  });
  const files = generateJob(deriveNames('order-item'), options());
  const [file] = files;

  it('emits the job and its test', () => {
    expect(files.map((file) => file.path)).toEqual([
      'src/jobs/order-item.job.ts',
      'src/jobs/order-item.job.test.ts',
    ]);
  });

  it('emits it at src/jobs/order-item.job.ts', () => {
    expect(file.path).toBe('src/jobs/order-item.job.ts');
  });

  it('declares the job name constant and handler', () => {
    expect(file.contents).toContain("export const ORDER_ITEM_JOB = 'order-item';");
    expect(file.contents).toContain('export async function runOrderItemJob');
  });

  it('declares the payload type the handler accepts', () => {
    expect(file.contents).toContain('export interface OrderItemJobData');
  });

  it('writes a test that runs the handler with an example payload', () => {
    const test = files[1]!;
    expect(test.path).toBe('src/jobs/order-item.job.test.ts');
    expect(test.contents).toContain(
      "import { ORDER_ITEM_JOB, runOrderItemJob } from './order-item.job.ts';",
    );
    expect(test.contents).toContain("await runOrderItemJob({ id: 'example' });");
    expect(test.contents).toContain("expect(ORDER_ITEM_JOB).toEqual('order-item');");
  });

  it('names the declarative registration sites, not a plugin register body', () => {
    // A capability resolved inside another plugin's `register` may not exist yet;
    // the queue and scheduler options are the registration sites both plugins own.
    // The processor's payload is cast at the boundary: `job.data` is unknown
    // inside `QueuePlugin({ processors })`, so the example compiles.
    expect(file.contents).toContain('QueuePlugin({');
    expect(file.contents).toContain('name: ORDER_ITEM_JOB,');
    expect(file.contents).toContain(
      'processor: (job) => runOrderItemJob(job.data as OrderItemJobData),',
    );
    expect(file.contents).toContain(
      '`setu add queue` lists the exported `createOrderItemJobProcessor` factory',
    );
    expect(file.contents).toContain('SchedulerPlugin({');
    expect(file.contents).toContain("trigger: 'cron',");
    expect(file.contents).toContain("} from './src/jobs/order-item.job.ts';");
    expect(file.contents).not.toContain('natural home');
    expect(file.contents).toContain('`SchedulerPlugin` is unavailable on Cloudflare Workers');
  });
});

describe('standalone job shares the queue processor shape', () => {
  const names = deriveNames('order-item');
  const standalone = generateJob(names, options())[0]!.contents;

  it('exports the processor factory and imports nothing from queue-plugin', () => {
    expect(standalone).toContain('export function createOrderItemJobProcessor(');
    expect(standalone).toContain('async processor(job)');
    expect(standalone).toContain('await runOrderItemJob(job.data);');
    expect(standalone).not.toContain('@setu-ts/queue-plugin');
    expect(standalone).toContain("import type { IJob, IServiceRegistry } from '@setu-ts/common';");
  });

  it('is admitted as a job artifact by the scanner once queue-plugin is installed', async () => {
    const fs = createFakeFs({ '/app/src/jobs/order-item.job.ts': standalone });
    const scan = await readArtifactNames(fs, '/app', JOBS_SEAM);
    expect(scan.names).toContain('order-item');
    expect(scan.skipped).toEqual([]);
  });

  it('type-checks: the factory result is a QueueProcessorDefinition<OrderItemJobData> and a QueueProcessorEntry', () => {
    const assignment = `import { createOrderItemJobProcessor } from './src/jobs/order-item.job.ts';
import type { OrderItemJobData } from './src/jobs/order-item.job.ts';
import type { IServiceRegistry } from '@setu-ts/common';
import type { QueueProcessorDefinition, QueueProcessorEntry } from '@setu-ts/queue-plugin';
declare const services: IServiceRegistry;
export const definition: QueueProcessorDefinition<OrderItemJobData> =
  createOrderItemJobProcessor(services);
// What \`src/jobs/index.ts\` does once \`setu add queue\` lists the factory.
export const listed: readonly QueueProcessorEntry[] = [createOrderItemJobProcessor];
`;
    const virtual = new Map<string, string>([
      ['/app/src/jobs/order-item.job.ts', standalone],
      ['/app/assign.ts', assignment],
    ]);
    expect(typeErrors(virtual)).toEqual([]);
  });

  it('leaves the queue-installed output byte-identical (negative control)', () => {
    const files = generateJob(deriveNames('widget'), options(['queue-plugin']));
    expect(files[0]!.contents).toBe(`import type { IServiceRegistry } from '@setu-ts/common';
import type { QueueProcessorDefinition } from '@setu-ts/queue-plugin';

/** Name the queue address this job consumes. */
export const WIDGET_JOB = 'widget';

/** Payload accepted by the widget job. */
export interface WidgetJobData {
  readonly id: string;
}

/** Builds the processor at onInit, after every plugin has registered its services. */
export function createWidgetJobProcessor(
  services: IServiceRegistry,
): QueueProcessorDefinition<WidgetJobData> {
  // Resolve dependencies from services here, before processing begins.
  void services;
  return {
    name: WIDGET_JOB,
    async processor(job): Promise<void> {
      // Replace with the job's real work.
      await Promise.resolve(job.data.id);
    },
  };
}
`);
  });
});

describe('job on Cloudflare Workers', () => {
  it('emits only the delivered-job function, with no processor factory', () => {
    const files = generateJob(deriveNames('widget'), {
      runtime: 'cloudflare-workers',
      plugins: new Set(['common']),
      now: () => 0,
      modules: [],
      artifacts: {},
    });
    expect(files.map((file) => file.path)).toEqual([
      'src/jobs/widget.job.ts',
      'src/jobs/widget.job.test.ts',
    ]);
    expect(files[0]!.contents).toContain('export async function runWidgetJob');
    expect(files[0]!.contents).not.toContain('JobProcessor');
    expect(files[1]!.contents).toContain(
      "await runWidgetJob({\n      id: 'example',\n      name: WIDGET_JOB,",
    );
  });
});

describe('job --fields', () => {
  const names = deriveNames('products');
  const parsed = parseFields('title:string,price:number,active:boolean?');
  if ('message' in parsed) throw new Error(parsed.message);
  const fields = parsed.fields;
  const nodeOptions = (plugins: readonly string[]) => ({
    runtime: 'node' as const,
    plugins: new Set(plugins),
    now: () => 0,
    modules: [],
    artifacts: {},
  });
  const shapes: readonly (readonly [string, readonly string[]])[] = [
    ['standalone', ['common']],
    ['queue', ['common', 'queue-plugin']],
    ['class-based', ['common', 'decorator-plugin', 'di-plugin', 'queue-plugin']],
  ];

  for (const [label, plugins] of shapes) {
    it(`${label} payload interface lists exactly the fields`, () => {
      const files = generateJob(names, { ...options(plugins), fields });
      const artifact = files.find(
        (f) => f.path.endsWith('.job.ts') || f.path.endsWith('.ingress.ts'),
      )!;
      expect(artifact.contents).toContain('readonly title: string;');
      expect(artifact.contents).toContain('readonly price: number;');
      expect(artifact.contents).toContain('readonly active?: boolean;');
      expect(artifact.contents).not.toContain('readonly id: string;');
    });
  }

  it('standalone example payload uses the required fields', () => {
    const files = generateJob(names, { ...options(['common']), fields });
    expect(files[0]!.contents).toContain("runProductsJob({ title: 'Example', price: 1 })");
  });

  it('is byte-identical to the default without --fields in every shape', () => {
    expect(generateJob(names, nodeOptions(['common']))).toEqual(defaults['job-standalone']);
    expect(generateJob(names, nodeOptions(['common', 'queue-plugin']))).toEqual(
      defaults['job-queue'],
    );
    expect(
      generateJob(names, nodeOptions(['common', 'decorator-plugin', 'di-plugin', 'queue-plugin'])),
    ).toEqual(defaults['job-class-based']);
  });
});
