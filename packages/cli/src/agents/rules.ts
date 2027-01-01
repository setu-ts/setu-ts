/** Ordered application guidance, checked against source exports by the card gate. */
import type { ProjectFacts } from './facts.ts';
import { hasPackage, notInstalledAddables } from './not-installed.ts';

/**
 * The verification commands a brief may tell an agent to run, in order.
 *
 * @param facts - The gathered project facts
 * @returns Script names (npm) or literal commands (Deno's lint and fmt)
 */
export function verificationCommands(facts: ProjectFacts): readonly string[] {
  const has = (name: string): boolean => facts.commands.includes(name);
  return facts.runtime === 'deno'
    ? [
        ...(has('check') ? ['check'] : []),
        'deno lint',
        'deno fmt --check',
        ...['test', 'test:e2e'].filter(has),
      ]
    : ['check', 'lint', 'format:check', 'test', 'test:e2e'].filter(has);
}

/** A rule's applicability and the packages whose exports its prose uses. */
export interface IRuleBlock {
  readonly id: string;
  readonly packages: readonly string[];
  readonly text: string;
  readonly applies: (facts: ProjectFacts) => boolean;
  /** The addable package `text` imports from; one a starter provides may be undeclared. */
  readonly importsFrom?: string;
}

/** Fixed order is the priority order in the generated brief. */
export const RULE_BLOCKS: readonly IRuleBlock[] = [
  {
    id: 'verify',
    packages: [],
    // Only commands this project has: an existing npm project may define no
    // lint or format:check script; Deno's own lint and fmt are always there.
    applies: (f) => verificationCommands(f).length > 0,
    text: 'Before reporting done, run {{verify}}.',
  },
  {
    id: 'generate',
    packages: [],
    applies: () => true,
    text: 'Use setu generate, then edit; follow its guidance. Route or page middleware: `setu generate policy <name>`. Named route changed: setu types. Never edit CLI-owned index.ts files. Kernel routes live only in *.controller.ts: src/controllers/ (services: src/services/); after the first setu g module, only src/modules/<name>/ (--module). Moved one? setu sync.',
  },
  {
    id: 'services',
    packages: [],
    applies: () => true,
    text: 'Never import a plugin into another. Use ctx.services.get with matching `CAPABILITIES` token/interface from `@setu-ts/common`.',
  },
  {
    id: 'add-first',
    packages: [],
    // Omitted when nothing is listed under Not installed: the rule would point at an empty list.
    applies: (f) => notInstalledAddables(f).length > 0,
    text: 'Never hand-write what a package under Not installed provides (a cache, queue, event bus, auth): setu add it.',
  },
  {
    id: 'functional',
    packages: [],
    applies: (f) => f.style === 'functional',
    text: 'Routes: router.get or `RouteDefinition` (middleware, handler). Return ctx.response.json(value); status(code) chains. `MiddlewareFunction`: (ctx, next); await next() or respond and return. Schemas: <name>.schemas.ts.',
  },
  {
    id: 'functional-validation',
    packages: ['validation-plugin'],
    applies: (f) => f.style === 'functional' && hasPackage(f, 'validation-plugin'),
    importsFrom: 'validation-plugin',
    text: 'Bind const body = validateBody(S); use body as middleware, read body.value(ctx).',
  },
  {
    id: 'class-based',
    packages: ['decorator-plugin', 'di-plugin'],
    applies: (f) => f.style === 'class-based',
    text: 'Use `@Controller`/`@Get` on classes/methods. TC39 decorators: no parameter decorators. `@Params(Body(), Param("id"))` names method arguments; class-level `@Inject("token")` names constructor dependencies. `@Injectable({ token })` services are built by `DiPlugin`. Use `@Transactional`, `@Cacheable`, `@CacheEvict` and `@UseMiddleware`. Register `@Respond`, `@Subscribe`, `@SubscribeBatch`, `@Processor` and `@Subscription` classes via `DecoratorPlugin({ ingress })`.',
  },
  {
    id: 'cross-module-functional',
    packages: [],
    applies: (f) => f.style === 'functional' && !hasPackage(f, 'react-router-plugin'),
    text: 'Use another module through its service, not its store: import the function from `../<other>/<other>.service.ts`. If two need each other, move the shared part to a third.',
  },
  {
    id: 'cross-module-full-stack',
    packages: [],
    applies: (f) => f.style === 'functional' && hasPackage(f, 'react-router-plugin'),
    text: 'Use another module through its service, not its store: `resolveRequestService(ctx, OTHER)` from `@setu-ts/common` in the service factory, `OTHER` from `../<other>/<other>.token.ts`. If two need each other, move the shared part to a third.',
  },
  {
    id: 'cross-module-class-based',
    packages: ['decorator-plugin'],
    applies: (f) => f.style === 'class-based',
    text: 'Use another module through its service, not its store: `@Inject("<other>-service")`. If two need each other, move the shared part to a third.',
  },
  {
    id: 'time',
    packages: [],
    applies: () => true,
    text: 'ctx.startTime is monotonic milliseconds. Resolve `IRuntimeServices` via `CAPABILITIES.RUNTIME`; duration: runtime.hrtime() - ctx.startTime; wall clock: runtime.now().',
  },
  {
    id: 'errors',
    packages: ['exceptions'],
    // Read from the manifest alone: `exceptions` is no starter arm, so only a
    // direct dependency gives a project the factories this rule names.
    applies: (f) => f.installed.has('exceptions'),
    text: 'Use `notFound`, `badRequest`, `unauthorized` factories from `@setu-ts/exceptions`. Preserve the project’s error-handler config; it can render RFC 9457 Problem Details.',
  },
  {
    id: 'config',
    packages: [],
    applies: () => true,
    text: '`IConfig` (`CAPABILITIES.CONFIG`): `config.get(k, { default })` absent only; `config.get(k) || v` blank strings; `config.getOrThrow(k)`. Options run before config loads.',
  },
  {
    id: 'imports',
    packages: [],
    applies: () => true,
    text: 'Use .ts import suffixes where required; `import type` for types.',
  },
  {
    id: 'node-tests',
    packages: ['testing'],
    applies: (f) => f.runtime === 'node',
    text: 'Tests: node:test, node:assert; build the app with `createTestApplication()` from `test/support/app.ts`. Inject requests, check statusCode/body/headers; await app.stop() in finally. Use `fakeMailer`, `fakeQueue` and `fakeNotifier` from `@setu-ts/testing`.',
  },
  {
    id: 'bun-tests',
    packages: ['testing'],
    applies: (f) => f.runtime === 'bun',
    text: 'Tests: `bun:test`; build the app with `createTestApplication()` from `test/support/app.ts`. Inject requests; await app.stop() in finally. Use `fakeMailer`, `fakeQueue` and `fakeNotifier` from `@setu-ts/testing`.',
  },
  {
    id: 'deno-tests',
    packages: ['testing'],
    applies: (f) => f.runtime === 'deno',
    text: 'Tests: `@std/testing/bdd`, `@std/expect`; build the app with `createTestApplication()` from `test/support/app.ts`. Inject requests; await app.stop() in finally. Use `fakeMailer`, `fakeQueue` and `fakeNotifier` from `@setu-ts/testing`.',
  },
  {
    id: 'workers-tests',
    packages: ['testing'],
    applies: (f) => f.runtime === 'cloudflare-workers',
    text: 'Tests: node:test, node:assert under `tsx --test`; `startTestServer()` from `test/support/server.ts`, `fetch(server.baseUrl + path)`; `await server.stop()` in finally.',
  },
  {
    id: 'full-stack',
    packages: ['react-router-plugin'],
    applies: (f) => hasPackage(f, 'react-router-plugin') && f.runtime !== 'cloudflare-workers',
    text: "Routes: app/routes/{_app,_auth}/. Loaders resolve services with `getService(context, TOKEN)` from `@setu-ts/react-router-plugin`; context keys carry only non-service values. Route middleware (`export const middleware = [requireUser]`) guards pages and actions for sign-in; `setu add auth --sign-in` writes the ready-made one. `pagePolicies` map a route id to `{ middleware: [...], on: 'action' }` — kernel middleware `(ctx, next)` for kernel-level guards (rate limits, uploads) on one operation. The module’s `Map` is a sample store a repository replaces; no other module-level caches. `g module --page`: list, detail and edit pages. Dev: start:dev (Vite in-process; no build). Production: build then start on Node, Deno, Bun. Style: Tailwind, app/components/ui/, cn. Kernel routes beat pages (generate refuses collisions); prefix APIs /api/. Pages write through their `action` (`<Form>`/`useFetcher`; refusals: `pageAction`, `serviceCall`); files and streams: resource routes. `/api` is for outside callers (`g module --page --api`).",
  },
  {
    id: 'full-stack-workers',
    packages: ['react-router-plugin'],
    applies: (f) => hasPackage(f, 'react-router-plugin') && f.runtime === 'cloudflare-workers',
    text: "Routes: app/routes/{_app,_auth}/. Loaders resolve services with `getService(context, TOKEN)` from `@setu-ts/react-router-plugin`; context keys carry only non-service values. Route middleware (`export const middleware = [requireUser]`) guards pages and actions for sign-in. `pagePolicies` map a route id to `{ middleware: [...], on: 'action' }` — kernel middleware `(ctx, next)` for kernel-level guards (rate limits, uploads) on one operation. The module’s `Map` is a sample store a repository replaces; no other module-level caches. `g module --page`: list, detail and edit pages. Develop: dev script (wrangler dev builds first; no in-process Vite loop). Ship: deploy script. Style: Tailwind, app/components/ui/, cn. Kernel routes beat pages (generate refuses collisions); prefix APIs /api/. Pages write through their `action` (`<Form>`/`useFetcher`; refusals: `pageAction`, `serviceCall`); files and streams: resource routes. `/api` is for outside callers (`g module --page --api`).",
  },
  {
    id: 'messaging',
    packages: ['messaging-plugin'],
    applies: (f) => hasPackage(f, 'messaging-plugin'),
    text: 'Publish versioned integration-event topics via `CAPABILITIES.MESSAGING`. Consumers: `MessagingPlugin` options or the starter’s messaging option. `setu add messaging --broker <name>` writes or prints the line.',
  },
  {
    id: 'workers',
    packages: [],
    applies: (f) => f.runtime === 'cloudflare-workers',
    text: 'Cloudflare Workers: no file system or timers outliving a request; bindings come from fetch. `setu add` refuses queue, scheduler, realtime-backplane, cache, storage, static: use CloudflarePlugin arms for Queues, Durable Objects, KV, R2; `[assets]` for static files; WorkersCron via createScheduledHandler; D1.',
  },
];
