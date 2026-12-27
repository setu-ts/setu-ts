/** Contract tests for the app files emitted by the full-stack template. */
import { describe, expect, it } from 'vitest';

import {
  FULL_STACK_APP_FILES,
  FULL_STACK_README_SECTION,
} from '../../../src/templates/full-stack-app-files.ts';
import { fullStackModuleFiles } from '../../../src/templates/full-stack-module-files.ts';
import { cliInvocation } from '../../../src/templates/project-files.ts';

function contentsOf(path: string): string {
  const file = FULL_STACK_APP_FILES.find((candidate) => candidate.path === path);
  if (file === undefined) throw new Error(`Full-stack app files emit no ${path}`);
  return file.contents;
}

describe('full-stack app files', () => {
  for (const runtime of ['node', 'deno', 'bun', 'cloudflare-workers'] as const) {
    it(`aligns the README table around the pinned ${runtime} command`, () => {
      const invocation = cliInvocation(runtime);
      const section = FULL_STACK_README_SECTION(invocation, runtime);
      const table = section.split('\n').filter((line) => line.startsWith('|'));
      expect(table).toHaveLength(4);
      const widths = table.map((line) => line.split('|').at(-2)!.length);
      expect(new Set(widths).size).toBe(1);
      expect(section).toContain(`${invocation} generate middleware <name>`);
      // V11-19: the Workers deployment notes appear on Workers and nowhere else.
      expect(section.includes('## Cloudflare Workers build')).toBe(
        runtime === 'cloudflare-workers',
      );
      expect(section).not.toContain('wrangler secret put');
      if (runtime === 'cloudflare-workers') {
        expect(section).toContain('builds the client and server');
        expect(section).toContain('Everything in `build/client`');
      }
      // Review finding 2: Workers has no dev.ts, PORT or VITE_PORT.
      expect(section.includes('## Development ports')).toBe(runtime !== 'cloudflare-workers');
      expect(section).not.toMatch(/\n\n\n/);
    });
  }

  it('explains modules, the ~kernel boundary and calling the API (X91-5)', () => {
    const section = FULL_STACK_README_SECTION('npx setu', 'node');
    expect(section).toContain('## Modules and pages');
    expect(section).toContain('getService(context, PRODUCTS)');
    expect(section).toContain('setu.E017');
    expect(section).toContain(
      '`npx setu generate module <name>` (`/api/<name>` routes), or with `--page`',
    );
    expect(section).toContain('add `--api` to `--page` for both');
    expect(section).toContain('## Calling the API');
    // The routes `g module` writes are the guarded ones; the shipped products
    // route is open, and the middleware file exists only after the first
    // `g module` that writes an API controller.
    expect(section).toContain('Routes `setu generate module` writes are behind sign-in');
    expect(section).toContain('requireSignedIn');
    expect(section).toContain('`authenticationFailureInit(ctx)`');
    expect(section).toContain('The shipped `/api/products` route is open');
    expect(section).toContain('`src/shared/require-signed-in.ts`');
    expect(section).not.toContain('not behind sign-in');
    expect(section).toContain('`x-csrf-token`');
    expect(section).toContain('a plain POST answers 403 by design');
    // V13-191 (D1): the two machine-client routes are both named — a header
    // credential, which needs no exclusion, and `csrf.exclude`, which is only
    // for a route no browser session ever reaches, never a form route.
    expect(section).toContain(
      'header credential (`Authorization: Bearer` or `X-API-Key` through an auth strategy) and sends\nno session cookie, so it skips form CSRF with no exclusion; a request that also restores a session\nfrom its cookie still needs the token',
    );
    expect(section).toContain(
      'route no browser session ever reaches (an unauthenticated machine endpoint such as a webhook\nreceiver, or a separately mounted protocol surface) goes in `csrf.exclude`; never list a form\nroute there',
    );
    expect(section).toContain('`VITE_PORT`');
  });

  it('bounds the render and reports a late failure once (V13-108, V13-109, V13-110)', () => {
    const entry = contentsOf('app/entry.server.tsx');
    expect(entry).toContain('export const streamTimeout = 5_000;');
    expect(entry).toContain(
      'signal: AbortSignal.any([request.signal, AbortSignal.timeout(streamTimeout + 1_000)]),',
    );
    // The template's stated default stays: the HTML is complete before it answers.
    expect(entry).toContain('await stream.allReady;');
    const onError = entry.slice(
      entry.indexOf('onError(error)'),
      entry.indexOf('shellRendered = true;'),
    );
    // A client that left is not a fault: neither the flag nor the log is set.
    expect(onError).toContain('if (request.signal.aborted) return;');
    // React calls onError once per pending Suspense boundary with the same
    // abort reason: the dedupe keeps one timeout at one log line.
    expect(entry).toContain('const reportedErrors = new Set<unknown>();');
    expect(onError).toContain('if (reportedErrors.has(error)) return;');
    expect(onError).toContain('reportedErrors.add(error);');
    expect(onError).toContain('didError = true;');
    // One log implementation: the module's own handleError after the shell, and
    // a kept list before it. A component that throws inside a Suspense
    // boundary before the shell is ready makes React render the fallback and
    // the render RESOLVE — React Router reports nothing for that case, so the
    // kept errors are the only report it will ever get.
    expect(entry).toContain('const earlyErrors: unknown[] = [];');
    expect(onError).toContain(
      'if (shellRendered) handleError(error, { request, context: loadContext });',
    );
    expect(onError).toContain('else earlyErrors.push(error);');
    // Kept pre-shell errors are each reported once the shell has resolved,
    // before the boundaries are awaited; a REJECTING render is reported by
    // React Router itself, so nothing logs here on that path.
    const afterShell = entry.slice(
      entry.indexOf('shellRendered = true;'),
      entry.indexOf('await stream.allReady;'),
    );
    expect(afterShell).toContain('for (const early of earlyErrors)');
    expect(afterShell).toContain('handleError(early, { request, context: loadContext });');
    expect(onError).not.toContain('SSR request failed');
    expect(entry).toContain('status: didError ? 500 : responseStatusCode,');
  });

  it('defers the CSRF token through a getter, so a page without a form sets no cookie (V13-111)', () => {
    expect(contentsOf('app/server/context-keys.server.ts')).toContain(
      "contextKeyFor<(() => string) | null>('app.csrf', null)",
    );
    expect(contentsOf('app/server/session.server.ts')).toContain(
      "return requireValue(context.get(csrfContext), 'CSRF token')();",
    );
  });

  it('ships a favicon and links it from the document head (V13-20)', () => {
    const icon = contentsOf('public/favicon.svg');
    expect(icon.startsWith('<svg')).toBe(true);
    expect(icon).toContain('viewBox="0 0 32 32"');
    // Self-contained: nothing a browser would have to fetch.
    expect(icon).not.toContain('href=');
    expect(icon).not.toContain('url(');
    expect(contentsOf('app/root.tsx')).toContain(
      "<link rel='icon' href='/favicon.svg' type='image/svg+xml' />",
    );
  });

  it('documents who renders a route-middleware refusal', () => {
    const middleware = contentsOf('app/server/require-user.server.ts');

    expect(middleware).toContain("rendered by React Router's route error boundary");
    expect(middleware).toContain('API callers');
  });

  it('writes products through the page action, not the API', () => {
    const page = contentsOf('app/routes/_app/products._index.tsx');
    expect(page).toContain('export async function action(');
    expect(page).toContain(
      "import { getService, pageAction } from '@setu-ts/react-router-plugin';",
    );
    expect(page).toContain("products.parse({ name: form.get('name'), price: form.get('price') })");
    expect(page).toContain("pageAction('create', () => products.create(input))");
    expect(page).toContain("redirect('/products', 303)");
    expect(page).toContain("<Form method='post'");
    expect(page).toContain("<input type='hidden' name='_csrf' value={csrfToken} />");
    expect(page).toContain('csrfToken: getCsrfToken(context)');
    expect(page).not.toContain("/api/products'");
    expect(page).not.toContain('fetch(');
  });

  it('signs out through a guarded page whose form posts to its action', () => {
    const logout = contentsOf('app/routes/_app/logout.tsx');
    expect(logout).toContain('export const middleware = [requireUser];');
    expect(logout).toContain('return { csrfToken: getCsrfToken(context) };');
    expect(logout).toContain('export function action(');
    // Both calls, in this order: a missing clear() must fail, not compare -1.
    expect(logout).toContain('session.clear();\n  session.regenerate();');
    expect(logout).toContain("redirect('/login', 303)");
    expect(logout).toContain("<Form method='post'");
    expect(logout).toContain("<input type='hidden' name='_csrf' value={csrfToken} />");
    // The layout links to the page and has no loader: a layout loader would move
    // every child route's middleware refusal up to the layout's error boundary.
    const layout = contentsOf('app/components/layouts/AppLayout.tsx');
    expect(layout).toContain("<Link to='/logout'");
    expect(layout).not.toContain('export function loader');
  });

  it('gives the products service parse and create with a duplicate refusal', () => {
    const service = fullStackModuleFiles().find((file) =>
      file.path.endsWith('products.service.ts'),
    )!.contents;
    expect(service).toContain(
      'parse(value: { readonly name?: unknown; readonly price?: unknown })',
    );
    expect(service).toContain('create(input: ProductInput): Promise<Product>;');
    expect(service).toContain("import { conflict } from '@setu-ts/exceptions';");
    expect(service).toContain('Promise.reject(conflict(');
    const controller = fullStackModuleFiles().find((file) =>
      file.path.endsWith('products.controller.ts'),
    )!.contents;
    expect(controller).toContain('For callers outside the app');
  });
});
