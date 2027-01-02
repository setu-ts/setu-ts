/**
 * The `full-stack` template: a React Router 8 application served by the
 * framework.
 *
 * This is the one template that composes through a starter instead of inlining
 * its plugin list. The other three name nine to thirteen plugins, which reads
 * fine; the full-stack set is twenty-two, and a generated file a human is meant
 * to open and edit should not open with twenty-two imports of things they did
 * not choose. `createFullStackAppFromConfig` names that composition once, and
 * the generated file shows only what this project decides.
 *
 * @module
 */

import type { TargetRuntime } from '../constants.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';
import type { AppFactoryRenderContext, LocalImport, TemplateDefinition } from './registry.ts';
import { WORKERS_CLIENT_ADDRESS } from './workers-client-address.ts';
import {
  seamFiles,
  seamLocalImports,
  seamPluginRegistrations,
  seamSetupCalls,
  seamsFor,
} from './seam.ts';
import { renderConfigOptions } from './env-file.ts';
import { FULL_STACK_UI_FILES } from './full-stack-ui-files.ts';
import { FULL_STACK_APP_FILES, FULL_STACK_README_SECTION } from './full-stack-app-files.ts';
import { fullStackModuleFiles } from './full-stack-module-files.ts';
import { REGISTER_MODULES_EXPORT } from '../seams/modules.ts';
import { TEST_DEPENDENCY_MANIFEST } from './test-deps.ts';
import {
  buildFullStackBuildFiles,
  FULL_STACK_CHECK_TASK,
  FULL_STACK_DENO_COMPILER_OPTIONS,
  FULL_STACK_DENO_IMPORTS,
  renderFullStackDevEntry,
  FULL_STACK_NPM_DEPENDENCIES,
  FULL_STACK_NPM_DEV_DEPENDENCIES,
  FULL_STACK_TSCONFIG_OPTIONS,
} from './full-stack-build-files.ts';
import { SWAGGER_UI_DIST_VERSION } from './swagger-version.ts';
import { defaultLogger } from './logger.ts';
import { siteUrl } from '../utils/repository-links.ts';

/** Reads the proxies a project on its own server trusts. */
const TRUSTED_PROXIES_SETUP = `      const trustedProxies = config.get<string>('TRUSTED_PROXIES', { default: '' })
        .split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      const forwardedHost = config.get<string>('TRUST_FORWARDED_HOST', { default: '' });
      if (forwardedHost !== '' && forwardedHost !== 'false' && forwardedHost !== 'true') {
        throw new Error("TRUST_FORWARDED_HOST must be 'true', 'false' or empty");
      }
      const trustForwardedHost = forwardedHost === 'true';
      if (trustForwardedHost && trustedProxies.length === 0) {
        throw new Error(
          'TRUST_FORWARDED_HOST=true needs TRUSTED_PROXIES: list the proxies that overwrite X-Forwarded-Host',
        );
      }
`;

/**
 * Framework packages the emitted `app/` tree imports.
 *
 * One list, read twice: the manifest pins them, and the server build treats
 * them as external. Declared here so those two cannot disagree — a package
 * bundled into the server build rather than externalised gets a second copy,
 * and context keys stop matching across it.
 */
export const FULL_STACK_APP_FRAMEWORK_PACKAGES = ['react-router-plugin', 'common'] as const;

/**
 * Renders the argument list for `createFullStackAppFromConfig`.
 *
 * Static assets and dotenv configuration are runtime-dependent in this template.
 * On Cloudflare Workers there is no filesystem, so the framework's asset
 * handler would answer 404 for every asset; omitting `assetsDir` registers no
 * asset route at all and leaves serving to the platform's own static-asset
 * binding, which is what a Workers deployment should use anyway. Everywhere
 * else the framework serves the client build directly. Workers also have no
 * filesystem, so their `ConfigPlugin` reads the request bindings rather than a
 * dotenv path.
 *
 * @param context - The selected runtime and any workspace-only factory inputs
 * @returns Source for the call's arguments, without the enclosing parentheses
 */
function fullStackArgs(context: AppFactoryRenderContext): string {
  const { runtime, discoveryOptions, csrfExclude } = context;

  // Indented to sit inside `const app = await …(` at two spaces, so the
  // generated file reads as hand-written source rather than as output.
  //
  // `{ env }` is passed on every target, not only Workers. Off Workers the
  // parameter is undefined and the factory reads the platform environment as
  // usual; on Workers it is the per-request bindings object, which is the only
  // place configuration exists there.
  const discovery =
    discoveryOptions === undefined ? '' : `\n        serviceDiscovery: ${discoveryOptions}(),`;
  const config =
    runtime === 'cloudflare-workers'
      ? ''
      : `, config: ${renderConfigOptions(context.envFilePath ?? '.env')}`;
  // A workspace member's exclusions come from its CLI-owned transport module
  // (M138), so a later change to its RPC style regenerates that module and leaves
  // this config alone. The call keeps the config inside the language the CLI's
  // own config reader classifies: no regex literal, no backslash.
  const csrf =
    csrfExclude === undefined
      ? "{ signInPage: '/login' }"
      : `{ signInPage: '/login', exclude: [...${csrfExclude}] }`;

  const openapi = [
    ...(context.apiTitle === undefined ? [] : [`title: '${context.apiTitle}'`]),
    ...(context.swaggerAssets === 'cdn' ? ["swagger: { assets: 'cdn' }"] : []),
  ].join(', ');

  // The RETURN TYPE annotation is X5-2's whole fix, and it is load-bearing
  // rather than decorative. TypeScript does NOT apply excess-property checking
  // to an object literal returned from a contextually-typed callback, so
  // `(config) => ({ … })` accepted a misspelled arm and an option that does not
  // exist — both type-checked, booted, and logged nothing, while a NESTED
  // mistake (`drizzleInstance` one level too high) became a startup crash whose
  // error named the adapter rather than the option. Probed against the real
  // type: with the annotation the same literal raises TS2561 naming the key and
  // its nearest match; without it, nothing at all.
  // M113d §3.10: the arm is chosen at RUNTIME by the generated code, but the
  // assetsDir decision is made HERE — the generated config has no \`runtime\`
  // in scope, and assets are served by the platform binding on Workers.
  // The dev spread stays clean because \`ssr\` is a union: the module object
  // carries no dev fields and the dev object carries no \`serverBuild\`, so
  // neither spread can leak an optional property into the other arm under
  // exactOptionalPropertyTypes.
  const moduleArm = "ssr !== undefined && 'serverBuild' in ssr";
  const reactRouterArm =
    runtime === 'cloudflare-workers'
      ? `...(${moduleArm} ? { serverBuild: ssr.serverBuild } : {
            // Absolute, deliberately: the plugin does \`await import(serverBuildPath)\`,
            // and a relative specifier there would resolve against the PLUGIN's
            // module rather than this project.
            serverBuildPath: new URL('./build/server/index.js', import.meta.url).href,
          }),`
      : `...(${moduleArm} ? { serverBuild: ssr.serverBuild } : {
            // Absolute, deliberately: the plugin does \`await import(serverBuildPath)\`,
            // and a relative specifier there would resolve against the PLUGIN's
            // module rather than this project.
            serverBuildPath: new URL('./build/server/index.js', import.meta.url).href,
            ...(ssr === undefined ? { assetsDir: './build/client/assets' } : ssr),
          }),
          // The production entry passes the module, and the socket server then
          // serves the client bundle the page loads itself.
          ...('serverBuild' in (ssr ?? {}) ? { assetsDir: './build/client/assets' } : {}),`;

  // The call wraps onto its own line and the body sits two spaces deeper than
  // the single-line form: this argument is long enough that Prettier wraps the
  // call, and a generated project must pass its OWN \`prettier --check\` (M63).
  return `
    (config): FullStackStarterOptions => {
${runtime === 'cloudflare-workers' ? '' : TRUSTED_PROXIES_SETUP}      return {${context.runtimeOptions === undefined ? '' : `\n        runtime: ${context.runtimeOptions},`}
        reactRouter: {
          // Production entries pass the compiled server build as a MODULE so
          // bundling cannot relocate a path relative to import.meta.url.
          // Config callers without the entry (tests and setu commands) keep
          // the absolute path fallback; development supplies the Vite runtime.
          ${reactRouterArm}
          populateLoadContext: (ctx, context) => {
            // The values a page reads that are not services. Services — a
            // module's, or the logger — come through getService(context, TOKEN),
            // which the plugin binds to this request. The keys come from
            // contextKeyFor(), so the copy of context-keys.server.ts inlined into
            // the server build resolves to the same key objects this module holds.
            context.set(requestIdContext, ctx.id);
            context.set(sessionContext, getSession(ctx));
            // A getter, not the token: reading it marks the response per-visitor,
            // so only a page that embeds the token should pay that.
            context.set(csrfContext, () => getCsrfToken(ctx));
          },
        },
        session: {
          secret: config.getOrThrow<string>('SESSION_SECRET'),
          // A form sent after the session ended goes to the sign-in page.
          csrf: ${csrf},
        },
        // Opted in by the scaffold, with the probe and scrape paths excluded so a
        // kubelet does not write a log line per poll. The plugin's own default
        // (off) is unchanged.
        logger: {
          transport: '${context.logger ?? defaultLogger(runtime)}',
          requestLogging: true,
          excludePaths: ['/live', '/ready', '/health', '/metrics'],
        },${context.messaging === undefined ? '' : `\n        messaging: ${context.messaging},`}${context.queue === undefined ? '' : `\n        queue: ${context.queue},`}${discovery}
        // Preserve Origin on native form posts; send no cross-origin referrer.
        // A nonce-based CSP, enforced everywhere except the Vite development
        // server (dev.ts passes mode 'development'), which injects inline styles
        // and an HMR websocket: read the reports in the browser console before
        // deploying. WebAssembly and workers need more; the README's Content
        // Security Policy section says what.
        httpSecurity: {
          headers: {
            referrerPolicy: 'same-origin',
            contentSecurityPolicy: {
              nonce: true,
              defaultSrc: "'self'",
              scriptSrc: "'self' 'strict-dynamic'",
              styleSrc: "'self' 'unsafe-inline'${context.swaggerAssets === 'cdn' ? ' https://unpkg.com' : ''}",
              imgSrc: "'self' data:",
              connectSrc: "'self'",
              objectSrc: "'none'",
              baseUri: "'self'",
              frameAncestors: "'none'",
              formAction: "'self'",
              reportOnly: ssr !== undefined && 'mode' in ssr && ssr.mode === 'development',
            },
          },
          ${
            runtime === 'cloudflare-workers'
              ? `${WORKERS_CLIENT_ADDRESS},`
              : `...(trustedProxies.length > 0
            ? { ipSecurity: { trustProxy: true, trustedProxies, trustForwardedHost } }
            : {}),`
          }
        },${openapi === '' ? '' : `\n        openapi: { ${openapi} },`}
      };
    },
    { env${config} },
  `;
}

/**
 * The app-local modules the generated `setu.config.ts` imports.
 *
 * Named rather than inline because the seam barrels are appended to it — two
 * `localImports` keys in one object literal would leave the later one silently
 * winning.
 */
const FULL_STACK_LOCAL_IMPORTS: readonly LocalImport[] = [
  {
    symbols: ['csrfContext', 'requestIdContext', 'sessionContext'],
    from: './app/server/context-keys.server.ts',
  },
  // Modular from the start (M130 §3.4): the template ships src/modules/, and
  // `setu g module` adds to the barrel this import reads.
  { symbols: [REGISTER_MODULES_EXPORT], from: './src/modules/index.ts' },
];

/** The statement that registers every module's routes and request-bound service. */
const FULL_STACK_MODULE_SETUP = `${REGISTER_MODULES_EXPORT}(app.router, app.services);`;

/**
 * The seams a full-stack project hosts.
 *
 * X5-8: the generated README tells the developer to run `setu generate service`,
 * and doing so wrote into `src/` — a second service directory beside the
 * template's own `app/services/`, imported by nothing and type-checked by
 * neither of the project's check paths. `setu generate route` behaved the same
 * way and answered 404, while its barrel blamed an "old scaffold" for a line the
 * current template never emitted.
 *
 * The gated families are absent because this host installs no plugin of its own
 * — `seamsFor` filters them — so what remains is exactly the set a
 * starter-composed project can consume.
 */
// The controller family is dropped: a full-stack project is modular from the
// start, and a flat `src/controllers/` barrel beside `src/modules/` would be the
// "mixed" layout every generator refuses (M130 §3.4).
const FULL_STACK_SEAMS = seamsFor(new Set<string>()).filter(
  (spec) => spec.schematic !== 'controller',
);

/** The files the template emits on `runtime`; the platform serves the client files on Workers. */
function fullStackFiles(runtime: TargetRuntime): readonly GeneratedFile[] {
  return [
    ...FULL_STACK_APP_FILES,
    ...fullStackModuleFiles(),
    ...FULL_STACK_UI_FILES,
    ...buildFullStackBuildFiles(
      FULL_STACK_APP_FRAMEWORK_PACKAGES,
      runtime !== 'cloudflare-workers',
    ),
    ...seamFiles(FULL_STACK_SEAMS),
  ];
}

/**
 * The `full-stack` template definition.
 *
 * Registers no plugins of its own: `appFactory` supplies the whole set, and
 * the starter adds the error-handler middleware itself, so `middleware` is
 * empty rather than duplicating it. A non-empty TRUSTED_PROXIES list of IPv4
 * or IPv6 addresses or CIDRs enables forwarded identity and public-origin
 * trust for TLS proxy deployments.
 */
export const FULL_STACK_TEMPLATE: TemplateDefinition = {
  name: 'full-stack',
  description: 'React Router 8 SSR app — the full plugin set, composed from configuration',
  plugins: [],
  middleware: [],
  appFactory: {
    pkg: 'full-stack-starter',
    symbol: 'createFullStackAppFromConfig',
    args: fullStackArgs,
    // The REST starter underneath registers these unconditionally; listed here
    // because the factory hides them from the plugin list the README reads.
    composes: ['health-plugin', 'metrics-plugin', 'openapi-plugin', 'logger-plugin'],
    parameter: {
      name: 'ssr',
      type: "{ serverBuild: unknown } | Pick<ReactRouterPluginOptions, 'assetsDir' | 'loadRequestHandler' | 'mode'>",
      doc: 'Supplied by the entry: the compiled server build in production, the Vite runtime in local development.',
      readOn: ['deno', 'node', 'bun', 'cloudflare-workers'],
    },
  },
  routes: [
    { path: '/', purpose: 'the home page, server-rendered by React Router' },
    {
      path: '/products',
      purpose: 'a page behind sign-in (it redirects to `/login`) whose form adds a product',
    },
    { path: '/logout', purpose: 'the sign-out page; its form posts to its action' },
    {
      path: '/login',
      purpose:
        'the sign-in form, which accepts any password until you run `setu add auth --sign-in` (not on Workers) or write a check in its action',
    },
    { path: '/api/products', purpose: 'the products module API, the same service the page reads' },
  ],
  packageImports: [
    { pkg: 'exceptions' },
    // The annotation that restores excess-property checking on the resolver
    // (X5-2). A type-only import, so it costs the generated project nothing at
    // runtime.
    { pkg: 'full-stack-starter', symbols: ['type FullStackStarterOptions'] },
    // The load-context bridge in the generated setu.config.ts.
    { pkg: 'session-plugin', symbols: ['getCsrfToken', 'getSession'] },
    // Imported by the products module (requestServiceToken, requestService,
    // resolveRequestService) and by app/entry.server.tsx; setu.config.ts names
    // no common symbol beyond IPlugin.
    { pkg: 'common' },
    // Imported by app/server/context-keys.server.ts for contextKeyFor(), so the
    // manifest must carry it even though setu.config.ts names no symbol.
    { pkg: 'react-router-plugin', symbols: ['type ReactRouterPluginOptions'] },
  ],
  files: fullStackFiles('node'),
  filesForRuntime: fullStackFiles,
  localImports: [...FULL_STACK_LOCAL_IMPORTS, ...seamLocalImports(FULL_STACK_SEAMS)],
  // Statements rather than plugin-array entries: this host composes through a
  // starter, so `plugins` must stay empty and there is nothing to spread into.
  setupCalls: [
    FULL_STACK_MODULE_SETUP,
    ...seamSetupCalls(FULL_STACK_SEAMS),
    ...seamPluginRegistrations(FULL_STACK_SEAMS),
  ],
  extraTasks: FULL_STACK_CHECK_TASK,
  manifest: {
    readmeSection: (cli, runtime, member) =>
      FULL_STACK_README_SECTION(cli, runtime, member) +
      (runtime === 'cloudflare-workers'
        ? ''
        : `
## Behind a TLS proxy

React Router actions answer 400 behind TLS termination unless the proxy is trusted. Set
TRUSTED_PROXIES to a comma-separated list of your proxies' own addresses (for example, 10.0.0.5).
This trusts their forwarded client IP and protocol headers. A wide range such as 10.0.0.0/8 also
trusts every other machine in that network. The public host stays the Host header the proxy
sends; if your proxy rewrites Host and writes X-Forwarded-Host itself, also set
TRUST_FORWARDED_HOST=true (keep it off behind a proxy that passes a
client's X-Forwarded-Host through), as the deployment guide describes:
${siteUrl('docs/deployment/')}. Leave TRUSTED_PROXIES empty for direct access. List proxies as
IPv4 or IPv6 addresses or CIDRs. Never use 0.0.0.0/0, which trusts every IPv4 client's forwarded
headers, so any client can choose its own address and origin. ::/0 is just as wrong: it trusts
every IPv6 client. ::ffff:0:0/96, an IPv4-mapped range, is just as wrong: it trusts every IPv4
client.
`) +
      (runtime === 'cloudflare-workers'
        ? ''
        : `
## Restarting in development

An edit under \`src/\` or in \`setu.config.ts\` restarts the server, and records held in memory are lost. An edit under \`app/\` updates the page without a restart, except in a file \`setu.config.ts\` imports, such as \`app/server/context-keys.server.ts\`.
`) +
      `
## Typed route modules

Import a page's generated types as \`import type { Route } from './+types/<file>.ts'\`.
`,
    envFilePath: '.env',
    // `fullStackArgs` emits `config.getOrThrow<string>('SESSION_SECRET')`, so
    // without this the template scaffolds a project that throws at startup.
    envVariables: [
      {
        name: 'TRUSTED_PROXIES',
        description:
          'Your proxies (IPv4 or IPv6 addresses or CIDRs), comma-separated; trusts their forwarded client IP and protocol (behind a TLS-terminating proxy, actions otherwise answer 400); the forwarded host also needs TRUST_FORWARDED_HOST=true. Never 0.0.0.0/0: it trusts every IPv4 client. ::/0 is just as wrong: it trusts every IPv6 client. ::ffff:0:0/96, an IPv4-mapped range, is just as wrong: it trusts every IPv4 client.',
        develop: '',
      },
      {
        name: 'TRUST_FORWARDED_HOST',
        description:
          'Set true only when TRUSTED_PROXIES overwrite X-Forwarded-Host; leave empty otherwise.',
        develop: '',
      },
      {
        name: 'SESSION_SECRET',
        description: 'Signs and encrypts session cookies. Use a long random value in production.',
        generated: 'secret',
      },
    ],
    // The one template with a real frontend build, and the only one that should
    // therefore carry an npm manifest on a Deno or Workers target.
    npmBuild: {
      script: 'react-router build',
      // The bin of the project's own installed copy, resolved from `package.json`
      // and `deno.lock`: locked, matching the app's react-router range, and adding
      // nothing to the lock. Named rather than given as a path because a workspace
      // member on Deno before 2.9 has no `node_modules` of its own; Deno's task
      // runner finds the bin in the root's. An unversioned `npm:` specifier with
      // `--no-lock` fetched the newest release on every build.
      denoCommand: 'react-router build',
      outputDir: 'build',
      // React Router's typegen writes here (`react-router typegen`, and the Vite
      // plugin during dev/build). It is generated source, not the project's, so
      // it is ignored and excluded exactly like the build.
      generatedDirs: ['.react-router'],
      devEntry: renderFullStackDevEntry(),
    },
    npmDependencies: {
      ...FULL_STACK_NPM_DEPENDENCIES,
      'swagger-ui-dist': SWAGGER_UI_DIST_VERSION,
      zod: '^4.6.6',
    },
    // The test packages are merged in because `setu generate module` is ungated
    // since M65: this template can emit a `<name>.test.ts` too, and a host
    // that emits a test file must declare what that file imports.
    npmDevDependencies: {
      ...TEST_DEPENDENCY_MANIFEST.npmDevDependencies,
      ...FULL_STACK_NPM_DEV_DEPENDENCIES,
    },
    tsconfigCompilerOptions: FULL_STACK_TSCONFIG_OPTIONS,
    denoImports: { ...TEST_DEPENDENCY_MANIFEST.denoImports, ...FULL_STACK_DENO_IMPORTS },
    // Vite reads `tsconfig.json`; `deno check` reads `deno.json` and ignores it.
    // Without the same JSX settings in both, `vite build` succeeds while
    // `deno check` fails on every route with `TS2686 'React' refers to a UMD
    // global`. No decorator option appears here, and none is needed anywhere:
    // the decorator surface is TC39 standard decorators.
    denoCompilerOptions: FULL_STACK_DENO_COMPILER_OPTIONS,
    // The SSR plugin imports the compiled server build and reads client assets
    // through the runtime filesystem; without this the project starts and then
    // fails on its first request. `--allow-sys` is for `HealthPlugin`, which the
    // full-stack starter composes — its `self` indicator reads the hostname.
    denoPermissions: ['--allow-read', '--allow-sys'],
  },
  runtimeSwaps: {
    // M113d §3.10: the full-stack Workers project builds before it bundles.
    // The static import of the server build in src/index.ts cannot resolve
    // until `react-router build` has run, and the client bundle must be served
    // as platform assets — no socket target needs either stanza.
    'cloudflare-workers': {
      appFactoryContext: { swaggerAssets: 'cdn' },
      removePackages: [],
      addPlugins: [],
      // The rule the page plugin applies on the other runtimes, where it serves these files.
      files: [
        {
          path: 'public/.assetsignore',
          contents: `# Files the platform does not serve. The build copies this file into build/client.
.*
!/.well-known
`,
        },
      ],
      wranglerToml: `
# The client build is served as platform assets before the Worker runs, so a
# file in it answers instead of an application route with the same path, and
# the application's middleware never sees that request: no security headers, no
# authentication. Keep only public files here. It holds the hashed bundles under
# /assets/ and any files from public/; every other path reaches the application.
[assets]
directory = "./build/client"

# \`wrangler dev\` and \`wrangler deploy\` build the client and server BEFORE
# bundling the Worker — the static import in src/index.ts cannot resolve until
# the server build exists. The frontend build runs on every \`wrangler dev\`
# start; for this template that is well under a second.
[build]
command = "npm run build"`,
    },
  },
  // Every runtime is supported: a missing filesystem makes the asset handler
  // answer 404 rather than throw, and this template omits the asset route
  // entirely on Workers, so nothing here needs refusing.
};
