/** Domain-module schematic for both application styles. @module */
import type { DerivedNames, GeneratedFile, SchematicOptions } from './registry.ts';
import { generatorMode } from '../utils/generator-mode.ts';
import { MODULES_DIR } from '../utils/module-scanner.ts';
import { renderModuleBarrel } from './module-barrel.ts';
import {
  renderClassModuleIndex,
  renderFunctionalModuleBarrel,
  renderFunctionalModuleIndex,
} from '../seams/modules.ts';
import { moduleService, moduleRoutes, moduleSchemas, moduleController } from './module-files.ts';
import {
  renderModuleTest,
  renderModuleE2e,
  renderTestServer,
  APP_SUPPORT_PATH,
  renderTestAppSupport,
} from './test-harness.ts';
import { assertDistinctIdentifiers } from '../utils/template-identifiers.ts';
import { API_REQUIRES_PAGE, generateFullStackModule } from './module-full-stack.ts';

function classModule(names: DerivedNames): string {
  return `import { Module } from '@setu-ts/decorator-plugin';

import { ${names.pascal}Controller } from './${names.kebab}.controller.ts';
import { ${names.pascal}Service } from './${names.kebab}.service.ts';

/**
 * The ${names.kebab} module.
 *
 * \`setu g controller … --module ${names.kebab}\` and \`setu g service … --module ${names.kebab}\`
 * append to these arrays while they are plain array literals; anything else is
 * left as you wrote it. Importing another module activates its controllers and
 * providers too.
 */
@Module({
  controllers: [${names.pascal}Controller],
  providers: [${names.pascal}Service],
})
export class ${names.pascal}Module {}
`;
}

/** The renderer has no time-dependent output; schematic callers may still supply their clock. */
type ModuleOptions = Omit<SchematicOptions, 'now'> & Partial<Pick<SchematicOptions, 'now'>>;

/** Generates the feature files and its managed activation barrel. */
export function generateModule(
  names: DerivedNames,
  options: ModuleOptions,
): readonly GeneratedFile[] {
  const classBased = generatorMode(options.plugins) === 'class-based';
  if (options.api === true && options.page !== true) throw new Error(API_REQUIRES_PAGE);
  if (options.page === true && (!options.plugins.has('react-router-plugin') || classBased)) {
    throw new Error('--page needs a functional full-stack project (react-router-plugin).');
  }
  // Full-stack pages and optional API controllers share a request-bound service.
  if (options.plugins.has('react-router-plugin') && !classBased)
    return assertDistinctIdentifiers(
      generateFullStackModule(names, {
        runtime: options.runtime,
        ...(options.modules === undefined ? {} : { modules: options.modules }),
        ...(options.page === undefined ? {} : { page: options.page }),
        ...(options.api === undefined ? {} : { api: options.api }),
        ...(options.fields === undefined ? {} : { fields: options.fields }),
        database: options.plugins.has('database-plugin'),
      }),
    );
  const dir = `${MODULES_DIR}/${names.kebab}`;
  const validation = options.plugins.has('validation-plugin');
  const exceptions = options.plugins.has('exceptions');
  const files: GeneratedFile[] = [
    {
      path: `${dir}/${names.kebab}.service.ts`,
      contents: moduleService(names, validation, classBased),
    },
    {
      path: `${dir}/${names.kebab}.controller.ts`,
      contents: classBased
        ? moduleController(names, validation, exceptions)
        : moduleRoutes(names, validation, exceptions),
    },
    ...(classBased
      ? [{ path: `${dir}/${names.kebab}.module.ts`, contents: classModule(names) }]
      : []),
    {
      path: `${dir}/index.ts`,
      contents: classBased
        ? renderClassModuleIndex(names, { controller: [names.kebab] })
        : renderFunctionalModuleIndex(names, { controller: [names.kebab] }),
      managed: true,
    },
    {
      path: `${MODULES_DIR}/index.ts`,
      managed: true,
      contents: classBased
        ? renderModuleBarrel([...(options.modules ?? []), names.kebab], options.legacyModules)
        : renderFunctionalModuleBarrel([...(options.modules ?? []), names.kebab]),
    },
    ...(validation
      ? [
          {
            path: `${dir}/${names.kebab}.schemas.ts`,
            contents: moduleSchemas(names, options.fields),
          },
        ]
      : []),
  ];
  files.push(
    {
      path: `${dir}/${names.kebab}.test.ts`,
      contents: renderModuleTest(names, options.runtime, options.fields),
    },
    {
      path: `${dir}/${names.kebab}.e2e.test.ts`,
      contents: renderModuleE2e(
        names,
        options.runtime,
        validation,
        options.plugins.has('openapi-plugin'),
        options.fields,
      ),
    },
    { path: 'test/support/server.ts', managed: true, contents: renderTestServer(options.runtime) },
    // Written once: the generated module test imports createTestApplication from
    // it, so a later `setu add` keeps every test offline with one edit (D3).
    // A Workers project's tests boot the Worker instead and take no such file.
    ...(options.runtime === 'cloudflare-workers'
      ? []
      : [
          {
            path: APP_SUPPORT_PATH,
            createOnly: true,
            contents: renderTestAppSupport(options.plugins.has('database-plugin')),
          },
        ]),
  );
  return assertDistinctIdentifiers(files);
}
