# @setu-ts/testing — exercise applications and middleware

**Add it:** `setu add testing` adds a dev dependency; it registers no plugin and provides no
capability.

## Test the scaffold's real composition

Pass the unstarted application from your config to this test helper:

```ts
import { createTestApp } from '@setu-ts/testing';
import type { IKernelApplication } from '@setu-ts/testing';

export async function checkGreeting(app: IKernelApplication): Promise<void> {
  const testApp = await createTestApp({ app });
  try {
    const response = await testApp.inject({ method: 'GET', url: '/greeting' });
    if (response.statusCode !== 200) throw new Error(response.body ?? 'Request failed');
  } finally {
    await testApp.stop();
  }
}
```

## Test a middleware without starting an application

```ts
import type { MiddlewareFunction } from '@setu-ts/common';
import { createTestContext } from '@setu-ts/testing';

export async function checkMiddleware(middleware: MiddlewareFunction): Promise<void> {
  const ctx = createTestContext({ request: { method: 'GET', path: '/private' } });
  let continued = false;
  await middleware(ctx, async () => { continued = true; });
  if (continued) throw new Error('Expected middleware to refuse');
  if (ctx.response.snapshot().status !== 401) throw new Error('Expected 401');
}
```

## Behaviour the types do not show

- `autoStart` defaults to true and starts without binding a socket; the plugins arm must include a
  runtime provider, and nothing installs implicitly.
- `inject` takes the request `body` (string, bytes, `Blob`, `URLSearchParams`, object — no
  `payload`); `headers` is a web `Headers` (`res.headers.get('x-cache')`), besides `statusCode`,
  `body` (`string | null`), `bytes`, `json<T>()`. A string body is sent as text, an object as JSON.
- `without` checks every exact plugin name; an unknown name throws.
- `overrideCapability` cannot undo the real provider's registration side effects; refuses missing or
  multi-provider capabilities at initialization.
- Record calls with `fakeMailer()`/`fakeQueue()`/`fakeNotifier()`.
- `createTestClock` moves time and runs due timers: pass `clock.plugin` in `overrides`.
- `createMockPlugin` provides a missing capability; beside a real provider, a duplicate-provider
  startup error.

## Other options

- `createTestApp({ plugins })` builds an isolated composition, not `app`.
- `overrideProvider` replaces a DI provider. `FixtureManager` resets test resources.
- `inject` takes a URL, request options (including signal and ip) or web request. `collectStream`
  reads streams.

<!-- card-allow: json stop -->
