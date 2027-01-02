# Build your first app

Build a small, shared list of bookmarks on Node.js. Every signed-in user sees every bookmark. For
rules that give each user access to their own records, see [Authorization](./authorization.md).

You need [a supported version of Node.js](./getting-started.md#prerequisites), npm, and curl. Use an
empty directory and a Bash terminal for the commands below.

## Create the project

```bash
npm create @setu-ts bookmarks -- --template rest --yes
```

```bash
cd bookmarks
```

```bash
npm install
```

```bash
npm run start:dev
```

Open [the API docs](http://127.0.0.1:3000/docs) in your browser. This page describes the routes and
lets you send requests. To check it from a second terminal, run:

```bash
curl --fail --silent --show-error "http://127.0.0.1:${PORT:-3000}/docs" > /dev/null
```

Stop the server with Ctrl+C before you continue. Run the remaining setup in the project directory.

## Generate a module

```bash
npx setu g module bookmarks --fields 'title:string,url:string,note:string?'
```

A module groups the code for one part of your app. Open `src/modules/bookmarks/`. The schema checks
the title and URL as text, and the question mark makes the note optional. The controller maps HTTP
requests to service functions. The service holds records in memory for now. The command moves the
sample greeting files into this module and keeps the greeting route available.

Run the generated in-process tests.

```bash
npm test
```

## Save bookmarks in SQLite

SQLite stores the records in a file. Drizzle maps the application's fields to database columns. Add
the database plugin and install the SQLite client.

```bash
npx setu add database --type drizzle --dialect sqlite
npm install @libsql/client
```

Create the schema file. Each bookmark has an ID, a title, a URL, and a note that can be empty. Add a
users table now so the same database can store sign-ins in the next section.

```typescript
// src/database/schema.ts
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const bookmarks = sqliteTable('bookmarks', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  url: text('url').notNull(),
  note: text('note'),
});

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
});
```

Create the client file. The migration command and the app both use `DATABASE_URL`. The client falls
back to a file called `local.db`. The table map lets the service look up a repository, the object
that reads and writes rows for one kind of record.

```typescript
// src/database/client.ts
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { createDrizzleDatabase } from '@setu-ts/database-plugin';
import { createRuntimeServices } from '@setu-ts/runtime';
import { bookmarks, users } from './schema.ts';

const { env } = createRuntimeServices();

export const database = drizzle(createClient({ url: env.DATABASE_URL || 'file:./local.db' }));
export const drizzleInstance = createDrizzleDatabase(database, (db, work) => db.transaction(work));
export const drizzleTables = { Bookmark: bookmarks, User: users };
```

In `setu.config.ts`, add these imports before the existing `ConfigPlugin` import. For each partial
file block, its second comment gives the exact line to find. Apply the lines below that comment at
the named position. Leave the rest of the file in place.

```text
// setu.config.ts
// insert before: import { ConfigPlugin } from '@setu-ts/config-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { drizzleInstance, drizzleTables } from './src/database/client.ts';
```

In the same file, put the database plugin before the generated plugins in the `plugins` list.

```text
// setu.config.ts
// insert before:       ...GENERATED_PLUGINS,
      DatabasePlugin({ type: 'drizzle', options: { drizzleInstance, drizzleTables } }),
```

Generate a migration, a file that tells SQLite how to create the tables. Then apply it to the local
database.

```bash
npm run db:generate
npm run db:migrate
```

Replace the generated service with this file. Each call now reads or writes SQLite. The functions
take `services`, because that is where the database plugin's repositories are. The database update
needs at least one field. An empty PATCH returns the current record unchanged.

```typescript
// src/modules/bookmarks/bookmarks.service.ts
import type { IDatabaseService, IRepository } from '@setu-ts/database-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IServiceRegistry } from '@setu-ts/common';
import type {
  BookmarkResponse,
  CreateBookmarkBody,
  ListBookmarksQuery,
  UpdateBookmarkBody,
} from './bookmarks.schemas.ts';

function repository(services: IServiceRegistry): IRepository<BookmarkResponse, string> {
  return services
    .get<IDatabaseService>(CAPABILITIES.DATABASE)
    .getRepository<BookmarkResponse, string>('Bookmark');
}

export async function listBookmarks(services: IServiceRegistry, query: ListBookmarksQuery) {
  const bookmarks = repository(services);
  const items = await bookmarks.findAll({ ...query, orderBy: { title: 'asc', id: 'asc' } });
  return { items, total: await bookmarks.count() };
}
export function getBookmark(services: IServiceRegistry, id: string) {
  return repository(services).findById(id);
}
export function createBookmark(services: IServiceRegistry, body: CreateBookmarkBody) {
  return repository(services).create({ ...body, id: crypto.randomUUID() });
}
export async function updateBookmark(
  services: IServiceRegistry,
  id: string,
  body: UpdateBookmarkBody,
) {
  const bookmarks = repository(services);
  const current = await bookmarks.findById(id);
  // `update` needs at least one field, so an empty request returns the record unchanged.
  if (current === null || Object.keys(body).length === 0) return current;
  return await bookmarks.update(id, body);
}
export function deleteBookmark(services: IServiceRegistry, id: string) {
  return repository(services).delete(id);
}
```

Replace the generated controller. The routes are the generated ones; each now passes `ctx.services`
to the service, and a missing record is `null`.

```typescript
// src/modules/bookmarks/bookmarks.controller.ts
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { notFound } from '@setu-ts/exceptions';
import { validateBody, validateParams, validateQuery } from '@setu-ts/validation-plugin';
import {
  BookmarkListResponse,
  BookmarkParams,
  BookmarkResponse,
  CreateBookmarkBody,
  ListBookmarksQuery,
  UpdateBookmarkBody,
} from './bookmarks.schemas.ts';

import {
  createBookmark,
  deleteBookmark,
  getBookmark,
  listBookmarks,
  updateBookmark,
} from './bookmarks.service.ts';

const createBody = validateBody(CreateBookmarkBody);
const updateBody = validateBody(UpdateBookmarkBody);
const listQuery = validateQuery(ListBookmarksQuery);
const params = validateParams(BookmarkParams);

/** Registers the bookmarks feature routes. */
export function registerBookmarksRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  void services;
  router.group('/bookmarks', (routes) => {
    routes.get('/', {
      middleware: [listQuery],
      schema: { response: { 200: BookmarkListResponse } },
      handler: async (ctx) => {
        const page = await listBookmarks(ctx.services, listQuery.value(ctx));
        return ctx.response.json(page);
      },
    });
    routes.get('/:id', {
      middleware: [params],
      schema: {
        response: {
          200: BookmarkResponse,
          404: { description: 'Bookmark not found.' },
        },
      },
      handler: async (ctx) => {
        const id = params.value(ctx).id;
        const record = await getBookmark(ctx.services, id);
        if (record === null) throw notFound('Bookmark not found.');
        return ctx.response.json(record);
      },
    });
    routes.post('/', {
      middleware: [createBody],
      schema: { response: { 201: BookmarkResponse } },
      handler: async (ctx) => {
        const body = createBody.value(ctx);
        return ctx.response.status(201).json(await createBookmark(ctx.services, body));
      },
    });
    routes.patch('/:id', {
      middleware: [params, updateBody],
      schema: {
        response: {
          200: BookmarkResponse,
          404: { description: 'Bookmark not found.' },
        },
      },
      handler: async (ctx) => {
        const id = params.value(ctx).id;
        const body = updateBody.value(ctx);
        const record = await updateBookmark(ctx.services, id, body);
        if (record === null) throw notFound('Bookmark not found.');
        return ctx.response.json(record);
      },
    });
    routes.delete('/:id', {
      middleware: [params],
      schema: {
        response: {
          204: { description: 'Bookmark deleted.' },
          404: { description: 'Bookmark not found.' },
        },
      },
      handler: async (ctx) => {
        const id = params.value(ctx).id;
        const deleted = await deleteBookmark(ctx.services, id);
        if (!deleted) throw notFound('Bookmark not found.');
        return ctx.response.status(204).send();
      },
    });
  });
}
```

In the schema, check that a bookmark URL uses HTTP or HTTPS.

```text
// src/modules/bookmarks/bookmarks.schemas.ts
// replace:     url: z.string().min(1).max(200),
    url: z.url({ protocol: /^https?$/ }).max(200),
```

## Add sign-in

Install the auth plugin and the dependencies the CLI added to your project.

```bash
npx setu add auth
npm install
```

The command also writes a random `JWT_SECRET`, the key that signs tokens, to `.env`, which Git
ignores. It writes a separate secret for tests to `.env.test`. Commit `.env.test` so that a fresh
copy of the project can run its tests.

In `setu.config.ts`, the new `AuthPlugin({ jwt: {}, rbac: { roles: {} } })` line lets the app issue
and accept JSON Web Tokens (JWTs). A client sends the token in its `Authorization` header. The CLI
adds `securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } }` and
`deriveSecurity: { scheme: 'bearerAuth' }` inside the existing `OpenApiPlugin` call so the API docs
show which routes ask for that header.

Add the register and login routes. `PasswordHasher` turns a password into a value that can be
checked later without keeping the password itself. A login for an unknown email still hashes the
submitted password. This keeps it close in cost to a wrong-password check. Both failures send the
same reply. Registering an email that is already taken answers 409.

The rate limit allows 20 requests per minute from one client, counted across both routes. An IPv4
client is counted by its address and an IPv6 client by its /64 network, because one subscriber
usually holds a whole /64. The count is kept in this process.

Behind a proxy, all clients would share one count. Before you deploy, add
`ipSecurity: { trustProxy: true, trustedProxies: ['10.0.0.5'] }`, with your own proxy's address and
not its whole network, to the `HttpSecurityPlugin` call in `setu.config.ts`. The session cookie
needs nothing for this: its `secure: true` default keeps `Secure` behind a proxy.
[Behind a reverse proxy](./deployment.md#behind-a-reverse-proxy) explains these settings.

```typescript
// src/auth/routes.ts
import { PasswordHasher, publicRoute, rateLimitMiddleware } from '@setu-ts/auth-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { IJwtService, IRequestContext, IRouterApi, IRuntimeServices } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { unauthorized } from '@setu-ts/exceptions';
import { validateBody } from '@setu-ts/validation-plugin';
import { z } from 'zod';

interface User {
  id: string;
  email: string;
  passwordHash: string;
}

const Credentials = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(12).max(128),
});
const TokenResponse = z.object({ accessToken: z.string() });
const credentials = validateBody(Credentials);
const limit = rateLimitMiddleware({ windowMs: 60_000, max: 20 });

const users = (ctx: IRequestContext) =>
  ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE).getRepository<User, string>('User');
const hasher = (ctx: IRequestContext) =>
  new PasswordHasher(ctx.services.get<IRuntimeServices>(CAPABILITIES.RUNTIME));
const token = (ctx: IRequestContext, user: User) =>
  ctx.services
    .get<IJwtService>(CAPABILITIES.JWT)
    .sign({ sub: user.id, roles: [] }, { expiresIn: '1h' });

export function registerAuthRoutes(router: IRouterApi): void {
  router.group('/auth', (routes) => {
    routes.post('/register', {
      middleware: [publicRoute(), limit, credentials],
      schema: { response: { 201: TokenResponse } },
      handler: async (ctx) => {
        const { email, password } = credentials.value(ctx);
        const user = await users(ctx).create({
          id: crypto.randomUUID(),
          email,
          passwordHash: await hasher(ctx).hash(password),
        });
        return ctx.response.status(201).json({ accessToken: await token(ctx, user) });
      },
    });
    routes.post('/login', {
      middleware: [publicRoute(), limit, credentials],
      schema: { response: { 200: TokenResponse } },
      handler: async (ctx) => {
        const { email, password } = credentials.value(ctx);
        const user = await users(ctx).findOne({ where: { email } });
        if (user === null) {
          await hasher(ctx).hash(password);
          throw unauthorized('Wrong email or password.');
        }
        if (!(await hasher(ctx).verify(user.passwordHash, password))) {
          throw unauthorized('Wrong email or password.');
        }
        return ctx.response.json({ accessToken: await token(ctx, user) });
      },
    });
  });
}
```

Import the routes in `setu.config.ts` and register them after the modules.

```text
// setu.config.ts
// insert before: import { ConfigPlugin } from '@setu-ts/config-plugin';
import { registerAuthRoutes } from './src/auth/routes.ts';
```

```text
// setu.config.ts
// insert after:   registerModules(app.router, app.services);
  registerAuthRoutes(app.router);
```

Leave the two routes out of the sign-in check. The limit counts a signed-in caller by user, so a
caller could otherwise register new accounts to get more password attempts.

```text
// setu.config.ts
// replace:       AuthPlugin({ jwt: {}, rbac: { roles: {} } }),
      AuthPlugin({
        jwt: {},
        rbac: { roles: {} },
        middleware: { exclude: [/^\/auth\/(login|register)\/?$/] },
      }),
```

Put `requireAuth()` first in each bookmark route's middleware list. Middleware runs before the route
handler. This guard sends 401 when there is no signed-in user. The `publicRoute()` marker on
register and login shows in the API docs that those two routes need no token.

```text
// src/modules/bookmarks/bookmarks.controller.ts
// insert before: import { notFound } from '@setu-ts/exceptions';
import { requireAuth } from '@setu-ts/auth-plugin';
```

```text
// src/modules/bookmarks/bookmarks.controller.ts
// replace:       middleware: [listQuery],
      middleware: [requireAuth(), listQuery],
```

```text
// src/modules/bookmarks/bookmarks.controller.ts
// replace in both places:       middleware: [params],
      middleware: [requireAuth(), params],
```

```text
// src/modules/bookmarks/bookmarks.controller.ts
// replace:       middleware: [createBody],
      middleware: [requireAuth(), createBody],
```

```text
// src/modules/bookmarks/bookmarks.controller.ts
// replace:       middleware: [params, updateBody],
      middleware: [requireAuth(), params, updateBody],
```

## Sign in inside the tests

The test scripts load `.env.test` and no other dotenv file. `setu add database` named the file
`test.db` there. Point the database URL at `:memory:` instead, so each test process gets its own
empty SQLite database. The last `DATABASE_URL` in the file wins, so one more line is enough. A
`DATABASE_URL` set in your shell wins over the file, so unset it before you run the tests.

```bash
printf 'DATABASE_URL=:memory:\n' >> .env.test
```

Create a helper that runs your migrations on that database. It replaces the `db:migrate:test`
command, which prepares a test database that outlives the test process.

```typescript
// test/support/database.ts
import { migrate } from 'drizzle-orm/libsql/migrator';
import { database } from '../../src/database/client.ts';

export async function migrateTestDatabase(): Promise<void> {
  await migrate(database, { migrationsFolder: 'drizzle' });
}
```

Import the helper in both generated support files and call it before building the app.

```text
// test/support/app.ts
// insert before: import { createTestApp } from '@setu-ts/testing';
import { migrateTestDatabase } from './database.ts';
```

```text
// test/support/app.ts
// insert before:   return createTestApp({ app: await createApp() });
  await migrateTestDatabase();
```

```text
// test/support/server.ts
// insert before: import { createServer } from 'node:net';
import { migrateTestDatabase } from './database.ts';
```

```text
// test/support/server.ts
// insert before:   for (let attempt = 0; ; attempt++) {
  await migrateTestDatabase();
```

Add helpers that register a fresh account and return the header for both kinds of test.

```typescript
// test/support/sign-in.ts
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import type { IKernelApplication } from '@setu-ts/kernel';

function exampleAccount() {
  return { email: `${randomUUID()}@example.com`, password: 'example-only-password' };
}

export async function signIn(app: IKernelApplication): Promise<{ authorization: string }> {
  const response = await app.inject({
    method: 'POST',
    url: '/auth/register',
    body: exampleAccount(),
  });
  assert.deepStrictEqual(response.statusCode, 201);
  return { authorization: `Bearer ${response.json<{ accessToken: string }>().accessToken}` };
}

export async function signInOverHttp(baseUrl: string): Promise<{ authorization: string }> {
  const response = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(exampleAccount()),
  });
  assert.deepStrictEqual(response.status, 201);
  const { accessToken }: { accessToken: string } = await response.json();
  return { authorization: `Bearer ${accessToken}` };
}
```

Each account counts toward the limit of 20 requests per minute, so a test file that registers more
than 20 accounts gets 429 answers. Reuse one account across tests before you reach that.

Replace the generated in-process test. It signs in before reading and writing bookmarks. It also
checks that an unsigned request gets 401.

```typescript
// src/modules/bookmarks/bookmarks.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createTestApplication } from '../../../test/support/app.ts';
import { signIn } from '../../../test/support/sign-in.ts';

describe('bookmarks module', () => {
  it('lists records and reads a created record back', async () => {
    const app = await createTestApplication();
    try {
      const headers = await signIn(app);
      const list = await app.inject({ method: 'GET', url: '/bookmarks', headers });
      assert.deepStrictEqual(list.statusCode, 200);
      assert.deepStrictEqual(Array.isArray(list.json<{ items: unknown[] }>().items), true);
      const created = await app.inject({
        method: 'POST',
        url: '/bookmarks',
        headers,
        body: { title: 'Example', url: 'https://example.com' },
      });
      assert.deepStrictEqual(created.statusCode, 201);
      const record = created.json<{ id: string; title: string }>();
      assert.deepStrictEqual(record.title, 'Example');
      const read = await app.inject({ method: 'GET', url: `/bookmarks/${record.id}`, headers });
      assert.deepStrictEqual(read.statusCode, 200);
      assert.deepStrictEqual(read.json(), record);
    } finally {
      await app.stop();
    }
  });
  it('clears an optional field with null and leaves an absent one alone', async () => {
    const app = await createTestApplication();
    try {
      const headers = await signIn(app);
      const created = await app.inject({
        method: 'POST',
        url: '/bookmarks',
        headers,
        body: { title: 'Example', url: 'https://example.com', note: 'Example' },
      });
      assert.deepStrictEqual(created.statusCode, 201);
      const url = `/bookmarks/${created.json<{ id: string }>().id}`;
      const kept = await app.inject({ method: 'PATCH', url, headers, body: {} });
      assert.deepStrictEqual(kept.statusCode, 200);
      assert.deepStrictEqual(kept.json<{ note?: unknown }>().note, 'Example');
      const patched = await app.inject({ method: 'PATCH', url, headers, body: { note: null } });
      assert.deepStrictEqual(patched.statusCode, 200);
      const read = await app.inject({ method: 'GET', url, headers });
      assert.deepStrictEqual(read.statusCode, 200);
      assert.deepStrictEqual(read.json<{ note?: unknown }>().note ?? null, null);
    } finally {
      await app.stop();
    }
  });
  it('refuses a caller without a token', async () => {
    const app = await createTestApplication();
    try {
      const response = await app.inject({ method: 'GET', url: '/bookmarks' });
      assert.deepStrictEqual(response.statusCode, 401);
    } finally {
      await app.stop();
    }
  });
});
```

Replace the generated HTTP test. This one signs in and makes requests over a real HTTP connection.

```typescript
// src/modules/bookmarks/bookmarks.e2e.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { signInOverHttp } from '../../../test/support/sign-in.ts';
import { startTestServer } from '../../../test/support/server.ts';

describe('bookmarks e2e', () => {
  it('creates and reads a record over HTTP', async () => {
    const server = await startTestServer();
    try {
      const { authorization } = await signInOverHttp(server.baseUrl);
      const created = await fetch(server.baseUrl + '/bookmarks', {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Example', url: 'https://example.com' }),
      });
      assert.deepStrictEqual(created.status, 201);
      const record: { id: string; title: string } = await created.json();
      assert.deepStrictEqual(record.title, 'Example');
      const read = await fetch(server.baseUrl + '/bookmarks/' + record.id, {
        headers: { authorization },
      });
      assert.deepStrictEqual(read.status, 200);
      assert.deepStrictEqual(await read.json(), record);
      const invalid = await fetch(server.baseUrl + '/bookmarks', {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.deepStrictEqual(invalid.status, 400);
      await invalid.text();
      const spec = await fetch(server.baseUrl + '/openapi.json');
      const document: { paths: Record<string, unknown> } = await spec.json();
      assert.deepStrictEqual(Object.hasOwn(document.paths, '/bookmarks'), true);
    } finally {
      await server.stop();
    }
  });
});
```

## Check the app

Run the project checks and both test tasks.

```bash
npm run check
npm run lint
npm test
npm run test:e2e
```

Start the app again.

```bash
npm run start:dev
```

From a second Bash terminal, register a local example user and keep the token in a shell variable.
Use it to create a bookmark and list the bookmarks. The last request sends no token. It prints
`401`. If you already registered this example email, use a different address.

```bash
origin="http://127.0.0.1:${PORT:-3000}"
token=$(curl --fail --silent --show-error "$origin/auth/register" \
  -H 'Content-Type: application/json' \
  -d '{"email":"reader@example.com","password":"example-only-password"}' \
  | node -e 'let body = ""; process.stdin.on("data", chunk => body += chunk); process.stdin.on("end", () => process.stdout.write(JSON.parse(body).accessToken));')
curl --fail --silent --show-error "$origin/bookmarks" \
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d '{"title":"Example","url":"https://example.com"}'
printf '\n'
curl --fail --silent --show-error "$origin/bookmarks" -H "Authorization: Bearer $token"
printf '\n'
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' "$origin/bookmarks"
unset token
```

Stop the server with Ctrl+C. To keep learning, see [sign-in flows](./auth-sign-in.md),
[authorization rules](./authorization.md), and [database transactions](./database-transactions.md).
