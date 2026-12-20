import { describe, expect, it, vi } from 'vitest';
import { createConfigParseBudget } from '../../../src/diagnostics/config-ast.ts';
import { findUnlistedRegistrars } from '../../../src/diagnostics/unlisted-registrars.ts';
import { renderCheckFindings } from '../../../src/diagnostics/render.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

const registrar = (name: string) =>
  `export function register${name}Routes(router: unknown): void {}\n`;

function scan(seed: Record<string, string>, config = '', budget = createConfigParseBudget()) {
  return findUnlistedRegistrars(createFakeFs(seed), '/app', ['orders'], [], budget, config);
}

function unlisted(path: string, ...registrars: string[]) {
  return { kind: 'artifact-unlisted', path, missing: [], reason: 'unlisted-registrar', registrars };
}

describe('findUnlistedRegistrars', () => {
  it('counts every import spelling a TypeScript resolver maps to a file', async () => {
    const findings = await scan(
      {
        '/app/src/controllers/index.ts': [
          "import { registerBRoutes } from './b.js';",
          "import { registerCRoutes } from './c';",
          "import { registerMRoutes } from './m.mjs';",
          "import { z } from 'zod';",
          "export * from './d.ts';",
          "export { registerERoutes } from './e.ts';",
          'export const local = 1;',
        ].join('\n'),
        '/app/src/controllers/b.ts': registrar('B'),
        '/app/src/controllers/c.ts': registrar('C'),
        '/app/src/controllers/m.mts': registrar('M'),
        '/app/src/controllers/d.ts': registrar('D'),
        '/app/src/controllers/e.ts': registrar('E'),
        '/app/src/controllers/f.ts': registrar('F'),
        '/app/src/controllers/g.ts': 'export const registerGRoutes = () => {};\n',
        '/app/src/controllers/h.ts': registrar('H'),
        '/app/src/controllers/helper.ts': 'export const helper = 1;\nexport class Thing {}\n',
        '/app/src/controllers/f.test.ts': registrar('Test'),
        '/app/src/controllers/notes.md': registrar('Md'),
      },
      "import { registerHRoutes } from './src/controllers/h.js';",
    );
    expect(findings).toEqual([
      unlisted('src/controllers/f.ts', 'registerFRoutes'),
      unlisted('src/controllers/g.ts', 'registerGRoutes'),
    ]);
  });

  it('reports nothing for a directory with a file it cannot parse, and skips a missing one', async () => {
    expect(
      await scan({
        '/app/src/controllers/f.ts': registrar('F'),
        '/app/src/controllers/broken.ts': 'export const = ;',
      }),
    ).toEqual([]);
    expect(await scan({})).toEqual([]);
  });

  it('scans module directories too', async () => {
    expect(await scan({ '/app/src/modules/orders/extra.ts': registrar('Extra') })).toEqual([
      unlisted('src/modules/orders/extra.ts', 'registerExtraRoutes'),
    ]);
  });

  it('reports nothing when the config cannot be read, and counts what a readable config reaches', async () => {
    const seed = { '/app/src/controllers/h.ts': registrar('H') };
    const importing = "import { registerHRoutes } from './src/controllers/h.ts';";
    // Unparsable, over the budget, or too deep to walk: it may reach any file.
    expect(await scan(seed, `${importing}\nconst = ;`)).toEqual([]);
    expect(
      await scan(seed, `${importing}\n${'// padding\n'.repeat(40)}`, {
        usedBytes: 0,
        limitBytes: 300,
      }),
    ).toEqual([]);
    expect(
      await scan(seed, `${importing}\nexport const value = source${'.next'.repeat(400_000)};`),
    ).toEqual([]);
    // A config with no import of it leaves the file reported.
    expect(await scan(seed, "import { other } from './other.ts';")).toEqual([
      unlisted('src/controllers/h.ts', 'registerHRoutes'),
    ]);
    // Reached in any form that runs: a dynamic import counts as a use.
    expect(await scan(seed, "export const load = () => import('./src/controllers/h.ts');")).toEqual(
      [],
    );
    expect(await scan(seed, importing)).toEqual([]);
    expect(
      await scan(seed, "import { type Routes, registerHRoutes } from './src/controllers/h.ts';"),
    ).toEqual([]);
    // A type-only import or re-export registers nothing at run time.
    for (const typeOnly of [
      "import type { registerHRoutes } from './src/controllers/h.ts';",
      "import { type registerHRoutes } from './src/controllers/h.ts';",
      "export type { registerHRoutes } from './src/controllers/h.ts';",
      "export type * from './src/controllers/h.ts';",
      "export { type registerHRoutes } from './src/controllers/h.ts';",
    ])
      expect(await scan(seed, typeOnly), typeOnly).toEqual([
        unlisted('src/controllers/h.ts', 'registerHRoutes'),
      ]);
  });

  it('judges only registrars a file plainly defines, never one it re-exports', async () => {
    // Every re-export shape, from any source: the declaring file is the one W005 judges.
    for (const source of [
      "import { registerUsersRoutes } from './users.controller.ts';\nexport { registerUsersRoutes };\n",
      "import { registerUsersRoutes as r } from './users.controller.js';\nexport { r as registerAdminRoutes };\n",
      "import { registerOrdersRoutes as r } from '@acme/routes';\nexport const registerAdminRoutes = r as typeof r;\n",
      "import { registerLibRoutes as r } from '../lib/routes.ts';\nexport const registerAdminRoutes = (r satisfies unknown)!;\n",
      "import * as ns from './users.controller.ts';\nexport const registerAdminRoutes = ns.registerUsersRoutes;\n",
      "import * as ns from './users.controller.ts';\nexport const registerAdminRoutes = ns?.['registerUsersRoutes'];\n",
      "export { registerOrdersRoutes } from './orders.routes.ts';\n",
      "export { registerUsersRoutes as registerAdminRoutes } from '#controllers/users.controller.ts';\n",
      "export * from './orders.routes.ts';\n",
    ])
      expect(
        await scan({
          '/app/src/controllers/users.controller.ts': registrar('Users'),
          '/app/src/controllers/index.ts':
            "import { registerUsersRoutes } from './users.controller.ts';\n",
          '/app/src/controllers/legacy.routes.ts': source,
        }),
        source,
      ).toEqual([]);
    // The documented gap: a sibling's import makes the declaring file used, so a
    // registrar reached only through a re-export chain nothing lists is not reported.
    expect(
      await scan({
        '/app/src/controllers/orders.routes.ts': registrar('Orders'),
        '/app/src/controllers/legacy.routes.ts':
          "export { registerOrdersRoutes } from './orders.routes.ts';\n",
        '/app/src/controllers/b.routes.ts':
          "import { registerOrdersRoutes } from './legacy.routes.ts';\nexport { registerOrdersRoutes };\n",
      }),
    ).toEqual([]);
    // An aggregator names another route file in any form; making it a controller would
    // register those routes twice, so it is not reported. One row per form.
    const body = 'export function registerApiRoutes(router: unknown): void {}\n';
    for (const aggregator of [
      `import { registerUsersRoutes } from './users.controller.ts';\n${body}`,
      `import users from './users.controller.ts';\n${body}`,
      `import * as users from './users.controller.ts';\n${body}`,
      `import './users.controller.ts';\n${body}`,
      `export { registerUsersRoutes as users } from './users.controller.ts';\n${body}`,
      `export * from './users.controller.ts';\n${body}`,
      "export async function registerApiRoutes(router: unknown): Promise<void> {\n  (await import('./users.controller.ts')).registerUsersRoutes(router);\n}\n",
      `import { registerUsersRoutes as helper } from './helpers.routes.ts';\n${body}`,
      `import { registerShipRoutes } from '../modules/orders/ship.controller.ts';\n${body}`,
    ])
      expect(
        await scan({
          '/app/src/controllers/users.controller.ts': registrar('Users'),
          '/app/src/controllers/helpers.routes.ts':
            "export { registerUsersRoutes } from './users.controller.ts';\n",
          '/app/src/controllers/index.ts':
            "import { registerUsersRoutes } from './users.controller.ts';\nimport './helpers.routes.ts';\n",
          '/app/src/controllers/api.routes.ts': aggregator,
        }),
        aggregator,
      ).toEqual([]);
    // Controls: a file that reaches only non-route files (a service, a schema, a
    // package), or a controller only for its types, is still judged.
    for (const source of [
      `import { ordersService } from '../modules/orders/orders.service.ts';\nimport { schema } from './api.schemas.ts';\nimport * as zod from 'zod';\n${body}`,
      `import type { registerUsersRoutes } from './users.controller.ts';\n${body}`,
    ])
      expect(
        await scan({
          '/app/src/controllers/users.controller.ts': registrar('Users'),
          '/app/src/controllers/index.ts':
            "import { registerUsersRoutes } from './users.controller.ts';\n",
          '/app/src/controllers/api.schemas.ts': 'export const schema = {};\n',
          '/app/src/controllers/api.routes.ts': source,
        }),
        source,
      ).toEqual([unlisted('src/controllers/api.routes.ts', 'registerApiRoutes')]);
    // A file the parser accepts but too deep to walk is unreadable: its directory reports nothing.
    expect(
      await scan({
        '/app/src/controllers/orders.routes.ts': registrar('Orders'),
        '/app/src/controllers/deep.ts': `export const value = source${'.next'.repeat(400_000)};\n`,
      }),
    ).toEqual([]);
    expect(await scan({ '/app/src/controllers/orders.routes.ts': registrar('Orders') })).toEqual([
      unlisted('src/controllers/orders.routes.ts', 'registerOrdersRoutes'),
    ]);
    // Plainly defined here (a function or arrow, directly or through one local
    // const), so judged here.
    for (const source of [
      'const routes = (router: unknown): void => {};\nexport { routes as registerLocalRoutes };\n',
      'function routes(router: unknown): void {}\nexport { routes as registerLocalRoutes };\n',
      'export const registerLocalRoutes = function (router: unknown): void {};\n',
      'export const registerLocalRoutes = ((router: unknown): void => {}) satisfies unknown;\n',
    ])
      expect(await scan({ '/app/src/controllers/local.routes.ts': source }), source).toEqual([
        unlisted('src/controllers/local.routes.ts', 'registerLocalRoutes'),
      ]);
    // Any other value may be defined elsewhere, so it is left alone: no advice can
    // register a listed registrar twice.
    for (const source of [
      "import { ordersRoutes } from './orders.ts';\nexport const registerLocalRoutes = ordersRoutes;\n",
      "import * as table from './table.ts';\nexport const registerLocalRoutes = table.orders;\n",
      "export { ordersRoutes as registerLocalRoutes } from './orders.ts';\n",
      'export const registerLocalRoutes = createRoutes();\n',
      "import * as ns from './orders.ts';\nconst key = 'registerOrdersRoutes';\nconst registerLocalRoutes = ns[key];\nexport { registerLocalRoutes };\n",
      "import * as ns from './orders.ts';\nexport const registerLocalRoutes = ns.handlers['0'];\n",
      "import { registerOrdersRoutes } from './orders.controller.ts';\nconst alias = registerOrdersRoutes;\nexport const registerLocalRoutes = alias;\n",
      "export * as registerLocalRoutes from './orders.ts';\n",
      'let routes = (router: unknown): void => {};\nexport { routes as registerLocalRoutes };\n',
      // A class is never a registrar: the barrel calls it, and calling a class throws.
      'export class registerLocalRoutes {}\n',
      'export const registerLocalRoutes = class {};\n',
      'class Routes {}\nexport { Routes as registerLocalRoutes };\n',
    ])
      expect(await scan({ '/app/src/controllers/local.routes.ts': source }), source).toEqual([]);
    // Any sibling's import keeps the declaring file used, whatever else that sibling does.
    for (const sibling of [
      "import { registerOrdersRoutes } from './orders.routes.ts';\nexport function mountAll(router: unknown): void {\n  registerOrdersRoutes(router);\n}\nexport { registerOrdersRoutes };\n",
      "export * from './orders.routes.ts';\n",
    ])
      expect(
        await scan({
          '/app/src/controllers/orders.routes.ts': registrar('Orders'),
          '/app/src/controllers/all.ts': sibling,
        }),
        sibling,
      ).toEqual([]);
    // A member key that cannot be read names some binding of the other module: left alone.
    expect(
      await scan({
        '/app/src/controllers/local.routes.ts':
          "import * as ns from './orders.ts';\nconst key = 'registerOrdersRoutes';\nexport const registerLocalRoutes = ns[key];\nexport const registerOtherRoutes = ns[`registerOrdersRoutes`];\nexport const registerThirdRoutes = ns.registerOrdersRoutes[0];\n",
      }),
    ).toEqual([]);
    // A declared registrar beside a re-export from a controller: the file names a
    // route file, so it is an aggregator.
    expect(
      await scan({
        '/app/src/controllers/legacy.routes.ts': `${registrar('Legacy')}export { registerOrdersRoutes } from './orders.controller.ts';\n`,
      }),
    ).toEqual([]);
    // A type-only import binds nothing at run time, so the export is the file's own.
    expect(
      await scan({
        '/app/src/controllers/legacy.routes.ts':
          "import type { registerLegacyRoutes as T } from './types.ts';\nexport function registerLegacyRoutes(router: T): void {}\n",
      }),
    ).toEqual([unlisted('src/controllers/legacy.routes.ts', 'registerLegacyRoutes')]);
  });

  it('suggests a name that maps back to the export, the export rename when it does not, and a split', async () => {
    const hint = async (source: string) => {
      const lines: string[] = [];
      renderCheckFindings(await scan({ '/app/src/controllers/legacy.routes.ts': source }), (line) =>
        lines.push(line),
      );
      return lines.join('\n');
    };
    const head =
      'src/controllers/legacy.routes.ts is not a `.controller.ts` file, so no barrel lists it;';
    for (const [registrar, expected] of [
      [
        'registerBillingRoutes',
        'rename it to `billing.controller.ts`, the file name its export registerBillingRoutes matches.',
      ],
      [
        'registerAdminToolsRoutes',
        'rename it to `admin-tools.controller.ts`, the file name its export registerAdminToolsRoutes matches.',
      ],
      [
        'registerHTTPRoutes',
        "rename it to `http.controller.ts` and its export registerHTTPRoutes to registerHttpRoutes, the name that file's barrel entry imports.",
      ],
      [
        'registerAPIKeysRoutes',
        "rename it to `api-keys.controller.ts` and its export registerAPIKeysRoutes to registerApiKeysRoutes, the name that file's barrel entry imports.",
      ],
      [
        'registerOrdersV2Routes',
        'rename it to `orders-v2.controller.ts`, the file name its export registerOrdersV2Routes matches.',
      ],
      [
        'registerOAuth2Routes',
        'rename it to `o-auth2.controller.ts`, the file name its export registerOAuth2Routes matches.',
      ],
      [
        'registerOrders2FaRoutes',
        'rename it to `orders2-fa.controller.ts`, the file name its export registerOrders2FaRoutes matches.',
      ],
      [
        'registerHttpAPIRoutes',
        "rename it to `http-api.controller.ts` and its export registerHttpAPIRoutes to registerHttpApiRoutes, the name that file's barrel entry imports.",
      ],
    ] as const)
      expect(
        await hint(`export function ${registrar}(router: unknown): void {}\n`),
        registrar,
      ).toContain(`${head} ${expected}`);
    // An export list counts too, as written or renamed, and a type-only entry does not.
    for (const [source, expected] of [
      [
        'function a() {}\nfunction b() {}\nexport { a as registerARoutes, b as registerBRoutes };\n',
        'it exports 2 route registrars (registerARoutes, registerBRoutes)',
      ],
      [
        `${registrar('A')}function registerBRoutes() {}\nexport { registerBRoutes };\n`,
        'it exports 2 route registrars (registerARoutes, registerBRoutes)',
      ],
      [
        'function registerLegacyRoutes() {}\nexport { registerLegacyRoutes };\n',
        'rename it to `legacy.controller.ts`',
      ],
      [
        "function legacy() {}\nexport { legacy as 'registerLegacyRoutes' };\n",
        'rename it to `legacy.controller.ts`',
      ],
      [
        'type registerTypeRoutes = never;\nexport { type registerTypeRoutes, registerLegacyRoutes };\nfunction registerLegacyRoutes() {}\n',
        'rename it to `legacy.controller.ts`',
      ],
    ] as const)
      expect(await hint(source), source).toContain(`${head} ${expected}`);
    expect(
      await hint(`${registrar('Public')}export const registerAdminRoutes = () => {};\n`),
    ).toContain(
      `${head} it exports 2 route registrars (registerPublicRoutes, registerAdminRoutes), and a controller file lists one, so split it into one \`.controller.ts\` file per registrar.`,
    );
  });

  it('counts a use from any scanned directory and through import()', async () => {
    // A sibling loads it with import().
    expect(
      await scan({
        '/app/src/controllers/admin.routes.ts': registrar('Admin'),
        '/app/src/controllers/lazy.ts': "export const load = () => import('./admin.routes.ts');\n",
      }),
    ).toEqual([]);
    // A file in another scanned directory imports it statically.
    expect(
      await scan({
        '/app/src/modules/orders/ship.routes.ts': registrar('Ship'),
        '/app/src/controllers/api.ts':
          "import { registerShipRoutes } from '../modules/orders/ship.routes.ts';\nexport const routes = [registerShipRoutes];\n",
      }),
    ).toEqual([]);
  });

  it('reports nothing unless every scanned directory and the config were read', async () => {
    // A directory with an unparsable file may reach any file in another directory.
    const seed = {
      '/app/src/modules/orders/orders.controller.ts':
        "import { registerInvoiceRoutes } from '../billing/invoice.routes.ts';\nexport function registerOrdersRoutes(router: unknown): void {\n  registerInvoiceRoutes(router);\n}\n",
      '/app/src/modules/orders/draft.ts': 'export const = ;',
      '/app/src/modules/billing/invoice.routes.ts': registrar('Invoice'),
    };
    const fs = createFakeFs(seed);
    const budget = createConfigParseBudget();
    expect(await findUnlistedRegistrars(fs, '/app', ['billing', 'orders'], [], budget, '')).toEqual(
      [],
    );
    // An unreadable config (undefined, as diagnoseProject passes it) reports nothing.
    expect(
      await findUnlistedRegistrars(
        createFakeFs({ '/app/src/controllers/h.ts': registrar('H') }),
        '/app',
        [],
        [],
        createConfigParseBudget(),
        undefined,
      ),
    ).toEqual([]);
  });

  it('reports nothing when a scanned directory cannot be listed', async () => {
    const fs = createFakeFs({
      '/app/src/controllers/h.ts': registrar('H'),
      '/app/src/modules/orders/extra.ts': registrar('Extra'),
    });
    const readdir = fs.readdir;
    fs.readdir = (path: string) =>
      path === '/app/src/modules/orders' ? Promise.reject(new Error('EACCES')) : readdir(path);
    expect(
      await findUnlistedRegistrars(fs, '/app', ['orders'], [], createConfigParseBudget(), ''),
    ).toEqual([]);
  });

  it('reports nothing on a filesystem without realPath, where no file can be read', async () => {
    // No link resolution, so no path can be verified inside the project: the
    // reads refuse and the scan answers nothing rather than judging from
    // partial evidence.
    const fs = createFakeFs({
      '/app/src/modules/orders/extra.ts': registrar('Extra'),
    });
    delete (fs as { realPath?: unknown }).realPath;
    const readFile = vi.spyOn(fs, 'readFile');
    expect(
      await findUnlistedRegistrars(fs, '/app', ['orders'], [], createConfigParseBudget(), ''),
    ).toEqual([]);
    // The unlisted registrar's own file is never read: a scan that read it
    // would be judging from exactly the partial evidence it refuses to use.
    expect(readFile.mock.calls.map(([path]) => path)).not.toContain(
      '/app/src/modules/orders/extra.ts',
    );
  });
});
