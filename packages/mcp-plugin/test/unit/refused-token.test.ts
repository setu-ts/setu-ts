import { describe, expect, it, vi } from 'vitest';
import type { IAuthService, IPrincipal, IRequest, IRequestContext } from '@setu-ts/common';
import { AUTHENTICATION_FAILURE_STATE_KEY, CAPABILITIES } from '@setu-ts/common';
import { createTestContext, MockServiceRegistry } from '@setu-ts/testing';
import { refusesToken } from '../../src/serve/refused-token.ts';

type SourceResult = {
  principal: IPrincipal;
  credential: 'header' | 'cookie' | undefined;
  name: string;
} | null;

type WithSourceService = IAuthService & {
  authenticateWithSource: (request: IRequest, ctx?: IRequestContext) => Promise<SourceResult>;
};

const principal: IPrincipal = { id: 'reader' };

function contextWith(options: {
  readonly headers?: Readonly<Record<string, string>>;
  readonly service?: IAuthService;
  readonly user?: IPrincipal;
  readonly failure?: 'unavailable' | 'misconfigured';
}): IRequestContext {
  const services = new MockServiceRegistry();
  if (options.service !== undefined) services.register(CAPABILITIES.AUTH, options.service);
  const state = new Map<string, unknown>();
  if (options.failure !== undefined) {
    state.set(AUTHENTICATION_FAILURE_STATE_KEY, options.failure);
  }
  return createTestContext({
    services,
    state,
    request: {
      ...(options.user === undefined ? {} : { user: options.user }),
      ...(options.headers === undefined ? {} : { headers: new Headers(options.headers) }),
    },
  });
}

function plainService(result: IPrincipal | null): {
  service: IAuthService;
  authenticate: ReturnType<typeof vi.fn>;
} {
  const authenticate = vi.fn((_request: IRequest): Promise<IPrincipal | null> =>
    Promise.resolve(result),
  );
  return {
    service: {
      authenticate,
      verifyCredentials: () => Promise.resolve(null),
    },
    authenticate,
  };
}

function sourceService(result: SourceResult): {
  service: WithSourceService;
  authenticateWithSource: ReturnType<typeof vi.fn>;
  authenticate: ReturnType<typeof vi.fn>;
} {
  const authenticateWithSource = vi.fn(
    (_request: IRequest, _ctx?: IRequestContext): Promise<SourceResult> => Promise.resolve(result),
  );
  const authenticate = vi.fn((_request: IRequest): Promise<IPrincipal | null> =>
    Promise.resolve(null),
  );
  return {
    service: {
      authenticate,
      authenticateWithSource,
      verifyCredentials: () => Promise.resolve(null),
    },
    authenticateWithSource,
    authenticate,
  };
}

describe('refusesToken', () => {
  it('passes a request that already carries a principal', async () => {
    const { service, authenticate } = plainService(null);
    const ctx = contextWith({
      headers: { authorization: 'Bearer bad' },
      service,
      user: principal,
    });
    await expect(refusesToken(ctx)).resolves.toBe(false);
    expect(authenticate).not.toHaveBeenCalled();
    expect(ctx.response.snapshot().status).toBe(200);
  });

  it('passes a request with no authorization header', async () => {
    const { service, authenticate } = plainService(null);
    const ctx = contextWith({ service });
    await expect(refusesToken(ctx)).resolves.toBe(false);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('passes a Bearer scheme without a token', async () => {
    const { service, authenticate } = plainService(null);
    const ctx = contextWith({ headers: { authorization: 'Bearer' }, service });
    await expect(refusesToken(ctx)).resolves.toBe(false);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('passes a Basic credential', async () => {
    const { service, authenticate } = plainService(null);
    const ctx = contextWith({ headers: { authorization: 'Basic x' }, service });
    await expect(refusesToken(ctx)).resolves.toBe(false);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it.each(['Bearer', 'bearer', 'BEARER'])(
    'refuses an unauthenticated %s token with 401',
    async (scheme) => {
      const { service, authenticate } = plainService(null);
      const ctx = contextWith({ headers: { authorization: `${scheme} bad` }, service });
      await expect(refusesToken(ctx)).resolves.toBe(true);
      expect(authenticate).toHaveBeenCalledOnce();
      expect(ctx.response.snapshot().status).toBe(401);
    },
  );

  it('passes a Bearer token when no authentication service is registered', async () => {
    const ctx = contextWith({ headers: { authorization: 'Bearer bad' } });
    await expect(refusesToken(ctx)).resolves.toBe(false);
    expect(ctx.response.snapshot().status).toBe(200);
  });

  it.each([
    ['unavailable', 503],
    ['misconfigured', 500],
  ] as const)(
    'answers %d before re-checking when the check failed (%s)',
    async (failure, status) => {
      const { service, authenticate } = plainService(null);
      const ctx = contextWith({ headers: { authorization: 'Bearer bad' }, service, failure });
      await expect(refusesToken(ctx)).resolves.toBe(true);
      expect(authenticate).not.toHaveBeenCalled();
      expect(ctx.response.snapshot().status).toBe(status);
    },
  );

  it('passes when authenticate accepts the token and sets no user', async () => {
    const { service, authenticate } = plainService(principal);
    const ctx = contextWith({ headers: { authorization: 'Bearer good' }, service });
    await expect(refusesToken(ctx)).resolves.toBe(false);
    expect(authenticate).toHaveBeenCalledOnce();
    expect(authenticate).toHaveBeenCalledWith(ctx.request);
    expect(ctx.request.user).toBeUndefined();
    expect(ctx.response.snapshot().status).toBe(200);
  });

  it('passes when authenticateWithSource accepts and asks it, not authenticate', async () => {
    const { service, authenticate, authenticateWithSource } = sourceService({
      principal,
      credential: 'header',
      name: 'jwt',
    });
    const ctx = contextWith({ headers: { authorization: 'Bearer good' }, service });
    await expect(refusesToken(ctx)).resolves.toBe(false);
    expect(authenticateWithSource).toHaveBeenCalledOnce();
    expect(authenticateWithSource).toHaveBeenCalledWith(ctx.request, ctx);
    expect(authenticate).not.toHaveBeenCalled();
    expect(ctx.request.user).toBeUndefined();
  });

  it('refuses with 401 when authenticateWithSource returns null', async () => {
    const { service, authenticate, authenticateWithSource } = sourceService(null);
    const ctx = contextWith({ headers: { authorization: 'Bearer bad' }, service });
    await expect(refusesToken(ctx)).resolves.toBe(true);
    expect(authenticateWithSource).toHaveBeenCalledOnce();
    expect(authenticate).not.toHaveBeenCalled();
    expect(ctx.response.snapshot().status).toBe(401);
  });

  it('answers 503 when the re-check marks the check unavailable', async () => {
    const authenticateWithSource = vi.fn(
      (_request: IRequest, ctx?: IRequestContext): Promise<SourceResult> => {
        ctx?.state.set(AUTHENTICATION_FAILURE_STATE_KEY, 'unavailable');
        return Promise.resolve(null);
      },
    );
    const service: WithSourceService = {
      authenticate: vi.fn((): Promise<IPrincipal | null> => Promise.resolve(null)),
      authenticateWithSource,
      verifyCredentials: () => Promise.resolve(null),
    };
    const ctx = contextWith({ headers: { authorization: 'Bearer good' }, service });
    await expect(refusesToken(ctx)).resolves.toBe(true);
    expect(ctx.response.snapshot().status).toBe(503);
  });

  it('lets an authenticate error out unchanged', async () => {
    const failure = new Error('service down');
    const authenticate = vi.fn((_request: IRequest): Promise<IPrincipal | null> =>
      Promise.reject(failure),
    );
    const ctx = contextWith({
      headers: { authorization: 'Bearer bad' },
      service: { authenticate, verifyCredentials: () => Promise.resolve(null) },
    });
    await expect(refusesToken(ctx)).rejects.toBe(failure);
  });

  it('lets an authenticateWithSource error out unchanged', async () => {
    const failure = new Error('service down');
    const authenticateWithSource = vi.fn((): Promise<SourceResult> => Promise.reject(failure));
    const service: WithSourceService = {
      authenticate: vi.fn((): Promise<IPrincipal | null> => Promise.resolve(null)),
      authenticateWithSource,
      verifyCredentials: () => Promise.resolve(null),
    };
    const ctx = contextWith({ headers: { authorization: 'Bearer bad' }, service });
    await expect(refusesToken(ctx)).rejects.toBe(failure);
  });
});
