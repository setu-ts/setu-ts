import { readFileSync } from 'node:fs';
import { run as runProcess, tempDir } from '../../../../test/node-helpers.ts';
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import vm from 'node:vm';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import ts from 'typescript';
import type { IConfig } from '@setu-ts/common';
import { configDouble } from '../../../../test/fixtures/capability-doubles.ts';
/**
 * Tests for the `full-stack` template definition and the files it emits.
 *
 * The load-bearing assertion here is a NEGATIVE one. The skeleton is adapted
 * from a real React Router application whose `lib/` holds session, CSRF, SSE,
 * key-vault and logger modules; every one of those is a capability this
 * framework already ships, and reimplementing them in app code is the failure
 * this template exists to prevent. So the emitted path set is pinned against
 * their reappearance, not only against the layering being present.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';

import type { TargetRuntime } from '../../src/constants.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';
import { sourceMapsRefusal } from '../../src/templates/full-stack-build-files.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import {
  FULL_STACK_APP_FILES,
  FULL_STACK_README_SECTION,
} from '../../src/templates/full-stack-app-files.ts';
import {
  FULL_STACK_NPM_DEPENDENCIES,
  FULL_STACK_NPM_DEV_DEPENDENCIES,
  FULL_STACK_TSCONFIG_OPTIONS,
} from '../../src/templates/full-stack-build-files.ts';
import { FULL_STACK_APP_FRAMEWORK_PACKAGES } from '../../src/templates/full-stack.ts';
import { getTemplate, listTemplates } from '../../src/templates/registry.ts';
import { withBrokerArgs, withQueueArgs } from '../../src/templates/broker.ts';
import { brokerSpec } from '../../src/workspace/transport.ts';
import { workspaceProfile } from '../../src/workspace/runtime-profile.ts';

it('V12-61 evaluates the rendered proxy switch for every accepted and refused value', async () => {
  for (const runtime of ['node', 'deno', 'bun'] as const) {
    const args = FULL_STACK_TEMPLATE.appFactory!.args!({ runtime });
    const callback = args.slice(0, args.indexOf('\n    { env')).trim().replace(/,$/, '');
    const source = `const ssr = { serverBuild: {} }; export const configure = ${callback};`;
    const code = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
    }).outputText;
    const loaded: {
      configure: (config: IConfig) => {
        httpSecurity: {
          ipSecurity?: {
            trustProxy: boolean;
            trustedProxies: string[];
            trustForwardedHost: boolean;
          };
        };
      };
    } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
    const configure = (value: string, proxies = '127.0.0.1/32') =>
      loaded.configure(
        configDouble({
          TRUST_FORWARDED_HOST: value,
          TRUSTED_PROXIES: proxies,
          SESSION_SECRET: 'test-secret-at-least-32-characters',
        }),
      );
    for (const [value, expected] of [
      ['', false],
      ['false', false],
      ['true', true],
    ] as const) {
      expect(configure(value).httpSecurity.ipSecurity).toEqual({
        trustProxy: true,
        trustedProxies: ['127.0.0.1/32'],
        trustForwardedHost: expected,
      });
    }
    expect(configure('', '').httpSecurity.ipSecurity).toBeUndefined();
    expect(configure('false', '').httpSecurity.ipSecurity).toBeUndefined();
    expect(() => configure('yes')).toThrow("TRUST_FORWARDED_HOST must be 'true', 'false' or empty");
    expect(() => configure('yes')).not.toThrow('yes');
    expect(() => configure('true', '')).toThrow('TRUST_FORWARDED_HOST=true needs TRUSTED_PROXIES:');
    const files = projectFiles('proxy-shop', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime));
    {
      expect(files.find((file) => file.path === '.env')!.contents).toContain(
        'TRUST_FORWARDED_HOST=',
      );
    }
    expect(
      files
        .find((file) => file.path === 'README.md')!
        .contents.includes('TRUST_FORWARDED_HOST=true'),
    ).toBe(true);
  }
});

it('takes the client address from Cloudflare on Workers, with no proxy settings', () => {
  const files = projectFiles(
    'shop',
    'cloudflare-workers',
    resolveHost(FULL_STACK_TEMPLATE, 'cloudflare-workers'),
  );
  const contents = (path: string) => files.find((file) => file.path === path)!.contents;
  expect(contents('setu.config.ts')).toContain(
    "ipSecurity: { trustProxy: true, ipHeader: 'CF-Connecting-IP' }",
  );
  for (const path of ['setu.config.ts', '.dev.vars', 'README.md'])
    expect(contents(path), path).not.toMatch(/TRUST_FORWARDED_HOST|TRUSTED_PROXIES/);
});

it('X87-2 renders member app and Vite ports from discovery and preserves standalone defaults', () => {
  for (const runtime of ['node', 'bun', 'deno'] as const) {
    const host = resolveHost(FULL_STACK_TEMPLATE, runtime);
    const member = projectFiles('web', runtime, host, {
      symbol: 'SERVICE_PORT',
      from: './src/discovery/services.ts',
    });
    const dev = member.find((file) => file.path === 'dev.ts')!.contents;
    expect(dev).toContain("import { SERVICE_PORT, VITE_PORT } from './src/discovery/services.ts'");
    expect(dev).toContain('const port = SERVICE_PORT;');
    expect(dev).toContain('const vitePort = VITE_PORT;');
    const memberReadme = member.find((file) => file.path === 'README.md')!.contents;
    expect(memberReadme).toContain('ports come from');
    // Its own sentence first, then the paragraphs every full-stack project gets.
    expect(memberReadme, runtime).toContain(
      'Application and Vite ports come from `setu.workspace.json` through the generated discovery module.',
    );
    expect(
      memberReadme.split('\nBoth ports answer only on this machine.').length - 1,
      runtime,
    ).toBe(1);
    expect(memberReadme, runtime).not.toContain('`PORT` (3000)');
    const standalone = projectFiles('web', runtime, host).find(
      (file) => file.path === 'dev.ts',
    )!.contents;
    expect(standalone).toContain("Number(runtime.env.PORT || '3000')");
    expect(standalone).toContain("Number(runtime.env.VITE_PORT || '5173')");
  }
});

it('renders both transport options after logger on every starter-composed template', () => {
  for (const template of listTemplates().filter((entry) => entry.appFactory !== undefined)) {
    const host = resolveHost(template, 'deno');
    const args = (resolved: typeof host) =>
      projectFiles('portal', 'deno', resolved).find((file) => file.path === 'setu.config.ts')!
        .contents;
    expect(args(host)).not.toContain('messaging:');
    expect(args(host)).not.toContain('queue:');
    const spec = brokerSpec('redis');
    const connected = args(
      withQueueArgs(
        withBrokerArgs(host, spec, workspaceProfile('deno')),
        spec,
        workspaceProfile('deno'),
      ),
    );
    expect(connected).toContain("messaging: {\n          broker: 'redis-streams'");
    expect(connected.replace(/\s+/g, ' ')).toContain(
      "queue: { processors: [...QUEUE_PROCESSORS], adapter: 'redis'",
    );
    expect(connected.indexOf('messaging:')).toBeGreaterThan(connected.indexOf('logger:'));
    expect(connected.indexOf('queue:')).toBeGreaterThan(connected.indexOf('messaging:'));
  }
});

it('passes the same static server-build module from every socket entry', () => {
  const entries = ['node', 'bun', 'deno'].map((runtime) => {
    const target = runtime as TargetRuntime;
    const files = projectFiles('probe', target, resolveHost(FULL_STACK_TEMPLATE, target));
    const config = JSON.parse(files.find((file) => file.path === 'tsconfig.json')!.contents) as {
      compilerOptions: { allowJs?: boolean };
    };
    expect(config.compilerOptions.allowJs).toBe(true);
    return files.find((file) => file.path === 'main.ts')!.contents;
  });
  expect(entries[0]).toContain('Listening on http://localhost:');
  expect(entries[1]).toContain('Listening on http://localhost:');
  expect(entries[2]).not.toContain('Listening on http://localhost:');
  expect(entries[0]).toContain("import * as serverBuild from './build/server/index.js'");
  expect(entries[0]).toContain('createApp(undefined, undefined, { serverBuild })');
});

it('V12-30 declares exceptions directly without an unused config import', () => {
  const files = projectFiles('probe', 'node', resolveHost(FULL_STACK_TEMPLATE, 'node'));
  expect(files.find((file) => file.path === 'package.json')?.contents).toContain(
    '@setu-ts/exceptions',
  );
  expect(files.find((file) => file.path === 'setu.config.ts')?.contents).not.toContain(
    "from '@setu-ts/exceptions'",
  );
});

/** Every path the template emits. */
const paths = (FULL_STACK_TEMPLATE.files ?? []).map((file) => file.path);

/** Reads one emitted file's contents by path. */
function contentsOf(path: string): string {
  const file = (FULL_STACK_TEMPLATE.files ?? []).find((candidate) => candidate.path === path);
  if (file === undefined) throw new Error(`Template emits no ${path}`);
  return file.contents;
}

describe('full-stack template | registration', () => {
  it('explains shared module identity without the retired JSR rationale', () => {
    for (const runtime of ['node', 'bun', 'deno'] as const) {
      const files = projectFiles('app', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime));
      for (const path of ['vite.config.ts', 'dev.ts']) {
        const source = files.find((file) => file.path === path)!.contents;
        expect(source).not.toContain('JSR');
        expect(source).toContain('identity');
      }
    }
  });
  it('is reachable by name', () => {
    expect(getTemplate('full-stack')).toBe(FULL_STACK_TEMPLATE);
  });

  it('composes through the starter factory rather than a plugin list', () => {
    expect(FULL_STACK_TEMPLATE.plugins).toEqual([]);
    expect(FULL_STACK_TEMPLATE.appFactory?.symbol).toBe('createFullStackAppFromConfig');
    expect(FULL_STACK_TEMPLATE.appFactory?.pkg).toBe('full-stack-starter');
  });

  it('adds no middleware, because the starter already adds the error handler', () => {
    // A second errorHandler at a different priority would be the outermost one,
    // silently displacing the starter's.
    expect(FULL_STACK_TEMPLATE.middleware).toEqual([]);
  });

  it('refuses no runtime target', () => {});
});

describe('full-stack template | the layering it emits', () => {
  it('emits pages in app/ and business logic in a kernel module (M130 §3.3, §3.4)', () => {
    for (const path of [
      'app/routes.ts',
      'app/root.tsx',
      'app/lib/load-context.ts',
      'app/lib/nav-utils.ts',
      'app/server/context-keys.server.ts',
      'app/server/session.server.ts',
      'app/server/require-user.server.ts',
      'src/modules/products/products.types.ts',
      'src/modules/products/products.service.ts',
      'src/modules/products/products.token.ts',
      'src/modules/products/products.controller.ts',
      'src/modules/products/index.ts',
      'src/modules/index.ts',
    ])
      expect(paths).toContain(path);
    // The page-side layers the restructure removed: services come through getService.
    for (const prefix of [
      'app/config/',
      'app/features/',
      'app/models/',
      'app/services/',
      'app/middleware/',
      'src/controllers/',
    ])
      expect(
        paths.filter((path) => path.startsWith(prefix)),
        prefix,
      ).toEqual([]);
    expect(paths).not.toContain('app/lib/context-keys.server.ts');
  });

  it('says plainly that the shipped products routes are open, and where the middleware comes from', () => {
    // The shipped routes carry no middleware, and a fresh scaffold has no
    // `src/shared/require-signed-in.ts`: the comment names the command that
    // writes it and the line that guards the route, in that order.
    const controller = contentsOf('src/modules/products/products.controller.ts');
    expect(controller).toContain('These shipped');
    expect(controller).toContain('routes carry no middleware');
    expect(controller).toContain('`src/shared/require-signed-in.ts`');
    expect(controller).toContain(
      "import { requireSignedIn } from '../../shared/require-signed-in.ts';",
    );
    expect(controller).toContain('{ middleware: [requireSignedIn], handler: async (ctx) =>');
  });

  it('registers the products service per request from the managed module index', () => {
    const index = contentsOf('src/modules/products/index.ts');
    expect(index).toContain('services.register(PRODUCTS, requestService(productsService));');
    expect(index).toContain('  registerProductsRoutes,\n');
    expect(contentsOf('src/modules/index.ts')).toContain(
      'registerProductsModule(router, services);',
    );
    expect(contentsOf('src/modules/products/products.controller.ts')).toContain(
      "router.group('/api/products'",
    );
    expect(contentsOf('src/modules/products/products.controller.ts')).toContain(
      'resolveRequestService(ctx, PRODUCTS)',
    );
  });

  it('keeps the token module to its token (pages import it by value)', () => {
    const token = contentsOf('src/modules/products/products.token.ts');
    expect(token).toContain(
      'data module under `src/shared/`, and refuses every other value import from\n * `~kernel/*` (setu.E017), except in React Router `.server` modules.',
    );
    const valueImports = [
      ...token.matchAll(/^import\s+(?!type\b)\{([^}]*)\}\s+from\s+'([^']+)'/gm),
    ];
    expect(valueImports.map((m) => [m[1]!.trim(), m[2]])).toEqual([
      ['requestServiceToken', '@setu-ts/common'],
    ]);
    expect(token).toContain("import type { ProductsService } from './products.service.ts';");
    expect(token).toContain("requestServiceToken<ProductsService>('module.products')");
  });

  it('emits both layout groups and a route in each', () => {
    expect(paths).toContain('app/components/layouts/AppLayout.tsx');
    expect(paths).toContain('app/components/layouts/LoginLayout.tsx');
    expect(paths.some((path) => path.startsWith('app/routes/_app/'))).toBe(true);
    expect(paths.some((path) => path.startsWith('app/routes/_auth/'))).toBe(true);
  });

  it('wires each layout group through flatRoutes in routes.ts', () => {
    const routes = contentsOf('app/routes.ts');

    expect(routes).toContain("flatRoutes({ rootDirectory: 'routes/_auth' })");
    expect(routes).toContain("flatRoutes({ rootDirectory: 'routes/_app' })");
    // Emitted layouts that no route config references would be dead files.
    expect(routes).toContain("layout('./components/layouts/LoginLayout.tsx'");
    expect(routes).toContain("layout('./components/layouts/AppLayout.tsx'");
  });

  it('emits no duplicate paths', () => {
    expect(new Set(paths).size).toBe(paths.length);
  });
});

describe('full-stack template | the React Router middleware example', () => {
  // A generated project has two middleware layers — kernel middleware from
  // `setu generate middleware`, and React Router's own route `middleware` export —
  // and the scaffold used to demonstrate only the first. These pin the worked
  // example of the second, so a reader can see where one goes and how it hands a
  // loader a value.
  it('emits the route middleware and the user type it hands to loaders', () => {
    expect(paths).toContain('app/server/require-user.server.ts');
    expect(contentsOf('app/server/context-keys.server.ts')).toContain(
      'export interface CurrentUser',
    );
  });

  it('attaches it to /products through the route module export', () => {
    const route = contentsOf('app/routes/_app/products._index.tsx');
    expect(route).toContain("import { requireUser } from '~/server/require-user.server.ts';");
    expect(route).toContain('export const middleware = [requireUser];');
    // The loader reads what the middleware set — the reason to use this layer at all.
    expect(route).toContain('getCurrentUser(context)');
    // Data comes from the kernel module, through the ~kernel alias, types and token only.
    expect(route).toContain('await getService(context, PRODUCTS).list()');
    expect(route).toContain(
      "import type { Product } from '~kernel/modules/products/products.types.ts';",
    );
    expect(route).toContain(
      "import { PRODUCTS } from '~kernel/modules/products/products.token.ts';",
    );
  });

  it('reads the session through its context key and sets the user through another', () => {
    const middleware = contentsOf('app/server/require-user.server.ts');
    expect(middleware).toContain('context.get(sessionContext)');
    expect(middleware).toContain('context.set(currentUserContext, { email })');
    expect(middleware).toContain("throw redirect('/login')");
    expect(middleware).toContain('return next();');
    // A route middleware reusing the session plugin, not a second session: it never
    // reads the cookie itself.
    expect(middleware).not.toContain('request.headers');
    expect(contentsOf('app/server/context-keys.server.ts')).toContain(
      "contextKeyFor<CurrentUser | null>('app.current-user', null)",
    );
  });

  it('leaves the landing page unguarded', () => {
    // `/` shares AppLayout with `/products`, which is why the example is attached to
    // the route rather than the layout: guarding the layout would guard `/` too.
    expect(contentsOf('app/routes/_app/_index.tsx')).not.toContain('export const middleware');
    expect(contentsOf('app/components/layouts/AppLayout.tsx')).not.toContain(
      'export const middleware',
    );
  });

  it('explains both layers in the README section it contributes', () => {
    const render = FULL_STACK_TEMPLATE.manifest!.readmeSection!;
    const section = typeof render === 'string' ? render : render('npx @setu-ts/cli@0.9.0', 'node');
    expect(section).toContain('## Middleware\n');
    expect(section).toContain('`npx @setu-ts/cli@0.9.0 generate middleware <name>`');
    expect(section).toContain('`export const middleware = [...]`');
    expect(section).toContain('`app/server/require-user.server.ts`');
  });
});

describe('full-stack template | what the plugins own is NOT reimplemented', () => {
  // Each entry names the module a conventional React Router app grows and the
  // capability that replaces it. If one reappears here, the skeleton has
  // started shipping a second copy of the framework.
  const owned = [
    'app/lib/session.server.ts',
    'app/lib/cookie-attrs.server.ts',
    'app/lib/csrf.server.ts',
    'app/lib/sse.server.ts',
    'app/lib/kv.server.ts',
    'app/lib/service-logger.server.ts',
    'app/lib/route-guards.server.ts',
    'app/lib/http/xior.server.ts',
    'app/lib/appinsights-bootstrap.server.ts',
  ];

  for (const path of owned) {
    it(`does not emit ${path}`, () => {
      expect(paths).not.toContain(path);
    });
  }

  it('keeps the session accessor stateless, and carries no logger or secrets key', () => {
    const session = contentsOf('app/server/session.server.ts');
    // A module-level cache is what the kernel's service registry already is.
    expect(session).not.toContain('new Map');
    // Services come through getService now (M130 §3.3): no per-service keys.
    const keys = contentsOf('app/server/context-keys.server.ts');
    expect(keys).not.toContain('loggerContext');
    expect(keys).not.toContain('secretsContext');
  });

  it('imports framework VALUES only where the client bundle drops them', () => {
    // The client bundle inlines its imports. Allowed: `.server.ts` modules and
    // entry.server.tsx (server-only), and what only a route module's `loader` or
    // `action` uses, which React Router removes from the client build together
    // with them. The scaffold e2e checks the built client bundle
    // holds no framework or kernel code. Type imports are erased and fine anywhere.
    const allowed = new Map<string, readonly string[]>([
      ['app/entry.server.tsx', ['@setu-ts/common', '@setu-ts/react-router-plugin']],
      ['app/routes/_app/products._index.tsx', ['@setu-ts/react-router-plugin']],
      ['app/routes/_auth/login.tsx', ['@setu-ts/common', '@setu-ts/react-router-plugin']],
    ]);
    for (const file of FULL_STACK_APP_FILES) {
      if (file.path.endsWith('.server.ts')) continue;
      for (const match of file.contents.matchAll(
        /^import\s+(?!type\b)[^;]*?from\s+'(@setu-ts\/[^']+)'/gm,
      )) {
        if (allowed.get(file.path)?.includes(match[1]!)) continue;
        throw new Error(`${file.path} value-imports ${match[1]}; the client bundle would carry it`);
      }
    }
    expect(contentsOf('app/routes/_app/products._index.tsx')).toMatch(
      /^import \{ getService, pageAction \} from '@setu-ts\/react-router-plugin';$/m,
    );
  });

  it('passes the CSP nonce from the load context to ServerRouter, the stream and the theme script', () => {
    const entry = contentsOf('app/entry.server.tsx');
    expect(entry).toContain(
      "import { cspNonceContext, getService } from '@setu-ts/react-router-plugin';",
    );
    expect(entry).toContain('  loadContext: AppLoadContext,');
    expect(entry).toContain('const nonce = loadContext.get(cspNonceContext) ?? undefined;');
    expect(entry).toContain('<NonceContext value={nonce}>');
    expect(entry).toContain(
      '<ServerRouter context={routerContext} url={request.url} {...nonceProps} />',
    );
    expect(entry).toContain('const nonceProps = nonce === undefined ? {} : { nonce };');
    expect(entry).toMatch(
      /\{\s*\.\.\.nonceProps,[\s\S]*?signal: AbortSignal\.any\(\[request\.signal, AbortSignal\.timeout\(streamTimeout \+ 1_000\)\]\),/,
    );
    expect(contentsOf('app/lib/nonce.ts')).toContain(
      'export const NonceContext = createContext<string | undefined>(undefined);',
    );
    expect(contentsOf('app/root.tsx')).toContain('const nonce = useContext(NonceContext);');
  });

  it.each([
    ['node', "styleSrc: \"'self' 'unsafe-inline'\","],
    ['cloudflare-workers', "styleSrc: \"'self' 'unsafe-inline' https://unpkg.com\","],
  ] as const)(
    'generates the nonce CSP, report-only outside production (%s)',
    (runtime, styleSrc) => {
      const config = projectFiles('shop', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime)).find(
        (file) => file.path === 'setu.config.ts',
      )!.contents;
      expect(config).toContain('nonce: true,');
      expect(config).toContain(`scriptSrc: "'self' 'strict-dynamic'",`);
      expect(config).toContain(styleSrc);
      expect(config).toContain(`objectSrc: "'none'",`);
      expect(config).toContain(`frameAncestors: "'none'",`);
      expect(config).toContain(`formAction: "'self'",`);
      expect(config).toContain(
        "reportOnly: ssr !== undefined && 'mode' in ssr && ssr.mode === 'development',",
      );
      // The README names what `form-action 'self'` blocks on a provider sign-out, and the way out.
      const readme = projectFiles('shop', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime))
        .find((file) => file.path === 'README.md')!
        .contents.replace(/\s+/g, ' ');
      expect(readme).toContain("its sign-out redirects to the provider's end-session endpoint");
      expect(readme).toContain("When `postLogoutRedirectUri` is not this app's own");
    },
  );

  it('logs SSR failures once, skipping route errors below 500 and aborted requests', () => {
    const entry = contentsOf('app/entry.server.tsx');
    expect(entry).toContain('export function handleError(');
    expect(entry).toContain('if (request.signal.aborted) return;');
    expect(entry).toContain('if (isRouteErrorResponse(error)) {');
    expect(entry).toContain('if (error.status < 500) return;');
    expect(entry).toContain('status: error.status,');
    expect(entry).toContain('statusText: error.statusText,');
    expect(entry).toContain('getService<ILogger>(context, CAPABILITIES.LOGGER).error(');
    expect(entry).toContain('error: describeError(error)');
    expect(entry).toContain('requestId: context.get(requestIdContext)');
    const config = projectFiles('shop', 'node', resolveHost(FULL_STACK_TEMPLATE, 'node')).find(
      (file) => file.path === 'setu.config.ts',
    )!.contents;
    expect(config).toContain('context.set(requestIdContext, ctx.id)');
    expect(entry).toContain('stack: maskUrlUserinfo(error.stack).slice(0, 8192)');
    expect(contentsOf('app/server/context-keys.server.ts')).toContain(
      "contextKeyFor<string | null>('app.request-id', null)",
    );
  });

  it('gives the login form an action, so its CSRF token is actually consumed', () => {
    // A <Form method="post"> whose route exports no action answers 405, which
    // makes the whole session/CSRF wiring undemonstrable: the token is
    // rendered and never checked against anything.
    const login = contentsOf('app/routes/_auth/login.tsx');

    expect(login).toContain('export async function action');
    // Single-quoted: the generated project's own `fmt` config sets
    // `singleQuote`, so double-quoted JSX would make it fail `deno fmt --check`
    // on a file the CLI just wrote.
    expect(login).toContain(`<Form method='post' className='grid gap-4'>`);
    // The action writes to the session, which is what the plugin commits onto
    // the response — otherwise the login would not stick.
    expect(login).toContain('getSession(context)');
    expect(login).toContain('redirect(');
  });

  it('keeps the context keys in a server-only module', () => {
    // They value-import the key helper, so a client-reachable module declaring
    // them would break the client build.
    expect(paths).toContain('app/server/context-keys.server.ts');
    expect(paths).not.toContain('app/server/context-keys.ts');
  });

  it('builds every key through contextKeyFor, never a literal', () => {
    const keys = contentsOf('app/server/context-keys.server.ts');

    // A `{ defaultValue }` literal is the defect: Vite inlines this module into
    // the server build while the runtime loads setu.config.ts from source, so
    // two literals would look identical and match nothing.
    expect(keys).toContain('contextKeyFor');
    expect(keys).not.toContain('defaultValue:');
  });

  it('declares the session keys in app code, not in a plugin', () => {
    const keys = contentsOf('app/server/context-keys.server.ts');

    expect(keys).toContain('sessionContext');
    expect(keys).toContain('csrfContext');
    // Nothing here imports react-router: the key helper comes from the SSR
    // plugin, which is what keeps app code free of the router on the server.
    expect(keys).not.toContain("from 'react-router'");
  });
});

describe('full-stack template | the runtime-dependent argument', () => {
  const argsFor = (runtime: TargetRuntime): string =>
    FULL_STACK_TEMPLATE.appFactory?.args?.({ runtime }) ?? '';

  it.each(['node', 'deno', 'bun', 'cloudflare-workers'] as const)(
    'lets SessionPlugin resolve its named secret in a %s project or workspace member',
    async (runtime) => {
      const [
        { createApplication },
        { RuntimePlugin },
        { ConfigPlugin },
        { SecretsPlugin },
        { SessionPlugin, getSession },
      ] = await Promise.all([
        import('@setu-ts/kernel'),
        import('@setu-ts/runtime'),
        import('@setu-ts/config-plugin'),
        import('@setu-ts/secrets-plugin'),
        import('@setu-ts/session-plugin'),
      ]);
      vi.stubEnv('SESSION_SECRET', undefined);
      try {
        for (const args of [
          argsFor(runtime),
          FULL_STACK_TEMPLATE.appFactory!.args!({ runtime, envFilePath: 'apps/shop/.env' }),
        ]) {
          const callback = args.slice(0, args.indexOf('\n    { env')).trim().replace(/,$/, '');
          const source = `const ssr = { serverBuild: {} }; export const configure = ${callback};`;
          const code = ts.transpileModule(source, {
            compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
          }).outputText;
          const loaded: {
            configure: (config: IConfig) => {
              session: import('@setu-ts/session-plugin').SessionPluginOptions;
            };
          } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
          for (const useManager of [true, false]) {
            const start = (values: Record<string, string>) => {
              const config = configDouble(values);
              const { session } = loaded.configure(config);
              expect(session.secret).toBeUndefined();
              const app = createApplication({
                plugins: [
                  RuntimePlugin(),
                  ConfigPlugin({ instance: config }),
                  ...(useManager ? [SecretsPlugin()] : []),
                  SessionPlugin(session),
                ],
              });
              app.router.get('/session', (ctx) => {
                getSession(ctx).set('saved', true);
                return ctx.response.json({ saved: true });
              });
              return app;
            };
            const app = start({ SESSION_SECRET: 'session-key-long-enough-for-tests' });
            await app.start();
            try {
              const response = await app.inject({ method: 'GET', url: '/session' });
              expect(response.statusCode).toBe(200);
              expect(new Headers(response.headers).get('set-cookie')).toContain('setu_session=');
            } finally {
              await app.stop();
            }
            const missing = start({});
            await expect(missing.start()).rejects.toThrow(/No session secret/);
          }
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('serves assets from the client build on Deno, Node and Bun', () => {
    for (const runtime of ['deno', 'node', 'bun'] as const) {
      expect(argsFor(runtime)).toContain("assetsDir: './build/client/assets'");
    }
  });

  it('serves assets from the production serverBuild arm on Deno, Node and Bun (M120)', () => {
    // M120 review: the production entry passes `{ serverBuild }`, and that arm
    // once set no assetsDir — the page rendered, every /assets/*.js was a 404.
    // The substring check above passed throughout, because the path arm has it.
    for (const runtime of ['deno', 'node', 'bun'] as const) {
      expect(argsFor(runtime)).toContain(
        "...('serverBuild' in (ssr ?? {}) ? { assetsDir: './build/client/assets' } : {}),",
      );
    }
    expect(argsFor('cloudflare-workers')).not.toContain("'serverBuild' in (ssr ?? {})");
  });

  it('opts into request logging with the probe and scrape paths excluded (M113h §3.9)', () => {
    // The scaffold opts in; `LoggerPlugin`'s own default stays off. The excluded
    // paths are the ones a kubelet probes and Prometheus scrapes.
    for (const runtime of ['deno', 'node', 'bun', 'cloudflare-workers'] as const) {
      expect(argsFor(runtime).replace(/\s+/g, ' ')).toContain(
        `logger: { transport: '${runtime === 'cloudflare-workers' ? 'console' : 'pino'}', requestLogging: true, excludePaths: ['/live', '/ready', '/health', '/metrics'], },`,
      );
    }
  });

  it('carries no di option by default', () => {
    for (const runtime of ['deno', 'node', 'bun', 'cloudflare-workers'] as const) {
      expect(argsFor(runtime)).not.toContain('di:');
    }
  });

  it('omits the asset option on Cloudflare Workers', () => {
    // No filesystem there: the asset handler would answer 404 for every asset,
    // so the route is not registered and the platform binding serves them.
    expect(argsFor('cloudflare-workers')).not.toContain('assetsDir');
  });

  it('bridges the session and CSRF token into the load context on every target', () => {
    for (const runtime of ['deno', 'node', 'bun', 'cloudflare-workers'] as const) {
      const args = argsFor(runtime);
      expect(args).toContain('populateLoadContext');
      expect(args).toContain('context.set(sessionContext, getSession(ctx))');
      expect(args).toContain('context.set(csrfContext, () => getCsrfToken(ctx))');
      expect(args).toContain("new URL('./build/server/index.js', import.meta.url).href");
    }
  });

  it('passes the request env to the factory on every target', () => {
    // Cloudflare Workers bindings arrive per request, so configuration cannot
    // be read from a process-wide environment there. Off Workers the parameter
    // is undefined and the factory reads the platform environment as usual, so
    // one call shape serves all four targets.
    for (const runtime of ['deno', 'node', 'bun'] as const) {
      expect(argsFor(runtime)).toContain(
        "{ env, config: { envFilePath: '.env', envFileOptional: true } }",
      );
    }
    // Workers have no filesystem. Their ConfigPlugin reads the request binding
    // passed through `env`, so a dotenv path here would make startup throw.
    expect(argsFor('cloudflare-workers')).toContain('{ env }');
    expect(argsFor('cloudflare-workers')).not.toContain('envFilePath');
  });

  it('imports every identifier its argument string names', () => {
    const args = argsFor('deno');
    const localSymbols = (FULL_STACK_TEMPLATE.localImports ?? []).flatMap((i) => i.symbols);
    const packageSymbols = (FULL_STACK_TEMPLATE.packageImports ?? []).flatMap(
      (i) => i.symbols ?? [],
    );
    const inScope = new Set([...localSymbols, ...packageSymbols]);

    for (const symbol of ['sessionContext', 'csrfContext', 'getSession', 'getCsrfToken']) {
      expect(args).toContain(symbol);
      expect(inScope.has(symbol)).toBe(true);
    }
  });
});

describe('full-stack template | manifest contributions', () => {
  it('declares the page alias and the ~kernel alias in tsconfig and the Deno import map', () => {
    expect(FULL_STACK_TSCONFIG_OPTIONS['paths']).toEqual({
      '~/*': ['./app/*'],
      '~kernel/*': ['./src/*'],
    });
    expect(FULL_STACK_TEMPLATE.manifest?.denoImports?.['~kernel/']).toBe('./src/');
    // The alias specifically, not the whole map: this template's import map also
    // carries the shared test dependencies, because `setu generate module` is
    // ungated and can emit a `*.service.test.ts` here too. Those are pinned
    // across every host by `templates/test-deps.test.ts`.
    expect(FULL_STACK_TEMPLATE.manifest?.denoImports?.['~/']).toBe('./app/');
  });

  it('carries the frontend build toolchain as dev dependencies', () => {
    expect(FULL_STACK_NPM_DEV_DEPENDENCIES['vite']).toBeDefined();
    expect(FULL_STACK_NPM_DEV_DEPENDENCIES['@react-router/dev']).toBeDefined();
    expect(FULL_STACK_NPM_DEV_DEPENDENCIES['@react-router/fs-routes']).toBeDefined();
  });

  it('pins React Router to the major the SSR plugin loads', () => {
    // The plugin does `await import('npm:react-router@8')` and hands it this
    // project's server build; a v7 build against a v8 runtime installs cleanly
    // and then fails at request time.
    expect(FULL_STACK_NPM_DEPENDENCIES['react-router']).toBe('^8.0.0');
    for (const pkg of ['react', 'react-dom', 'react-router']) {
      expect(FULL_STACK_NPM_DEPENDENCIES[pkg]).toBeDefined();
      expect(Object.hasOwn(FULL_STACK_NPM_DEV_DEPENDENCIES, pkg)).toBe(false);
    }
    expect(FULL_STACK_NPM_DEV_DEPENDENCIES['@react-router/dev']).toBe('^8.0.0');
  });

  it('asks for the read permission the SSR plugin needs on Deno', () => {
    expect(FULL_STACK_TEMPLATE.manifest?.denoPermissions).toContain('--allow-read');
  });

  it('asks for the sys permission the health indicator needs', () => {
    // The full-stack starter composes HealthPlugin, whose `self` indicator reads
    // runtime.hostname() on every probe. Without this the project scaffolds,
    // starts, and answers 500 on /health.
    expect(FULL_STACK_TEMPLATE.manifest?.denoPermissions).toContain('--allow-sys');
  });

  it('gives Deno the JSX options, not just tsconfig', () => {
    // Vite reads tsconfig.json and `deno check` reads deno.json. A project
    // carrying only the first builds cleanly while every .tsx route fails to
    // type-check with TS2686 'React' refers to a UMD global.
    const deno = FULL_STACK_TEMPLATE.manifest?.denoCompilerOptions;

    expect(deno?.['jsx']).toBe('react-jsx');
    expect(deno?.['jsxImportSource']).toBe('react');
    // The login route reads `import.meta.env`, which `vite/client` declares.
    expect(deno?.['types']).toEqual(['vite/client']);
    // This template registers no decorator plugin and emits no decorated class,
    // so it must NOT inherit the option the decorator-hosting templates need.
    expect(deno?.['experimentalDecorators']).toBeUndefined();
  });

  it('emits a task that type-checks the app tree AND the generated seams', () => {
    // `deno check main.ts` reaches only what the entry statically imports, and
    // the route modules load through the compiled server build — so without this
    // task nothing type-checks them at all. `src/**` joined it with X5-8: a
    // generated artifact there was previously checked by neither of the
    // project's own check paths.
    expect(FULL_STACK_TEMPLATE.extraTasks?.['check:app']).toBe(
      'deno task install && react-router typegen && deno check src/**/*.ts && deno check --unstable-sloppy-imports app/**/*.ts app/**/*.tsx',
    );
  });

  it('declares the packages its emitted files import', () => {
    const packages = (FULL_STACK_TEMPLATE.packageImports ?? []).map((entry) => entry.pkg);

    // Named by setu.config.ts's bridge, and by app/server/context-keys.server.ts.
    expect(packages).toContain('session-plugin');
    expect(packages).toContain('react-router-plugin');
  });

  it('emits the build files the React Router toolchain needs', () => {
    expect(paths).toContain('react-router.config.ts');
    expect(paths).toContain('vite.config.ts');
  });

  it('externalises every framework package the app imports, and pins each one', () => {
    // The two must agree. Bundled instead of externalised, a package gets a
    // second copy in the server build and its context keys stop matching the
    // ones setu.config.ts holds — which fails silently, as a context value
    // that is always its default.
    const vite = contentsOf('vite.config.ts');
    const pinned = (FULL_STACK_TEMPLATE.packageImports ?? []).map((entry) => entry.pkg);

    for (const pkg of FULL_STACK_APP_FRAMEWORK_PACKAGES) {
      expect(vite).toContain(`'@setu-ts/${pkg}'`);
      expect(pinned).toContain(pkg);
    }
  });

  it('declares the externals under the ssr environment build', () => {
    // Verified against the real toolchain: React Router builds through Vite's
    // Environment API, and neither a top-level `ssr.external` nor
    // `environments.ssr.resolve.external` reaches that build.
    const vite = contentsOf('vite.config.ts');

    expect(vite).toContain('environments');
    expect(vite).toContain('rollupOptions');
    expect(vite).toContain(
      'external: (id) => isDeclared(frameworkPackages, id) || isDeclared(workspaceLibraries, id)',
    );
  });

  it('maps the server build without source text, unless SETU_SOURCE_MAPS is off (V13-55)', () => {
    const vite = contentsOf('vite.config.ts');
    expect(vite).toContain('const value = process.env.SETU_SOURCE_MAPS;');
    expect(vite).toContain("if (value !== undefined && value !== '' && value !== 'off') {");
    expect(vite).toContain("return value !== 'off';");
    expect(vite).toContain('output: { sourcemapExcludeSources: true },');
    // One switch, read only by the server build: the client keeps no maps.
    expect(vite.match(/sourcemap:/g)).toHaveLength(1);
    expect(vite).toContain('SETU_SOURCE_MAPS=off');
  });

  it('refuses a mistyped SETU_SOURCE_MAPS with the same words `setu build` uses', () => {
    const vite = contentsOf('vite.config.ts');
    // The generated config and `setu build` share one refusal wording: the
    // value slot is JSON-escaped in the config, the CLI terminal-escapes it.
    // Everything around the slot must be byte-identical, so one value both
    // gates read produces two identical messages.
    const fromBuild = sourceMapsRefusal('false');
    expect(fromBuild).toBe("SETU_SOURCE_MAPS accepts only 'off' (or no value); got 'false'.");
    const fromConfig = fromBuild.replace("'false'", "'${shown}'");
    expect(vite).toContain(fromConfig);
    // The guard lives in the `sourcemap:` slot — present, before the ordering
    // claims below, or they would pass vacuously on -1 (L7).
    expect(vite).toContain('sourcemap: (() => {');
    expect(vite.indexOf('sourcemap: (() => {')).toBeLessThan(
      vite.indexOf('if (value !== undefined'),
    );
    expect(vite.indexOf('if (value !== undefined')).toBeLessThan(vite.indexOf(fromConfig));
    // The guard accepts exactly the three shapes `setu build` does: unset,
    // empty, and 'off'.
    expect(vite).toContain("value !== undefined && value !== '' && value !== 'off'");
    expect(vite.match(/value !== 'off'/g)).toHaveLength(2);
    // And the guard RUNS: the rendered IIFE is evaluated under a fake
    // `process.env` — the refused value throws the shared wording, the three
    // accepted shapes yield the map decision the e2e cases cover.
    const iife = vite.slice(
      // From the wrapping `(`, so the slice is a complete, evaluable
      // expression: `(() => { … })()`.
      vite.indexOf('sourcemap: (') + 'sourcemap: '.length,
      vite.indexOf('})(),', vite.indexOf('sourcemap: (')) + '})()'.length,
    );
    for (const [value, expected] of [
      ['false', undefined],
      ['off', false],
      ['', true],
      [undefined, true],
    ] as const) {
      const run = (): unknown =>
        vm.runInNewContext(iife, {
          process: { env: value === undefined ? {} : { SETU_SOURCE_MAPS: value } },
        });
      if (expected === undefined) {
        expect(() => run(), `SETU_SOURCE_MAPS=${String(value)} must be refused`).toThrowError(
          sourceMapsRefusal(String(value)),
        );
      } else {
        expect(run(), `SETU_SOURCE_MAPS=${String(value)}`).toBe(expected);
      }
    }
  });

  it('reads declared library identities and documents the server-only boundary', () => {
    const vite = contentsOf('vite.config.ts');
    expect(vite).toContain("new URL('../../libs/', import.meta.url)");
    expect(vite).toContain("for (const file of ['deno.json', 'deno.jsonc', 'package.json'])");
    expect(vite).toContain('workspaceLibraries.push(manifest.name)');
    const render = FULL_STACK_TEMPLATE.manifest!.readmeSection!;
    expect(typeof render === 'string' ? render : render('cli', 'node')).toContain(
      'Client modules cannot import',
    );
  });
});

describe('full-stack template | X85 rows (M130 §3.11)', () => {
  it('pins lucide-react exactly, so shadcn components that import it type-check (X85-1)', () => {
    expect(FULL_STACK_NPM_DEPENDENCIES['lucide-react']).toBe('1.67.0');
    expect(FULL_STACK_TEMPLATE.manifest?.npmDependencies?.['lucide-react']).toBe('1.67.0');
  });

  it('points the HMR socket at Vite own port on an explicit host (X85-2, X85-3)', () => {
    for (const runtime of ['node', 'deno', 'bun'] as const) {
      const dev = projectFiles('probe', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime)).find(
        (file) => file.path === 'dev.ts',
      )!.contents;
      expect(dev, runtime).toContain("host: '127.0.0.1',");
      expect(dev, runtime).toContain('strictPort: true,');
      expect(dev, runtime).toContain(
        "hmr: { host: 'localhost', port: vitePort, clientPort: vitePort },",
      );
      expect(dev, runtime).not.toContain('server: { port: vitePort, strictPort: true }');
    }
  });

  it('listens on 127.0.0.1 unless DEV_HOST is set, and checks the host as the example does', () => {
    const text = (source: string) => source.replaceAll(/,?\s+/g, ' ');
    const part = (source: string, from: string, to: string) => {
      const start = source.indexOf(from);
      expect(start, from).toBeGreaterThan(-1);
      return text(source.slice(start, source.indexOf(to, start)));
    };
    // apps/full-stack/test/e2e/dev-server.e2e.test.ts runs this code.
    const example = readFileSync(
      new URL('../../../../apps/full-stack/dev.ts', import.meta.url),
      'utf8',
    );
    for (const runtime of ['node', 'deno', 'bun'] as const) {
      const files = projectFiles('probe', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime));
      const dev = files.find((file) => file.path === 'dev.ts')!.contents;
      for (const [from, to] of [
        ['// This machine only.', '// A file module'],
        ['// Allows what Vite allows on its own port', '// Re-read on every request'],
        ['app.middleware.add(', 'app.router.get('],
      ] as const) {
        expect(part(dev, from, to), runtime).toBe(part(example, from, to));
      }
      expect(dev, runtime).toContain(
        'await app.start({ port, hostname, drainTimeoutMs: 10_000 });',
      );
      expect(files.find((file) => file.path === 'README.md')!.contents, runtime).toContain(
        'DEV_HOST=0.0.0.0',
      );
    }
    const workers = projectFiles(
      'probe',
      'cloudflare-workers',
      resolveHost(FULL_STACK_TEMPLATE, 'cloudflare-workers'),
    );
    const workersReadme = workers.find((file) => file.path === 'README.md')!.contents;
    expect(workersReadme).not.toContain('DEV_HOST');
    // Neither the port note nor the host paragraphs it shares with a member.
    expect(workersReadme).not.toContain('Both ports answer only on this machine.');
    expect(workersReadme).not.toContain('Application and Vite ports come from');
  });

  it('installs the stop loop before start, drains 20 s and exits 0 on a cancelled start', () => {
    for (const runtime of ['node', 'deno', 'bun'] as const) {
      const dev = projectFiles('probe', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime)).find(
        (file) => file.path === 'dev.ts',
      )!.contents;
      expect(dev, runtime).toContain(
        "for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {",
      );
      // Before start, or nothing can cancel a start that never finishes.
      expect(dev.indexOf("['SIGTERM', 'SIGINT', 'SIGHUP']")).toBeLessThan(
        dev.indexOf('await app.start('),
      );
      expect(dev).toContain('await app.start({ port, hostname, drainTimeoutMs: 10_000 });');
      expect(dev).toContain("import { StartCancelledError } from '@setu-ts/kernel';");
      // The logger is resolved at signal time, once the app exists.
      const loop = dev.slice(dev.indexOf('for (const signal'), dev.indexOf('await app.start('));
      expect(loop).toContain('const logger = app.services.has(CAPABILITIES.LOGGER)');
      // The handler is the one exit on a cancelled start, after the catch reported it.
      expect(loop).toContain('await startup;');
      expect(loop.indexOf('await startup;')).toBeLessThan(loop.indexOf('runtime.exit('));
      expect(dev).toContain('const startup = boot().catch(');
      expect(dev.trimEnd().endsWith('await startup;')).toBe(true);
      const cancelStart = dev.indexOf('if (error instanceof StartCancelledError)');
      const cancel = dev.slice(
        cancelStart,
        // The Vite startup failure above uses the same line, so search on from here.
        dev.indexOf('console.error(`Startup failed', cancelStart),
      );
      expect(cancel).toContain("console.info('Startup cancelled by a stop signal.');");
      // It reports and returns: closing Vite and exiting belong to the handler.
      expect(cancel).not.toContain('runtime.exit');
      expect(cancel).not.toContain('viteServer.close');
    }
  });

  // On Node a piped stdout keeps buffering past exit(), so the Node render
  // awaits the drain immediately before every exit; Deno and Bun stay
  // byte-identical to what they have always been. A new exit without a wait
  // fails the count, because the two stop matching.
  it('awaits the stdout drain immediately before every exit of the Node dev.ts, and none elsewhere', () => {
    for (const runtime of ['node', 'deno', 'bun'] as const) {
      const dev = projectFiles('probe', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime)).find(
        (file) => file.path === 'dev.ts',
      )!.contents;
      const exits = dev.match(/runtime\.exit\(/g) ?? [];
      expect(exits.length, runtime).toBe(3);
      if (runtime === 'node') {
        const guarded = dev.match(/await flushOutput\(\);\n[ \t]*(?:return )?runtime\.exit\(/g);
        expect(guarded ?? []).toHaveLength(exits.length);
        expect(dev.match(/async function flushOutput\(\)/g)).toHaveLength(1);
        expect(dev.indexOf('async function flushOutput()')).toBeLessThan(
          dev.indexOf('await flushOutput();'),
        );
        // A second signal while the exit waits must not report the stop again.
        expect(dev).toMatch(
          /let stopRequested = false;\n\s*for \(const signal of [^\n]+\n[^\n]+=> \{\n\s*if \(stopRequested\) return;\n\s*stopRequested = true;\n/,
        );
      } else {
        expect(dev, runtime).not.toMatch(/flushOutput|stopRequested/);
      }
    }
  });
});

describe('full-stack vite.config.ts | executed', () => {
  // PR #415 review: a library named only in deno.jsonc, and an exported subpath
  // of a declared package, must both stay external to the SSR build. Executes the
  // emitted file against stub `vite` modules so the predicate is run, not read.
  it('externalizes deno.json, deno.jsonc and package.json libraries and exported subpaths, and nothing else', async () => {
    const root = await tempDir({ prefix: 'setu-vite-config-' });
    try {
      const app = `${root}/apps/web`;
      await nodeFs.mkdir(app, { recursive: true });
      await nodeFs.writeFile(`${app}/vite.config.ts`, contentsOf('vite.config.ts'));
      await nodeFs.writeFile(`${app}/vite.ts`, 'export const defineConfig = (c: unknown) => c;\n');
      await nodeFs.writeFile(`${app}/tw.ts`, 'export default () => ({});\n');
      await nodeFs.writeFile(`${app}/rr.ts`, 'export const reactRouter = () => ({});\n');
      await nodeFs.writeFile(
        `${app}/deno.json`,
        JSON.stringify({
          imports: {
            vite: './vite.ts',
            '@react-router/dev/vite': './rr.ts',
            '@tailwindcss/vite': './tw.ts',
          },
        }),
      );
      const library = async (name: string, file: string, text: string) => {
        await nodeFs.mkdir(`${root}/libs/${name}`, { recursive: true });
        await nodeFs.writeFile(`${root}/libs/${name}/${file}`, text);
      };
      await library('plain', 'deno.json', '{ "name": "@custom/plain" }');
      await library(
        'commented',
        'deno.jsonc',
        '{\n  // a line comment, "quoted"\n  /* a block */ "name": "@custom/jsonc",\n' +
          '  "url": "http://a/*b*/,]",\n  "exports": { ".": "./mod.ts", },\n}\n',
      );
      await library('both', 'deno.json', '{ "name": "@custom/json-wins" }');
      await library('both', 'deno.jsonc', '{ "name": "@custom/jsonc-loses" }');
      await library('broken', 'deno.jsonc', '{ "name": ');
      // A Node or Bun workspace library declares its name in package.json.
      await library('npm', 'package.json', '{ "name": "@custom/npm-lib" }');
      const ids = [
        '@setu-ts/common',
        '@setu-ts/common/sub',
        '@setu-ts/commonx',
        '@custom/plain',
        '@custom/plain/util',
        '@custom/jsonc',
        '@custom/jsonc/deep/path',
        '@custom/json-wins',
        '@custom/jsonc-loses',
        '@custom/plainer',
        '@custom/npm-lib',
        '@custom/npm-lib/sub',
        'react',
      ];
      await nodeFs.writeFile(
        `${app}/run.ts`,
        "import config from './vite.config.ts';\n" +
          'const external = (config as { environments: { ssr: { build: { rollupOptions: ' +
          '{ external: (id: string) => boolean } } } } }).environments.ssr.build.rollupOptions' +
          '.external;\n' +
          `console.log(JSON.stringify(${JSON.stringify(ids)}.filter((id) => external(id))));\n`,
      );
      const result = await runProcess('deno', {
        args: [
          'run',
          '--no-lock',
          '--allow-read',
          // The emitted config reads SETU_SOURCE_MAPS to decide on server maps.
          '--allow-env',
          '--config',
          `${app}/deno.json`,
          `${app}/run.ts`,
        ],
        stdout: 'piped',
        stderr: 'piped',
      });
      const stderr = new TextDecoder().decode(result.stderr);
      expect(result.code, stderr).toBe(0);
      expect(JSON.parse(new TextDecoder().decode(result.stdout))).toEqual([
        '@setu-ts/common',
        '@setu-ts/common/sub',
        '@custom/plain',
        '@custom/plain/util',
        '@custom/jsonc',
        '@custom/jsonc/deep/path',
        '@custom/json-wins',
        '@custom/npm-lib',
        '@custom/npm-lib/sub',
      ]);
    } finally {
      await nodeFs.rm(root, { recursive: true });
    }
  });
});

describe('full-stack vite.config.ts | client files', () => {
  const viteConfig = (runtime: TargetRuntime) =>
    projectFiles('probe', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime)).find(
      (file) => file.path === 'vite.config.ts',
    )!.contents;

  it('leaves the client files to the platform on Workers', () => {
    const workers = viteConfig('cloudflare-workers');
    for (const part of ['compressClientFiles', 'node:zlib', 'optimizeDeps', 'type Plugin']) {
      expect(workers).not.toContain(part);
      for (const runtime of ['node', 'deno', 'bun'] as const)
        expect(viteConfig(runtime), runtime).toContain(part);
    }
  });

  it('writes compressed copies of the text files a copy makes smaller', async () => {
    const root = await tempDir({ prefix: 'setu-compress-' });
    try {
      const stub = async (name: string, file: string, contents: string) => {
        await nodeFs.mkdir(`${root}/node_modules/${name}`, { recursive: true });
        await nodeFs.writeFile(
          `${root}/node_modules/${name}/package.json`,
          JSON.stringify({ type: 'module', exports: { [file]: './index.js' } }),
        );
        await nodeFs.writeFile(`${root}/node_modules/${name}/index.js`, contents);
      };
      await stub('vite', '.', 'export const defineConfig = (config) => config;');
      await stub('@react-router/dev', './vite', 'export const reactRouter = () => ({});');
      await stub('@tailwindcss/vite', '.', 'export default () => ({});');
      await nodeFs.writeFile(`${root}/package.json`, '{"type":"module"}');
      await nodeFs.writeFile(`${root}/vite.config.ts`, viteConfig('node'));
      const client = `${root}/build/client`;
      await nodeFs.mkdir(`${client}/assets`, { recursive: true });
      const text = 'const value = 1;\n'.repeat(200);
      await nodeFs.writeFile(`${client}/assets/app.js`, text);
      await nodeFs.writeFile(`${client}/assets/small.js`, 'export {};');
      await nodeFs.writeFile(`${client}/assets/photo.png`, text);
      await nodeFs.writeFile(`${client}/assets/noise.wasm`, randomBytes(4096));
      await nodeFs.writeFile(`${client}/robots.txt`, text);
      await nodeFs.writeFile(`${client}/robots.txt.br`, 'from public');
      await nodeFs.writeFile(
        `${root}/run.ts`,
        `import config from './vite.config.ts';
const plugin = config.plugins.find((entry) => entry.name === 'compress-client-files');
if (plugin.apply !== 'build' || plugin.buildApp.order !== 'post') throw new Error('wrong phase');
const root = import.meta.dirname;
await plugin.buildApp.handler({
  config: { root },
  environments: { client: { config: { build: { outDir: 'build/client' } } } },
});
await plugin.buildApp.handler({ config: { root }, environments: {} });
`,
      );
      const result = await runProcess(process.execPath, {
        args: [`${root}/run.ts`],
        stdout: 'piped',
        stderr: 'piped',
      });
      expect(result.code, new TextDecoder().decode(result.stderr)).toBe(0);
      expect((await nodeFs.readdir(client, { recursive: true })).sort()).toEqual([
        'assets',
        'assets/app.js',
        'assets/app.js.br',
        'assets/app.js.gz',
        'assets/noise.wasm',
        'assets/photo.png',
        'assets/small.js',
        'robots.txt',
        'robots.txt.br',
        'robots.txt.gz',
      ]);
      const read = (path: string) => nodeFs.readFile(`${client}/${path}`);
      expect(brotliDecompressSync(await read('assets/app.js.br')).toString()).toBe(text);
      expect(gunzipSync(await read('assets/app.js.gz')).toString()).toBe(text);
      expect((await read('robots.txt.br')).toString()).toBe('from public');
    } finally {
      await nodeFs.rm(root, { recursive: true });
    }
  });
});

describe('full-stack app files | module-level shape', () => {
  it('keeps every app/server/ module server-only by name', () => {
    const server = FULL_STACK_APP_FILES.filter((file) => file.path.startsWith('app/server/'));
    expect(server.length).toBeGreaterThan(0);
    for (const file of server) expect(file.path.endsWith('.server.ts'), file.path).toBe(true);
  });

  it('keeps the kernel types module free of value imports (pages import it as a type)', () => {
    const types = contentsOf('src/modules/products/products.types.ts');
    expect(types).not.toMatch(/^import /m);
  });
});

describe('full-stack csrf exclusions', () => {
  // M138: a workspace member's exclusions come from its CLI-owned transport
  // module, so the config holds only a call — which also keeps it inside the
  // language the CLI's own config reader classifies (audit round 5, C-R5).
  it('spreads the supplied exclusion call into csrf.exclude', () => {
    const args = FULL_STACK_TEMPLATE.appFactory!.args!({
      runtime: 'deno',
      csrfExclude: 'csrfExclusions()',
    });
    expect(args).toContain("csrf: { signInPage: '/login', exclude: [...csrfExclusions()] },");
    expect(args).not.toContain('\\');
  });

  it('excludes nothing when no exclusion is supplied', () => {
    expect(FULL_STACK_TEMPLATE.appFactory!.args!({ runtime: 'deno' })).toContain(
      "csrf: { signInPage: '/login' },",
    );
  });
});

describe('full-stack styling foundation (M123)', () => {
  it('emits a shadcn-ready project with copied MIT components', () => {
    const config = JSON.parse(contentsOf('components.json'));
    expect(config).toMatchObject({
      style: 'new-york',
      rsc: false,
      tsx: true,
      iconLibrary: 'lucide',
      tailwind: { config: '', css: 'app/app.css', baseColor: 'neutral', cssVariables: true },
      aliases: {
        components: '~/components',
        utils: '~/lib/utils',
        ui: '~/components/ui',
        lib: '~/lib',
        hooks: '~/hooks',
      },
    });
    for (const name of ['button', 'card']) {
      const source = contentsOf(`app/components/ui/${name}.tsx`);
      expect(source).toContain(`https://ui.shadcn.com/r/styles/new-york-v4/${name}.json`);
      expect(source).toContain('shadcn/ui, MIT licence');
      // Registry imports unchanged: the only edit to a copied source is its header.
      expect(source).toContain("import { cn } from 'cn';");
      expect(source).not.toContain('~/lib/utils');
    }
    expect(contentsOf('app/components/layouts/AppLayout.tsx')).toContain(
      "import { cn } from 'cn';",
    );
    expect(paths).not.toContain('app/lib/utils.ts');
    expect(contentsOf('vite.config.ts')).toContain('plugins: [tailwindcss(), reactRouter(),');
    expect(FULL_STACK_NPM_DEPENDENCIES).not.toHaveProperty('clsx');
    expect(FULL_STACK_NPM_DEPENDENCIES).not.toHaveProperty('tailwind-merge');
    const pins = {
      cn: '^0.5.0',
      'class-variance-authority': '^0.7.1',
      'radix-ui': '^1.8.1',
    };
    const deno = projectFiles('shop', 'deno', resolveHost(FULL_STACK_TEMPLATE, 'deno'));
    const imports = JSON.parse(deno.find((file) => file.path === 'deno.json')!.contents).imports;
    for (const [name, range] of Object.entries(pins)) {
      expect(FULL_STACK_NPM_DEPENDENCIES[name]).toBe(range);
      expect(imports[name]).toBe(`npm:${name}@${range}`);
    }
  });
  it('emits the window-scrolling shell and early theme script', () => {
    const root = contentsOf('app/root.tsx');
    expect(root).toContain("<html lang='en' suppressHydrationWarning>");
    expect(root).toMatch(
      /<head>\s*<script\s+nonce=\{nonce\}\s+suppressHydrationWarning\s+dangerouslySetInnerHTML=\{\{ __html: THEME_SCRIPT \}\}/,
    );
    const layout = contentsOf('app/components/layouts/AppLayout.tsx');
    for (const hook of ['frame', 'header', 'sidebar', 'content'])
      expect(layout).toContain(`data-shell='${hook}'`);
    expect(layout).toContain('sticky top-0 z-40');
    expect(layout).toContain('sticky top-14');
    expect(layout).toContain('overflow-x-auto');
    expect(layout).not.toContain('content.current.scrollTop');
    expect(layout).not.toContain('h-dvh');
    expect(layout).toContain('bg-accent text-accent-foreground');
    expect(contentsOf('app/components/layouts/LoginLayout.tsx')).toContain('<Card>');
    for (const route of ['_index', 'products._index'])
      expect(contentsOf(`app/routes/_app/${route}.tsx`)).toContain('<Card>');
    expect(contentsOf('app/routes/_auth/login.tsx')).toContain(
      "<Button type='submit' disabled={submitting}>",
    );
    expect(contentsOf('app/components/theme-toggle.tsx')).toContain("variant='ghost'");
    expect(contentsOf('app/components/theme-toggle.tsx')).toContain(
      "media.removeEventListener('change', apply)",
    );
    expect(contentsOf('app/app.css')).toContain('--primary:');
  });
});

it('M139a rotates the session before the template login raises privileges', () => {
  const login = FULL_STACK_APP_FILES.find(
    (file) => file.path === 'app/routes/_auth/login.tsx',
  )!.contents;
  const rotate = login.indexOf('session.regenerate()');
  expect(rotate).toBeGreaterThanOrEqual(0);
  expect(rotate).toBeLessThan(login.indexOf("session.set('userEmail'"));
  expect(login).toContain('getService(context, <TOKEN>)');
});

it('renders workspace development ports for a full-stack member', () => {
  const readme = FULL_STACK_README_SECTION('setu', 'node', true);
  expect(readme).toContain('Application and Vite ports come from `setu.workspace.json`');
});

it('M139a executes the generated login with a real session and rotates its id', async () => {
  const { transform } = await import('esbuild');
  const { createApplication } = await import('@setu-ts/kernel');
  const { RuntimePlugin } = await import('@setu-ts/runtime');
  const { SessionPlugin, getSession } = await import('@setu-ts/session-plugin');
  const login = contentsOf('app/routes/_auth/login.tsx');
  const action = login.slice(
    login.indexOf('let warnedAboutPlaceholder'),
    login.indexOf('export default function LoginRoute'),
  );
  const compiled = await transform(
    `
    const getSession = (context) => context.session;
    const CAPABILITIES = { LOGGER: 'logger' };
    const servicesContext = Symbol();
    const getService = (context) => context.logger;
    const redirect = (path) => new Response(null, { status: 302, headers: { location: path } });
    ${action}
  `,
    { loader: 'ts', format: 'esm', define: { 'import.meta.env.PROD': 'true' } },
  );
  const module = (await import(`data:text/javascript;base64,${btoa(compiled.code)}`)) as {
    action: (args: {
      request: Request;
      context: {
        session: import('@setu-ts/common').ISession;
        get: () => { has: () => boolean };
        logger: { warn: (text: string) => void };
      };
    }) => Promise<Response>;
  };
  const warnings: string[] = [];
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      SessionPlugin({
        secret: 'm139a-session-secret-at-least-32-characters',
        cookie: { secure: false },
      }),
    ],
  });
  const ids: string[] = [];
  app.router.get('/before', (ctx) => {
    const session = getSession(ctx);
    ids.push(session.id);
    session.set('preLogin', true);
    return ctx.response.send();
  });
  app.router.post('/login', async (ctx) => {
    const session = getSession(ctx);
    expect(session.id).toBe(ids.at(-1));
    const result = await module.action({
      request: new Request('http://localhost/login', {
        method: 'POST',
        body: new URLSearchParams({ email: 'ada@example.com' }),
      }),
      context: {
        session,
        get: () => ({ has: () => true }),
        logger: {
          warn: (text) => {
            warnings.push(text);
          },
        },
      },
    });
    ids.push(session.id);
    expect(session.get('userEmail')).toBe('ada@example.com');
    return ctx.response
      .status(result.status)
      .header('Location', result.headers.get('location') ?? '')
      .send();
  });
  await app.start();
  try {
    const before = await app.fetch(new Request('http://localhost/before'));
    const cookie = before.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ');
    await before.text();
    const after = await app.fetch(
      new Request('http://localhost/login', { method: 'POST', headers: { cookie } }),
    );
    expect(after.status).toBe(302);
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(ids[0]);
    const newCookie = after.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ');
    await after.text();
    await (
      await app.fetch(
        new Request('http://localhost/login', { method: 'POST', headers: { cookie: newCookie } }),
      )
    ).text();
    expect(warnings).toEqual([
      'Placeholder sign-in accepts any password. Run setu add auth --sign-in (not on Workers), or write a check in the login action.',
    ]);
  } finally {
    await app.stop();
  }
});

it('M140b describes SSR neutrally and omits TLS proxy instructions on Workers', () => {
  for (const runtime of ['node', 'cloudflare-workers'] as const) {
    const files = projectFiles('shop', runtime, resolveHost(getTemplate('full-stack')!, runtime));
    const config = files.find((file) => file.path === 'setu.config.ts')!.contents;
    expect(config).toContain('Supplied by the entry: the compiled server build in production');
    expect(
      files.find((file) => file.path === 'README.md')!.contents.includes('## Behind a TLS proxy'),
    ).toBe(runtime === 'node');
  }
});
