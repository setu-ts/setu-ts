# Pages that write through actions

A full-stack Setu-TS application is a React Router application served by the kernel. Its pages read
through their `loader` and write through their `action`, both calling the same request-bound module
service. Files, images and streams come from resource routes. None of this needs the application's
own `/api` routes: `setu generate module` puts those behind sign-in with a `requireSignedIn`
middleware. An anonymous GET, or an unsafe request from a session that has not signed in (even with
its CSRF token), answers a Problem Details 401; an unsafe request without the token answers 403 from
the CSRF check first; a signed-in session passes. The routes serve a caller outside the app —
another service, a mobile client or a script — which signs in the way a browser does; a bearer-token
client needs a bearer check added to `requireSignedIn`, as the guard in
[the full-stack template](auth-sign-in.md#in-the-full-stack-template) does.

The `full-stack` template and the [full-stack example](../apps/full-stack/README.md) follow this
guide. `setu generate module <name> --page` writes three pages, each with a loader, an action and a
CSRF form. Every action uses `pageAction` to show service refusals in the form. `setu check` warns
when a module under `app/` calls `fetch` on a path under `/api/`.

## The pages a module generates

| Page                             | Address            | Route file              | `pagePolicies` key              |
| -------------------------------- | ------------------ | ----------------------- | ------------------------------- |
| the list, with its create form   | `/<name>`          | `<name>._index.tsx`     | `routes/_app/<name>._index`     |
| one record, with its delete form | `/<name>/:id`      | `<name>.$id._index.tsx` | `routes/_app/<name>.$id._index` |
| the edit form, filled in         | `/<name>/:id/edit` | `<name>.$id.edit.tsx`   | `routes/_app/<name>.$id.edit`   |

All three are under `app/routes/_app/` and guarded by `requireUser`. A missing record answers 404.
The generated actions name their `pagePolicies` key in a comment. Any signed-in user may delete, as
on the `DELETE /api/<name>/:id` route that `--api` adds. To limit who may on the page, register a
policy under the starter's `reactRouter.pagePolicies` with the record page's key:

```ts
import { requireRole } from '@setu-ts/auth-plugin';
import type { PagePolicy } from '@setu-ts/react-router-plugin';

/** Only an admin may delete a record. */
export const deletePolicy: PagePolicy = {
  on: 'action',
  middleware: [requireRole('admin')],
};
```

The policy covers the page's delete form only. To limit the API route too, add the same check to it
in `src/modules/<name>/<name>.controller.ts`: `middleware: [requireSignedIn, requireRole('admin')]`
on its `routes.delete` call.

`requireRole` reads the user the auth plugin signed in, so set up [sign-in](auth-sign-in.md) first.
Then add the roles, which neither generated sign-in does:

- Name them in the starter's `auth` option: `rbac: { roles: { admin: {} } }`. Without `rbac`,
  `requireRole`
  [answers 501 to every signed-in user](../packages/auth-plugin/README.md#guards-without-rbac).
- Give them to the user at sign-in: pass `roles: ['admin']` beside the `id`. A user without the role
  gets 403.

To take deleting out, edit `<name>.$id._index.tsx`: remove the delete form, the `action`, and the
`useActionData` result with its alert, then the imports and variables the linter reports as unused.

## Forms: an action and `pageAction`

A form posts to its page's action: as a document POST without JavaScript, and to the page's `.data`
URL when React Router has hydrated the page. Both reach the same `action`. Give the form the
session's CSRF token as a hidden `_csrf` field; the session plugin checks it before the action runs.
An index route's action is at `/<path>?index`.

```ts
import { redirect } from 'react-router';
import { getService, pageAction, type RouterLoadContext } from '@setu-ts/react-router-plugin';
import { ORDERS } from '~kernel/modules/orders/orders.token.ts';
import { getCsrfToken } from '~/server/session.server.ts';

/** The list, and the token the form posts back. */
export async function loader({ context }: { context: RouterLoadContext }) {
  const orders = await getService(context, ORDERS).list();
  return { orders, csrfToken: getCsrfToken(context) };
}

/** Creates an order, or returns why not to the form. */
export async function action({
  request,
  context,
}: {
  request: Request;
  context: RouterLoadContext;
}) {
  const form = await request.formData();
  const orders = getService(context, ORDERS);
  const input = orders.parse({ name: form.get('name') });
  if (typeof input === 'string') return { error: input };
  const result = await pageAction('create', () => orders.create(input));
  // 303: post/redirect/get, so a reload does not post again.
  return result.ok ? redirect('/orders', 303) : { error: result.error };
}
```

`pageAction(intent, work)` runs one service call. A refusal (an error carrying a 4xx status hint,
which every 4xx `HttpError` from `@setu-ts/exceptions` does, such as `conflict(…)` or `notFound(…)`)
comes back as `{ ok: false, intent, error, status }`, with the refusal's caller-safe detail. The
page renders it from `useActionData`. Any other error, a 5xx included, goes to the route's error
boundary. On success the result is `{ ok: true, intent, value }`.

The page's component renders `<Form method="post">`, the hidden `_csrf` input from `useLoaderData`,
and `actionData?.error`. `app/routes/_app/products._index.tsx` in the template is a complete page.

## Store page records in PostgreSQL

Run `setu add database --type drizzle --dialect postgresql`. Define and export an `orders` table in
`src/database/schema.ts` with a text primary key `id` and a required `varchar(200)` column `name`.
Set `DATABASE_URL` and wire the PostgreSQL pool and database plugin as shown in
[Drizzle pool setup](../packages/database-plugin/README.md#drizzle-pool-setup). Pass
`drizzleTables: { Order: orders }` in the plugin options so `Order` resolves to that table.

Run `npm run db:generate` to write the migration to `drizzle/`, then apply it with
`npm run db:migrate`. In `src/modules/orders/orders.service.ts`, remove the sample `Map`, resolve
the repository inside the request-bound service, and use it for storage:

```ts
import { CAPABILITIES, EntityNotFoundError, type IRequestContext } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

type Order = { readonly id: string; readonly name: string };

function orderStorage(ctx: IRequestContext) {
  const database = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  const orders = database.getRepository<Order>('Order');
  return {
    list: () => orders.findAll({ orderBy: { name: 'asc' } }),
    get: async (id: string) => (await orders.findById(id)) ?? undefined,
    create: (input: Pick<Order, 'name'>) => orders.create({ ...input, id: crypto.randomUUID() }),
    async update(id: string, input: Partial<Pick<Order, 'name'>>) {
      try {
        return await orders.update(id, input);
      } catch (error) {
        if (error instanceof EntityNotFoundError) return undefined;
        throw error;
      }
    },
  };
}
```

Use the generated `Order` type in the service. Keep `parse` and `parsePatch` and add the storage
methods to the object they are returned with. The repository throws `EntityNotFoundError` when an
update finds no row; `update` above turns it into `undefined`, which the generated `/api` route
answers with 404. See [Database errors](database-errors-health.md) for error handling.

## One intent of an action

<!-- version:history -->

A page policy can name the action intents it guards (0.14.0). `PagePolicy.intent` takes one intent
or a list of them; when set, the policy runs only on action requests whose body names one of those
intents, and `on` must be `'action'` or unset. The intent is read the way the action reads its body:
an `application/x-www-form-urlencoded` or `multipart/form-data` field named `intent` through the
runtime's own `FormData` parser (the one the action uses), or the top-level `intent` property of an
`application/json` object, within the runtime's body bound. A `Content-Type` that lists several
media types (a comma outside a quoted parameter) counts as unreadable, because the runtime takes the
last type of a list and the policy cannot tell which arm the action reads.

The match is fail-safe. The policy runs when the field equals one of the listed values, and also in
four cases: when the body has no single string `intent` field, when it is not a form or JSON object,
when it fails to parse, or when its `Content-Type` lists several media types. A guard is never
skipped by omitting or garbling the field; it is skipped only when a read body names a different
intent. An action request that carries no `intent` field at all still runs the policy, and the
plugin logs one `warn` per policy route id, naming that policy, which catches a forgotten
`name="intent"` in development. A route with no intent policy reads no body.

The policy reads that one field and no other. An action that branches on a field with another name —
`action`, `type`, or a submit button's `name` — is not guarded by an intent policy: a request can
carry a harmless `intent` beside any value in the other field, the policy then reads a different
intent and is skipped, and the action runs the branch the policy was meant to guard. The action must
branch on the same `intent` field the policy reads: read `intent` from the body and switch on it.

```ts
import { defaultRateLimitKey, rateLimitMiddleware } from '@setu-ts/auth-plugin';
import type { PagePolicy } from '@setu-ts/react-router-plugin';
import { getSession } from '@setu-ts/session-plugin';

/** Five invites a minute per caller; the rename intent is not limited. */
export const invitePolicy: PagePolicy = {
  on: 'action',
  intent: 'invite',
  middleware: [
    rateLimitMiddleware({
      windowMs: 60_000,
      max: 5,
      // The template's placeholder stores `userEmail` in the session and sets no user.
      keyGenerator: (ctx) =>
        getSession(ctx).get<string>('userEmail') ??
        defaultRateLimitKey(ctx),
    }),
  ],
};
```

Replace the template's placeholder sign-in first: it accepts any address, and each address gets its
own allowance. After `setu add auth --sign-in`, leave `keyGenerator` out: the default key counts per
signed-in user.

Register it in `setu.config.ts` under the starter's `reactRouter.pagePolicies`, keyed by the page's
route id (for `app/routes/_app/invite._index.tsx`, `'routes/_app/invite._index'`), as the
[Uploads](#uploads) policy is. The form names its intent in a hidden field beside the CSRF token:

```tsx
/** The invite form names its intent beside the CSRF token. */
function InviteForm({ csrfToken }: { csrfToken: string }) {
  return (
    <form method="post">
      <input type="hidden" name="_csrf" value={csrfToken} />
      <input type="hidden" name="intent" value="invite" />
      <button type="submit">Invite</button>
    </form>
  );
}
```

With the `keyGenerator`, the limit counts per signed-in email. A signed-out caller gets the default
key: `user:<id>` → `ip:<CLIENT_IP_STATE_KEY>` → `ip:<request.ip>` → `'anonymous'`. Without the
`keyGenerator`, users behind one address share a limit, unless your sign-in sets `ctx.request.user`.
For a limit inside the action's own code, use `createQuota` (`reserve`). An app with a hand-written
intent check in its middleware keeps it.

## Refusals in loaders and resource routes: `serviceCall`

React Router answers any error thrown from a loader or an action with 500, except a thrown
`Response`. `serviceCall(request, work)` turns a refusal into that `Response`: RFC 9457 Problem
Details with the refusal's status, `content-type: application/problem+json` and
`cache-control: private, no-store`, and a body of `type`, `title`, `status`, `detail` and `instance`
(the page's path, without React Router's `.data` suffix). Any other error is rethrown, so a fault
stays a fault.

```ts
import { getService, serviceCall, type RouterLoadContext } from '@setu-ts/react-router-plugin';
import { ORDERS } from '~kernel/modules/orders/orders.token.ts';

/** A missing or forbidden order keeps its 404 or 403 instead of answering 500. */
export async function loader({
  request,
  context,
}: {
  request: Request;
  context: RouterLoadContext;
}) {
  const orders = await serviceCall(request, () => getService(context, ORDERS).list());
  return { orders };
}
```

In a page, the route's `ErrorBoundary` receives the thrown `Response` as a route error response with
its status. React Router parses only an `application/json` body, so `error.data` is the Problem
Details JSON as text:

```ts
import { isRouteErrorResponse } from 'react-router';

/** The caller-safe detail of a refusal, for an error boundary to show. */
export function refusalDetail(error: unknown): string | undefined {
  if (!isRouteErrorResponse(error) || error.status >= 500) return undefined;
  let body: unknown = error.data;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      // A plain-text refusal, such as `new Response('Not Found', { status: 404 })`.
      return undefined;
    }
  }
  const detail = typeof body === 'object' && body !== null ? (body as { detail?: unknown }).detail : undefined;
  return typeof detail === 'string' ? detail : undefined;
}
```

A refusal thrown as a `Response` is not a server fault, so React Router does not pass it to the
server entry's `handleError`, and nothing logs it as one.

`serviceCall` carries the refusal's status and detail, not its headers, its `details` or its problem
type's extension members. A refusal that needs one, such as a quota's `Retry-After`, comes from a
request-bound service that writes the kernel's own error response and hands it back as a `Response`
(see [Streams](#streams-a-resource-route-action)).

## Uploads

A file arrives in the action as a `File` in `request.formData()`. Bound it before the action runs:
register `createUploadMiddleware` from `@setu-ts/storage-plugin` as a page policy on the route's
action, which refuses an oversized file with 413 and, with `allowedMimeTypes`, a wrong type
with 415. A 400 is for a malformed multipart body, or a request the middleware cannot accept, such
as more files than `maxFiles`.

A page policy's refusal ends the request before the action runs, so the answer replaces the page and
what was typed is lost. With JavaScript, the route's error page shows the status; without it, the
browser shows the JSON. So let the policy bound the size and the number of files, and check the type
and the page's own size limit in the action, which can answer in the form. `allowedMimeTypes` also
refuses a form sent with no file chosen, because a browser sends an empty file of another type.

```ts
import { createUploadMiddleware } from '@setu-ts/storage-plugin';
import type { PagePolicy } from '@setu-ts/react-router-plugin';

/** Ten MiB, one file, before the action reads the form. */
export const attachmentPolicy: PagePolicy = {
  on: 'action',
  middleware: [
    createUploadMiddleware({
      fieldname: 'file',
      maxSize: 10 * 1024 * 1024,
      maxFiles: 1,
    }),
  ],
};
```

Register it in `setu.config.ts` under the starter's `reactRouter.pagePolicies`, keyed by the page's
route id written out (for `app/routes/_app/orders.$id.tsx`, `'routes/_app/orders.$id'`). The starter
refuses any request body over 1 MiB by default, so raise `runtime.maxBodyBytes` in the same options
to admit the largest upload. That limit applies to every route, not only this page: the session
plugin's form-CSRF check reads a form body up to it before any page policy runs, so any route may
buffer that much from an anonymous client. Keep it at the largest upload the application needs; the
page policy's `maxSize` is the tighter bound, for its own route only. The action then reads the
file:

```ts
import { getService, pageAction, type RouterLoadContext } from '@setu-ts/react-router-plugin';
import { ORDERS } from '~kernel/modules/orders/orders.token.ts';

/** Attaches the uploaded PDF to the order. */
export async function action({
  request,
  context,
  params,
}: {
  request: Request;
  context: RouterLoadContext;
  params: { readonly id?: string };
}) {
  const file = (await request.formData()).get('file');
  if (!(file instanceof File)) return { error: 'Choose a PDF to attach.' };
  if (file.size > 5 * 1024 * 1024) return { error: 'Choose a PDF under 5 MiB.' };
  if (file.type !== 'application/pdf') return { error: 'Choose a PDF to attach.' };
  const orders = getService(context, ORDERS);
  return pageAction('attach', () => orders.attach(params.id ?? '', file));
}
```

A missing file, a wrong type and a file over 5 MiB get the form's answer. Only a file past 10 MiB,
or more than one file, is refused before the action runs. The type is what the browser states, so
check the content too where it matters.

## Downloads and images: resource routes

A route module with no default component is a resource route: React Router returns its loader's or
action's `Response` as is. Serve a file, an image or a PDF from one, behind the same route
middleware as the page that links to it, and link to it with a plain `<a href>` (or React Router's
`reloadDocument`), so the browser downloads it instead of navigating client-side.

```ts
import { getService, serviceCall, type RouterLoadContext } from '@setu-ts/react-router-plugin';
import { ORDERS } from '~kernel/modules/orders/orders.token.ts';

/** `app/routes/_app/orders.$id.invoice.ts`: the order's invoice PDF. */
export async function loader({
  request,
  context,
  params,
}: {
  request: Request;
  context: RouterLoadContext;
  params: { readonly id?: string };
}) {
  const orders = getService(context, ORDERS);
  const bytes = await serviceCall(request, () => orders.invoice(params.id ?? ''));
  return new Response(bytes.slice(), {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': 'inline; filename="invoice.pdf"',
      'cache-control': 'private, no-store',
    },
  });
}
```

The full-stack example's `app/routes/_app/products.export.tsx` downloads its catalogue as CSV this
way.

## Streams: a resource-route action

A stream, such as an AI SDK UI message stream for `useChat`, is a resource route whose action
returns the stream's `Response`. The work that needs the kernel request context (a quota, a budget,
`ctx.signal`) lives in a request-bound service, which the action reaches with `getService`:

```ts
import { getService, type RouterLoadContext } from '@setu-ts/react-router-plugin';
import { CHAT } from '~kernel/modules/chat/chat.token.ts';

/** `app/routes/_app/chat.ts`: posted by `useChat`, answered with the UI message stream. */
export async function action({
  request,
  context,
}: {
  request: Request;
  context: RouterLoadContext;
}) {
  const body: unknown = await request.json().catch(() => ({}));
  return getService(context, CHAT).answer(body);
}
```

The service builds the stream with `createUIMessageStreamResponse` (see
[AI calls](./ai.md#from-a-full-stack-page)). For a refusal that must carry headers, it writes the
refusal through `respondWithError` (or the auth plugin's `respondQuotaExceeded`), then returns
`ctx.response.snapshot()`'s status, headers and body as a `Response`, so the page gets the same 429
and `Retry-After` an API caller would. The form-CSRF check reads the `x-csrf-token` header, so give
`useChat`'s transport the page's token in its headers.

## Sign-out

Sign-out is a POST, so a link or a prefetch cannot sign anyone out. The template's
`app/routes/_app/logout.tsx` is a guarded page whose form posts to its own action:

```ts
import { redirect } from 'react-router';
import type { RouterLoadContext } from '@setu-ts/react-router-plugin';
import { getSession } from '~/server/session.server.ts';

/** Ends the session the way the template's sign-in starts it. */
export function action({ context }: { context: RouterLoadContext }) {
  const session = getSession(context);
  session.clear();
  session.regenerate();
  return redirect('/login', 303);
}
```

`clear()` drops the signed-in user and `regenerate()` gives the browser a new session id and CSRF
token. With the session plugin's default cookie-held session this does not revoke a copy of the old
cookie; use its store strategy, or the auth plugin's `signIn.sessionStamp`, when sign-out must end
every copy. An application signing in through the auth plugin calls its session service's
`signOut(ctx)` from a request-bound service instead. The header links to the sign-out page rather
than rendering the form itself: a loader on the layout would give it the token, but React Router
renders a child route's middleware refusal at the highest route with a loader, so every child's
refusal would move up to the layout's error boundary.

## Testing pages

`setu generate module <name> --page` writes `test/support/pages.ts` beside the session helpers. It
exports `PageSession`, `postForm`, `submitForm` and `pageData`.
`submitForm(baseUrl, path, html, values, session)` reads the rendered form from `html`, refuses to
send one whose submit button is disabled, and sends its hidden fields with the values given.
`postForm(baseUrl, path, fields, session)` posts a form as a browser without JavaScript does.
`pageData(baseUrl, path, routeId, session)` reads one route's loader data from
`<path>.data?_routes=<routeId>`, decoded with React Router's own decoder. A test drives the page the
way the browser does, with no JSON API kept for it. `session.ts` exports `anonymousSession()`, a
first visit's cookie and CSRF token, and `signedInSession()`, the signed-in session built on it.
`setu` rewrites `pages.ts` and `session.ts` on every `g module --page` while they keep their
`Regenerated by setu` first line, and refuses to overwrite a file of the project's own at either
path. The route id of a page at `app/routes/_app/orders._index.tsx` is `routes/_app/orders._index`.

The sign-in step those tests use lives in `test/support/sign-in.ts`, which belongs to the
application: `setu g module` writes it once and never overwrites it. `setu add auth --sign-in`
replaces an unedited one. If you write another sign-in, change `signIn` there to match.
