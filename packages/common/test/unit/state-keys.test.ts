import { describe, expect, it } from 'vitest';
import type { IRequestContext } from '../../src/http.ts';
import { ERROR_RESPONDER_STATE_KEY } from '../../src/errors/error-responder.ts';
import { CLIENT_IP_STATE_KEY } from '../../src/state-keys.ts';
import { validatedStateKey } from '../../src/services/validation.ts';

const KEY_PATTERN = /^[a-z][a-z0-9-]*:[a-z0-9-]+$/;

describe('state keys', () => {
  it('uses owner-prefixed kebab-case values', () => {
    expect(CLIENT_IP_STATE_KEY).toBe('http-security-plugin:client-ip');
    expect(ERROR_RESPONDER_STATE_KEY).toBe('exceptions:error-responder');
    for (const target of ['body', 'query', 'params', 'headers', 'cookies'] as const) {
      expect(validatedStateKey(target)).toBe(`validation-plugin:validated-${target}`);
      expect(KEY_PATTERN.test(validatedStateKey(target))).toBe(true);
    }
    expect(KEY_PATTERN.test(CLIENT_IP_STATE_KEY)).toBe(true);
    expect(KEY_PATTERN.test(ERROR_RESPONDER_STATE_KEY)).toBe(true);
  });
});

it('M139a pins the shared CSRF exemption key on the barrel', async () => {
  const { CSRF_EXEMPT_STATE_KEY } = await import('../../src/index.ts');
  expect(CSRF_EXEMPT_STATE_KEY).toBe('session-plugin:csrf-exempt');
});

it('pageDataRequestOf reads what react-router-plugin published', async () => {
  const { PAGE_DATA_REQUEST_STATE_KEY, pageDataRequestOf } = await import('../../src/index.ts');
  expect(PAGE_DATA_REQUEST_STATE_KEY).toBe('react-router-plugin:page-data-request');
  const page = { path: '/reports' };
  const context = (state: ReadonlyMap<string, unknown>) =>
    ({ state }) as unknown as IRequestContext;
  expect(pageDataRequestOf(context(new Map([[PAGE_DATA_REQUEST_STATE_KEY, page]])))).toBe(page);
  expect(pageDataRequestOf(context(new Map()))).toBeUndefined();
});
