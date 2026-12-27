/**
 * The HTTP security options through a real kernel application: one request per
 * concern shows each legal, non-default option in effect, and a wrong value
 * stops the application before it starts.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { CLIENT_IP_STATE_KEY } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HttpSecurityPlugin } from '../../src/index.ts';

const APP = 'https://app.example.com';
const PARTNER = 'https://partner.example';

async function appWithAllOptions() {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      HttpSecurityPlugin({
        cors: {
          origin: [APP],
          credentials: true,
          methods: ['GET', 'POST'],
          allowedHeaders: ['content-type', 'x-csrf-token'],
          exposedHeaders: ['x-request-id'],
          maxAge: 600,
        },
        headers: {
          xFrameOptions: 'sameorigin',
          xContentTypeOptions: 'nosniff',
          referrerPolicy: 'no-referrer, strict-origin',
          permissionsPolicy: 'camera=()',
          crossOriginOpenerPolicy: 'same-origin',
          crossOriginEmbedderPolicy: 'credentialless',
          crossOriginResourcePolicy: 'same-site',
          strictTransportSecurity: { maxAge: 63072000, includeSubDomains: false, preload: true },
          contentSecurityPolicy: {
            defaultSrc: "'self'",
            scriptSrc: "'self'",
            styleSrc: "'self'",
            upgradeInsecureRequests: true,
            reportUri: '/csp-report',
          },
        },
        csrf: {
          trustedOrigins: [PARTNER],
          customHeader: 'X-CSRF-Token',
          exclude: ['/public'],
        },
        requestSize: { maxBodySize: 10 },
        ipSecurity: { trustProxy: true, ipHeader: 'X-Real-IP', trustedProxies: ['10.0.0.0/8'] },
      }),
    ],
  });
  app.router.get('/ip', (ctx) =>
    ctx.response.header('X-Request-Id', 'r-1').json({ ip: ctx.state.get(CLIENT_IP_STATE_KEY) }),
  );
  app.router.post('/orders', (ctx) => ctx.response.json({ ok: true }));
  app.router.post('/public', (ctx) => ctx.response.json({ ok: true }));
  await app.start();
  return app;
}

describe('HTTP security options in a kernel application', () => {
  it('answers one request per concern with every legal option in effect', async () => {
    const app = await appWithAllOptions();
    try {
      const preflight = await app.inject({
        method: 'OPTIONS',
        url: 'http://internal/orders',
        headers: {
          Origin: APP,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
        },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(APP);
      expect(preflight.headers.get('Access-Control-Allow-Credentials')).toBe('true');
      expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST');
      expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe(
        'content-type, x-csrf-token',
      );
      expect(preflight.headers.get('Access-Control-Max-Age')).toBe('600');

      // Security headers as given, and the exposed header of the CORS list.
      const read = await app.inject({
        method: 'GET',
        url: 'http://internal/ip',
        headers: { Origin: APP, 'X-Real-IP': '198.51.100.9, 10.0.0.7' },
      });
      expect(read.headers.get('x-frame-options')).toBe('sameorigin');
      expect(read.headers.get('x-content-type-options')).toBe('nosniff');
      expect(read.headers.get('referrer-policy')).toBe('no-referrer, strict-origin');
      expect(read.headers.get('permissions-policy')).toBe('camera=()');
      expect(read.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(read.headers.get('cross-origin-embedder-policy')).toBe('credentialless');
      expect(read.headers.get('cross-origin-resource-policy')).toBe('same-site');
      expect(read.headers.get('strict-transport-security')).toBe('max-age=63072000; preload');
      expect(read.headers.get('content-security-policy')).toBe(
        "default-src 'self'; script-src 'self'; style-src 'self'; " +
          'upgrade-insecure-requests; report-uri /csp-report',
      );
      expect(read.headers.get('access-control-expose-headers')).toBe('x-request-id');
      // The client comes from the trusted walk over the named header.
      expect(JSON.parse(read.body ?? '{}')).toEqual({ ip: '198.51.100.9' });

      // CSRF: the custom header, a trusted origin, and an excluded path.
      const missing = await app.inject({
        method: 'POST',
        url: 'http://internal/orders',
        headers: { Origin: PARTNER },
        body: '{}',
      });
      expect(missing.statusCode).toBe(403);
      const untrusted = await app.inject({
        method: 'POST',
        url: 'http://internal/orders',
        headers: { Origin: 'https://evil.example', 'X-CSRF-Token': 't' },
        body: '{}',
      });
      expect(untrusted.statusCode).toBe(403);
      const trusted = await app.inject({
        method: 'POST',
        url: 'http://internal/orders',
        headers: { Origin: PARTNER, 'X-CSRF-Token': 't' },
        body: '{}',
      });
      expect(trusted.statusCode).toBe(200);
      const excluded = await app.inject({
        method: 'POST',
        url: 'http://internal/public',
        headers: { Origin: 'https://evil.example' },
        body: '{}',
      });
      expect(excluded.statusCode).toBe(200);

      // Request size: the bound is the configured one.
      const big = await app.inject({
        method: 'POST',
        url: 'http://internal/public',
        headers: { Origin: 'https://evil.example', 'content-length': '100' },
        body: 'x'.repeat(100),
      });
      expect(big.statusCode).toBe(413);
      const small = await app.inject({
        method: 'POST',
        url: 'http://internal/public',
        headers: { Origin: 'https://evil.example', 'content-length': '2' },
        body: '{}',
      });
      expect(small.statusCode).toBe(200);
    } finally {
      await app.stop();
    }
  });

  it('stops the application before it starts on a wrong option, in every concern', () => {
    const wrong = [
      { cors: { enabled: 'false' } },
      { headers: { referrerPolicy: 'no-referrer, other' } },
      { csrf: { customHeader: 'X CSRF' } },
      { requestSize: { enabled: 1 } },
      { ipSecurity: { trustProxy: true, trustedProxies: undefined } },
    ];
    for (const block of wrong) {
      expect(() =>
        createApplication({
          plugins: [RuntimePlugin(), HttpSecurityPlugin(block as never)],
        }),
      ).toThrow(/http-security-plugin: '[^']*' must be/);
    }
    // The control: the same concerns with their legal values start and answer.
    expect(() =>
      createApplication({
        plugins: [
          RuntimePlugin(),
          HttpSecurityPlugin({
            cors: { enabled: false },
            headers: { referrerPolicy: 'no-referrer, strict-origin' },
            csrf: { customHeader: 'X-CSRF-Token' },
            requestSize: { enabled: false },
            ipSecurity: { trustProxy: true },
          }),
        ],
      }),
    ).not.toThrow();
  });
});
