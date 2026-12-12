import { describe, expect, it } from 'vitest';

import {
  moduleActive,
  moduleDeclarationFindings,
  moduleSymbol,
  withoutImports,
} from '../../src/diagnostics/modules.ts';
import { createConfigParseBudget } from '../../src/diagnostics/config-ast.ts';
import { diagnoseProject } from '../../src/diagnostics/diagnose.ts';
import { readSilence } from '../../src/diagnostics/silence.ts';
import { scanModules } from '../../src/utils/module-scanner.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

describe('module activation', () => {
  it('names the registrar or the module class by mode', () => {
    expect(moduleSymbol('order-book', 'functional')).toBe('registerOrderBookModule');
    expect(moduleSymbol('order-book', 'class-based')).toBe('OrderBookModule');
  });

  it('counts a functional registrar only when it is called', () => {
    const imported = "import { registerOrdersModule } from './orders/index.ts';\n";
    expect(
      moduleActive(
        `${imported}registerOrdersModule(router, services);\n`,
        'registerOrdersModule',
        'functional',
      ),
    ).toBe(true);
    expect(moduleActive(imported, 'registerOrdersModule', 'functional')).toBe(false);
    expect(
      moduleActive(
        `${imported}export { registerOrdersModule };\n`,
        'registerOrdersModule',
        'functional',
      ),
    ).toBe(false);
  });

  it('counts a class only as an element of MODULES', () => {
    const imported = "import { OrdersModule } from './orders/orders.module.ts';\n";
    expect(
      moduleActive(
        `${imported}export const MODULES = [OrdersModule];\n`,
        'OrdersModule',
        'class-based',
      ),
    ).toBe(true);
    expect(
      moduleActive(
        `${imported}export const MODULES = [];\nconst other = [OrdersModule];\n`,
        'OrdersModule',
        'class-based',
      ),
    ).toBe(false);
    expect(
      moduleActive(`${imported}const other = [OrdersModule];\n`, 'OrdersModule', 'class-based'),
    ).toBe(false);
  });

  it('examines a repeated MODULES name before one assignment only once', () => {
    expect(
      moduleActive('export const MODULES MODULES = [OrdersModule];', 'OrdersModule', 'class-based'),
    ).toBe(true);
  });

  it('treats an unterminated MODULES list as inactive', () => {
    expect(
      moduleActive('export const MODULES = [OrdersModule', 'OrdersModule', 'class-based'),
    ).toBe(false);
  });

  it('treats a MODULES assignment that is not a list as inactive', () => {
    expect(
      moduleActive('export const MODULES = OrdersModule;', 'OrdersModule', 'class-based'),
    ).toBe(false);
  });

  it('treats a mention inside a string or comment as inactive', () => {
    expect(
      moduleActive('// registerOrdersModule(router)\n', 'registerOrdersModule', 'functional'),
    ).toBe(false);
    expect(
      moduleActive(
        "const s = 'registerOrdersModule(router)';\n",
        'registerOrdersModule',
        'functional',
      ),
    ).toBe(false);
  });

  it('treats source it cannot classify as inactive', () => {
    expect(
      moduleActive(
        'const s = globalThis;\nregisterOrdersModule(router);\n',
        'registerOrdersModule',
        'functional',
      ),
    ).toBe(false);
    expect(withoutImports(undefined)).toBeUndefined();
  });
});

describe('withoutImports without semicolons (M131c review)', () => {
  it.each([
    [
      "import './polyfill'\nregisterModules(app.router)\nconst b = Array.from(c)",
      'side-effect import',
    ],
    [
      'const u = import.meta.url\nregisterModules(app.router)\nconst b = Array.from(c)',
      'import.meta',
    ],
    [
      "const m = import('./m')\nregisterModules(app.router)\nconst b = Array.from(c)",
      'dynamic import',
    ],
  ])('keeps the code after a %s that has no from', (code) => {
    expect(withoutImports(code)).toContain('registerModules(app.router)');
  });

  it('still drops declarations without semicolons', () => {
    const code =
      "import { registerModules } from './src/modules/index.ts'\nimport type { X } from './x'\nimport * as y from './y'\nconst z = 1";
    const kept = withoutImports(code)!;
    expect(kept).not.toContain('registerModules');
    expect(kept).not.toContain('X');
    expect(kept).not.toContain('* as y');
    expect(kept).toContain('const z = 1');
  });
});

describe('functional module candidates', () => {
  it('keeps controller, other-controller and page-only modules whose index is missing', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.controller.ts': 'export function registerOrdersRoutes() {}',
      '/app/src/modules/inventory/other.controller.ts': 'export function registerOtherRoutes() {}',
      '/app/src/modules/products/products.token.ts': 'export const PRODUCTS = Symbol();',
      '/app/src/modules/products/products.service.ts': 'export class ProductsService {}',
    });
    expect(await scanModules(fs, '/app', 'functional')).toMatchObject({
      names: ['inventory', 'orders', 'products'],
      indexMissing: ['inventory', 'orders', 'products'],
      skipped: [],
    });
  });

  it('leaves class-based module discovery unchanged', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': 'export class OrdersModule {}',
    });
    expect(await scanModules(fs, '/app', 'class-based')).toEqual({
      names: ['orders'],
      skipped: [],
      rejected: [],
      indexMissing: [],
    });
  });
});

describe('module declaration missing (setu.E020)', () => {
  /** A valid, exported, unlisted service padded with a comment to `size` bytes. */
  const hugeService = (size: number): string => {
    const source = `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.huge-service' })
export class HugeService {}
`;
    return `${source}// ${'x'.repeat(Math.max(0, size - source.length - 4))}\n`;
  };
  const service = `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.x-service' })
export class XService {
  describe(): string {
    return 'x';
  }
}
`;
  const controller = `import { Controller } from '@setu-ts/decorator-plugin';
@Controller('/orders/x')
export class XController {}
`;
  const declaration = (providers: string, controllers = '[]'): string =>
    `import { Module } from '@setu-ts/decorator-plugin';
@Module({ controllers: ${controllers}, providers: ${providers} })
export class OrdersModule {}
`;
  const names = (
    findings: Awaited<ReturnType<typeof moduleDeclarationFindings>>,
  ): readonly string[] =>
    findings.flatMap((finding) =>
      finding.kind === 'module-declaration-missing' ? [finding.className] : [],
    );

  it('reports an unlisted @Injectable service, and clears once it is listed', async () => {
    const unlisted = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(await moduleDeclarationFindings(unlisted, '/app', 'orders')).toEqual([
      {
        kind: 'module-declaration-missing',
        path: 'src/modules/orders/x.service.ts',
        className: 'XService',
        property: 'providers',
        moduleFile: 'src/modules/orders/orders.module.ts',
      },
    ]);
    const listed = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[XService]'),
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(await moduleDeclarationFindings(listed, '/app', 'orders')).toEqual([]);
  });

  it('walks a member chain far deeper than the call stack in the declaration and the artifact', async () => {
    // Babel parses a long member chain without deep recursion; a recursive
    // walk over the result overflowed the stack and crashed `setu check`.
    const chain = `export const deep = a${'.b'.repeat(20_000)};\n`;
    const unlisted = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': chain + declaration('[]'),
      '/app/src/modules/orders/x.service.ts': chain + service,
    });
    expect(names(await moduleDeclarationFindings(unlisted, '/app', 'orders'))).toEqual([
      'XService',
    ]);
  });

  it('walks a file far wider than an argument list in the declaration and the artifact', async () => {
    // A node with a huge child array overflowed the stack when its children
    // were spread into a single push.
    const wideDeclaration = `${';'.repeat(200_000)}\n${declaration('[]')}`;
    const wideService = `export const wide = [${'0,'.repeat(200_000)}];\n${service}`;
    const unlisted = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': wideDeclaration,
      '/app/src/modules/orders/x.service.ts': wideService,
    });
    expect(names(await moduleDeclarationFindings(unlisted, '/app', 'orders'))).toEqual([
      'XService',
    ]);
  });

  it('reports an unlisted @Controller controller, and clears once it is listed', async () => {
    const unlisted = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[OrdersService]', '[]'),
      '/app/src/modules/orders/x.controller.ts': controller,
    });
    expect(await moduleDeclarationFindings(unlisted, '/app', 'orders')).toEqual([
      {
        kind: 'module-declaration-missing',
        path: 'src/modules/orders/x.controller.ts',
        className: 'XController',
        property: 'controllers',
        moduleFile: 'src/modules/orders/orders.module.ts',
      },
    ]);
    const listed = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[OrdersService]', '[XController]'),
      '/app/src/modules/orders/x.controller.ts': controller,
    });
    expect(await moduleDeclarationFindings(listed, '/app', 'orders')).toEqual([]);
  });

  it.each([
    ['a spread element', '[...SHARED]'],
    ['a variable binding', 'SHARED'],
    ['a shorthand property', '{ providers }'],
    ['a call', 'providersOf()'],
  ] as const)('fails open when providers is %s, reporting nothing', async (_label, providers) => {
    // Membership in the named property cannot be decided statically, so the
    // scanner proves nothing instead of guessing. The shorthand case read the
    // `providers` variable's own declaration as text once; the AST read refuses
    // to decide it at all.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts':
        providers === '{ providers }'
          ? `import { Module } from '@setu-ts/decorator-plugin';
const providers = [XService];
@Module({ providers })
export class OrdersModule {}
`
          : declaration(providers),
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(await moduleDeclarationFindings(fs, '/app', 'orders')).toEqual([]);
  });

  it('reports a service listed only under controllers or exports', async () => {
    // Listing counts only in the property the artifact registers through: the
    // old read searched every @Module argument combined, so a mention under
    // `controllers` or `exports` cleared a missing `providers` entry.
    const wrongKey = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]', '[XService]'),
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(names(await moduleDeclarationFindings(wrongKey, '/app', 'orders'))).toEqual([
      'XService',
    ]);
    const exportsOnly = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': `import { Module } from '@setu-ts/decorator-plugin';
@Module({ controllers: [], providers: [], exports: [XService] })
export class OrdersModule {}
`,
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(names(await moduleDeclarationFindings(exportsOnly, '/app', 'orders'))).toEqual([
      'XService',
    ]);
  });

  it.each([
    [
      'an argument that is not an object literal',
      `import { Module } from '@setu-ts/decorator-plugin';
import { SHARED } from './shared.ts';
@Module(SHARED)
export class OrdersModule {}
`,
    ],
    [
      'an object that spreads another',
      `import { Module } from '@setu-ts/decorator-plugin';
import { BASE } from './base.ts';
@Module({ ...BASE, providers: [] })
export class OrdersModule {}
`,
    ],
    [
      'a computed property key',
      `import { Module } from '@setu-ts/decorator-plugin';
@Module({ ['providers']: [] })
export class OrdersModule {}
`,
    ],
    [
      'a computed key beside a literal listing',
      `import { Module } from '@setu-ts/decorator-plugin';
import { XService } from './x.service.ts';
const key = 'providers';
@Module({ providers: [], [key]: [XService] })
export class OrdersModule {}
`,
    ],
    ...(
      [
        [
          'a getter that replaces the listing',
          'providers: [], get providers() { return [XService]; }',
        ],
        ['a computed getter', 'providers: [], get [key]() { return [XService]; }'],
        ['a computed method', 'providers: [], [key]() {}'],
        ['a string key that replaces the listing', "providers: [], 'providers': [XService]"],
      ] as const
    ).map(
      ([label, members]) =>
        [
          label,
          `import { Module } from '@setu-ts/decorator-plugin';
import { XService } from './x.service.ts';
const key = 'providers';
@Module({ ${members} })
export class OrdersModule {}
`,
        ] as const,
    ),
    [
      'a second declaration with a computed key',
      `import { Module } from '@setu-ts/decorator-plugin';
import { XService } from './x.service.ts';
const key = 'providers';
@Module({ providers: [] })
export class OrdersModule {}
@Module({ [key]: [XService] })
export class MoreModule {}
`,
    ],
    [
      'a second declaration that spreads another',
      `import { Module } from '@setu-ts/decorator-plugin';
import { BASE } from './base.ts';
@Module({ providers: [] })
export class OrdersModule {}
@Module({ ...BASE })
export class MoreModule {}
`,
    ],
  ] as const)('decides nothing when the declaration holds %s', async (_label, source) => {
    // The object's membership cannot be read statically, so the scanner proves
    // nothing about either property.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': source,
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(await moduleDeclarationFindings(fs, '/app', 'orders')).toEqual([]);
  });

  it('skips unrelated calls and still reads the @Module object', async () => {
    // A plain call in the file is not a registration site: the walk passes it
    // by and the @Module object still decides.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': `import { Module } from '@setu-ts/decorator-plugin';
const config = load();
@Module({ controllers: [], providers: [] })
export class OrdersModule {}
`,
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it.each([
    [
      'a bare identifier decorator',
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable
export class XService {}
`,
      ['XService'],
    ],
    [
      'a member-expression decorator the grammar does not name',
      `import { Decorators } from '@setu-ts/decorator-plugin';
@Decorators.Injectable()
export class XService {}
`,
      [],
    ],
    [
      'an anonymous default-exported class',
      `import { Injectable } from '@setu-ts/decorator-plugin';
export default @Injectable() class {}
`,
      [],
    ],
  ] as const)('reads %s', async (_label, source, expected) => {
    // A bare identifier and a call both name the decorator; a member chain and
    // an unnamed class decide nothing, so they report nothing.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': source,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(expected);
  });

  it.each([
    [
      'a named import aliased away from the class name',
      `import { Module } from '@setu-ts/decorator-plugin';
import { OrdersService as Svc } from './x.service.ts';
@Module({ controllers: [], providers: [Svc] })
export class OrdersModule {}
`,
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
export class OrdersService {}
`,
      [],
    ],
    [
      'a default import',
      `import { Module } from '@setu-ts/decorator-plugin';
import Svc from './x.service.ts';
@Module({ controllers: [], providers: [Svc] })
export class OrdersModule {}
`,
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
export default class OrdersService {}
`,
      [],
    ],
    [
      'a class exported through an export specifier',
      declaration('[]'),
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.x-service' })
class XService {}
export { XService };
`,
      ['XService'],
    ],
    [
      'an extensionless import of the artifact',
      `import { Module } from '@setu-ts/decorator-plugin';
import { OrdersService } from './x.service';
@Module({ controllers: [], providers: [OrdersService] })
export class OrdersModule {}
`,
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
export class OrdersService {}
`,
      [],
    ],
    [
      'a `.js` import of the `.ts` artifact',
      `import { Module } from '@setu-ts/decorator-plugin';
import { OrdersService } from './x.service.js';
@Module({ controllers: [], providers: [OrdersService] })
export class OrdersModule {}
`,
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
export class OrdersService {}
`,
      [],
    ],
    [
      'a class re-exported as default',
      `import { Module } from '@setu-ts/decorator-plugin';
import Svc from './x.service.ts';
@Module({ controllers: [], providers: [Svc] })
export class OrdersModule {}
`,
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
class OrdersService {}
export { OrdersService as default };
`,
      [],
    ],
    [
      'a class re-exported under an alias',
      `import { Module } from '@setu-ts/decorator-plugin';
import { Svc } from './x.service.ts';
@Module({ controllers: [], providers: [Svc] })
export class OrdersModule {}
`,
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
class OrdersService {}
export { OrdersService as Svc };
`,
      [],
    ],
    [
      'a class exported under a string-literal name',
      `import { Module } from '@setu-ts/decorator-plugin';
import { "x-svc" as Svc } from './x.service.ts';
@Module({ controllers: [], providers: [Svc] })
export class OrdersModule {}
`,
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
class OrdersService {}
export { OrdersService as "x-svc" };
`,
      [],
    ],
    [
      'a local class shadowed by a re-export of another module class',
      declaration('[]'),
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
class OrdersService {}
export { OrdersService } from './elsewhere.ts';
`,
      [],
    ],
    [
      'a class exported type-only',
      declaration('[]'),
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
class OrdersService {}
export type { OrdersService };
`,
      [],
    ],
    [
      'a class exported type-only through an inline specifier',
      declaration('[]'),
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
class OrdersService {}
export { type OrdersService };
`,
      [],
    ],
    [
      'a nested class sharing a top-level export name',
      declaration('[]'),
      `import { Injectable } from '@setu-ts/decorator-plugin';
class Plain {}
export { Plain as PublicService };
export function build(): unknown {
  @Injectable({ token: 'orders.nested' })
  class Plain {}
  return Plain;
}
`,
      [],
    ],
    [
      'an unlisted default-exported class',
      declaration('[]'),
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.orders-service' })
export default class OrdersService {}
`,
      ['OrdersService'],
    ],
    [
      'a class the artifact does not export',
      `import { Module } from '@setu-ts/decorator-plugin';
@Module({ controllers: [], providers: [OrdersService] })
export class OrdersModule {}
`,
      `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.base' })
abstract class Base {}

@Injectable({ token: 'orders.orders-service' })
export class OrdersService extends Base {}
`,
      [],
    ],
  ] as const)(
    'resolves %s through the module file imports and exports',
    async (_label, moduleSource, artifactSource, expected) => {
      // A listed element is the LOCAL binding: an aliased or default import
      // names the class under a different name and used to be reported. A class
      // the artifact does not export cannot be imported, so reporting it would
      // give a remedy that does not compile.
      const fs = createFakeFs({
        '/app/src/modules/orders/orders.module.ts': moduleSource,
        '/app/src/modules/orders/x.service.ts': artifactSource,
      });
      expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(expected);
    },
  );

  it('resolves a listed import past a same-named binding nested in a helper', async () => {
    // Only top-level bindings decide: a `const XService` inside a function does
    // not shadow the listed import, so the other, unlisted service is reported.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': `import { Module } from '@setu-ts/decorator-plugin';
import { XService } from './x.service.ts';
export function helper(): number {
  const XService = 0;
  return XService;
}
@Module({ controllers: [], providers: [XService] })
export class OrdersModule {}
`,
      '/app/src/modules/orders/x.service.ts': service,
      '/app/src/modules/orders/y.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.y-service' })
export class YService {}
`,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['YService']);
  });

  it.each([
    [
      'a nested alias of another listed import',
      `export function build(): unknown {
  const XService = YService;
  @Module({ controllers: [], providers: [XService] })
  class OrdersModule {}
  return OrdersModule;
}`,
    ],
    [
      'a function parameter',
      `export function build(XService: unknown): unknown {
  @Module({ controllers: [], providers: [XService] })
  class OrdersModule {}
  return OrdersModule;
}`,
    ],
  ] as const)(
    'reports nothing for a @Module nested in a function that lists %s',
    async (_label, body) => {
      // The names a nested listing uses may be bound in that function, which
      // this check does not read: the file decides nothing, so the listed
      // YService is never reported.
      const fs = createFakeFs({
        '/app/src/modules/orders/orders.module.ts': `import { Module } from '@setu-ts/decorator-plugin';
import { XService } from './x.service.ts';
import { YService } from './y.service.ts';
${body}
`,
        '/app/src/modules/orders/x.service.ts': service,
        '/app/src/modules/orders/y.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.y-service' })
export class YService {}
`,
      });
      expect(await moduleDeclarationFindings(fs, '/app', 'orders')).toEqual([]);
    },
  );

  it('decides a listing by a class the module file declares at its top level', async () => {
    // A top-level class of the artifact's name in the module file is compared by
    // name; the unlisted controller is still reported.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': `import { Module } from '@setu-ts/decorator-plugin';
class XService {}
@Module({ controllers: [], providers: [XService] })
export class OrdersModule {}
`,
      '/app/src/modules/orders/x.service.ts': service,
      '/app/src/modules/orders/x.controller.ts': controller,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XController']);
  });

  it('reports no class declared inside a TypeScript namespace', async () => {
    // A namespace member is imported as `Ns.XService`, never as a listed name,
    // so neither an exported nor a local namespace's class is reported; the
    // top-level class beside them still is.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
export namespace Inner {
  @Injectable({ token: 'orders.inner' })
  export class InnerService {}
  export { InnerService as Renamed };
}
namespace Hidden {
  @Injectable({ token: 'orders.hidden' })
  export class HiddenService {}
}
@Injectable({ token: 'orders.x-service' })
export class XService {}
`,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it.each([
    [
      'a local alias of an imported class',
      `import { Module } from '@setu-ts/decorator-plugin';
import { XService } from './x.service.ts';
const Provider = XService;
@Module({ controllers: [], providers: [Provider] })
export class OrdersModule {}
`,
    ],
    [
      'a destructured alias',
      `import { Module } from '@setu-ts/decorator-plugin';
import * as all from './x.service.ts';
const { XService: Provider } = all;
@Module({ controllers: [], providers: [Provider] })
export class OrdersModule {}
`,
    ],
    [
      'an array-pattern alias',
      `import { Module } from '@setu-ts/decorator-plugin';
import { XService } from './x.service.ts';
const [Provider] = [XService];
@Module({ controllers: [], providers: [Provider] })
export class OrdersModule {}
`,
    ],
    [
      'an import-equals alias',
      `import { Module } from '@setu-ts/decorator-plugin';
import * as all from './x.service.ts';
import Provider = all.XService;
@Module({ controllers: [], providers: [Provider] })
export class OrdersModule {}
`,
    ],
    [
      'a name the module file never binds',
      `import { Module } from '@setu-ts/decorator-plugin';
@Module({ controllers: [], providers: [Provider] })
export class OrdersModule {}
`,
    ],
    [
      'a local function binding',
      `import { Module } from '@setu-ts/decorator-plugin';
function Provider(): void {}
@Module({ controllers: [], providers: [Provider] })
export class OrdersModule {}
`,
    ],
    [
      'a namespace import',
      `import { Module } from '@setu-ts/decorator-plugin';
import * as Svc from './orders.service.ts';
@Module({ controllers: [], providers: [Svc] })
export class OrdersModule {}
`,
    ],
    [
      'an import from a file that is not a scanned artifact',
      `import { Module } from '@setu-ts/decorator-plugin';
import { OrdersService } from './elsewhere.service.ts';
@Module({ controllers: [], providers: [OrdersService] })
export class OrdersModule {}
`,
    ],
    [
      'a barrel import',
      `import { Module } from '@setu-ts/decorator-plugin';
import { XService } from './index.ts';
@Module({ controllers: [], providers: [XService] })
export class OrdersModule {}
`,
    ],
    [
      'an import that climbs out of the module directory',
      `import { Module } from '@setu-ts/decorator-plugin';
import { XService } from '../shared/x.service.ts';
@Module({ controllers: [], providers: [XService] })
export class OrdersModule {}
`,
    ],
    [
      'a package import',
      `import { Module } from '@setu-ts/decorator-plugin';
import { Things } from 'things';
@Module({ controllers: [], providers: [Things] })
export class OrdersModule {}
`,
    ],
  ] as const)(
    'leaves the listing undecided for %s, so nothing is reported',
    async (_label, moduleSource) => {
      // A namespace names no single class, and a source that does not resolve
      // exactly to a scanned artifact file — another file, a barrel, a climb out
      // of the directory, a package — could still name one of the module's
      // classes. Fail open: nothing is reported.
      const fs = createFakeFs({
        '/app/src/modules/orders/orders.module.ts': moduleSource,
        '/app/src/modules/orders/x.service.ts': service,
      });
      expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual([]);
    },
  );

  it('reports nothing when the declaration is over the diagnosis parse budget', async () => {
    // A fresh budget with a one-byte limit: the module file fails its
    // reservation, and the scan proves nothing.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(
      await moduleDeclarationFindings(fs, '/app', 'orders', { usedBytes: 0, limitBytes: 1 }),
    ).toEqual([]);
    // Positive control: with room to parse it, the same project reports XService.
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it('reports nothing when the artifact budget is already spent', async () => {
    // The budget fits the declaration but not the artifact, so the declaration
    // is read and the artifact is skipped without a finding.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
    });
    const declarationBytes = new TextEncoder().encode(declaration('[]')).length;
    const budget = { usedBytes: 0, limitBytes: declarationBytes + 8 };
    expect(await moduleDeclarationFindings(fs, '/app', 'orders', budget)).toEqual([]);
    expect(budget.usedBytes).toBe(declarationBytes);
    // Positive control: with room for the artifact the same project reports it.
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it.each([
    [
      'a decorator after export',
      `import { Injectable } from '@setu-ts/decorator-plugin';
export @Injectable({ token: 'orders.x-service' }) class XService {
  describe(): string {
    return 'x';
  }
}
`,
    ],
    [
      'an indented decorator',
      `import { Injectable } from '@setu-ts/decorator-plugin';
  @Injectable({ token: 'orders.x-service' })
  export class XService {
    describe(): string {
      return 'x';
    }
  }
`,
    ],
    [
      'a regex literal holding a quote before the class',
      `import { Injectable } from '@setu-ts/decorator-plugin';
const pattern = /'/;
@Injectable({ token: 'orders.x-service' })
export class XService {
  match(value: string): boolean {
    return Object.assign({}, { value }).value !== undefined && pattern.test(value);
  }
}
`,
    ],
  ] as const)('reports an unlisted class with %s', async (_label, source) => {
    // The text scanner missed every one of these positions; the parser reads
    // the decorator and the class wherever the grammar puts them.
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': source,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it('reports nothing for an artifact that does not parse', async () => {
    // The decorated, exported, unlisted service of the positive control, cut
    // off mid-body: only the parse failure keeps it from being reported.
    const broken = service.slice(0, service.lastIndexOf('}'));
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': broken,
    });
    expect(await moduleDeclarationFindings(fs, '/app', 'orders')).toEqual([]);
    const whole = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(names(await moduleDeclarationFindings(whole, '/app', 'orders'))).toEqual(['XService']);
  });

  it('is never reported for a functional project (negative control)', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/index.ts': 'export function registerOrdersModule() {}\n',
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
    });
    const diagnosis = await diagnoseProject(fs, '/app', new Set(['common']));
    expect(diagnosis.mode).toBe('functional');
    expect(
      diagnosis.findings.filter((finding) => finding.kind === 'module-declaration-missing'),
    ).toEqual([]);
  });

  it('is reported by diagnoseProject for a class-based project', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
    });
    const diagnosis = await diagnoseProject(fs, '/app', new Set(['decorator-plugin', 'di-plugin']));
    expect(
      diagnosis.findings.filter((finding) => finding.kind === 'module-declaration-missing'),
    ).toEqual([
      {
        kind: 'module-declaration-missing',
        path: 'src/modules/orders/x.service.ts',
        className: 'XService',
        property: 'providers',
        moduleFile: 'src/modules/orders/orders.module.ts',
      },
    ]);
  });

  it('is silenced through .setu-ts/check.json like every other finding', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
      '/app/.setu-ts/check.json': JSON.stringify({ silence: ['setu.E020'] }),
    });
    const findings = await moduleDeclarationFindings(fs, '/app', 'orders');
    expect(findings).toHaveLength(1);
    const result = await readSilence(fs, '/app', findings);
    expect(result.silenced).toBe(1);
    expect(result.findings).toEqual([]);
  });

  it('ignores a decorated class that lives only in a block comment', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[XService]'),
      '/app/src/modules/orders/x.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
/*
@Injectable({ token: 'orders.ghost' })
export class GhostService {}
*/
export const placeholder = 1;
`,
    });
    expect(await moduleDeclarationFindings(fs, '/app', 'orders')).toEqual([]);
  });

  it('ignores a decorated class that lives only in line comments', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[XService]'),
      '/app/src/modules/orders/x.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
// @Injectable({ token: 'orders.ghost' })
// export class GhostService {}
export const placeholder = 1;
`,
    });
    expect(await moduleDeclarationFindings(fs, '/app', 'orders')).toEqual([]);
  });

  it('reports the real class beside a commented one, and only the real class', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
/*
@Injectable({ token: 'orders.ghost' })
export class GhostService {}
*/
@Injectable({ token: 'orders.x-service' })
export class XService {
  describe(): string {
    return 'x';
  }
}
`,
    });
    const findings = await moduleDeclarationFindings(fs, '/app', 'orders');
    expect(
      findings.flatMap((finding) =>
        finding.kind === 'module-declaration-missing' ? [finding.className] : [],
      ),
    ).toEqual(['XService']);
  });

  it('still reports an unlisted service whose body calls Object.assign', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.x-service' })
export class XService {
  update(id: string, body: Record<string, unknown>): Record<string, unknown> {
    const current = { id };
    return Object.assign({}, current, body, { id });
  }
}
`,
    });
    const findings = await moduleDeclarationFindings(fs, '/app', 'orders');
    expect(
      findings.flatMap((finding) =>
        finding.kind === 'module-declaration-missing' ? [finding.className] : [],
      ),
    ).toEqual(['XService']);
  });

  // An Object.assign body once forced the text fallback; the parser reads every
  // body the grammar accepts, so these drive the same entry point as before.
  const assignBody = `  update(id: string, body: Record<string, unknown>): Record<string, unknown> {
    return Object.assign({}, { id }, body, { id });
  }`;

  it('ignores a line-commented class in an Object.assign service', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
// @Injectable({ token: 'orders.ghost' })
// export class GhostService {}
@Injectable({ token: 'orders.x-service' })
export class XService {
${assignBody}
}
`,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it('ignores a line comment in a CRLF Object.assign service', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': [
        "import { Injectable } from '@setu-ts/decorator-plugin';",
        "// @Injectable({ token: 'orders.ghost' })",
        '// export class GhostService {}',
        "@Injectable({ token: 'orders.x-service' })",
        'export class XService {',
        assignBody,
        '}',
      ].join('\r\n'),
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it('ignores a line comment that ends the file with no newline', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.x-service' })
export class XService {
${assignBody}
}
// trailing comment with no newline`,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it('keeps an escaped-quote string whole, ignoring fake decorator text inside it', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
const note = 'escaped \\' quote @Injectable({ token: \\'fake\\' }) export class FakeService {}';
@Injectable({ token: 'orders.x-service' })
export class XService {
${assignBody}
}
`,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it('ignores a block-commented class in an Object.assign service', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': `import { Injectable } from '@setu-ts/decorator-plugin';
/*
@Injectable({ token: 'orders.ghost' })
export class GhostService {}
*/
@Injectable({ token: 'orders.x-service' })
export class XService {
${assignBody}
}
`,
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
  });

  it('reports nothing when the module directory cannot be listed', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
    });
    const failing = {
      ...fs,
      readdir: (_path: string): Promise<readonly string[]> => Promise.reject(new Error('EACCES')),
    };
    expect(await moduleDeclarationFindings(failing, '/app', 'orders')).toEqual([]);
  });

  it('skips an artifact over the read cap and still reports the readable one', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
      '/app/src/modules/orders/huge.service.ts': hugeService(1024 * 1024 + 1),
    });
    expect(names(await moduleDeclarationFindings(fs, '/app', 'orders'))).toEqual(['XService']);
    // Positive control: the same service under the cap is reported too.
    const small = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
      '/app/src/modules/orders/huge.service.ts': hugeService(1024),
    });
    expect(names(await moduleDeclarationFindings(small, '/app', 'orders'))).toEqual([
      'HugeService',
      'XService',
    ]);
  });

  it('reports nothing when the declaration is over the bounded read cap', async () => {
    // A valid, empty declaration padded past the cap: only the size keeps it
    // from deciding (the same declaration under the cap reports XService).
    const padded = (size: number): string =>
      `${declaration('[]')}// ${'x'.repeat(Math.max(0, size - declaration('[]').length - 4))}\n`;
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': padded(1024 * 1024 + 1),
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(await moduleDeclarationFindings(fs, '/app', 'orders')).toEqual([]);
    const small = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': padded(1024),
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(names(await moduleDeclarationFindings(small, '/app', 'orders'))).toEqual(['XService']);
  });

  it('reports nothing when the declaration is a directory, not a file', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts/inner.ts': 'export const x = 1;',
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(await moduleDeclarationFindings(fs, '/app', 'orders')).toEqual([]);
  });

  it('reports nothing when the declaration cannot be classified', async () => {
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': `import { Module } from '@setu-ts/decorator-plugin';
const probe = globalThis;
@Module({ providers: [...SHARED] })
export class OrdersModule {}
`,
      '/app/src/modules/orders/x.service.ts': service,
    });
    expect(await moduleDeclarationFindings(fs, '/app', 'orders')).toEqual([]);
  });

  it('reads a 512 KiB generated service inside the parse budget, well under a second', async () => {
    // The decorator scan was a line-anchored regex tried at every @Injectable
    // line; 512 KiB took ~6.7 s. The parser reads the file once, and the
    // diagnosis-wide budget (16 MiB) admits a file this size.
    const methods: string[] = [];
    for (let index = 0; index < 8000; index++) {
      methods.push(`  describe${index}(value: string): string {
    return \`x${index} \${value}\`;
  }
`);
    }
    const big = `import { Injectable } from '@setu-ts/decorator-plugin';
@Injectable({ token: 'orders.big-service' })
export class BigService {
${methods.join('\n')}
}
`;
    // Roughly 512 KiB of generated-shaped service.
    expect(big.length).toBeGreaterThan(512 * 1024);
    const fs = createFakeFs({
      '/app/src/modules/orders/orders.module.ts': declaration('[]'),
      '/app/src/modules/orders/x.service.ts': service,
      '/app/src/modules/orders/big.service.ts': big,
    });
    const budget = createConfigParseBudget();
    const started = performance.now();
    const findings = await moduleDeclarationFindings(fs, '/app', 'orders', budget);
    const elapsed = performance.now() - started;
    expect(names(findings)).toEqual(['BigService', 'XService']);
    expect(elapsed).toBeLessThan(5000);
    // The budget absorbed the module file and both artifacts.
    expect(budget.usedBytes).toBeGreaterThan(512 * 1024);
  });
});
