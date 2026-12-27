/**
 * Versioning configuration and the two version readers.
 *
 * Every refusal the configuration can produce is exercised, plus the Accept
 * and header readers' edge rows (quoting, empty values, first match wins).
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { createApplication } from '../../src/index.ts';
import {
  isVersionId,
  joinVersionPath,
  resolveVersioning,
  versionFromAccept,
  versionFromHeader,
} from '../../src/router/versioning.ts';
import type { VersioningStrategy } from '../../src/router/versioning.ts';

describe('isVersionId', () => {
  it.each([
    ['1', true],
    ['v2.beta_3-X', true],
    ['', false],
    ['v1 beta', false],
    ['2/3', false],
    ['..', true],
  ])('isVersionId(%j) is %j', (value, expected) => {
    expect(isVersionId(value)).toBe(expected);
  });
});

describe('resolveVersioning', () => {
  it('defaults to uri', () => {
    expect(resolveVersioning(undefined)).toEqual({ strategy: 'uri', defaultVersion: undefined });
  });

  it('keeps a uri default version for symmetry', () => {
    expect(resolveVersioning({ strategy: 'uri', defaultVersion: '1' })).toEqual({
      strategy: 'uri',
      defaultVersion: '1',
    });
  });

  it('refuses an invalid default version before anything else', () => {
    expect(() =>
      resolveVersioning({ strategy: 'header', header: 'X-Version', defaultVersion: 'v1 beta' }),
    ).toThrow(TypeError);
    expect(() =>
      resolveVersioning({ strategy: 'header', header: 'X-Version', defaultVersion: 'v1 beta' }),
    ).toThrow(/not a valid version id/);
  });

  it('trims the header and refuses an empty or non-token one', () => {
    expect(resolveVersioning({ strategy: 'header', header: '  X-Version ' })).toEqual({
      strategy: 'header',
      header: 'X-Version',
      defaultVersion: undefined,
    });
    expect(() => resolveVersioning({ strategy: 'header', header: '   ' })).toThrow(
      /non-empty header name/,
    );
    // Item 4: an invalid header name would make `Headers.get` miss on every
    // request, so it is refused at start with an RFC 9110 token check.
    expect(() => resolveVersioning({ strategy: 'header', header: 'X Version' })).toThrow(
      /versioning\.header 'X Version' is not a valid HTTP header name/,
    );
    expect(() => resolveVersioning({ strategy: 'header', header: 'X/API' })).toThrow(
      /not a valid HTTP header name/,
    );
    // Every RFC 9110 tchar is fine, including underscore and dot.
    expect(resolveVersioning({ strategy: 'header', header: "X.API_Version!~'#$" }).strategy).toBe(
      'header',
    );
  });

  it('trims the Accept parameter and refuses an empty one', () => {
    expect(resolveVersioning({ strategy: 'media-type', parameter: '  version ' })).toEqual({
      strategy: 'media-type',
      parameter: 'version',
      defaultVersion: undefined,
    });
    expect(() => resolveVersioning({ strategy: 'media-type', parameter: ' ' })).toThrow(
      /non-empty Accept parameter/,
    );
  });

  it('refuses an unknown strategy', () => {
    const unknown = { strategy: 'cookie' } as unknown as VersioningStrategy;
    expect(() => resolveVersioning(unknown)).toThrow(
      "kernel: 'versioning.strategy' must be one of 'uri', 'header', 'media-type'; received a string.",
    );
  });
});

describe('versionFromAccept', () => {
  it.each([
    ['missing header', null, 'version', undefined],
    ['absent header', undefined, 'version', undefined],
    ['no media range carries the parameter', 'application/json', 'version', undefined],
    ['simple value', 'application/json; version=2', 'version', '2'],
    ['quoted value is unquoted', 'application/json; version="2"', 'version', '2'],
    ['parameter names compare case-insensitively', 'application/json; VERSION=2', 'version', '2'],
    [
      'first carrying range wins',
      'application/json; version=1, text/html; version=2',
      'version',
      '1',
    ],
    [
      'an empty value is skipped',
      'application/json; version=, text/html; version=2',
      'version',
      '2',
    ],
    [
      'a parameter without = is skipped',
      'application/json; version, text/html; version=2',
      'version',
      '2',
    ],
    // Item 6: the shared parser's q decides, so a q=0 range carries no version.
    ['a q=0 range carries no version', 'application/json; version=2; q=0', 'version', undefined],
    [
      'the highest-q carrying range wins',
      'text/html; version=9; q=0.1, application/json; version=2',
      'version',
      '2',
    ],
    [
      'an equal q keeps the first carrying range',
      'text/html; version=9; q=0.5, application/json; version=2; q=0.5',
      'version',
      '9',
    ],
    // Item 6: params have a null prototype, so a configured name that happens
    // to be an Object prototype member reads nothing from the prototype.
    ['a prototype name matches nothing', 'application/json; version=2', 'constructor', undefined],
    [
      'an accept-extension after q carries no version',
      'application/json; q=0.5; version=2',
      'version',
      undefined,
    ],
  ])('%s', (_name, accept, parameter, expected) => {
    expect(versionFromAccept(accept, parameter)).toBe(expected);
  });
});

describe('joinVersionPath', () => {
  it.each([
    ['no version', undefined, '/users', '/users'],
    ['simple version', 'v1', '/users', '/v1/users'],
    ['nested version', 'api/v1', '/users', '/api/v1/users'],
    ['version with surrounding slashes and spaces', ' /v2/ ', '/users/:id', '/v2/users/:id'],
    ['root path', 'v1', '/', '/v1'],
    ['trailing slash is kept', 'v1', '/t/', '/v1/t/'],
    ['nested version with trailing slash', 'api/v1', '/t/', '/api/v1/t/'],
    ['empty version keeps the path', '', '/users', '/users'],
  ])('%s', (_name, version, path, expected) => {
    expect(joinVersionPath(version, path)).toBe(expected);
  });
});

describe('versionFromHeader', () => {
  it.each([
    ['missing header', null, undefined],
    ['absent header', undefined, undefined],
    ['blank header', '   ', undefined],
    ['value is trimmed', '  v2  ', 'v2'],
  ])('%s', (_name, value, expected) => {
    expect(versionFromHeader(value)).toBe(expected);
  });
});

describe('where listRoutes() says the version is read', () => {
  it.each([
    ['no option', undefined, undefined],
    ['uri', { strategy: 'uri' }, undefined],
    ['header', { strategy: 'header', header: ' X-V ' }, { in: 'header', name: 'X-V' }],
    [
      'media-type',
      { strategy: 'media-type', parameter: 'v', defaultVersion: '1' },
      { in: 'media-type', parameter: 'v' },
    ],
  ] as const)('%s', (_name, versioning, expected) => {
    const app = createApplication(versioning === undefined ? {} : { versioning });
    app.router.get('/versioned', { version: '1', handler: (ctx) => ctx.response.json({}) });
    app.router.group('/group', (group) => {
      group.get('/neutral', (ctx) => ctx.response.json({}));
    });
    for (const route of app.router.listRoutes()) {
      expect(route.versionSelector).toEqual(expected);
      expect('versionSelector' in route).toBe(expected !== undefined);
    }
  });
});
