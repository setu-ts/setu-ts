/** The exact OpenAPI options produced by token-only authentication. @module */
import { expect, it } from 'vitest';
import type { OpenApiPluginOptions } from '@setu-ts/openapi-plugin';
import { openApiOptionsFor } from '../../src/app.ts';
import type { RestStarterOptions } from '../../src/options.ts';

const jwt = { jwt: {} };
const bearer = {
  securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
  deriveSecurity: { scheme: 'bearerAuth' },
} as const;
const issuer = {
  name: 'example',
  issuer: 'https://issuer.example',
  audience: 'bookmarks',
  keys: { jwksUri: 'https://issuer.example/keys' },
  toPrincipal: () => null,
} as const;
const prefix = { prefixes: ['/internal'] };
const defaults = { errorSchema: 'rfc9457' } as const;

interface Case {
  readonly name: string;
  readonly auth?: RestStarterOptions['auth'];
  readonly openapi?: OpenApiPluginOptions;
  readonly expected: OpenApiPluginOptions;
}

const cases: readonly Case[] = [
  { name: 'no authentication', expected: defaults },
  { name: 'no credential options', auth: {}, expected: defaults },
  {
    name: 'null authentication from a JavaScript caller',
    auth: null as unknown as RestStarterOptions['auth'],
    expected: defaults,
  },
  {
    name: 'null OpenAPI options from a JavaScript caller',
    auth: jwt,
    openapi: null as unknown as OpenApiPluginOptions,
    expected: { ...defaults, ...bearer },
  },
  { name: 'empty issuer array', auth: { issuers: [] }, expected: defaults },
  { name: 'JWT', auth: jwt, expected: { ...defaults, ...bearer } },
  { name: 'trusted issuer', auth: { issuers: [issuer] }, expected: { ...defaults, ...bearer } },
  {
    name: 'JWT and a trusted issuer',
    auth: { ...jwt, issuers: [issuer] },
    expected: { ...defaults, ...bearer },
  },
  {
    name: 'local credentials and authorization options',
    auth: {
      ...jwt,
      local: { verify: () => Promise.resolve(null) },
      rbac: { roles: {} },
      policies: [],
    },
    expected: { ...defaults, ...bearer },
  },
  {
    name: 'explicit defaults with mixed casing and empty strategies',
    auth: { jwt: { header: 'Authorization', scheme: 'BeAreR' }, strategies: [] },
    expected: { ...defaults, ...bearer },
  },
  {
    name: 'session authentication',
    auth: { ...jwt, session: { toPrincipal: () => null } },
    expected: defaults,
  },
  { name: 'provider sign-in', auth: { ...jwt, signIn: { providers: [] } }, expected: defaults },
  {
    name: 'API key authentication',
    auth: { ...jwt, apiKey: { validate: () => Promise.resolve(null) } },
    expected: defaults,
  },
  {
    name: 'application strategy',
    auth: { ...jwt, strategies: [{ name: 'custom', authenticate: () => Promise.resolve(null) }] },
    expected: defaults,
  },
  { name: 'custom token header', auth: { jwt: { header: 'X-Token' } }, expected: defaults },
  { name: 'custom token scheme', auth: { jwt: { scheme: 'Token' } }, expected: defaults },
  {
    name: 'own schemes',
    auth: jwt,
    openapi: { securitySchemes: {} },
    expected: { ...defaults, securitySchemes: {} },
  },
  {
    name: 'own requirement',
    auth: jwt,
    openapi: { security: [] },
    expected: { ...defaults, security: [] },
  },
  {
    name: 'own derivation',
    auth: jwt,
    openapi: { deriveSecurity: bearer.deriveSecurity },
    expected: { ...defaults, deriveSecurity: bearer.deriveSecurity },
  },
  {
    name: 'own undefined keeps its place',
    auth: jwt,
    openapi: { deriveSecurity: undefined } as unknown as OpenApiPluginOptions,
    expected: { ...defaults, deriveSecurity: undefined } as unknown as OpenApiPluginOptions,
  },
  {
    name: 'named document with no security options',
    auth: jwt,
    openapi: { documents: { internal: prefix } },
    expected: { ...defaults, ...bearer, documents: { internal: prefix } },
  },
  {
    name: 'named document sets schemes',
    auth: jwt,
    openapi: { documents: { internal: { ...prefix, securitySchemes: {} } } },
    expected: { ...defaults, documents: { internal: { ...prefix, securitySchemes: {} } } },
  },
  {
    name: 'named document opts out of security',
    auth: jwt,
    openapi: { documents: { internal: { ...prefix, security: [] } } },
    expected: { ...defaults, documents: { internal: { ...prefix, security: [] } } },
  },
  {
    name: 'named document opts out of derivation',
    auth: jwt,
    openapi: { documents: { internal: { ...prefix, deriveSecurity: false } } },
    expected: { ...defaults, documents: { internal: { ...prefix, deriveSecurity: false } } },
  },
];

it.each(cases)('OpenAPI options for $name', ({ auth, openapi, expected }) => {
  expect(openApiOptionsFor(openapi, 'node', true, auth)).toStrictEqual(expected);
});
