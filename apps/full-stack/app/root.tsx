import {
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
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }}
        />
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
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
 * A thrown `Response` names its status and status text; anything else is an
 * unexpected failure. Leaf routes set their own titles through their own
 * `meta`, which replaces this one.
 */
export function meta({ error }: { error?: unknown }) {
  if (isRouteErrorResponse(error)) {
    const title = error.statusText ? `${error.status} ${error.statusText}` : `${error.status}`;
    return [{ title }];
  }
  // React Router passes `null` when nothing failed.
  return error == null ? [] : [{ title: 'Something went wrong' }];
}

/**
 * Root error boundary.
 *
 * Renders the status a thrown `Response` carries; anything else is an
 * unexpected failure. The framework's error-handler middleware still formats
 * errors for non-SSR routes — this covers what React Router throws.
 */
export function ErrorBoundary() {
  const error = useRouteError();

  if (isRouteErrorResponse(error)) {
    return (
      <main className="p-8">
        <h1 className="text-2xl font-semibold">{error.status}</h1>
        <p>{error.statusText}</p>
        <a href="/">Back to home</a>
      </main>
    );
  }

  return (
    <main className="p-8">
      <h1 className="text-2xl font-semibold">Something went wrong</h1>
      <a href="/">Back to home</a>
    </main>
  );
}
