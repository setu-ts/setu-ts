/**
 * Tests for AuthService.
 */

import { describe, expect, it } from 'vitest';
import { AuthService, LocalStrategy } from '../../src/services/auth-service.ts';
import type { IAuthStrategy, IPrincipal, IRequest } from '@setu-ts/common';
import { ApiKeyStrategy } from '../../src/strategies/api-key-strategy.ts';
import { AuthenticationUnavailableError } from '../../src/errors.ts';
import { AuthCheckError } from '../../src/utils/auth-check.ts';

function createRequest(): IRequest {
  return {
    method: 'GET',
    url: 'http://localhost/',
    path: '/',
    headers: new Headers(),
    json: <T>() => Promise.resolve({} as T),
    text: () => Promise.resolve(''),
    bytes: () => Promise.resolve(new Uint8Array()),
  };
}

describe('AuthService', () => {
  it('propagates API-key validator outages through both authentication methods', async () => {
    const cause = new Error('backend down');
    const service = new AuthService(
      [new ApiKeyStrategy({ validate: () => Promise.reject(cause) })],
      new LocalStrategy(() => Promise.resolve(null)),
    );
    const request = createRequest();
    request.headers.set('X-API-Key', 'key');
    for (const call of [
      () => service.authenticate(request),
      () => service.authenticateWithSource(request),
    ]) {
      const error = await call().catch((error: unknown) => error);
      expect(error).toBeInstanceOf(AuthenticationUnavailableError);
      expect((error as AuthenticationUnavailableError).cause).toBe(cause);
    }
  });
  it('goes on without a user when a credential cannot be checked, with or without a log', async () => {
    const down: IAuthStrategy = {
      name: 'down',
      authenticate: () => Promise.reject(new AuthCheckError('the store', new Error('x'))),
    };
    const local = new LocalStrategy(() => Promise.resolve(null));
    expect(await new AuthService([down], local).authenticateWithSource(createRequest())).toBeNull();
    const reported: string[] = [];
    const service = new AuthService([down], local, undefined, undefined, (source) => {
      reported.push(source);
    });
    expect(await service.authenticateWithSource(createRequest())).toBeNull();
    expect(reported).toEqual(['the store']);
  });

  describe('authenticateWithSource', () => {
    it('returns the first match with the header credential of a header strategy', async () => {
      const principal: IPrincipal = { id: 'p1' };
      const strategies: IAuthStrategy[] = [
        { name: 's1', authenticate: () => Promise.resolve(null) },
        { name: 's2', credential: 'header', authenticate: () => Promise.resolve(principal) },
      ];
      const service = new AuthService(strategies, new LocalStrategy(() => Promise.resolve(null)));

      const result = await service.authenticateWithSource(createRequest());
      expect(result).toEqual({ principal, credential: 'header', name: 's2' });
    });

    it('returns the cookie credential of a cookie strategy', async () => {
      const principal: IPrincipal = { id: 'p2' };
      const strategies: IAuthStrategy[] = [
        { name: 's1', credential: 'cookie', authenticate: () => Promise.resolve(principal) },
      ];
      const service = new AuthService(strategies, new LocalStrategy(() => Promise.resolve(null)));

      const result = await service.authenticateWithSource(createRequest());
      expect(result).toEqual({ principal, credential: 'cookie', name: 's1' });
    });

    it('audit F2 reports an undeclared credential as undefined', async () => {
      const principal: IPrincipal = { id: 'p3' };
      const strategies: IAuthStrategy[] = [
        { name: 's1', authenticate: () => Promise.resolve(principal) },
      ];
      const service = new AuthService(strategies, new LocalStrategy(() => Promise.resolve(null)));

      const result = await service.authenticateWithSource(createRequest());
      expect(result).toEqual({ principal, credential: undefined, name: 's1' });
    });

    it('returns null when nothing matches', async () => {
      const service = new AuthService([], new LocalStrategy(() => Promise.resolve(null)));

      const result = await service.authenticateWithSource(createRequest());
      expect(result).toBeNull();
    });

    it('runs the same one loop as authenticate, which returns the same principal', async () => {
      const principal: IPrincipal = { id: 'p4' };
      const strategies: IAuthStrategy[] = [
        { name: 's1', authenticate: () => Promise.resolve(null) },
        { name: 's2', credential: 'header', authenticate: () => Promise.resolve(principal) },
        { name: 's3', authenticate: () => Promise.reject(new Error('must not be reached')) },
      ];
      const service = new AuthService(strategies, new LocalStrategy(() => Promise.resolve(null)));

      const viaSource = await service.authenticateWithSource(createRequest());
      expect(viaSource?.credential).toBe('header');
      const viaAuthenticate = await service.authenticate(createRequest());
      expect(viaAuthenticate).toBe(viaSource?.principal);
    });
  });

  describe('authenticate', () => {
    it('returns the first non-null principal from the strategy chain', async () => {
      const principal1: IPrincipal = { id: 'p1' };
      const principal2: IPrincipal = { id: 'p2' };

      const strategies: IAuthStrategy[] = [
        { name: 's1', authenticate: () => Promise.resolve(null) },
        { name: 's2', authenticate: () => Promise.resolve(principal1) },
        { name: 's3', authenticate: () => Promise.resolve(principal2) },
      ];
      const local = new LocalStrategy(() => Promise.resolve(null));
      const service = new AuthService(strategies, local);

      const result = await service.authenticate(createRequest());
      expect(result).toBe(principal1);
    });

    it('returns null when all strategies return null', async () => {
      const strategies: IAuthStrategy[] = [
        { name: 's1', authenticate: () => Promise.resolve(null) },
        { name: 's2', authenticate: () => Promise.resolve(null) },
      ];
      const local = new LocalStrategy(() => Promise.resolve(null));
      const service = new AuthService(strategies, local);

      const result = await service.authenticate(createRequest());
      expect(result).toBeNull();
    });

    it('returns null when the strategy list is empty', async () => {
      const local = new LocalStrategy(() => Promise.resolve(null));
      const service = new AuthService([], local);

      const result = await service.authenticate(createRequest());
      expect(result).toBeNull();
    });

    it('runs strategies in order and stops at the first match', async () => {
      let secondCalled = false;
      const strategies: IAuthStrategy[] = [
        { name: 's1', authenticate: () => Promise.resolve({ id: 'first' }) },
        {
          name: 's2',
          authenticate: () => {
            secondCalled = true;
            return Promise.resolve({ id: 'second' });
          },
        },
      ];
      const local = new LocalStrategy(() => Promise.resolve(null));
      const service = new AuthService(strategies, local);

      const result = await service.authenticate(createRequest());
      expect(result!.id).toBe('first');
      expect(secondCalled).toBe(false);
    });
  });

  describe('verifyCredentials', () => {
    it('delegates to the LocalStrategy', async () => {
      const expected: IPrincipal = { id: 'login-user', roles: ['user'] };
      const local = new LocalStrategy((identifier, secret) => {
        if (identifier === 'login-user' && secret === 'pass') {
          return Promise.resolve(expected);
        }
        return Promise.resolve(null);
      });
      const service = new AuthService([], local);

      const result = await service.verifyCredentials({ identifier: 'login-user', secret: 'pass' });
      expect(result).toEqual(expected);
    });

    it('returns null when LocalStrategy returns null', async () => {
      const local = new LocalStrategy(() => Promise.resolve(null));
      const service = new AuthService([], local);

      const result = await service.verifyCredentials({ identifier: 'x', secret: 'y' });
      expect(result).toBeNull();
    });
  });
});

describe('M139a request forwarding', () => {
  it.each([true, false])('forwards optional request: %j', async (supplied) => {
    const request = supplied ? createRequest() : undefined;
    const calls: unknown[][] = [];
    const local = new LocalStrategy((...args) => {
      calls.push(args);
      return Promise.resolve({ id: 'u1' });
    });
    const service = new AuthService([], local);
    expect(await service.verifyCredentials({ identifier: 'u1', secret: 'pw' }, request)).toEqual({
      id: 'u1',
    });
    expect(calls).toEqual([['u1', 'pw', request]]);
  });
});
