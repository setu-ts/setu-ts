/**
 * The nonce-based CSP, the CSP 3 directives, report-only mode and the
 * cross-origin isolation headers, driven through both entry points: the
 * plugin and a directly constructed `securityHeadersMiddleware`.
 *
 * @module
 */

import { validateHeaderValue } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { cspNonceOf } from '@setu-ts/common';

import { HttpSecurityPlugin } from '../../src/plugin/http-security-plugin.ts';
import type { SecurityHeadersOptions } from '../../src/middleware/security-headers-middleware.ts';
import { securityHeadersMiddleware } from '../../src/middleware/security-headers-middleware.ts';

const STRICT: SecurityHeadersOptions = {
  contentSecurityPolicy: {
    nonce: true,
    styleNonce: true,
    defaultSrc: "'self'",
    scriptSrc: "'self' 'strict-dynamic'",
    styleSrc: "'self'",
    workerSrc: "'self' blob:",
    manifestSrc: "'self'",
    frameAncestors: "'none'",
    baseUri: "'self'",
    formAction: "'self'",
    upgradeInsecureRequests: true,
    reportUri: '/csp',
  },
};

type EntryPoint = 'plugin' | 'middleware';

/** Builds an app whose headers come from `entry`, with routes that read the nonce or not. */
type App = ReturnType<typeof createApplication>;

async function makeApp(entry: EntryPoint, options: SecurityHeadersOptions): Promise<App> {
  const app = createApplication({
    plugins:
      entry === 'plugin'
        ? [RuntimePlugin(), HttpSecurityPlugin({ headers: options })]
        : [RuntimePlugin()],
  });
  if (entry === 'middleware') {
    app.middleware.add(securityHeadersMiddleware(options), {
      priority: 10,
    });
  }
  app.router.get('/page', (ctx) => ctx.response.text(`nonce=${cspNonceOf(ctx) ?? ''}`));
  app.router.get('/public-page', (ctx) => {
    const nonce = cspNonceOf(ctx) ?? '';
    return ctx.response.header('Cache-Control', 'public, max-age=600').text(nonce);
  });
  app.router.get('/data', (ctx) =>
    ctx.response.header('Cache-Control', 'public, max-age=600').json({ ok: true }),
  );
  // A popup callback route lifting the opener policy for itself.
  app.router.get('/auth/callback', (ctx) =>
    ctx.response.header('Cross-Origin-Opener-Policy', 'unsafe-none').text('done'),
  );
  await app.start();
  return app;
}

const NONCE = /'nonce-([A-Za-z0-9+/=]+)'/g;

describe.each(['plugin', 'middleware'] as const)('CSP nonce through the %s', (entry) => {
  it('should emit every directive in order, with the nonce in script-src and style-src', async () => {
    const app = await makeApp(entry, STRICT);
    try {
      const res = await app.inject({ method: 'GET', url: '/page' });
      const csp = res.headers.get('Content-Security-Policy') ?? '';
      const nonces = [...csp.matchAll(NONCE)].map((m) => m[1]);
      expect(nonces).toHaveLength(2);
      expect(nonces[0]).toBe(nonces[1]);
      expect(atob(nonces[0] ?? '')).toHaveLength(16);
      expect(csp.replaceAll(nonces[0] ?? '', 'N')).toBe(
        "default-src 'self'; script-src 'self' 'strict-dynamic' 'nonce-N'; " +
          "style-src 'self' 'nonce-N'; worker-src 'self' blob:; manifest-src 'self'; " +
          "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; " +
          'upgrade-insecure-requests; report-uri /csp',
      );
      expect(res.body).toBe(`nonce=${nonces[0]}`);
    } finally {
      await app.stop();
    }
  });

  it('should send a different nonce on each request', async () => {
    const app = await makeApp(entry, STRICT);
    try {
      const a = (await app.inject({ method: 'GET', url: '/page' })).headers.get(
        'Content-Security-Policy',
      );
      const b = (await app.inject({ method: 'GET', url: '/page' })).headers.get(
        'Content-Security-Policy',
      );
      expect(a).not.toBe(b);
    } finally {
      await app.stop();
    }
  });

  it('should end private, no-store once the nonce was read, even over a public route header', async () => {
    const app = await makeApp(entry, STRICT);
    try {
      const page = await app.inject({ method: 'GET', url: '/public-page' });
      expect(page.headers.get('Cache-Control')).toBe('private, no-store');
      const data = await app.inject({ method: 'GET', url: '/data' });
      expect(data.headers.get('Cache-Control')).toBe('public, max-age=600');
    } finally {
      await app.stop();
    }
  });

  it('should send the report-only header name when reportOnly is set', async () => {
    const app = await makeApp(entry, {
      contentSecurityPolicy: { nonce: true, scriptSrc: "'self'", reportOnly: true },
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/page' });
      expect(res.headers.get('Content-Security-Policy')).toBeNull();
      expect(res.headers.get('Content-Security-Policy-Report-Only')).toMatch(
        /^script-src 'self' 'nonce-[A-Za-z0-9+/=]+'$/,
      );
    } finally {
      await app.stop();
    }
  });

  it('should send a static policy without a nonce, report-only included', async () => {
    const app = await makeApp(entry, {
      contentSecurityPolicy: { defaultSrc: "'self'", reportOnly: true },
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/page' });
      expect(res.headers.get('Content-Security-Policy-Report-Only')).toBe("default-src 'self'");
      expect(res.body).toBe('nonce=');
    } finally {
      await app.stop();
    }
  });

  it('should send the COOP default, omit it on false, and send each isolation header when set', async () => {
    const plain = await makeApp(entry, {});
    try {
      const res = await plain.inject({ method: 'GET', url: '/data' });
      expect(res.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin-allow-popups');
      expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBeNull();
      expect(res.headers.get('Cross-Origin-Resource-Policy')).toBeNull();
    } finally {
      await plain.stop();
    }
    const routed = await makeApp(entry, {});
    try {
      const callback = await routed.inject({ method: 'GET', url: '/auth/callback' });
      expect(callback.headers.get('Cross-Origin-Opener-Policy')).toBe('unsafe-none');
      const other = await routed.inject({ method: 'GET', url: '/data' });
      expect(other.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin-allow-popups');
    } finally {
      await routed.stop();
    }
    const off = await makeApp(entry, { crossOriginOpenerPolicy: false });
    try {
      const res = await off.inject({ method: 'GET', url: '/data' });
      expect(res.headers.get('Cross-Origin-Opener-Policy')).toBeNull();
    } finally {
      await off.stop();
    }
    const isolated = await makeApp(entry, {
      crossOriginOpenerPolicy: 'same-origin',
      crossOriginEmbedderPolicy: 'require-corp',
      crossOriginResourcePolicy: 'same-site',
    });
    try {
      const res = await isolated.inject({ method: 'GET', url: '/data' });
      expect(res.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
      expect(res.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
      expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('same-site');
    } finally {
      await isolated.stop();
    }
  });
});

describe('securityHeadersMiddleware nonce refusals', () => {
  it('should refuse nonce without scriptSrc, at middleware and at plugin construction', () => {
    expect(() => securityHeadersMiddleware({ contentSecurityPolicy: { nonce: true } })).toThrow(
      /nonce requires contentSecurityPolicy\.scriptSrc/,
    );
    expect(() =>
      HttpSecurityPlugin({ headers: { contentSecurityPolicy: { nonce: true } } }),
    ).toThrow(RangeError);
  });

  it('should refuse styleNonce without nonce', () => {
    expect(() =>
      securityHeadersMiddleware({
        contentSecurityPolicy: { styleNonce: true, scriptSrc: "'self'", styleSrc: "'self'" },
      }),
    ).toThrow(/styleNonce requires contentSecurityPolicy\.nonce/);
  });

  it('should refuse styleNonce without styleSrc', () => {
    expect(() =>
      securityHeadersMiddleware({
        contentSecurityPolicy: { nonce: true, styleNonce: true, scriptSrc: "'self'" },
      }),
    ).toThrow(/styleNonce requires contentSecurityPolicy\.styleSrc/);
  });

  it('should publish no nonce when the CSP has none', async () => {
    const app = await makeApp('middleware', { contentSecurityPolicy: { defaultSrc: "'self'" } });
    try {
      const res = await app.inject({ method: 'GET', url: '/public-page' });
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=600');
    } finally {
      await app.stop();
    }
  });

  it('should check nothing when the security headers are turned off', async () => {
    const off = {
      enabled: false,
      contentSecurityPolicy: { nonce: true, defaultSrc: "'self'\r\nX: 1", baseUri: "'self'\u2028" },
      crossOriginResourcePolicy: 'same-site\0',
    } as const;
    expect(() => securityHeadersMiddleware(off)).not.toThrow();
    expect(() => HttpSecurityPlugin({ headers: off })).not.toThrow();
    const app = createApplication({
      plugins: [RuntimePlugin(), HttpSecurityPlugin({ headers: off })],
    });
    app.router.get('/x', (ctx) => ctx.response.text('ok'));
    await app.start();
    try {
      const res = await app.inject({ method: 'GET', url: '/x' });
      expect(res.body).toBe('ok');
      expect(res.headers.get('content-security-policy')).toBeNull();
    } finally {
      await app.stop();
    }
  });

  it('should refuse a header option holding a control character, at construction', () => {
    expect(() =>
      securityHeadersMiddleware({
        contentSecurityPolicy: { defaultSrc: "'self'\r\nX-Injected: 1" },
      }),
    ).toThrow(/Content-Security-Policy contains a control character/);
    // A control character at the edge of a text option is refused as unclean text.
    expect(() =>
      securityHeadersMiddleware({
        contentSecurityPolicy: { nonce: true, scriptSrc: "'self'", baseUri: "'self'\n" },
      }),
    ).toThrow(TypeError);
    expect(() =>
      securityHeadersMiddleware({
        contentSecurityPolicy: { nonce: true, scriptSrc: "'self'", baseUri: "'self'\n" },
      }),
    ).toThrow(/'headers\.contentSecurityPolicy\.baseUri' must be .* clean edges/);
    // Through the plugin: a free-text header reaches the header check.
    expect(() =>
      HttpSecurityPlugin({ headers: { permissionsPolicy: 'camera=(),\0microphone=()' } }),
    ).toThrow(/Permissions-Policy contains/);
    // Through the plugin: a word option holding one is refused as not one of its values.
    expect(() =>
      HttpSecurityPlugin({ headers: { crossOriginResourcePolicy: 'same-site\0' } }),
    ).toThrow(TypeError);
    expect(() =>
      HttpSecurityPlugin({ headers: { crossOriginResourcePolicy: 'same-site\0' } }),
    ).toThrow(/Cross-Origin-Resource-Policy contains|'headers\.crossOriginResourcePolicy' must be/);
  });

  it('should refuse a header option holding a character above U+00FF, at construction', () => {
    for (const bad of ['https://x.example/\u20ac', 'https://b\u00fccher.example\u0101']) {
      expect(() =>
        securityHeadersMiddleware({ contentSecurityPolicy: { scriptSrc: bad } }),
      ).toThrow(/outside ISO-8859-1/);
    }
    // A line separator at the edge of a text option is refused as unclean text.
    expect(() =>
      securityHeadersMiddleware({ contentSecurityPolicy: { scriptSrc: "'self'\u2028" } }),
    ).toThrow(/'headers\.contentSecurityPolicy\.scriptSrc' must be .* clean edges/);
    expect(() =>
      securityHeadersMiddleware({
        contentSecurityPolicy: { defaultSrc: 'https://xn--bcher-kva.example' },
      }),
    ).not.toThrow();
  });

  it('should refuse at construction exactly the characters the Node listener refuses', () => {
    // Every code point up to U+0100: the middleware accepts a value exactly
    // when node:http would send it, so no accepted option fails each request.
    const disagreements: string[] = [];
    for (let code = 0; code <= 0x100; code++) {
      const value = `'self' ${String.fromCharCode(code)}x`;
      let nodeAccepts = true;
      try {
        validateHeaderValue('content-security-policy', value);
      } catch {
        nodeAccepts = false;
      }
      let middlewareAccepts = true;
      try {
        securityHeadersMiddleware({ contentSecurityPolicy: { defaultSrc: value } });
      } catch (error) {
        expect(error).toBeInstanceOf(RangeError);
        middlewareAccepts = false;
      }
      if (nodeAccepts !== middlewareAccepts) disagreements.push(code.toString(16));
    }
    expect(disagreements).toEqual([]);
  });
});
