/**
 * The `app/` tree and public assets emitted by the `full-stack` template (M130 §3.3).
 *
 * `app/` is pages only: `routes/`, `components/`, client-safe `lib/` and
 * server-only `server/` glue (the session, the CSRF token, the signed-in user,
 * the `requireUser` guard). Business logic lives in kernel modules under
 * `src/modules/`, and a loader reaches a module's service with
 * `getService(context, TOKEN)`, importing only types and token modules through
 * the `~kernel/*` alias — `setu check` refuses any other value import
 * (setu.E017) except from a data module under `src/shared/`. Framework
 * capabilities a plugin owns (logger, secrets, cache) are reached the same way,
 * never reimplemented here.
 *
 * @module
 */

import { MODULE_TEXT_MAX_LENGTH } from '../constants.ts';
import { renderTokenCss } from './ui-tokens.ts';
import type { GeneratedFile } from '../utils/file-writer.ts';

const routesModule = `import { layout, type RouteConfig } from '@react-router/dev/routes';
import { flatRoutes } from '@react-router/fs-routes';

/**
 * Route configuration.
 *
 * Two layout groups, each with its own chrome: \`_auth\` for unauthenticated
 * pages and \`_app\` for the signed-in application. Within a group, routing is
 * file-based — adding a route is adding a file, and the group's layout wraps it
 * automatically.
 */
export default [
  layout('./components/layouts/LoginLayout.tsx', [
    ...(await flatRoutes({ rootDirectory: 'routes/_auth' })),
  ]),
  layout('./components/layouts/AppLayout.tsx', [
    ...(await flatRoutes({ rootDirectory: 'routes/_app' })),
  ]),
] satisfies RouteConfig;
`;

const rootModule = `import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useRouteError,
} from 'react-router';
import { useContext } from 'react';

import { NonceContext } from '~/lib/nonce.ts';
import { THEME_SCRIPT } from '~/lib/theme.ts';
import './app.css';

/**
 * The document shell. Everything the browser needs before hydration.
 */
export function Layout({ children }: { children: React.ReactNode }) {
  // The request's CSP nonce, from entry.server.tsx. The theme script is the one
  // inline script React Router does not render, so it carries the nonce itself;
  // <Scripts> and <ScrollRestoration> take ServerRouter's. The browser hides
  // a nonce attribute's value, so hydration has nothing to patch.
  const nonce = useContext(NonceContext);
  return (
    <html lang='en' suppressHydrationWarning>
      <head>
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }}
        />
        <meta charSet='utf-8' />
        <meta name='viewport' content='width=device-width, initial-scale=1' />
        <link rel='icon' href='/favicon.svg' type='image/svg+xml' />
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

/**
 * The document title for a route error, when no leaf route sets one.
 *
 * A thrown \`Response\` names its status and status text; anything else is an
 * unexpected failure. Leaf routes set their own titles through their own
 * \`meta\`, which replaces this one.
 */
export function meta({ error }: { error?: unknown }) {
  if (isRouteErrorResponse(error)) {
    const title = error.statusText ? \`\${error.status} \${error.statusText}\` : \`\${error.status}\`;
    return [{ title }];
  }
  // React Router passes \`null\` when nothing failed.
  return error == null ? [] : [{ title: 'Something went wrong' }];
}

/**
 * Root error boundary.
 *
 * Renders the status a thrown \`Response\` carries; anything else is an
 * unexpected failure. The framework's error-handler middleware still formats
 * errors for non-SSR routes — this covers what React Router throws.
 */
export function ErrorBoundary() {
  const error = useRouteError();

  if (isRouteErrorResponse(error)) {
    return (
      <main className='p-8'>
        <h1 className='text-2xl font-semibold'>{error.status}</h1>
        <p>{error.statusText}</p>
        <a href='/'>Back to home</a>
      </main>
    );
  }

  return (
    <main className='p-8'>
      <h1 className='text-2xl font-semibold'>Something went wrong</h1>
      <a href='/'>Back to home</a>
    </main>
  );
}
`;

const entryServerModule = `import { renderToReadableStream } from 'react-dom/server';
import { type EntryContext, isRouteErrorResponse, ServerRouter } from 'react-router';
import { CAPABILITIES, describeError, type ILogger, maskUrlUserinfo } from '@setu-ts/common';
import { cspNonceContext, getService } from '@setu-ts/react-router-plugin';

import type { AppLoadContext } from '~/lib/load-context.ts';
import { NonceContext } from '~/lib/nonce.ts';
import { requestIdContext } from '~/server/context-keys.server.ts';

/**
 * How long React Router streams loader data before it stops, in milliseconds.
 *
 * The bound covers a loader promise that is RETURNED — deferred data the page
 * streams with \`<Await>\`: the render is aborted one second later, so such a
 * promise cannot hold the response open. A loader that AWAITS a promise that
 * never settles never returns, so it holds the request before this module
 * runs, and the bound does not reach it. React Router reads this export from
 * this module; raise it for a page that legitimately streams for longer.
 */
export const streamTimeout = 5_000;

/**
 * Server entry.
 *
 * The response body is a ReadableStream, which the framework passes through
 * untouched — the kernel's IResponse.stream() carries it all the way to the
 * platform on every supported runtime.
 *
 * \`await stream.allReady\` then waits for every Suspense boundary before the
 * response is returned, so the HTML is complete and the status can still be
 * corrected to 500 if rendering failed late. That is the safe default, and it
 * means the document is NOT delivered incrementally. To stream shell-first,
 * drop the await for browser requests and keep it for crawlers, which need the
 * finished markup.
 *
 * Every failure answers 500 and is logged exactly once. An error reported after
 * the shell exists is logged straight away; an error before the shell is kept
 * and logged the moment the shell resolves. That case is real: a component
 * that throws inside a \`<Suspense>\` boundary before the shell is ready makes
 * React render the fallback and the render RESOLVE — no rejection, so React
 * Router reports nothing. A render that does reject (a throw outside any
 * boundary) is reported by React Router itself, and this module stays out of
 * that path — one failure, one log line.
 *
 * The Content-Security-Policy nonce comes from the security headers in
 * setu.config.ts. React Router puts it on <Scripts>, <Links> and
 * <ScrollRestoration>; NonceContext hands it to the inline theme script.
 */
export default async function handleRequest(
  request: Request,
  responseStatusCode: number,
  responseHeaders: Headers,
  routerContext: EntryContext,
  loadContext: AppLoadContext,
): Promise<Response> {
  let didError = false;
  let shellRendered = false;
  // Errors onError received before the shell resolved. A component that throws
  // inside a <Suspense> boundary before the shell is ready produces one: React
  // renders the fallback and the render RESOLVES, so React Router reports
  // nothing and these would go unlogged. They are logged once the shell exists.
  const earlyErrors: unknown[] = [];
  // React calls onError once per pending <Suspense> boundary, and a render
  // timeout hands the SAME abort reason to every boundary still in flight.
  // Each distinct error value is reported once per request; the repeats are
  // the one failure re-reported, not new ones.
  const reportedErrors = new Set<unknown>();
  const nonce = loadContext.get(cspNonceContext) ?? undefined;
  // Spread, not \`nonce={nonce}\`: without a CSP nonce the prop is left out.
  const nonceProps = nonce === undefined ? {} : { nonce };

  const stream = await renderToReadableStream(
    <NonceContext value={nonce}>
      <ServerRouter context={routerContext} url={request.url} {...nonceProps} />
    </NonceContext>,
    {
      ...nonceProps,
      // The client leaving aborts request.signal; a RETURNED loader promise
      // (deferred data) is cut one second after React Router stops streaming
      // loader data. A loader that AWAITS a promise that never settles holds
      // the request before this entry runs, and the bound does not reach it.
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(streamTimeout + 1_000)]),
      onError(error) {
        // The client left: not a fault, and the kernel logs the request as 499.
        if (request.signal.aborted) return;
        // One failure, one log line: the same error value re-reported through
        // another pending boundary is dropped here.
        if (reportedErrors.has(error)) return;
        reportedErrors.add(error);
        didError = true;
        // After the shell, this module reports the failure. Before it, the
        // error is kept: a Suspense-boundary throw before the shell resolves
        // the render without a React Router report, while a render that
        // REJECTS (a throw outside any boundary) is reported by React Router
        // itself — logging that case here as well would double-log it.
        if (shellRendered) handleError(error, { request, context: loadContext });
        else earlyErrors.push(error);
      },
    },
  );
  shellRendered = true;
  // The shell resolved, so no rejection report from React Router can follow:
  // report each kept pre-shell error once, oldest first.
  for (const early of earlyErrors) {
    handleError(early, { request, context: loadContext });
  }

  await stream.allReady;

  responseHeaders.set('Content-Type', 'text/html');
  return new Response(stream, {
    status: didError ? 500 : responseStatusCode,
    headers: responseHeaders,
  });
}

/**
 * Reports a loader, action or render failure once, to the structured log.
 *
 * A route error below 500 is an expected refusal, not a fault, and an aborted
 * request is the client leaving: neither is logged. A route error of 500 or
 * above is logged with its status and status text, not its data. Everything
 * else goes through the application logger instead of a raw stack trace on
 * stderr.
 */
export function handleError(
  error: unknown,
  { request, context }: { request: Request; context: AppLoadContext },
): void {
  if (request.signal.aborted) return;
  if (isRouteErrorResponse(error)) {
    if (error.status < 500) return;
    getService<ILogger>(context, CAPABILITIES.LOGGER).error('SSR request failed', {
      path: new URL(request.url).pathname,
      requestId: context.get(requestIdContext),
      status: error.status,
      statusText: error.statusText,
    });
    return;
  }
  getService<ILogger>(context, CAPABILITIES.LOGGER).error('SSR request failed', {
    path: new URL(request.url).pathname,
    requestId: context.get(requestIdContext),
    error: describeError(error),
    // Masked first, so a cut cannot split a URL before its userinfo is hidden;
    // then bounded like describeError's 8192, so one failing request cannot
    // write an unbounded log record.
    ...(error instanceof Error && error.stack
      ? { stack: maskUrlUserinfo(error.stack).slice(0, 8192) }
      : {}),
  });
}
`;

const entryClientModule = `import { startTransition, StrictMode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { HydratedRouter } from 'react-router/dom';

startTransition(() => {
  hydrateRoot(
    document,
    <StrictMode>
      <HydratedRouter />
    </StrictMode>,
  );
});
`;

const appCss = `@import "tailwindcss";

${renderTokenCss()}`;

const nonceModule = `import { createContext } from 'react';

/**
 * The request's Content-Security-Policy nonce, provided by entry.server.tsx and
 * read by the inline theme script in root.tsx. Undefined in the browser, where
 * hydration needs no nonce.
 */
export const NonceContext = createContext<string | undefined>(undefined);
`;

const loadContextModule = `import type { RouterContextKey } from '@setu-ts/react-router-plugin';

/**
 * The part of React Router's request context this application reads.
 *
 * Declared structurally so a route can type its loader without importing
 * \`react-router\`, and so a test can call a server module with a plain object.
 *
 * This module is safe for client code: its only import is a TYPE, which is
 * erased at build time. The keys themselves live in \`context-keys.server.ts\`,
 * which is server-only.
 */
export interface AppLoadContext {
  /** Reads a context value by key. */
  get<T>(key: RouterContextKey<T>): T;
}
`;

const contextKeysModule = `import { contextKeyFor } from '@setu-ts/react-router-plugin';
import type { ISession } from '@setu-ts/common';

/**
 * Context keys for the values a page reads that are NOT services: the session,
 * the CSRF token and the signed-in user. Services — a module's, or a
 * capability such as the logger — come through \`getService(context, TOKEN)\`.
 *
 * Two things make these keys work, and both are easy to break:
 *
 * 1. **Keys come from \`contextKeyFor\`, never from a \`{ defaultValue }\`
 *    literal.** Vite INLINES application modules into the server build, while
 *    the runtime loads \`setu.config.ts\` from source — so this module exists
 *    twice, and two hand-written key objects would look identical and match
 *    nothing. Resolving each key by NAME through the plugin gives both copies
 *    the same object.
 * 2. **This module is \`.server.ts\`.** It imports a framework package by value,
 *    which only the server build may do.
 */

/** The signed-in user, as a page sees it. Plain data. */
export interface CurrentUser {
  /** The address the user signed in with. */
  readonly email: string;
}

/** The kernel request id, for correlating SSR failures with request logs. */
export const requestIdContext = contextKeyFor<string | null>('app.request-id', null);

/** The session for the current request; set in \`setu.config.ts\`. */
export const sessionContext = contextKeyFor<ISession | null>('app.session', null);

/**
 * The CSRF token for the current request, as a getter; set in
 * \`setu.config.ts\`. A request that never renders a form never calls it, so it
 * sets no cookie; the check itself lives in the session plugin's middleware.
 */
export const csrfContext = contextKeyFor<(() => string) | null>('app.csrf', null);

/**
 * The signed-in user, on the routes \`requireUser\` guards. Set by that route
 * middleware (\`app/server/require-user.server.ts\`), not by \`setu.config.ts\`;
 * \`null\` everywhere else.
 */
export const currentUserContext = contextKeyFor<CurrentUser | null>('app.current-user', null);
`;

const sessionAccessModule = `import type { ISession } from '@setu-ts/common';

import type { AppLoadContext } from '~/lib/load-context.ts';
import {
  csrfContext,
  type CurrentUser,
  currentUserContext,
  sessionContext,
} from '~/server/context-keys.server.ts';

/**
 * Typed access to the request values that are not services.
 *
 * @param value - The value read from the request context
 * @param name - The value's name, for the error message
 * @returns The value, once known to be present
 * @throws {Error} If the value is absent: its key is not set in
 * populateLoadContext, or this ran outside a loader or action
 */
export function requireValue<T>(value: T | null, name: string): T {
  if (value === null) {
    throw new Error(
      \`No \${name} on this request. Set its context key in populateLoadContext in \` +
        'setu.config.ts, and call this only from a loader or action.',
    );
  }
  return value;
}

/** Resolves the session for the current request. */
export function getSession(context: AppLoadContext): ISession {
  return requireValue(context.get(sessionContext), 'session');
}

/**
 * Resolves the CSRF token to embed in a form.
 *
 * Read through this accessor rather than the key directly, so route components
 * — which ship to the browser — never import a server-only module.
 */
export function getCsrfToken(context: AppLoadContext): string {
  return requireValue(context.get(csrfContext), 'CSRF token')();
}

/**
 * Resolves the signed-in user the \`requireUser\` route middleware put on the context.
 *
 * Throws on a route that middleware does not guard. That is deliberate: a loader
 * that needs a user should be unreachable without one.
 */
export function getCurrentUser(context: AppLoadContext): CurrentUser {
  const user = context.get(currentUserContext);
  if (user === null) {
    throw new Error(
      'No signed-in user on this request. Guard the route with ' +
        '\`export const middleware = [requireUser];\` from ~/server/require-user.server.ts.',
    );
  }
  return user;
}
`;

const navUtilsModule = `/** Navigation helpers shared by the layouts. */

/** One entry in the application navigation. */
export interface NavItem {
  /** Link target. */
  readonly to: string;
  /** Visible label. */
  readonly label: string;
}

/** The signed-in application navigation: add an entry for each signed-in page. */
export const APP_NAV: readonly NavItem[] = [
  { to: '/products', label: 'Products' },
];

/** Reports whether a nav entry matches the current path. */
export function isActive(item: NavItem, pathname: string): boolean {
  return pathname === item.to || pathname.startsWith(\`\${item.to}/\`);
}
`;

/**
 * The worked React Router route middleware.
 *
 * The scaffold has TWO middleware layers and a new reader has no way to tell them
 * apart: `setu generate middleware` writes the kernel layer, which runs for every
 * request the application serves, while React Router's own `middleware` export
 * runs only for the SSR routes it is attached to and sees the loader context —
 * which is where the session-derived user lives. Before this module the scaffold
 * shipped no example of the second layer at all, so where to put one, and how to
 * hand a value to a loader through it, had to be learned from React Router's docs.
 */
const requireUserMiddleware = `import { type MiddlewareFunction, redirect } from 'react-router';

import { currentUserContext, sessionContext } from '~/server/context-keys.server.ts';

/**
 * React Router route middleware: only a signed-in user gets past it.
 *
 * This project has two middleware layers, and this is the second one:
 *
 * - **Kernel middleware** (\`{{cliInvocation}} generate middleware <name>\`,
 *   in \`src/middleware/\`)
 *   runs for EVERY request the application serves — health probes, API routes,
 *   static files and SSR pages alike — and works on the kernel request context.
 *   Use it for cross-cutting concerns: headers, auditing, rate limits.
 * - **Route middleware** (this module) runs only for the SSR routes it is attached
 *   to, for both the document request and the client-side navigation's data
 *   request. It reads and writes React Router's context, so it can read the
 *   session and hand a loader a value. Use it for page-level rules.
 *
 * Attach it by exporting a \`middleware\` array from a route module:
 *
 * \`\`\`ts
 * export const middleware = [requireUser];
 * \`\`\`
 *
 * Exported from a LAYOUT module (\`app/components/layouts/AppLayout.tsx\`) it guards
 * every route in that group. This scaffold attaches it page by page: each guarded
 * page exports \`middleware = [requireUser]\`.
 *
 * The \`.server.ts\` suffix is safe here: React Router strips the \`middleware\`
 * export — and the imports only it uses — from the browser bundle.
 *
 * A refusal from this layer is rendered by React Router's route error boundary,
 * not by the kernel error responder. Throw \`redirect()\` for anonymous document
 * requests or \`data(..., { status: 403 })\` for a forbidden page; API callers
 * that require Problem Details should call a kernel API route.
 */
export const requireUser: MiddlewareFunction<Response> = ({ context }, next) => {
  const email = context.get(sessionContext)?.get<string>('userEmail');
  if (email === undefined || email === '') {
    // A thrown redirect ends the chain: no loader and no later middleware runs.
    throw redirect('/login');
  }
  // Loaders below this middleware read it with getCurrentUser(context).
  context.set(currentUserContext, { email });
  return next();
};
`;

const appLayout = `import { Link, NavLink, Outlet, useLocation } from 'react-router';

import { ThemeToggle } from '~/components/theme-toggle.tsx';
import { APP_NAV, isActive } from '~/lib/nav-utils.ts';
import { cn } from 'cn';

/** Chrome for the signed-in application. The window scrolls; the header and sidebar stay put. */
export default function AppLayout() {
  const { pathname } = useLocation();

  const navigation = APP_NAV.map((item) => (
    <NavLink
      key={item.to}
      to={item.to}
      className={cn(
        'block shrink-0 rounded-md px-3 py-2 text-sm',
        isActive(item, pathname) && 'bg-accent text-accent-foreground',
      )}
    >
      {item.label}
    </NavLink>
  ));

  return (
    <div data-shell='frame'>
      <header
        data-shell='header'
        className='sticky top-0 z-40 flex h-14 items-center justify-between border-b bg-background px-6'
      >
        <span className='font-semibold'>{/* projectName */ 'Setu-TS'}</span>
        <div className='flex items-center gap-3'>
          <ThemeToggle />
          {/* A link, not a form: see app/routes/_app/logout.tsx. */}
          <Link to='/logout' className='text-sm underline-offset-4 hover:underline'>
            Sign out
          </Link>
        </div>
      </header>
      <nav aria-label='Mobile navigation' className='flex overflow-x-auto border-b p-2 md:hidden'>
        {navigation}
      </nav>
      <div className='flex'>
        <aside
          data-shell='sidebar'
          className='sticky top-14 hidden h-[calc(100dvh-3.5rem)] w-56 shrink-0 overflow-y-auto border-r p-3 md:block'
        >
          <nav aria-label='Application navigation'>{navigation}</nav>
        </aside>
        <main data-shell='content' className='min-w-0 flex-1 p-6 [&_[id]]:scroll-mt-14'>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
`;
const loginLayout = `import { Outlet } from 'react-router';
import { Card, CardContent } from '~/components/ui/card.tsx';

/** Chrome for unauthenticated pages. */
export default function LoginLayout() {
  return (
    <div className='grid min-h-dvh place-items-center p-6'>
      <main className='w-full max-w-sm'>
        <Card>
          <CardContent>
            <Outlet />
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
`;
/**
 * The landing page — the route whose ABSENCE made every scaffolded full-stack
 * project serve a blank home page.
 *
 * `app/routes.ts` wraps two `flatRoutes` groups in `layout()` calls, and neither
 * group had an `_index` file. So `/` matched a layout with no child, `<Outlet />`
 * rendered nothing, and the server answered **200 with an empty `<body>`** — not
 * a 404, not an error, a blank document. Measured on a scaffolded project:
 * `/products` and `/login` rendered while `/` returned 2761 bytes of shell and no
 * visible text. M37c found and fixed exactly this in `apps/full-stack`; the
 * generator kept emitting it, because both that example's smoke check and its
 * browser run requested `/products` and `/login` explicitly and nothing ever
 * requested `/`.
 *
 * It reads the session rather than being decoration, so the first page a reader
 * opens demonstrates a capability: sign in on `/login` and the greeting changes,
 * because the cookie survives the redirect.
 */
const indexRoute = `import { Link, useLoaderData } from 'react-router';

import { Card, CardContent } from '~/components/ui/card.tsx';
import type { AppLoadContext } from '~/lib/load-context.ts';
import { getSession } from '~/server/session.server.ts';

export function meta() {
  return [{ title: 'Welcome' }];
}

/** Reads the session on the server, so the greeting reflects the cookie. */
export function loader({ context }: { context: AppLoadContext }) {
  const session = getSession(context);
  return { signedInAs: session.get<string>('userEmail') ?? null };
}

export default function IndexRoute() {
  const { signedInAs } = useLoaderData<typeof loader>();

  return (
    <Card>
      <CardContent className='grid gap-4'>
        <h1 className='text-2xl font-semibold'>Welcome</h1>
        <p>
          A React Router application server-rendered by the kernel through{' '}
          <code className='rounded bg-muted px-1 font-mono text-sm'>react-router-plugin</code>.
        </p>
        <p>
          {signedInAs === null ? <>You are not signed in.</> : (
            <>
              Signed in as <strong>{signedInAs}</strong>{' '}
              — the session is server-authoritative and the cookie is HttpOnly.
            </>
          )}
        </p>
        <ul className='list-disc space-y-2 pl-5'>
          <li>
            <Link to='/products' className='font-medium underline underline-offset-4'>
              Products
            </Link>{' '}
            — rows read by a loader, behind a route middleware that sends you to sign in first.
          </li>
          <li>
            <Link to='/login' className='font-medium underline underline-offset-4'>
              Sign in
            </Link>{' '}
            — a form guarded by the session's synchronizer CSRF token.
          </li>
        </ul>
      </CardContent>
    </Card>
  );
}
`;
const productsRoute = `import { useEffect, useRef } from 'react';
import { Form, redirect, useActionData, useFormAction, useLoaderData, useNavigation } from 'react-router';
import { getService, pageAction } from '@setu-ts/react-router-plugin';

import { Button } from '~/components/ui/button.tsx';
import { Card, CardContent } from '~/components/ui/card.tsx';
import type { AppLoadContext } from '~/lib/load-context.ts';
import { getCsrfToken, getCurrentUser } from '~/server/session.server.ts';
import { requireUser } from '~/server/require-user.server.ts';
import type { Product } from '~kernel/modules/products/products.types.ts';
import { PRODUCTS } from '~kernel/modules/products/products.token.ts';

/**
 * Route middleware: runs before the loader and the action, and sends a visitor
 * who is not signed in to /login. See \`app/server/require-user.server.ts\` for
 * how this layer differs from the kernel middleware \`setu generate middleware\`
 * writes.
 */
export const middleware = [requireUser];

export function meta() {
  return [{ title: 'Products' }];
}

/**
 * Loads the page on the server from the products kernel module.
 *
 * \`getService\` resolves the module's service for THIS request — the same
 * instance \`GET /api/products\` uses — without a module-level singleton and
 * without importing kernel code by value: the type and the token are all a
 * page imports from \`~kernel/*\`.
 */
export async function loader({ context }: { context: AppLoadContext }) {
  // Set by the route middleware above; never null here, because the middleware
  // redirects before the loader runs when there is no user.
  const user = getCurrentUser(context);
  const products = await getService(context, PRODUCTS).list();
  return {
    products,
    total: products.length,
    signedInAs: user.email,
    csrfToken: getCsrfToken(context),
  };
}

/**
 * Adds a product from the form, through the same service as the loader.
 *
 * The page writes through this action, never through \`/api/products\`. A
 * validation message or a refusal (a duplicate name answers 409 in the service)
 * comes back to the form; a fault goes to the error boundary. On success the
 * redirect reloads the list, so a reload does not post again.
 */
export async function action({ request, context }: { request: Request; context: AppLoadContext }) {
  const form = await request.formData();
  const products = getService(context, PRODUCTS);
  const input = products.parse({ name: form.get('name'), price: form.get('price') });
  if (typeof input === 'string') return { error: input };
  const result = await pageAction('create', () => products.create(input));
  return result.ok ? redirect('/products', 303) : { error: result.error };
}

/** Formats a price in minor units for display. */
function formatPrice(product: Product): string {
  return \`$\${(product.priceCents / 100).toFixed(2)}\`;
}

export default function ProductsRoute() {
  const { products, total, signedInAs, csrfToken } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const formAction = useFormAction();
  // Until the page has loaded again too, so a second click cannot send the form twice.
  const submitting = navigation.formAction === formAction;
  const formRef = useRef<HTMLFormElement>(null);
  const wasSubmitting = useRef(false);
  useEffect(() => {
    if (submitting) wasSubmitting.current = true;
    if (navigation.state !== 'idle' || !wasSubmitting.current) return;
    wasSubmitting.current = false;
    if (actionData?.error === undefined) formRef.current?.reset();
  }, [navigation.state, actionData, submitting]);

  return (
    <Card>
      <CardContent className='grid gap-4'>
        <h1 className='text-2xl font-semibold'>Products ({total})</h1>
        <p className='text-muted-foreground'>Signed in as {signedInAs}</p>
        <ul className='list-disc space-y-1 pl-5'>
          {products.map((product) => (
            <li key={product.id}>
              {product.name} — {formatPrice(product)}
            </li>
          ))}
        </ul>
        <Form ref={formRef} method='post' className='grid gap-3 sm:grid-cols-[1fr_8rem_auto] sm:items-end'>
          <input type='hidden' name='_csrf' value={csrfToken} />
          <label className='grid gap-2 text-sm font-medium'>
            Name
            <input
              name='name'
              required
              maxLength={${MODULE_TEXT_MAX_LENGTH}}
              readOnly={submitting}
              className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs'
            />
          </label>
          <label className='grid gap-2 text-sm font-medium'>
            Price
            <input
              name='price'
              type='number'
              min='0'
              step='0.01'
              required
              readOnly={submitting}
              className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs'
            />
          </label>
          <Button type='submit' disabled={submitting}>{submitting ? 'Adding…' : 'Add product'}</Button>
        </Form>
        {actionData?.error
          ? <p role='alert' className='text-sm text-destructive'>{actionData.error}</p>
          : null}
      </CardContent>
    </Card>
  );
}
`;
const logoutRoute = `import { Form, redirect, useFormAction, useLoaderData, useNavigation } from 'react-router';

import { Button } from '~/components/ui/button.tsx';
import { Card, CardContent } from '~/components/ui/card.tsx';
import type { AppLoadContext } from '~/lib/load-context.ts';
import { getCsrfToken, getSession } from '~/server/session.server.ts';
import { requireUser } from '~/server/require-user.server.ts';

/**
 * Only a signed-in visitor has anything to sign out of; others go to /login.
 *
 * Sign-out is this page, which the layout links to, because the form needs a
 * CSRF token: a loader on the layout could supply it, but React Router renders
 * a child route's middleware refusal at the highest route with a loader, so
 * every child's refusal would move up to the layout's error boundary.
 */
export const middleware = [requireUser];

export function meta() {
  return [{ title: 'Sign out' }];
}

/** Hands the sign-out form its CSRF token. */
export function loader({ context }: { context: AppLoadContext }) {
  return { csrfToken: getCsrfToken(context) };
}

/**
 * Signs out. A POST, so a link or a prefetch cannot sign anyone out, and the
 * session plugin's form-CSRF check has already passed when this runs. It ends
 * the session the way the login action starts it: \`clear()\` drops the
 * signed-in user, and \`regenerate()\` gives the browser a new session id and
 * CSRF token. An application on the auth plugin's sign-in calls its session
 * service's \`signOut(ctx)\` from a request-bound service instead.
 *
 * With the default cookie-held session this does not revoke a copy of the old
 * cookie; use the session plugin's store strategy, or the auth plugin's
 * \`signIn.sessionStamp\`, when sign-out must end every copy.
 */
export function action({ context }: { context: AppLoadContext }) {
  const session = getSession(context);
  session.clear();
  session.regenerate();
  return redirect('/login', 303);
}

export default function LogoutRoute() {
  const { csrfToken } = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const formAction = useFormAction();
  // Until the page has loaded again too, so a second click cannot send the form twice.
  const submitting = navigation.formAction === formAction;

  return (
    <Card>
      <CardContent className='grid gap-4'>
        <h1 className='text-2xl font-semibold'>Sign out</h1>
        <Form method='post' className='flex gap-3'>
          <input type='hidden' name='_csrf' value={csrfToken} />
          <Button type='submit' disabled={submitting}>{submitting ? 'Signing out…' : 'Sign out'}</Button>
        </Form>
      </CardContent>
    </Card>
  );
}
`;
const loginRoute = `import { Form, redirect, useActionData, useFormAction, useLoaderData, useNavigation } from 'react-router';
import { CAPABILITIES } from '@setu-ts/common';
import { getService, servicesContext } from '@setu-ts/react-router-plugin';

import { Button } from '~/components/ui/button.tsx';
import type { AppLoadContext } from '~/lib/load-context.ts';
import { getCsrfToken, getSession } from '~/server/session.server.ts';

export function meta() {
  return [{ title: 'Sign in' }];
}

/**
 * Hands the form its CSRF token.
 *
 * The token comes from the session, placed on the request context by
 * \`setu.config.ts\`. A progressive-enhancement \`<Form>\` cannot set a custom
 * header, which is why the synchronizer-token strategy — not the stateless
 * Origin check — is what guards this action.
 */
export function loader({ context }: { context: AppLoadContext }) {
  // Not \`?? ''\`: an absent token means the wiring is broken, and a form posting
  // an empty token would fail the check at submit time instead of here.
  return { csrfToken: getCsrfToken(context) };
}

// A placeholder: \`setu add auth --sign-in\` replaces this action and its warning (not on Workers).
let warnedAboutPlaceholder = false;

/**
 * Handles the sign-in post.
 *
 * The CSRF token is NOT checked here: the session plugin's form-CSRF
 * middleware runs at priority 325, before this route is ever reached, and
 * answers 403 on a missing or mismatched token. So this action only runs for a
 * request that already passed the check.
 *
 * The session write is what makes the login stick — the plugin commits the
 * session onto the response after the handler returns, so the redirect below
 * carries the updated cookie.
 */
export async function action({ request, context }: { request: Request; context: AppLoadContext }) {
  const form = await request.formData();
  const email = String(form.get('email') ?? '');

  // \`setu add auth --sign-in\` writes a real credential check, except on Workers. To write your own, call
  // a request-bound module service: getService(context, <TOKEN>). See "In the
  // full-stack template" at https://setu-ts.dev/docs/auth-sign-in/.
  if (email === '') {
    return { error: 'Email is required.' };
  }

  if (import.meta.env.PROD && !warnedAboutPlaceholder) {
    warnedAboutPlaceholder = true;
    try {
      if (context.get(servicesContext)?.has(CAPABILITIES.LOGGER)) {
        getService(context, CAPABILITIES.LOGGER).warn(
          'Placeholder sign-in accepts any password. Run setu add auth --sign-in (not on Workers), or write a check in the login action.',
        );
      }
    } catch {
      // Logging does not change the sign-in response.
    }
  }

  const session = getSession(context);
  // Rotate against session fixation before recording the signed-in user.
  session.regenerate();
  session.set('userEmail', email);

  return redirect('/products');
}

export default function LoginRoute() {
  const { csrfToken } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const formAction = useFormAction();
  // Until the page has loaded again too, so a second click cannot send the form twice.
  const submitting = navigation.formAction === formAction;

  return (
    <Form method='post' className='grid gap-4'>
      {actionData?.error
        ? <p role='alert' className='text-sm text-destructive'>{actionData.error}</p>
        : null}
      <input type='hidden' name='_csrf' value={csrfToken} />
      <label className='grid gap-2 text-sm font-medium'>
        Email
        <input
          type='email'
          name='email'
          autoComplete='username'
          required
          className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs'
        />
      </label>
      <label className='grid gap-2 text-sm font-medium'>
        Password
        <input
          type='password'
          name='password'
          autoComplete='current-password'
          required
          className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs'
        />
      </label>
      <Button type='submit' disabled={submitting}>{submitting ? 'Signing in…' : 'Sign in'}</Button>
    </Form>
  );
}
`;

/**
 * The browser tab icon, served by the platform from `public/`.
 *
 * A plain shape with no external references, so it renders under the
 * template's Content Security Policy.
 */
const faviconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" role="img" aria-label="Setu-TS">
  <rect width="32" height="32" rx="7" fill="#0f172a" />
  <path d="M8 22 16 10l8 12H8z" fill="#38bdf8" />
</svg>
`;

/**
 * Every file the full-stack app ships — the `app/` tree and its public assets
 * — in the order they are written.
 *
 * Exported as data so the template stays declarative and a test can assert the
 * emitted path set — including the modules that must NOT be here, because a
 * plugin owns them.
 */
export const FULL_STACK_APP_FILES: readonly GeneratedFile[] = [
  { path: 'app/routes.ts', contents: routesModule },
  { path: 'app/root.tsx', contents: rootModule },
  { path: 'app/entry.server.tsx', contents: entryServerModule },
  { path: 'app/entry.client.tsx', contents: entryClientModule },
  { path: 'app/app.css', contents: appCss },
  { path: 'app/lib/load-context.ts', contents: loadContextModule },
  { path: 'app/lib/nonce.ts', contents: nonceModule },
  { path: 'app/lib/nav-utils.ts', contents: navUtilsModule },
  { path: 'app/server/context-keys.server.ts', contents: contextKeysModule },
  { path: 'app/server/session.server.ts', contents: sessionAccessModule },
  { path: 'app/server/require-user.server.ts', contents: requireUserMiddleware },
  { path: 'app/components/layouts/AppLayout.tsx', contents: appLayout },
  { path: 'app/components/layouts/LoginLayout.tsx', contents: loginLayout },
  { path: 'app/routes/_app/_index.tsx', contents: indexRoute },
  { path: 'app/routes/_app/products._index.tsx', contents: productsRoute },
  { path: 'app/routes/_app/logout.tsx', contents: logoutRoute },
  { path: 'app/routes/_auth/login.tsx', contents: loginRoute },
  { path: 'public/favicon.svg', contents: faviconSvg },
];

/**
 * The paragraphs of the \`dev.ts\` port note that hold for a standalone project
 * and for a workspace member alike: the ports answer only on this machine, and
 * a host name outside \`localhost\` needs \`server.allowedHosts\`.
 */
const DEVELOPMENT_HOSTS = `
Both ports answer only on this machine. To open the application from a phone or a container, set
\`DEV_HOST=0.0.0.0\`, on a network you trust. Reload the page there after an edit: the HMR socket
stays on this machine. Sign-in and other forms fail there over plain HTTP, because the browser drops
the \`Secure\` session cookie: add \`cookie: { secure: 'auto' }\` to \`session\` in
\`setu.config.ts\` to use them. Production reads that file too: behind an HTTPS proxy, set
\`TRUSTED_PROXIES\` in its environment, or the cookie loses \`Secure\`.

A request for another host name than \`localhost\` or an IP address, such as
a tunnel's or a Compose service's, is answered with 403 until \`server.allowedHosts\` in
\`vite.config.ts\` names it.
`;

/**
 * The \`dev.ts\` port note for a standalone project. Only a Node, Deno or Bun
 * project has \`dev.ts\`, \`PORT\` and \`VITE_PORT\`; a Workers project develops with
 * \`wrangler dev\`. It ends with the paragraphs a workspace member gets too
 * (\`DEVELOPMENT_HOSTS\`).
 */
const DEVELOPMENT_PORTS = `
## Development ports

\`start:dev\` serves the application on \`PORT\` (3000) and runs Vite's dev server on \`VITE_PORT\`
(5173), bound to 127.0.0.1. The page loads modules through the application port, and the HMR socket
connects to Vite's port directly, so an edit updates in place. A second dev server on the same
\`VITE_PORT\` fails to start; give each project its own.
${DEVELOPMENT_HOSTS}`;

/**
 * A workspace member's own port sentence: its ports come from the workspace
 * rather than from \`PORT\` and \`VITE_PORT\`.
 */
const MEMBER_DEVELOPMENT_PORTS =
  '\n## Development ports\n\nApplication and Vite ports come from `setu.workspace.json` through the generated discovery module.\n';

/**
 * The full-stack README sections: modules and the page boundary, calling the
 * API, styling, middleware, workspace libraries and — on Workers only — the
 * Workers deployment notes (V11-19: that section used to appear in every
 * runtime's README and was wrong off Workers).
 *
 * Formatted as Prettier formats it, since the scaffold must pass its own
 * `fmt --check`.
 *
 * @param invocation - How the project runs the CLI (`npx setu`, or a Deno project's `setu` task)
 * @param runtime - The project's target runtime
 * @returns The README markdown
 */
export const FULL_STACK_README_SECTION = (
  invocation: string,
  runtime: string,
  member = false,
): string => {
  const command = `\`${invocation} generate middleware <name>\` (\`src/middleware/\`)`;
  const width = command.length;
  const workers =
    runtime !== 'cloudflare-workers'
      ? ''
      : `
## Cloudflare Workers build

\`npm run deploy\` builds the client and server, then bundles the Worker.

Everything in \`build/client\` is served by the platform before the Worker runs, so those requests
skip the application's middleware: no security headers and no authentication apply to them. Put only
public files in \`public/\`. \`public/.assetsignore\` lists what the platform leaves out: names that
start with a dot, except \`/.well-known\`.
`;
  return `## Modules and pages

Business logic lives in kernel modules under \`src/modules/<name>/\`: the service, its types, its
token and its \`/api/<name>\` routes or a page action. \`src/modules/products/\` is the example. A module registers its
service per request (\`requestService\`), so a page and the API share one instance within a request.

Pages live in \`app/\`: \`routes/\`, \`components/\`, client-safe \`lib/\` and server-only \`server/\` (the
session, the CSRF token, the signed-in user and the \`requireUser\` guard). \`app/routes/_app/\` holds
signed-in pages, wrapped by the app layout, and \`app/routes/_auth/\` holds unauthenticated pages,
wrapped by the login layout. \`app/routes.ts\` reads only those two folders, so a route file placed
directly in \`app/routes/\` never becomes a route. A loader reaches a
module's service in one line:

\`\`\`ts
import type { Product } from '~kernel/modules/products/products.types.ts';
import { PRODUCTS } from '~kernel/modules/products/products.token.ts';

const products: readonly Product[] = await getService(context, PRODUCTS).list();
\`\`\`

A page writes through its own \`action\`, never through its \`/api\` routes. The products page adds a
product with \`pageAction\`, which returns a refusal (a duplicate name answers 409 in the service) to
the form, and the header's Sign out opens \`app/routes/_app/logout.tsx\`, whose form posts to its action. Use
\`serviceCall\` in a loader or a resource route so a refusal keeps its status instead of answering
500. \`/api\` routes are for callers outside the app.

\`app/\` imports kernel code only through \`~kernel/*\`, and only types, \`*.token.ts\` modules and
data modules under \`src/shared/\`: \`setu check\` refuses any other value import (setu.E017), except in
React Router .server modules, so no server code reaches the browser bundle. Keep a token file to its token. Add a module with
\`${invocation} generate module <name>\` (\`/api/<name>\` routes), or with \`--page\` (list, record and edit
pages whose actions write through the service, and no \`/api\` routes); add \`--api\` to \`--page\` for both.

## Calling the API

Every unsafe request (POST, PUT, PATCH, DELETE) passes the session's CSRF check, \`/api\` included.
A page's form posts the token as its \`_csrf\` field. Other browser code sends it in an
\`x-csrf-token\` header with the session cookie. A client outside the browser authenticates with a
header credential (\`Authorization: Bearer\` or \`X-API-Key\` through an auth strategy) and sends
no session cookie, so it skips form CSRF with no exclusion; a request that also restores a session
from its cookie still needs the token. Without an auth arm, a plain POST answers 403 by design. A
route no browser session ever reaches (an unauthenticated machine endpoint such as a webhook
receiver, or a separately mounted protocol surface) goes in \`csrf.exclude\`; never list a form
route there.

Routes \`setu generate module\` writes are behind sign-in: it writes a \`requireSignedIn\`
middleware to \`src/shared/require-signed-in.ts\` when that file does not exist yet, and lists it
on every route it writes, so an anonymous GET, or an unsafe request from a session that has not
signed in (even with its CSRF token), answers a Problem Details 401 before the handler runs, while
an unsafe request without the token is refused 403 by the CSRF check first. The shipped \`/api/products\` route is open. To close it, run
\`setu add auth --sign-in\` (not on Workers) or \`setu generate module <name>\` if that file is missing, then add \`middleware: [requireSignedIn]\`
to the products route before it serves real data. A client outside the browser with a session
cookie signs in like the page does; a header-credential client needs a credential check added to
\`requireSignedIn\` (the CSRF check exempts header-credential requests that restored no session). When
that check finds no user and \`authenticationFailureInit(ctx)\` returns a value, send it with
\`respondWithError(ctx, value)\` and return, instead of the 401: the check itself failed, which is a
503 or a 500. Both are in \`@setu-ts/common\`.

## Streaming HTML

The server entry waits for every \`Suspense\` boundary before sending the page. To stream the shell
first, remove the wait for \`stream.allReady\` in \`app/entry.server.tsx\` for browser requests.

## Styling and theme

Tailwind 4 runs through Vite. The neutral shadcn theme lives in \`app/app.css\`; \`app/components/ui/\`
contains the copied MIT Button and Card components. Add more with \`npx shadcn add <component>\` —
\`components.json\` already points at the app aliases, and \`lucide-react\` supplies its icons. Combine
Tailwind classes with \`cn\` from shadcn's \`cn\` package, which the components import too.

The app shell has a sticky header and sidebar and the window scrolls. Below the medium breakpoint
the sidebar becomes a horizontal navigation row. The header
toggle cycles system, light and dark and stores the preference locally. A static script is the first
child of the document head so the theme is applied before paint; it carries the request's CSP nonce.
With JavaScript disabled the page renders light.

## Content Security Policy

\`setu.config.ts\` sends a nonce-based Content Security Policy: \`script-src 'self' 'strict-dynamic'\`
plus a fresh \`'nonce-…'\` on every request. \`app/entry.server.tsx\` passes the nonce to
\`ServerRouter\`, which puts it on React Router's scripts, and \`NonceContext\` hands it to the
inline theme script. Every page the server entry renders reads the nonce, so it is sent
\`Cache-Control: private, no-store\` and no cache shares it; a resource route that never reads
\`cspNonceContext\` keeps its own \`Cache-Control\`.

The policy is enforced everywhere except the Vite development server (\`dev.ts\`), where it is
report-only because Vite injects inline styles and an HMR websocket. Read the CSP reports in the
browser console before you deploy: every other run, a deployed Worker included, blocks whatever they
report.

A page that compiles WebAssembly needs more: add \`'wasm-unsafe-eval'\` to \`scriptSrc\`. Set
\`workerSrc: "'self' blob:"\` too, so the worker sources are named rather than left to how each
browser carries \`'strict-dynamic'\` trust to a worker. Threaded WebAssembly also needs
\`crossOriginIsolated\`: set \`crossOriginOpenerPolicy: 'same-origin'\` and
\`crossOriginEmbedderPolicy: 'require-corp'\` in \`httpSecurity.headers\`.

GraphiQL, which \`setu add graphql\` serves, loads its stylesheet from unpkg and embeds its fonts as
\`data:\` URLs: add \`https://unpkg.com\` to \`styleSrc\` and set \`fontSrc: "'self' data:"\`, or the
page renders unstyled. Its scripts need nothing more, because they carry the nonce; do not add unpkg
to \`scriptSrc\`.

Browsers that follow CSP Level 3, Chromium among them, apply \`formAction: "'self'"\` to the
redirects after a form \`POST\` too. If you add an OIDC provider with \`rpInitiatedLogout\`, its
sign-out redirects to the provider's end-session endpoint: add that origin, as in
\`formAction: "'self' https://login.example.com"\`, or the provider's session stays open. When
\`postLogoutRedirectUri\` is not this app's own and the provider redirects straight back to it, add
that origin too, or the browser stops on the blocked redirect back.

## Middleware

This project has two middleware layers. Pick by what the code needs to see.

| Layer              | Runs for                                                          | Sees                                          | ${'Add it with'.padEnd(width)} |
| ------------------ | ----------------------------------------------------------------- | --------------------------------------------- | ${'-'.repeat(width)} |
| Kernel             | every request: health probes, API routes, static files, SSR pages | the kernel request context (\`ctx\`)            | ${command} |
| React Router route | only the SSR routes it is attached to                             | React Router's context, including the session | ${'`export const middleware = [...]` in a route module'.padEnd(width)} |

Use kernel middleware for cross-cutting concerns such as headers, auditing and rate limits. Use
route middleware for page-level rules: \`app/server/require-user.server.ts\` redirects a visitor who
is not signed in to \`/login\`, and puts the signed-in user on the context for the loader. \`/products\`
attaches it; export it from a layout module to guard every route in that group.

## Workspace libraries

Import workspace libraries from \`.server.ts\` modules and \`setu.config.ts\`. The SSR build leaves
their declared package names external so the server runtime resolves them through the workspace.
Client modules cannot import a Deno workspace library: the browser bundle has no Deno workspace.

## Server source maps

Server source maps name files and lines but carry no source text; set \`SETU_SOURCE_MAPS=off\` to
leave them out.
${workers === '' ? (member ? MEMBER_DEVELOPMENT_PORTS + DEVELOPMENT_HOSTS : DEVELOPMENT_PORTS) : workers}`;
};
