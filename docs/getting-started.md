# Getting Started with Setu-TS

This guide takes you from an empty directory to a running, tested Setu-TS application, then shows
how to add the plugins most applications need. For a walk-through that adds storage, sign-in, and
tests to a scaffolded project, see [Build your first app](./tutorial.md).

## Prerequisites

- **Deno 2.x** (2.8+ for a project the `setu` CLI scaffolds or extends, which reads its environment
  through Node's `process` global), **Node.js 22.23.4+, 24.22.1+ or 26.12.1+**, or **Bun 1.x** — the
  framework uses `Promise.withResolvers`, which Node 22 was the first to ship, and those are the
  first releases of each line carrying the Node.js security fixes of 2026-10-21; CI verifies Node 24
- Basic familiarity with TypeScript

## Two ways to start

**Scaffold a project** if you want a working layout, tests, configuration, and a Dockerfile in one
step:

```bash
# Create a REST application on Node (add --runtime deno, bun, or cloudflare-workers to change target)
npm create @setu-ts my-app -- --template rest
cd my-app && npm install && npm run start:dev
```

The equivalent create forms are `pnpm create @setu-ts my-app --template rest` and
`bun create @setu-ts my-app --template rest` (neither needs `--`).
`npx @setu-ts/cli new my-app --template rest` runs the same generator;
`npm install --global @setu-ts/cli` makes it `setu new my-app --template rest`.

After `cd my-app`, a Bun target runs `bun install && bun run start:dev`; a Deno target runs
`deno task start:dev`; Workers runs `npm install && npx wrangler dev`. Use the development entry
while editing. For a Node production run, use `npm run build && npm start`.

To start from a runnable example instead, use `npm create @setu-ts my-app -- --example rest-api`,
then `cd my-app && npm install`. `npm run smoke` runs that example's proof and exits; `npm start`
serves it until you stop it. This creates a standalone Node project and downloads from GitHub at the
CLI's release tag; see [Examples](./examples.md#before-you-start).

The template-generated project's README lists its commands. See the [CLI guide](./cli.md) for
templates and code generation.

**Build it by hand** if you want to see every moving part. The rest of this guide does that — it is
three packages and about ten lines of code.

### A full-stack project

```bash
npm create @setu-ts my-app -- --template full-stack
cd my-app && npm install && npm run start:dev
```

The full-stack development entry runs Vite in the application process and serves route edits without
a production build. Node uses `npm run start:dev`, Bun `bun run start:dev`, and Deno
`deno task start:dev`. Workers uses `npm run dev`: Wrangler builds the client and server first,
without the in-process Vite loop or hot module replacement.

Stop a development server with Ctrl+C. Deno's watcher takes one `kill` (`SIGTERM`) as the end of the
program only and waits for the next edit; a second `kill` ends it.

Production uses built output: Node runs `npm run build` then `npm start`; Bun runs `bun run build`
then `bun run start`; Deno runs `deno task build` then `deno task start`. Workers ships with
`npm run deploy`. See [React Router development](./react-router-dev.md#in-a-scaffolded-project) for
the loop and [production builds](./cli-build.md#production-build-setu-build) for the service build.

## Installation

Setu-TS is published on [npm](https://www.npmjs.com/org/setu-ts) under the `@setu-ts` scope. Each
runtime installs it with its own tooling:

### Node.js

```bash
mkdir my-app && cd my-app
npm init -y
npm pkg set type=module
npm install @setu-ts/kernel @setu-ts/runtime @setu-ts/common
```

`pnpm add` and `yarn add` work the same way.

### Bun

```bash
mkdir my-app && cd my-app
bun init -y
bun add @setu-ts/kernel @setu-ts/runtime @setu-ts/common
```

### Deno

```bash
mkdir my-app && cd my-app
deno add npm:@setu-ts/kernel npm:@setu-ts/runtime npm:@setu-ts/common
```

`deno add` creates the `deno.json` for you, mapping each `@setu-ts/…` import to its npm package.

### Also on JSR

<!-- version:history -->

npm is the primary registry. New releases are mirrored to JSR as well, published from the same
tagged source, so a release npm refuses can still be installed. Third-party dependencies come from
npm either way, so an install from JSR still needs npm's registry. On Deno, import
`jsr:@setu-ts/<package>` in place of `npm:@setu-ts/<package>`:

```bash
deno add jsr:@setu-ts/kernel jsr:@setu-ts/runtime jsr:@setu-ts/common
```

On Node and Bun, install from npm. JSR's npm route (`@jsr:registry=https://npm.jsr.io` in `.npmrc`,
then the `@jsr/setu-ts__<package>` names) works, with two costs. Every optional peer a package's
code imports becomes a required dependency, so `@jsr/setu-ts__database-plugin` installs the
DynamoDB, Cosmos DB, Bigtable and MongoDB SDKs and `drizzle-orm`. And four packages
(`cloudflare-plugin`, `database-plugin`, `messaging-plugin`, `static-plugin`) extend
`@setu-ts/common`'s types through module augmentation, so JSR may generate no type declarations for
them on that route, or replace the affected types with `any`.

The `setu` CLI loads a project's packages from npm, so it refuses plugin commands, `setu client` and
`setu types` in a Deno project that imports the framework from `jsr:` and has no
`node_modules/@setu-ts/kernel`. Keep `npm:` imports in a project you run the CLI in: replace `jsr:`
with `npm:` at the same version, set `"nodeModulesDir": "auto"` in the `deno.json` or `deno.jsonc`
at your Deno workspace root (or in the project's own manifest outside one) and run `deno install`.
The CLI looks for that install at a workspace root only for a member at `apps/<name>` listed in that
root's `setu.workspace.json`.

<!-- version:history -->

JSR has every release tagged after the mirror began. The releases from 0.9.0 until the mirror began
are on npm only (0.14.0 only in part). Releases through 0.8.0 are on JSR only; the
[upgrading guide](upgrading.md) moves a project from them to npm.

## Your First Application

Create `main.ts`:

```typescript
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

const app = createApplication();

// Required in every application: RuntimePlugin detects whether you are on Deno,
// Node, Bun, or Cloudflare Workers and supplies the HTTP server, timers, and
// environment for that platform. start() throws if it is missing.
app.register(RuntimePlugin());

// A handler receives the request context and returns a response built
// through ctx.response.
app.router.get('/hello', (ctx) => ctx.response.json({ message: 'Hello, World!' }));

app.router.get('/health', (ctx) => ctx.response.json({ status: 'ok' }));

await app.start({ port: 3000 });

console.log('Server running on http://localhost:3000');
```

A handler may be `async` when it awaits something; these two do not need to be.

### Running the Application

**Deno** — `--allow-net` to bind the port, `--allow-env` because `RuntimePlugin` reads the process
environment:

```bash
deno run --allow-net --allow-env main.ts
```

**Node.js:**

```bash
node main.ts
```

**Bun:**

```bash
bun run main.ts
```

### Try It

```bash
curl http://localhost:3000/hello
# {"message":"Hello, World!"}
```

## Testing Your Application

Choose your runtime's runner below. Each example puts the same test in `test/app.test.ts`: create a
test application, register `/hello`, inject a request, check the response, and stop it.
`createTestApp` starts without binding a port. The Node and Bun runners match the CLI-generated test
harness.

### Node

```bash
npm install -D @setu-ts/testing tsx
```

```typescript
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createTestApp, inject } from '@setu-ts/testing';
import { RuntimePlugin } from '@setu-ts/runtime';

describe('My Application', () => {
  it('handles GET /hello', async () => {
    const app = await createTestApp({ plugins: [RuntimePlugin()] });
    try {
      app.router.get('/hello', (ctx) => ctx.response.json({ message: 'Hello, World!' }));
      const response = await inject(app, { method: 'GET', url: '/hello' });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { message: 'Hello, World!' });
    } finally {
      await app.stop();
    }
  });
});
```

```bash
npx tsx --test test/app.test.ts
```

### Bun

```bash
bun add -d @setu-ts/testing
```

```typescript
import { describe, it, expect } from 'bun:test';
import { createTestApp, inject } from '@setu-ts/testing';
import { RuntimePlugin } from '@setu-ts/runtime';

describe('My Application', () => {
  it('handles GET /hello', async () => {
    const app = await createTestApp({ plugins: [RuntimePlugin()] });
    try {
      app.router.get('/hello', (ctx) => ctx.response.json({ message: 'Hello, World!' }));
      const response = await inject(app, { method: 'GET', url: '/hello' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ message: 'Hello, World!' });
    } finally {
      await app.stop();
    }
  });
});
```

```bash
bun test
```

### Deno

```bash
deno add npm:@setu-ts/testing jsr:@std/testing jsr:@std/expect
```

```typescript
import { describe, it } from '@std/testing/bdd';
import { expect } from '@std/expect';
import { createTestApp, inject } from '@setu-ts/testing';
import { RuntimePlugin } from '@setu-ts/runtime';

describe('My Application', () => {
  it('handles GET /hello', async () => {
    const app = await createTestApp({ plugins: [RuntimePlugin()] });
    try {
      app.router.get('/hello', (ctx) => ctx.response.json({ message: 'Hello, World!' }));
      const response = await inject(app, { method: 'GET', url: '/hello' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ message: 'Hello, World!' });
    } finally {
      await app.stop();
    }
  });
});
```

```bash
deno test --allow-env
```

Once your application has a real composition root (a `createApp()` the server and the tests both
call), pass it as `createTestApp({ app: createApp() })` so tests run against exactly the plugins
production runs — see the [`@setu-ts/testing` README](../packages/testing/README.md).

## Adding Plugins

Everything beyond routing is a plugin you register. A plugin publishes a service under a capability
token, and code anywhere in the application resolves it by that token. Here are the most common
ones.

In a scaffolded project, `npx @setu-ts/cli add <name>` records the package in the manifest, adds its
registration call to `setu.config.ts` (or, for a plugin the starter composes, prints the option to
set), and prints the install command to run; see [Adding packages](./cli-add.md). The examples below
show the registrations with their common options, as you write them by hand.

### Logger Plugin

```typescript
import { LoggerPlugin } from '@setu-ts/logger-plugin';

app.register(LoggerPlugin());
```

### Config Plugin

```typescript
import { CAPABILITIES } from '@setu-ts/common';
import type { IConfig } from '@setu-ts/common';
import { ConfigPlugin, defineConfigSection, getConfigSection } from '@setu-ts/config-plugin';
import { z } from 'zod';

// A typed slice of configuration: DATABASE_URL, validated as a URL.
const database = defineConfigSection({
  prefix: 'DATABASE_',
  keys: ['URL'],
  schema: z.object({ URL: z.string().url() }),
});

app.register(
  ConfigPlugin({
    // Skip a missing .env; an existing but unreadable file still throws.
    envFilePath: '.env',
    envFileOptional: true,
    sections: [database],
  }),
);

await app.start({ port: 3000 });

// Sections are validated during start(), so a bad DATABASE_URL fails startup
// rather than the first request that reads it.
const config = app.services.get<IConfig>(CAPABILITIES.CONFIG);
const settings = getConfigSection(config, database); // settings.URL: string
```

On Deno, `envFilePath` also needs `--allow-read`.

### Database Plugin

```typescript
import { DatabasePlugin } from '@setu-ts/database-plugin';

app.register(
  DatabasePlugin({
    type: 'memory', // In-memory, for development; swap the arm for a real backend later
  }),
);
```

The [database plugin README](../packages/database-plugin/README.md) lists the other backends.

### Auth Plugin

```typescript
import { AuthPlugin } from '@setu-ts/auth-plugin';

app.register(
  AuthPlugin({
    jwt: {
      // No `secret` here: JWT_SECRET (32+ random bytes) is read from secrets, configuration
      // or the environment, so no key is committed.
      // 'HS256' pairs with that secret; 'RS256' pairs with `privateKey`/`publicKey`.
      algorithm: 'HS256',
    },
  }),
);
```

Roles and permissions are an optional `rbac` arm; the
[auth plugin README](../packages/auth-plugin/README.md) covers guards, sessions, and sign-in
providers.

## Stopping Cleanly

When a container runtime or `Ctrl+C` stops the process, it sends `SIGTERM`/`SIGINT`, and a closing
terminal sends `SIGHUP`. Unless you catch the signal, the process dies immediately and `app.stop()`
never runs — in-flight requests are cut and no plugin gets to disconnect. The handler goes in
**before** `start()`, so a signal can cancel a start in progress: a start that `stop()` cancels
rejects with `StartCancelledError`, and the entry treats that as a clean stop. This is what a
generated `main.ts` carries, and what to add to an entry you wrote:

```typescript
import { createApp } from './setu.config.ts';
import { createRuntimeServices } from '@setu-ts/runtime';
import { StartCancelledError } from '@setu-ts/kernel';
import { CAPABILITIES, describeError } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';

// Built before the application, because the port is needed at start() and
// plugins do not register until then. Safe to hold alongside the application's
// own instance: runtime services are a stateless facade over platform globals.
const runtime = createRuntimeServices();

// On Node, exit() drops output still queued for a pipe, so give stdout up to 2 s to drain.
async function flushOutput(): Promise<void> {
  process.stdout.on('error', () => {});
  await Promise.race([
    new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  ]).catch(() => {});
}

// Report startup failures without dumping error properties that may carry secrets.
async function boot() {
  const app = await createApp();

  // Install before start() so a signal can cancel startup.
  let stopRequested = false;
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    runtime.onSignal?.(signal, () => {
      if (stopRequested) return;
      stopRequested = true;
      const logger = app.services.has(CAPABILITIES.LOGGER)
        ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
        : undefined;
      const stopping = app.stop();
      void stopping
        .then(async () => {
          // Let the startup catch report cancellation before exiting.
          await startup;
          await flushOutput();
          runtime.exit(0);
        })
        .catch(async (error: unknown) => {
          if (logger !== undefined) logger.error('Graceful shutdown failed', { error });
          else console.error(`Graceful shutdown failed: ${describeError(error)}`);
          await flushOutput();
          runtime.exit(1);
        });
    });
  }
  await app.start({ port: Number(runtime.env.PORT || '3000'), drainTimeoutMs: 10_000 });
  console.log(`Listening on http://localhost:${Number(runtime.env.PORT || '3000')}/`);
}

const startup = boot().catch(async (error: unknown) => {
  if (error instanceof StartCancelledError) {
    console.info('Startup cancelled by a stop signal.');
    return;
  }
  console.error(`Startup failed: ${describeError(error)}`);
  await flushOutput();
  return runtime.exit(1);
});
await startup;
```

The generated entry composes the app through the `createApp` factory in `setu.config.ts`; a
hand-written entry follows the same shape around its own composition. `onSignal` is absent where no
signal can be caught (Windows, Cloudflare Workers), and the block works unchanged on every socket
runtime: Deno, Node, and Bun alike.

## Running on Different Runtimes

The application above runs unchanged on Deno, Node, and Bun: `RuntimePlugin()` detects the platform
and picks its HTTP server. To override detection, pass `platform`:

```typescript
import { RuntimePlugin } from '@setu-ts/runtime';

app.register(RuntimePlugin({ platform: 'node' }));
await app.start({ port: 3000 });
```

### Cloudflare Workers

On Workers there is no socket to bind, so the application exports a `fetch` handler instead of
calling `start({ port })`. The Worker's bindings and variables arrive as the `env` argument to
`fetch`; pass them to both `RuntimePlugin` (so `runtime.env` is populated) and `CloudflarePlugin`
(which publishes typed binding accessors under `CAPABILITIES.CLOUDFLARE`):

```typescript
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CloudflarePlugin } from '@setu-ts/cloudflare-plugin';
import { waitUntil } from 'cloudflare:workers';

async function boot(env: Record<string, unknown>): Promise<IKernelApplication> {
  const app = createApplication({
    plugins: [RuntimePlugin({ env, waitUntil }), CloudflarePlugin({ env })],
  });
  app.router.get('/', (ctx) => ctx.response.json({ message: 'Hello from Workers!' }));
  await app.start();
  return app;
}

// Start once, on the first request, and share that start across concurrent
// requests. Two cases rebuild instead of reusing:
// - A start that failed, or that a request could not wait for, is forgotten, so
//   the next request retries it instead of the isolate failing for its whole
//   life.
// - A NEW `env` object means the bindings changed. Cloudflare may keep running
//   an isolate across a bindings-only deploy, and an application built from the
//   old `env` would keep using the old bindings. While bindings are unchanged,
//   every request receives the same `env` object, so this check costs nothing.
let booted: Promise<IKernelApplication> | undefined;
let bootedEnv: Record<string, unknown> | undefined;

function ensureBooted(env: Record<string, unknown>): Promise<IKernelApplication> {
  if (booted === undefined || bootedEnv !== env) {
    const previous = booted;
    booted = boot(env);
    bootedEnv = env;
    // The start may outlive the request that began it.
    waitUntil(booted.catch(() => undefined));
    // Release the superseded application's resources; a failure here must not
    // affect the new one.
    void previous?.then((app) => app.stop()).catch(() => {});
  }
  const attempt = booted;
  return attempt.catch((error: unknown) => {
    if (booted === attempt) booted = undefined;
    throw error;
  });
}

export default {
  async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
    const app = await ensureBooted(env);
    return app.fetch(request);
  },
};
```

`setu new my-app --runtime cloudflare-workers` scaffolds a Workers project with an entry module and
its `wrangler.toml`.

## Next Steps

- [How It Fits Together](./how-it-fits-together.md) - When plugins run, where services live, and
  which test helper replaces them
- [Plugin Architecture](./plugin-architecture.md) - How plugins, capabilities, and lifecycle work
- [Programmatic API](./programmatic-api.md) - Complete API reference
- [Decorators](./decorators.md) - The optional class-based style, for teams coming from a
  decorator-first framework
- [Examples](./examples.md) - Runnable example applications
- [Runtime Deployment](./runtime-deployment.md) and [Deployment](./deployment.md) - Containers,
  Kubernetes, and Workers

## Common Issues

### Permission Errors (Deno)

Deno grants nothing by default. The flags an application commonly needs:

| Flag           | Needed for                                                 |
| -------------- | ---------------------------------------------------------- |
| `--allow-net`  | Binding the server port and any outbound connection        |
| `--allow-env`  | `RuntimePlugin`, which reads the process environment       |
| `--allow-read` | Loading a `.env` file, serving static files, local storage |
| `--allow-sys`  | The health plugin's self check, which reads the hostname   |

### `npm error Unsupported URL Type "jsr:"`

<!-- version:history -->

You ran `npm install jsr:@setu-ts/…`, an instruction from the JSR era. npm has no `jsr:` protocol,
and from `v0.9.0` you do not need one: install from npm directly with
`npm install @setu-ts/<package>` (`bun add` on Bun, `deno add npm:@setu-ts/<package>` on Deno).

### `deno test` fails on `main_test.ts`

If you started with `deno init`, it created a `main_test.ts` that imports a `handler` export your
new `main.ts` no longer has. Delete it.

### Port Already in Use

Start on a different port:

```typescript
await app.start({ port: 3001 });
```
