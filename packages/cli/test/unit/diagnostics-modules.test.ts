import { describe, expect, it } from 'vitest';

import { moduleActive, moduleSymbol, withoutImports } from '../../src/diagnostics/modules.ts';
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
