/**
 * The nonce-based CSP reaches a page rendered through the full-stack starter:
 * the page's nonce matches the header's, and a route's own `public` caching
 * still ends `private, no-store`.
 */
import { describe, expect, it } from 'vitest';
import type { RouterContextKey, RouterLoadContext } from '@setu-ts/react-router-plugin';
import { cspNonceContext } from '@setu-ts/react-router-plugin';
import { createFullStackApp } from '../../src/index.ts';

const SESSION_SECRET = 'full-stack-csp-nonce-secret-at-least-32-characters';

class TestRouterContextProvider implements RouterLoadContext {
  readonly #values = new Map<RouterContextKey<unknown>, unknown>();

  get<T>(key: RouterContextKey<T>): T {
    if (this.#values.has(key)) return this.#values.get(key) as T;
    if (key.defaultValue !== undefined) return key.defaultValue;
    throw new Error('No value found for context');
  }

  set<T>(key: RouterContextKey<T>, value: T): void {
    this.#values.set(key, value);
  }
}

describe('full-stack starter CSP nonce', () => {
  it('renders the header nonce into the page and keeps the page private', async () => {
    const app = createFullStackApp({
      session: { secret: SESSION_SECRET },
      httpSecurity: {
        headers: {
          contentSecurityPolicy: { nonce: true, scriptSrc: "'self' 'strict-dynamic'" },
        },
      },
      reactRouter: {
        serverBuildPath: new URL('./stub-server-build.js', import.meta.url).href,
        loadRequestHandler: () =>
          Promise.resolve({
            createLoadContext: () => new TestRouterContextProvider(),
            handler: (_request, loadContext) => {
              const nonce = (loadContext as TestRouterContextProvider).get(cspNonceContext);
              return Promise.resolve(
                new Response(`<script nonce="${nonce ?? ''}"></script>`, {
                  headers: { 'cache-control': 'public, s-maxage=60', 'content-type': 'text/html' },
                }),
              );
            },
          }),
      },
    });
    await app.start();
    try {
      const page = await app.fetch(new Request('http://localhost/catalogue'));
      const csp = page.headers.get('content-security-policy') ?? '';
      const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
      expect(nonce).toBeDefined();
      expect(await page.text()).toBe(`<script nonce="${nonce}"></script>`);
      expect(page.headers.get('cache-control')).toBe('private, no-store');
      // The full-stack starter keeps its same-origin referrer default beside the CSP.
      expect(page.headers.get('referrer-policy')).toBe('same-origin');
      expect(page.headers.get('cross-origin-opener-policy')).toBe('same-origin-allow-popups');
    } finally {
      await app.stop();
    }
  });

  it('keeps the Cache-Control of a resource route that never reads the nonce', async () => {
    const app = createFullStackApp({
      session: { secret: SESSION_SECRET },
      httpSecurity: {
        headers: {
          contentSecurityPolicy: { nonce: true, scriptSrc: "'self' 'strict-dynamic'" },
        },
      },
      reactRouter: {
        serverBuildPath: new URL('./stub-server-build.js', import.meta.url).href,
        loadRequestHandler: () =>
          Promise.resolve({
            createLoadContext: () => new TestRouterContextProvider(),
            handler: () =>
              Promise.resolve(
                new Response('<urlset/>', {
                  headers: {
                    'cache-control': 'public, max-age=3600',
                    'content-type': 'application/xml',
                  },
                }),
              ),
          }),
      },
    });
    await app.start();
    try {
      const sitemap = await app.fetch(new Request('http://localhost/sitemap.xml'));
      expect(await sitemap.text()).toBe('<urlset/>');
      expect(sitemap.headers.get('content-security-policy')).toMatch(/'nonce-/);
      expect(sitemap.headers.get('cache-control')).toBe('public, max-age=3600');
    } finally {
      await app.stop();
    }
  });
});
