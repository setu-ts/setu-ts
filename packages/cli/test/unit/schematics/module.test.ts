import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateModule } from '../../../src/schematics/module.ts';
import { moduleService, moduleSchemas } from '../../../src/schematics/module-files.ts';
import { deriveNames } from '../../../src/utils/names.ts';
import { parseFields } from '../../../src/utils/fields.ts';
import { options, gateOf, typeCheckVirtual } from './_shared.ts';
import defaults from '../../fixtures/fields-default-output.json' with { type: 'json' };

/** The repository root, from this file rather than the working directory. */
const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));

describe('generateModule', () => {
  const names = deriveNames('invoices');
  for (const style of ['functional', 'class-based'] as const) {
    for (const [validation, exceptions] of [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ] as const) {
      it(`${style} emits a complete feature with validation=${validation} exceptions=${exceptions}`, () => {
        const plugins = [
          ...(style === 'class-based' ? ['decorator-plugin', 'di-plugin'] : []),
          ...(validation ? ['validation-plugin', 'openapi-plugin'] : []),
          ...(exceptions ? ['exceptions'] : []),
        ];
        const files = generateModule(names, options(plugins, ['zebra', 'billing']));
        const source = (name: string): string =>
          files.find((file) => file.path === `src/modules/invoices/${name}`)!.contents;
        expect(gateOf('module')).toBeUndefined();
        expect(source('invoices.service.ts')).toContain('isolate: other isolates do not see it');
        expect(source('invoices.service.ts')).not.toContain('process restarts');
        expect(files.some((file) => file.path.startsWith('src/controllers/'))).toBe(false);
        expect(files.map((file) => file.path)).toEqual(
          expect.arrayContaining([
            'src/modules/invoices/invoices.service.ts',
            'src/modules/invoices/index.ts',
            'src/modules/index.ts',
            'src/modules/invoices/invoices.test.ts',
            'src/modules/invoices/invoices.e2e.test.ts',
            'test/support/server.ts',
          ]),
        );
        expect(files.some((file) => file.path.endsWith('.schemas.ts'))).toBe(validation);
        const routes = source('invoices.controller.ts');
        expect(routes).toContain("'/invoices'");
        expect(routes).toContain('status(201)');
        // A missing record answers in the application's error format: thrown
        // through `errorHandler` when `exceptions` is installed, otherwise the
        // kernel's own `{ error, detail }` shape — never a hand-rolled body.
        const missing = 'Invoice not found.';
        if (exceptions) {
          expect(routes).toContain("import { notFound } from '@setu-ts/exceptions';");
          expect(routes.match(/throw notFound\('Invoice not found\.'\);/g)).toHaveLength(3);
        } else {
          expect(routes).not.toContain('@setu-ts/exceptions');
          expect(
            routes.split(`.status(404).json({ error: 'Not Found', detail: '${missing}' })`),
          ).toHaveLength(4);
        }
        // The caller's id is not echoed into the detail (V10-35).
        expect(routes).not.toContain('${id}');
        expect(routes).not.toContain("json({ message: 'Not found' })");
        expect(routes).not.toMatch(/\bas\s+(?:z\.|Record|Create|Update|List)/);
        if (validation) {
          const schemas = source('invoices.schemas.ts');
          for (const name of [
            'CreateInvoiceBody',
            'UpdateInvoiceBody',
            'ListInvoicesQuery',
            'InvoiceParams',
            'InvoiceResponse',
            'InvoiceListResponse',
          ]) {
            expect(schemas).toContain(`export const ${name}`);
            expect(schemas).toContain(`export type ${name} = z.infer<typeof ${name}>`);
          }
          expect(schemas).toContain('z.coerce.number()');
          if (style === 'functional') {
            expect(routes).toContain('.value(ctx)');
            expect(routes).toContain('schema: { response:');
            expect(routes).toContain("404: { description: 'Invoice not found.' }");
          } else {
            for (const decorator of [
              '@ValidateBody',
              '@ValidateQuery',
              '@ValidateParams',
              '@ApiResponse',
              '@Params(Body<CreateInvoiceBody>()',
            ])
              expect(routes).toContain(decorator);
          }
        } else {
          expect(routes).not.toContain('@setu-ts/validation-plugin');
          expect(routes).toContain('limit: pageNumber(');
        }
        const service = source('invoices.service.ts');
        expect(service).toContain('crypto.randomUUID()');
        expect(service).toContain('new Map');
        expect(service).toContain('repository');
        const test = source('invoices.test.ts');
        expect(test).toContain(
          "import { createTestApplication } from '../../../test/support/app.ts';",
        );
        expect(test).toContain('const app = await createTestApplication();');
        expect(test).toContain('Array.isArray');
        expect(test).not.toContain('toEqual([])');
        // Every non-Workers generated test builds the app through the one
        // app-owned helper (V12-70); a Workers project takes no such file.
        const helper = files.find((file) => file.path === 'test/support/app.ts');
        expect(helper?.createOnly).toBe(true);
        expect(helper?.contents).toContain('createTestApplication');
        const barrel = files.find((file) => file.path === 'src/modules/index.ts')!.contents;
        if (style === 'functional') {
          expect(source('index.ts')).toContain('registerInvoicesModule');
          expect(source('index.ts')).not.toContain('export *');
          expect(barrel).toContain('registerBillingModule(router, services)');
        } else {
          expect(source('invoices.module.ts')).toContain('providers: [InvoicesService]');
          expect(source('index.ts')).toContain('export { InvoicesModule }');
          expect(service).toContain("@Injectable({ token: 'invoices-service' })");
          expect(routes).toContain("@Inject('invoices-service')");
          expect(barrel).toContain('BillingModule');
        }
      });
    }
  }
  it('emits Workers tests that boot the real Worker in either style', () => {
    for (const plugins of [[], ['decorator-plugin', 'validation-plugin']]) {
      const files = generateModule(names, { ...options(plugins), runtime: 'cloudflare-workers' });
      const contentsOf = (path: string): string =>
        files.find((file) => file.path === path)!.contents;
      expect(files.map((file) => file.path)).toEqual(
        expect.arrayContaining([
          'src/modules/invoices/invoices.test.ts',
          'src/modules/invoices/invoices.e2e.test.ts',
          'test/support/server.ts',
        ]),
      );
      const test = contentsOf('src/modules/invoices/invoices.test.ts');
      expect(test).toContain("import { startTestServer } from '../../../test/support/server.ts';");
      expect(test).toContain("await fetch(server.baseUrl + '/invoices')");
      expect(test).not.toContain('createTestApp');
      expect(test).toContain("from 'node:test'");
      // Workers output is unchanged by the offline-test helper (V12-70).
      expect(files.some((file) => file.path === 'test/support/app.ts')).toBe(false);
      const server = files.find((file) => file.path === 'test/support/server.ts')!;
      expect(server.managed).toBe(true);
      expect(server.contents).toContain('createTestHarness');
      expect(contentsOf('src/modules/invoices/invoices.e2e.test.ts')).toContain('startTestServer');
    }
  });
  it('keeps activation idempotent and accepts old custom schematic options', () => {
    for (const plugins of [[], ['decorator-plugin']]) {
      const files = generateModule(names, {
        runtime: 'node',
        plugins: new Set(plugins),
        now: () => 0,
      });
      const duplicate = generateModule(names, {
        ...options(plugins, ['invoices']),
        runtime: 'node',
      });
      expect(files.find((file) => file.path === 'src/modules/index.ts')?.contents).toBe(
        duplicate.find((file) => file.path === 'src/modules/index.ts')?.contents,
      );
    }
  });
});

describe('module update applies every field', () => {
  const names = deriveNames('invoices');
  for (const style of ['functional', 'class-based'] as const) {
    it(`${style} validation service merges the whole body, not just name`, () => {
      const source = moduleService(names, true, style === 'class-based');
      expect(source).toContain('Object.assign({}, current, body, { id })');
      expect(source).not.toContain('?? current.name');
    });
  }

  it('keeps the spread merge when validation is absent', () => {
    for (const classBased of [false, true]) {
      const source = moduleService(names, false, classBased);
      expect(source).toContain('{ ...current, ...body, id }');
      expect(source).not.toContain('Object.assign');
    }
  });

  it('type-checks a validation service whose schema gained a second field', () => {
    for (const style of ['functional', 'class-based'] as const) {
      const classBased = style === 'class-based';
      const service = moduleService(names, true, classBased);
      const schemas = moduleSchemas(names).replace(
        'z.object({ name: z.string().min(1).max(200) })',
        'z.object({ name: z.string().min(1).max(200), price: z.number() })',
      );
      const virtual = new Map<string, string>([
        ['/app/src/modules/invoices/invoices.service.ts', service],
        ['/app/src/modules/invoices/invoices.schemas.ts', schemas],
      ]);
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
      const errors = ts
        .getPreEmitDiagnostics(program)
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
      expect(errors, style).toEqual([]);
    }
  });

  it('runtime: an update keeps the other fields, a list counts all records and a delete removes one', async () => {
    const source = moduleService(names, true, false);
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod: {
      createInvoice: (body: Record<string, unknown>) => Promise<{ id: string }>;
      listInvoices: (query: {
        limit: number;
        offset: number;
      }) => Promise<{ items: unknown[]; total: number }>;
      deleteInvoice: (id: string) => Promise<boolean>;
      updateInvoice: (
        id: string,
        body: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>;
    } = await import(`data:text/javascript,${encodeURIComponent(js)}`);
    const created = await mod.createInvoice({ name: 'a', price: 1 });
    const updated = await mod.updateInvoice(created.id, { price: 2 });
    expect(updated['price']).toBe(2);
    expect(updated['name']).toBe('a');
    await mod.createInvoice({ name: 'b', price: 1 });
    expect(await mod.listInvoices({ limit: 1, offset: 1 })).toMatchObject({
      items: [{ name: 'b' }],
      total: 2,
    });
    expect(await mod.deleteInvoice(created.id)).toBe(true);
    expect(await mod.deleteInvoice(created.id)).toBe(false);
  });
});

describe('moduleService signature width', () => {
  // M140d review: a top-level signature was measured at a class method's indent, so
  // one of 99–100 columns wrapped and Prettier joined it back. Names chosen so the
  // functional `list`/`create` signatures land on either side of the 100 limit.
  it('renders every signature as Prettier would, for both styles and boundary names', async () => {
    const prettier = await import('prettier');
    const { moduleService } = await import('../../../src/schematics/module-files.ts');
    const { PRETTIER_OPTIONS } = await import('../../../src/templates/npm-tooling.ts');
    for (const raw of ['subscriptions', 'notifications', 'notification-logs', 'products', 'a']) {
      for (const validation of [true, false]) {
        for (const classBased of [false, true]) {
          const source = moduleService(deriveNames(raw), validation, classBased);
          const formatted = await prettier.format(source, {
            ...PRETTIER_OPTIONS,
            parser: 'typescript',
          });
          const signatures = (text: string): string[] =>
            text
              .split('\n')
              .filter((line) =>
                /^\s*(export function |list|get|create|update|delete)\w*\(/.test(line),
              );
          expect(
            signatures(source),
            `${raw} validation=${validation} classBased=${classBased}`,
          ).toEqual(signatures(formatted));
        }
      }
    }
  });
});

describe('module --fields', () => {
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

  for (const style of ['functional', 'class-based'] as const) {
    it(`${style} validation schemas list the fields, Update and Response unchanged`, () => {
      const plugins = [
        'common',
        'validation-plugin',
        ...(style === 'class-based' ? ['decorator-plugin', 'di-plugin'] : []),
      ];
      const files = generateModule(names, { ...options(plugins), fields });
      const schemas = files.find((f) => f.path.endsWith('products.schemas.ts'))!.contents;
      expect(schemas).toContain(
        'z.object({ title: z.string().min(1).max(200), price: z.number(), active: z.boolean().nullish() })',
      );
      expect(schemas).toContain('UpdateProductBody = CreateProductBody.partial()');
      expect(schemas).toContain('ProductResponse = CreateProductBody.extend({ id: z.string() })');
      expect(schemas).not.toContain('name: z.string()');
      for (const id of ['Product', 'ProductList', 'CreateProduct', 'UpdateProduct'])
        expect(schemas.split(`id: '${id}'`), id).toHaveLength(2);
    });
  }

  it.each(['note:string?,count:number?', 'count:number?', 'flag:boolean?'])(
    'with every field optional (%s) the e2e posts a body the schema refuses',
    async (value) => {
      const all = parseFields(value);
      if ('message' in all) throw new Error(all.message);
      const files = generateModule(names, {
        ...nodeOptions(['common', 'validation-plugin']),
        fields: all.fields,
      });
      const e2e = files.find((f) => f.path.endsWith('products.e2e.test.ts'))!.contents;
      const body = /const invalid = await fetch\([^]*?body: ([^\n]*),\n/.exec(e2e)?.[1];
      expect(body).toBeDefined();
      expect(body).not.toBe("'{}'");
      const schemas = files.find((f) => f.path.endsWith('products.schemas.ts'))!.contents;
      const source = ts.transpileModule(schemas.replace("import { z } from 'zod';", ''), {
        compilerOptions: { module: ts.ModuleKind.ESNext },
      }).outputText;
      const loaded: Record<string, { safeParse: (input: unknown) => { success: boolean } }> =
        await import(
          `data:text/javascript,${encodeURIComponent("import { z } from '" + import.meta.resolve('zod') + "';\n" + source + '\nexport const invalidBody = ' + body + ';')}`
        );
      const create = loaded['CreateProductBody']!;
      // `{}` would pass; the posted body is refused, so the generated 400 holds.
      expect(create.safeParse({}).success).toBe(true);
      expect(create.safeParse(JSON.parse(String(loaded['invalidBody'] as unknown))).success).toBe(
        false,
      );
    },
  );

  it('without validation the service keeps Record<string, unknown> and the test posts the required fields', () => {
    const files = generateModule(names, { ...options(['common']), fields });
    const service = files.find((f) => f.path.endsWith('products.service.ts'))!.contents;
    expect(service).toContain('Record<string, unknown>');
    const test = files.find((f) => f.path.endsWith('products.test.ts'))!.contents;
    expect(test).toContain("{ title: 'Example', price: 1 }");
    expect(test).not.toContain("{ name: 'Example' }");
    expect(test).toContain('record.title');
  });

  it('type-checks a validation module with fields under strict + exactOptionalPropertyTypes', () => {
    for (const classBased of [false, true]) {
      const virtual = new Map<string, string>([
        ['/app/src/modules/products/products.service.ts', moduleService(names, true, classBased)],
        ['/app/src/modules/products/products.schemas.ts', moduleSchemas(names, fields)],
      ]);
      expect(typeCheckVirtual(virtual), `classBased=${classBased}`).toEqual([]);
    }
  });

  it('is byte-identical to the default without --fields (functional, class-based, no-validation)', () => {
    expect(
      generateModule(
        names,
        nodeOptions(['common', 'validation-plugin', 'exceptions', 'openapi-plugin']),
      ),
    ).toEqual(defaults['module-rest-functional']);
    expect(
      generateModule(
        names,
        nodeOptions(['common', 'decorator-plugin', 'di-plugin', 'validation-plugin', 'exceptions']),
      ),
    ).toEqual(defaults['module-class-based']);
    expect(generateModule(names, nodeOptions(['common', 'exceptions']))).toEqual(
      defaults['module-rest-no-validation'],
    );
  });
});
