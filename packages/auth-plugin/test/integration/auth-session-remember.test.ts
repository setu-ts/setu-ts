import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IAuthSessionService, IPlugin, ISession, ISessionService } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { AuthPlugin, AuthPluginConfigurationError } from '../../src/index.ts';

const SESSION_SECRET = 'remember-session-secret-at-least-32-bytes';
let app: IKernelApplication | undefined;

afterEach(async () => {
  await app?.stop();
  app = undefined;
});

async function build(session: IPlugin): Promise<IKernelApplication> {
  app = createApplication({
    plugins: [RuntimePlugin(), session, AuthPlugin({ signIn: { providers: [] } })],
  });
  app.router.post('/login', async (ctx) => {
    const remember = ctx.query['remember'];
    try {
      await ctx.services.get<IAuthSessionService>(CAPABILITIES.AUTH_SESSION).signIn(
        ctx,
        { id: 'alice' },
        {
          methods: ['pwd'],
          ...(remember === undefined ? {} : { remember: JSON.parse(remember) as boolean }),
        },
      );
    } catch (error) {
      return ctx.response.status(500).json({
        name: (error as Error).name,
        message: (error as Error).message,
      });
    }
    return ctx.response.json({ ok: true });
  });
  await app.start();
  return app;
}

async function login(target: IKernelApplication, query = ''): Promise<Response> {
  return await target.fetch(new Request(`http://localhost/login${query}`, { method: 'POST' }));
}

describe('signIn({ remember })', () => {
  it('chooses the persistent or browser-session cookie, and leaves it alone when omitted', async () => {
    const target = await build(
      SessionPlugin({ secret: SESSION_SECRET, maxAge: 3600, rememberMaxAge: 30 * 86_400 }),
    );
    expect((await login(target, '?remember=true')).headers.get('set-cookie')).toMatch(
      /Max-Age=2592000/,
    );
    const browser = await login(target, '?remember=false');
    expect(browser.status).toBe(200);
    const cookie = browser.headers.get('set-cookie');
    expect(cookie).not.toBeNull();
    // A browser-session cookie carries neither lifetime attribute.
    expect(cookie).not.toMatch(/Max-Age|Expires/i);
    expect((await login(target)).headers.get('set-cookie')).toMatch(/Max-Age=3600/);
  });

  it("refuses 'remember' without rememberMaxAge, and a non-boolean, recording nothing", async () => {
    const target = await build(SessionPlugin({ secret: SESSION_SECRET }));
    const refused = await login(target, '?remember=true');
    expect(refused.status).toBe(500);
    expect(await refused.json()).toMatchObject({ name: 'TypeError', message: /rememberMaxAge/ });
    expect(refused.headers.get('set-cookie')).toBeNull();
    const odd = await login(target, '?remember=1');
    expect(odd.status).toBe(500);
    expect(odd.headers.get('set-cookie')).toBeNull();
    expect(await odd.json()).toMatchObject({ message: /must be a boolean/ });
  });

  it('refuses by name when the session service has no setPersistence', async () => {
    const plain: ISession = {
      id: 's',
      isNew: true,
      get: () => undefined,
      set: () => undefined,
      has: () => false,
      delete: () => false,
      clear: () => undefined,
      regenerate: () => undefined,
      destroy: () => undefined,
      toJSON: () => ({}),
    };
    const service: ISessionService = {
      from: () => plain,
      fromHeaders: () => Promise.resolve(null),
    };
    const session: IPlugin = {
      name: 'plain-session',
      version: '1.0.0',
      provides: [CAPABILITIES.SESSION],
      register(ctx) {
        ctx.services.register(CAPABILITIES.SESSION, service);
      },
    };
    const target = await build(session);
    const refused = await login(target, '?remember=false');
    expect(await refused.json()).toMatchObject({
      name: new AuthPluginConfigurationError('x').name,
      message: /setPersistence/,
    });
  });
});
