/**
 * The subdomain resolver reads the public host published by the request-origin
 * step when one exists, and falls back to the request URL otherwise.
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { HttpSecurityPlugin } from '@setu-ts/http-security-plugin';
import type { IPlugin } from '@setu-ts/common';
import { MultiTenancyPlugin } from '../../src/index.ts';

const FORWARDED_HEADERS = {
  'X-Forwarded-For': '192.0.2.1',
  'X-Forwarded-Proto': 'https',
  'X-Forwarded-Host': 'acme.public.example',
};

async function tenantFor(
  plugins: IPlugin[],
  options: { ip?: string; headers?: Record<string, string> } = {},
): Promise<string | null> {
  const app = createApplication({ plugins });
  app.router.get('/', (ctx) => ctx.response.json({ tenant: ctx.request.tenant?.id ?? null }));
  await app.start();
  try {
    const response = await app.inject({
      method: 'GET',
      url: 'http://url.example/',
      ...options,
    });
    expect(response.statusCode).toBe(200);
    return (JSON.parse(response.body ?? '{}') as { tenant: string | null }).tenant;
  } finally {
    await app.stop();
  }
}

describe('subdomain resolver and the published public host', () => {
  it('uses the forwarded host from a trusted peer when trustForwardedHost is enabled', async () => {
    const tenant = await tenantFor(
      [
        RuntimePlugin(),
        HttpSecurityPlugin({
          ipSecurity: {
            trustProxy: true,
            trustedProxies: ['10.0.0.0/8'],
            trustForwardedHost: true,
          },
        }),
        MultiTenancyPlugin({ resolver: 'subdomain' }),
      ],
      { ip: '10.1.2.3', headers: FORWARDED_HEADERS },
    );
    expect(tenant).toBe('acme');
  });

  it('keeps the URL host when trustForwardedHost is disabled', async () => {
    const tenant = await tenantFor(
      [
        RuntimePlugin(),
        HttpSecurityPlugin({
          ipSecurity: {
            trustProxy: true,
            trustedProxies: ['10.0.0.0/8'],
            trustForwardedHost: false,
          },
        }),
        MultiTenancyPlugin({ resolver: 'subdomain' }),
      ],
      { ip: '10.1.2.3', headers: FORWARDED_HEADERS },
    );
    expect(tenant).toBe('url');
  });

  it('keeps the URL host when the peer is not trusted', async () => {
    const tenant = await tenantFor(
      [
        RuntimePlugin(),
        HttpSecurityPlugin({
          ipSecurity: {
            trustProxy: true,
            trustedProxies: ['10.0.0.0/8'],
            trustForwardedHost: true,
          },
        }),
        MultiTenancyPlugin({ resolver: 'subdomain' }),
      ],
      { ip: '198.51.100.9', headers: FORWARDED_HEADERS },
    );
    expect(tenant).toBe('url');
  });

  it('ignores the forwarded host when HttpSecurityPlugin is absent', async () => {
    const tenant = await tenantFor(
      [RuntimePlugin(), MultiTenancyPlugin({ resolver: 'subdomain' })],
      { headers: FORWARDED_HEADERS },
    );
    expect(tenant).toBe('url');
  });
});
