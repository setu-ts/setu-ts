import { expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IJwtService, IRequestContext } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { AuthPlugin, requireScopes } from '@setu-ts/auth-plugin';
import type { AuthPluginOptions } from '@setu-ts/auth-plugin';
import { McpPlugin } from '../../src/index.ts';
import { clientFor, rpc, rpcResult } from './app.ts';

const SECRET = 'm2-refused-token-secret-at-least-32-characters';
const OTHER_SECRET = 'm2-other-token-secret-at-least-32-characters';

interface StartedApp {
  readonly app: IKernelApplication;
  readonly publicHandler: ReturnType<typeof vi.fn>;
  readonly guardedHandler: ReturnType<typeof vi.fn>;
}

async function startApp(auth: AuthPluginOptions | undefined): Promise<StartedApp> {
  const publicHandler = vi.fn((ctx: IRequestContext) => ctx.response.json({ id: ctx.params.id }));
  const guardedHandler = vi.fn((ctx: IRequestContext) => ctx.response.json({ id: ctx.params.id }));
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ...(auth === undefined ? [] : [AuthPlugin(auth)]),
      McpPlugin({
        tools: [
          {
            name: 'public-read',
            description: 'Read a public item',
            route: { method: 'GET', path: '/public/:id' },
          },
          {
            name: 'guarded-read',
            description: 'Read a guarded item',
            route: { method: 'GET', path: '/guarded/:id' },
          },
        ],
      }),
    ],
  });
  app.router.get('/public/:id', { schema: { security: [] }, handler: publicHandler });
  app.router.get('/guarded/:id', {
    middleware: [requireScopes('tools:read')],
    schema: { security: [] },
    handler: guardedHandler,
  });
  await app.start();
  return { app, publicHandler, guardedHandler };
}

function authOptions(extra: Partial<AuthPluginOptions> = {}): AuthPluginOptions {
  return {
    jwt: { secret: SECRET },
    resourceServer: { resource: 'http://localhost', scopesSupported: ['tools:read'] },
    ...extra,
  };
}

async function signWithOtherSecret(): Promise<string> {
  const other = createApplication({
    plugins: [RuntimePlugin(), AuthPlugin({ jwt: { secret: OTHER_SECRET } })],
  });
  await other.start();
  try {
    return await other.services
      .get<IJwtService>(CAPABILITIES.JWT)
      .sign({ sub: 'reader', scope: 'tools:read' });
  } finally {
    await other.stop();
  }
}

const initializeBody = {
  jsonrpc: '2.0',
  id: 0,
  method: 'initialize',
  params: {
    protocolVersion: '2026-07-28',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  },
};
const listBody = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
const publicCallBody = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'public-read', arguments: { id: 'x' } },
};

async function toolNames(response: Response): Promise<string[]> {
  const parsed = await rpcResult(response);
  const result = parsed.result as { tools?: readonly { name: string }[] } | undefined;
  return (result?.tools ?? []).map((tool) => tool.name);
}

it('refuses expired, malformed and foreign-secret Bearer tokens before the SDK', async () => {
  const { app, publicHandler, guardedHandler } = await startApp(authOptions());
  try {
    const jwt = app.services.get<IJwtService>(CAPABILITIES.JWT);
    const tokens = [
      await jwt.sign({ sub: 'reader', scope: 'tools:read', exp: 1 }),
      'invalid.token.here',
      await signWithOtherSecret(),
    ];
    for (const token of tokens) {
      for (const body of [initializeBody, listBody, publicCallBody]) {
        const response = await rpc(app, body, { authorization: `Bearer ${token}` });
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toContain('Bearer');
        await response.text();
      }
    }
    expect(publicHandler).not.toHaveBeenCalled();
    expect(guardedHandler).not.toHaveBeenCalled();
  } finally {
    await app.stop();
  }
});

it('keeps anonymous and Basic callers anonymous and a valid token on both tools', async () => {
  const { app } = await startApp(authOptions());
  try {
    const anonymous = await rpc(app, listBody);
    expect(anonymous.status).toBe(200);
    expect(await toolNames(anonymous)).toEqual(['public-read']);
    const basic = await rpc(app, listBody, { authorization: 'Basic x' });
    expect(basic.status).toBe(200);
    expect(await toolNames(basic)).toEqual(['public-read']);
    const jwt = app.services.get<IJwtService>(CAPABILITIES.JWT);
    const valid = await jwt.sign({ sub: 'reader', scope: 'tools:read' });
    const { client } = await clientFor(app, 'modern', { authorization: `Bearer ${valid}` });
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
        'guarded-read',
        'public-read',
      ]);
    } finally {
      await client.close();
    }
  } finally {
    await app.stop();
  }
});

it('passes any Bearer header when no authentication service is registered', async () => {
  const { app } = await startApp(undefined);
  try {
    const response = await rpc(app, listBody, { authorization: 'Bearer whatever' });
    expect(response.status).toBe(200);
    expect(await toolNames(response)).toContain('public-read');
  } finally {
    await app.stop();
  }
});

it('still answers 403 for a wrong origin with an expired token', async () => {
  const { app } = await startApp(authOptions());
  try {
    const jwt = app.services.get<IJwtService>(CAPABILITIES.JWT);
    const expired = await jwt.sign({ sub: 'reader', scope: 'tools:read', exp: 1 });
    const response = await rpc(app, listBody, {
      origin: 'https://evil.test',
      authorization: `Bearer ${expired}`,
    });
    expect(response.status).toBe(403);
    await response.text();
  } finally {
    await app.stop();
  }
});

it.each([false, true])(
  'answers 503 without a challenge when the revocation store rejects (exclude: %s)',
  async (exclude) => {
    const { app, publicHandler, guardedHandler } = await startApp({
      jwt: {
        secret: SECRET,
        accessTokenRevocationStore: {
          revoke: () => Promise.resolve(),
          isRevoked: () => Promise.reject(new Error('store down')),
        },
      },
      resourceServer: { resource: 'http://localhost', scopesSupported: ['tools:read'] },
      ...(exclude ? { middleware: { exclude: ['/mcp'] } } : {}),
    });
    try {
      const jwt = app.services.get<IJwtService>(CAPABILITIES.JWT);
      const token = await jwt.sign(
        { sub: 'reader', scope: 'tools:read', type: 'access', jti: 'j1' },
        { expiresIn: '5m' },
      );
      const response = await rpc(app, listBody, { authorization: `Bearer ${token}` });
      expect(response.status).toBe(503);
      expect(response.headers.get('www-authenticate')).toBeNull();
      await response.text();
      expect(publicHandler).not.toHaveBeenCalled();
      expect(guardedHandler).not.toHaveBeenCalled();
    } finally {
      await app.stop();
    }
  },
);

it('re-checks on an excluded path: expired 401, valid 200', async () => {
  const { app } = await startApp(authOptions({ middleware: { exclude: ['/mcp'] } }));
  try {
    const jwt = app.services.get<IJwtService>(CAPABILITIES.JWT);
    const expired = await jwt.sign({ sub: 'reader', scope: 'tools:read', exp: 1 });
    const refused = await rpc(app, listBody, { authorization: `Bearer ${expired}` });
    expect(refused.status).toBe(401);
    await refused.text();
    const valid = await jwt.sign({ sub: 'reader', scope: 'tools:read' });
    const accepted = await rpc(app, listBody, { authorization: `Bearer ${valid}` });
    expect(accepted.status).toBe(200);
    await accepted.text();
  } finally {
    await app.stop();
  }
});

it('gives a refused token a challenge when only an own strategy exists, also when it throws', async () => {
  for (const authenticate of [
    () => Promise.resolve(null),
    () => Promise.reject(new Error('jwt expired')),
  ]) {
    const started = await startApp({ strategies: [{ name: 'own', authenticate }] });
    try {
      const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
      const response = await rpc(started.app, list, { authorization: 'Bearer old' });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    } finally {
      await started.app.stop();
    }
  }
});
