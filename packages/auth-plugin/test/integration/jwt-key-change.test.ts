import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, requireAuth } from '../../src/index.ts';
import { JwtService } from '../../src/services/jwt-service.ts';

const NEW = 'new-jwt-key-at-least-32-bytes-long';
const OLD = 'old-jwt-key-at-least-32-bytes-long';
const SIGNING = 'signing-key-at-least-32-bytes-long';

async function startedApp(
  secret: string | readonly string[],
  signedValues?: { readonly secret: string },
) {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      AuthPlugin({
        jwt: { secret },
        ...(signedValues === undefined ? {} : { signedValues }),
      }),
    ],
  });
  app.router.get('/me', {
    middleware: [requireAuth()],
    handler: (ctx) => ctx.response.json({ id: 'in' }),
  });
  await app.start();
  return app;
}

async function status(app: ReturnType<typeof createApplication>, token: string): Promise<number> {
  return (
    await app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${token}` },
    })
  ).statusCode;
}

describe('JWT key rotation across restarts', () => {
  it('keeps old tokens after adding a new signing key, and drops them when the old key is removed', async () => {
    const oldApp = await startedApp([OLD]);
    let oldToken: string;
    try {
      oldToken = await oldApp.services.get(CAPABILITIES.JWT).sign({ sub: 'u1' });
    } finally {
      await oldApp.stop();
    }

    const rotated = await startedApp([NEW, OLD]);
    let newToken: string;
    try {
      expect(await status(rotated, oldToken)).toBe(200);
      newToken = await rotated.services.get(CAPABILITIES.JWT).sign({ sub: 'u1' });
      const runtime = rotated.services.get(CAPABILITIES.RUNTIME);
      await expect(
        new JwtService(runtime, { algorithm: 'HS256', secret: NEW }).verify(newToken),
      ).resolves.toMatchObject({ sub: 'u1' });
      await expect(
        new JwtService(runtime, { algorithm: 'HS256', secret: OLD }).verify(newToken),
      ).rejects.toThrow('Invalid token signature');
    } finally {
      await rotated.stop();
    }

    const newOnly = await startedApp([NEW]);
    try {
      expect(await status(newOnly, oldToken)).toBe(401);
      expect(await status(newOnly, newToken)).toBe(200);
    } finally {
      await newOnly.stop();
    }
  });

  it('gives the signing secret the resolved JWT keys, not only the first', async () => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        AuthPlugin({
          jwt: { secret: [NEW, OLD] },
          signedValues: { secret: OLD },
        }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow(/equals the JWT secret/);
    } finally {
      await app.stop();
    }
    const ok = await startedApp([NEW, OLD], { secret: SIGNING });
    try {
      expect(ok.services.has(CAPABILITIES.SIGNED_VALUES)).toBe(true);
    } finally {
      await ok.stop();
    }
  });
});
