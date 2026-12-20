/**
 * Compilation of the `resourceServer` option: refusals, derived metadata
 * path/URL, and the RFC 9728 document.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IRequest, IRequestContext, RequestOrigin } from '@setu-ts/common';
import { AuthPluginConfigurationError } from '../../src/errors.ts';
import { compileResourceServer, createResourceHosts } from '../../src/resource-server/config.ts';
import { extraAudienceOf } from '../../src/resource-server/extra-audience.ts';
import { compileIssuers } from '../../src/issuers/trusted-issuer.ts';
import type { CompiledIssuer } from '../../src/issuers/trusted-issuer.ts';
import type { TrustedIssuer } from '../../src/interfaces/index.ts';

/** Warn lines recorded by the `createResourceHosts` calls below. */
const messages: string[] = [];

/** A compiled issuer whose only relevant member here is its `issuer`. */
function compiledIssuer(issuer: string, name = issuer): CompiledIssuer {
  const [compiled] = compileIssuers([
    {
      name,
      issuer,
      audience: 'api',
      keys: { jwksUri: 'https://idp.test/jwks' },
      toPrincipal: () => null,
    } satisfies TrustedIssuer,
  ]);
  return compiled;
}

function refusal(options: Parameters<typeof compileResourceServer>[0]): string {
  try {
    compileResourceServer(options, []);
  } catch (error) {
    expect(error).toBeInstanceOf(AuthPluginConfigurationError);
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
}

function documentOf(resource: string, extra: Record<string, unknown> = {}): unknown {
  return JSON.parse(compileResourceServer({ resource, ...extra }, []).body);
}

describe('compileResourceServer refusals', () => {
  it('refuses a resource that would weaken or misidentify the deployment', () => {
    const cases: Array<[Parameters<typeof compileResourceServer>[0], string]> = [
      [{ resource: 'http://resource.test' }, 'resource must be https'],
      [{ resource: 'not a url' }, 'resource must be https'],
      [{ resource: 'https://resource.test/mcp?tenant=1' }, 'no query'],
      [{ resource: 'https://resource.test/mcp#fragment' }, 'no query, fragment or userinfo'],
      [{ resource: 'https://user:secret@resource.test/mcp' }, 'userinfo'],
      [{ resource: 'https://resource.test/mcp', resourceName: '' }, 'non-empty string'],
      // Route syntax in the path would turn the metadata route into a pattern.
      [{ resource: 'https://resource.test/:id' }, "a ':' segment"],
      [{ resource: 'https://resource.test/a/*' }, "a ':' segment or '*'"],
      [{ resource: 'https://resource.test/a*b' }, "a ':' segment or '*'"],
      [{ resource: 'https://resource.test/a\\b' }, 'must not contain'],
      [
        { resource: 'https://resource.test/mcp', authorizationServers: ['http://as.test'] },
        'authorizationServers entries',
      ],
      [
        {
          resource: 'https://resource.test/mcp',
          authorizationServers: 'https://as.test',
        } as unknown as Parameters<typeof compileResourceServer>[0],
        'authorizationServers must be an array',
      ],
      [{ resource: 'https://resource.test/mcp', scopesSupported: ['read', 'a b'] }, 'scope tokens'],
      [
        {
          resource: 'https://resource.test/mcp',
          scopesSupported: 'read',
        } as unknown as Parameters<typeof compileResourceServer>[0],
        'scopesSupported must be an array',
      ],
    ];
    for (const [options, message] of cases) {
      expect(refusal(options)).toContain(message);
    }
  });

  it('accepts an http loopback resource and a non-URL audience elsewhere', () => {
    const compiled = compileResourceServer({ resource: 'http://localhost:3000/mcp' }, []);
    expect(compiled.resource).toBe('http://localhost:3000/mcp');
    expect(compiled.metadataUrl).toBe(
      'http://localhost:3000/.well-known/oauth-protected-resource/mcp',
    );
  });
});

describe('compileResourceServer path and URL derivation', () => {
  const cases: Array<[string, string, string]> = [
    [
      'https://h',
      '/.well-known/oauth-protected-resource',
      'https://h/.well-known/oauth-protected-resource',
    ],
    [
      'https://h/',
      '/.well-known/oauth-protected-resource',
      'https://h/.well-known/oauth-protected-resource',
    ],
    [
      'https://h/mcp',
      '/.well-known/oauth-protected-resource/mcp',
      'https://h/.well-known/oauth-protected-resource/mcp',
    ],
    [
      'https://h/a/b/',
      '/.well-known/oauth-protected-resource/a/b',
      'https://h/.well-known/oauth-protected-resource/a/b',
    ],
  ];

  it.each(cases)('%s derives its well-known path and URL', (resource, path, url) => {
    const compiled = compileResourceServer({ resource }, []);
    expect(compiled.metadataPath).toBe(path);
    expect(compiled.metadataUrl).toBe(url);
  });
});

describe('compileResourceServer document', () => {
  it('omits every absent or empty member but always advertises the header method', () => {
    expect(documentOf('https://h/mcp')).toEqual({
      resource: 'https://h/mcp',
      bearer_methods_supported: ['header'],
    });
    expect(documentOf('https://h/mcp', { authorizationServers: [], scopesSupported: [] })).toEqual({
      resource: 'https://h/mcp',
      bearer_methods_supported: ['header'],
    });
  });

  it('publishes the configured members verbatim', () => {
    expect(
      documentOf('https://h/mcp', {
        authorizationServers: ['https://as.test', 'https://as2.test'],
        scopesSupported: ['tools:read', 'tools:list'],
        resourceName: 'Tools',
      }),
    ).toEqual({
      resource: 'https://h/mcp',
      authorization_servers: ['https://as.test', 'https://as2.test'],
      scopes_supported: ['tools:read', 'tools:list'],
      resource_name: 'Tools',
      bearer_methods_supported: ['header'],
    });
  });

  it('defaults authorizationServers to the distinct issuer values in order', () => {
    const issuers = [compiledIssuer('https://a.test', 'a'), compiledIssuer('https://b.test', 'b')];
    const parsed = JSON.parse(
      compileResourceServer({ resource: 'https://h/mcp' }, issuers).body,
    ) as { authorization_servers: readonly string[] };
    expect(parsed.authorization_servers).toEqual(['https://a.test', 'https://b.test']);
  });

  it('omits authorization_servers when there are no issuers and none configured', () => {
    expect(documentOf('https://h/mcp')).not.toHaveProperty('authorization_servers');
  });

  it('prefers an explicitly configured list over the issuers default', () => {
    const parsed = JSON.parse(
      compileResourceServer(
        { resource: 'https://h/mcp', authorizationServers: ['https://explicit.test'] },
        [compiledIssuer('https://a.test')],
      ).body,
    ) as { authorization_servers: readonly string[] };
    expect(parsed.authorization_servers).toEqual(['https://explicit.test']);
  });
});

describe('M139a resource name URLs', () => {
  it('accepts localhost names for resources and authorization servers', () => {
    const result = compileResourceServer(
      {
        resource: 'http://acme.localhost:3000',
        authorizationServers: ['http://idp.localhost:4000'],
      },
      [],
    );
    expect(JSON.parse(result.body)).toMatchObject({
      resource: 'http://acme.localhost:3000',
      authorization_servers: ['http://idp.localhost:4000'],
    });
    expect(() => compileResourceServer({ resource: 'http://acme.example' }, [])).toThrow();
  });
});

describe('M143l resourceHosts (per-host resource and audience)', () => {
  const FIXED = 'https://base.test/mcp';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Counts document builds without counting predicate calls: the builder is
   * the only place that re-parses the compiled fixed body, so a spy on
   * `JSON.parse` filtered by that exact string counts builds (D21).
   */
  function buildCounter(compiledBody: string): { count: () => number } {
    const parse = vi.spyOn(JSON, 'parse');
    return {
      count: () => parse.mock.calls.filter(([text]) => text === compiledBody).length,
    };
  }

  /** A minimal request context carrying a `requestOriginOf`-shaped state entry. */
  function ctxWith(origin: RequestOrigin | undefined, url: string): IRequestContext {
    const state = new Map<string, unknown>();
    if (origin !== undefined) {
      state.set('http-security-plugin:request-origin', {
        protocol: origin.protocol,
        host: origin.host,
      });
    }
    const request = {
      method: 'GET',
      url,
      path: new URL(url).pathname,
      headers: new Headers(),
    } as unknown as IRequest;
    return {
      id: 'test',
      request,
      response: {} as IRequestContext['response'],
      services: {} as IRequestContext['services'],
      params: {},
      query: {},
      state,
      startTime: 0,
      signal: new AbortController().signal,
    };
  }

  const origin = (protocol: 'http' | 'https', host: string): RequestOrigin => ({
    protocol,
    host,
    origin: `${protocol}://${host}`,
  });

  // The substituted resource is read through the member the code actually uses
  // (`documentFor`): the document's `resource` field.
  const resourceOf = (
    hosts: ReturnType<typeof createResourceHosts>,
    ctx: IRequestContext,
  ): string => (JSON.parse(hosts.documentFor(ctx)) as { resource: string }).resource;

  it('resourceHosts unset keeps the fixed value for every request', () => {
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      undefined,
      (message) => messages.push(message),
    );
    const ctx = ctxWith(undefined, 'https://acme.test/mcp');
    // The unset surface answers every accessor with the fixed value.
    expect(hosts.documentFor(ctx)).toBe(compileResourceServer({ resource: FIXED }, []).body);
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
    hosts.recordExtraAudienceFor(ctx);
    expect(extraAudienceOf(ctx.request)).toBeUndefined();
    expect(hosts.metadataUrlFor(ctx)).toBe(
      'https://base.test/.well-known/oauth-protected-resource/mcp',
    );
  });

  it('records the extra audience from the proxy-aware origin, not the request URL', () => {
    // The request URL is plain http on the tenant host, but http-security
    // published an https origin (a TLS-terminating proxy). The audience must
    // follow the published origin, so the token `aud` the challenge and
    // metadata name is the one accepted (review H2).
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      (o) => o.origin === 'https://acme.test',
      (message) => messages.push(message),
    );
    const ctx = ctxWith(origin('https', 'acme.test'), 'http://acme.test/mcp');
    hosts.recordExtraAudienceFor(ctx);
    expect(extraAudienceOf(ctx.request)).toBe('https://acme.test/mcp');

    // A host the predicate does not accept records no extra audience.
    const rejected = ctxWith(origin('https', 'other.test'), 'http://other.test/mcp');
    hosts.recordExtraAudienceFor(rejected);
    expect(extraAudienceOf(rejected.request)).toBeUndefined();
  });

  it('set + predicate true + a different origin substitutes the origin, path unchanged', () => {
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      (o) => o.origin === 'https://acme.test',
      (message) => messages.push(message),
    );
    expect(resourceOf(hosts, ctxWith(origin('https', 'acme.test'), 'https://acme.test/mcp'))).toBe(
      'https://acme.test/mcp',
    );
  });

  it('runs the predicate on every request and reuses only the built document', () => {
    const compiled = compileResourceServer({ resource: FIXED }, []);
    const builds = buildCounter(compiled.body);
    let calls = 0;
    const hosts = createResourceHosts(
      compiled,
      () => {
        calls += 1;
        return true;
      },
      (message) => messages.push(message),
    );
    const ctx = ctxWith(origin('https', 'acme.test'), 'https://acme.test/mcp');
    const first = hosts.documentFor(ctx);
    const second = hosts.documentFor(ctx);
    const third = hosts.documentFor(ctx);
    // D21: the predicate runs before the cache on every request.
    expect(calls).toBe(3);
    expect(first).toBe(second);
    expect(second).toBe(third);
    // The cache holds the document, not the predicate's answer.
    expect(builds.count()).toBe(1);
  });

  it('revokes a host on its next request: removing it from the set falls back to the fixed value', () => {
    const accepted = new Set(['https://acme.test']);
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      (o) => accepted.has(o.origin),
      (message) => messages.push(message),
    );
    const ctx = ctxWith(origin('https', 'acme.test'), 'https://acme.test/mcp');
    expect(resourceOf(hosts, ctx)).toBe('https://acme.test/mcp');
    accepted.delete('https://acme.test');
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
  });

  it('treats a predicate result other than true (a Promise) as false and warns once (D23)', () => {
    messages.length = 0;
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      // An async lookup cast past the type: a Promise is truthy, never `true`.
      (() => Promise.resolve(true)) as unknown as (o: RequestOrigin) => boolean,
      (message) => messages.push(message),
    );
    const ctx = ctxWith(origin('https', 'acme.test'), 'https://acme.test/mcp');
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
    const nonBoolean = messages.filter((m) => m.includes('must return a boolean'));
    expect(nonBoolean).toHaveLength(1);
  });

  it('swallows a rejecting Promise from the predicate: no unhandled rejection, fixed value (D23)', async () => {
    messages.length = 0;
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      // An async lookup whose backend is down: the Promise rejects.
      (() => Promise.reject(new Error('db down'))) as unknown as (o: RequestOrigin) => boolean,
      (message) => messages.push(message),
    );
    const ctx = ctxWith(origin('https', 'acme.test'), 'https://acme.test/mcp');
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
    // Let the rejection settle: an unhandled one fails this test run.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(messages.filter((m) => m.includes('must return a boolean'))).toHaveLength(1);
  });

  it('never calls the predicate for the base host', () => {
    let calls = 0;
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      () => {
        calls += 1;
        return true;
      },
      (message) => messages.push(message),
    );
    const ctx = ctxWith(origin('https', 'base.test'), 'https://base.test/mcp');
    expect(hosts.documentFor(ctx)).toBe(compileResourceServer({ resource: FIXED }, []).body);
    hosts.metadataUrlFor(ctx);
    hosts.recordExtraAudienceFor(ctx);
    expect(calls).toBe(0);
  });

  it('predicate false keeps the fixed value without warning', () => {
    messages.length = 0;
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      () => false,
      (message) => messages.push(message),
    );
    expect(resourceOf(hosts, ctxWith(origin('https', 'acme.test'), 'https://acme.test/mcp'))).toBe(
      FIXED,
    );
    expect(messages).toHaveLength(0);
  });

  it('a predicate that throws is treated as false and warns once', () => {
    messages.length = 0;
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      () => {
        throw new Error('boom');
      },
      (message) => messages.push(message),
    );
    const ctx = ctxWith(origin('https', 'acme.test'), 'https://acme.test/mcp');
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
    const warns = messages.filter((m) => m.includes('resourceHosts'));
    expect(warns).toHaveLength(1);
  });

  it('a substituted URL failing isAcceptableUrl uses the fixed value and warns once per origin', () => {
    // `http://acme.test` is not a localhost name, so the substituted resource is
    // refused; the request falls back to the fixed value.
    messages.length = 0;
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      (o) => o.origin === 'http://acme.test',
      (message) => messages.push(message),
    );
    const ctx = ctxWith(origin('http', 'acme.test'), 'http://acme.test/mcp');
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
    expect(resourceOf(hosts, ctx)).toBe(FIXED);
    const warns = messages.filter((m) => m.includes('resourceHosts'));
    expect(warns).toHaveLength(1);
  });

  it('the per-origin document cache is bounded (LRU, 1,000), proved by document builds', () => {
    const compiled = compileResourceServer({ resource: FIXED }, []);
    const builds = buildCounter(compiled.body);
    const hosts = createResourceHosts(
      compiled,
      () => true,
      (message) => messages.push(message),
    );
    // Fill the cache with 1,000 distinct origins.
    for (let i = 0; i < 1000; i += 1) {
      const o = origin('https', `h${i}.test`);
      hosts.documentFor(ctxWith(o, `${o.origin}/mcp`));
    }
    expect(builds.count()).toBe(1000);
    // A 1,001st origin evicts the least-recently-used one (h0.test).
    const fresh = origin('https', 'h1000.test');
    expect(resourceOf(hosts, ctxWith(fresh, `${fresh.origin}/mcp`))).toBe('https://h1000.test/mcp');
    expect(builds.count()).toBe(1001);
    // Re-requesting the evicted origin rebuilds its document: an unbounded map
    // would keep h0.test cached and never build it again.
    hosts.documentFor(ctxWith(origin('https', 'h0.test'), 'https://h0.test/mcp'));
    expect(builds.count()).toBe(1002);
    // An origin still cached is NOT built again.
    hosts.documentFor(ctxWith(origin('https', 'h500.test'), 'https://h500.test/mcp'));
    expect(builds.count()).toBe(1002);
  });

  it('warns once per origin, evicting like the document cache (review M1)', () => {
    messages.length = 0;
    const hosts = createResourceHosts(
      compileResourceServer({ resource: FIXED }, []),
      // Accept every `http://tN.test` host: the substituted resource is not
      // acceptable (not https, not a localhost name), so each one warns.
      (o) => o.protocol === 'http' && o.host.endsWith('.test'),
      (message) => messages.push(message),
    );
    // Warn on 1,001 distinct bad origins.
    for (let i = 0; i < 1001; i += 1) {
      const o = origin('http', `t${i}.test`);
      hosts.documentFor(ctxWith(o, `${o.origin}/mcp`));
    }
    const warns = messages.filter((m) => m.includes('resourceHosts'));
    expect(warns).toHaveLength(1001);
    // A fresh origin warns too: the cap evicts the least-recently-used origin
    // rather than dropping the new one.
    const fresh = origin('http', 'tfresh.test');
    hosts.documentFor(ctxWith(fresh, `${fresh.origin}/mcp`));
    const after = messages.filter((m) => m.includes('resourceHosts'));
    expect(after.some((m) => m.includes('tfresh.test'))).toBe(true);
    // The bound is real: `t0.test` was evicted, so it warns again, while a
    // retained origin does not. An unbounded set would fail the first check.
    const count = () => messages.filter((m) => m.includes('resourceHosts')).length;
    const before = count();
    const evicted = origin('http', 't0.test');
    hosts.documentFor(ctxWith(evicted, `${evicted.origin}/mcp`));
    expect(count()).toBe(before + 1);
    const retained = origin('http', 't1000.test');
    hosts.documentFor(ctxWith(retained, `${retained.origin}/mcp`));
    expect(count()).toBe(before + 1);
  });

  it('refuses a resource whose prefix is not its authority (review)', () => {
    expect(() => compileResourceServer({ resource: 'https:///base.test/mcp' }, [])).toThrow(
      /must start with its scheme and host/,
    );
    // A single slash is refused too (by this check or the URL check before it).
    expect(() => compileResourceServer({ resource: 'https:/base.test/mcp' }, [])).toThrow(
      /auth-plugin: resourceServer/,
    );
    expect(() =>
      compileResourceServer({ resource: 'https://BASE.test:443/mcp' }, []),
    ).not.toThrow();
  });

  it('substitutes a host carrying `$` replacement patterns literally (audit R1)', () => {
    // `$&`, `` $` `` and `$'` are legal in a URL host. Expanded as a string
    // replacement they turned `` acme$`.test `` into `acme.test`, so a token
    // for one tenant host was accepted on another.
    for (const host of ['acme$`.test', "x$'.test", 'x$&.test', 'x$$.test']) {
      const hosts = createResourceHosts(
        compileResourceServer({ resource: 'https://base.test/mcp' }, []),
        () => true,
        (message) => messages.push(message),
      );
      const ctx = ctxWith(origin('https', host), `https://acme.test/mcp`);
      expect(resourceOf(hosts, ctx), host).toBe(`https://${host}/mcp`);
    }
  });

  it('replaces only the origin of the configured resource (review: no invented path)', () => {
    for (const [resource, expected] of [
      ['https://base.test', 'https://acme.test'],
      ['https://base.test/', 'https://acme.test/'],
      ['https://base.test/mcp', 'https://acme.test/mcp'],
      ['https://base.test:8443/a/b', 'https://acme.test/a/b'],
    ] as const) {
      const hosts = createResourceHosts(
        compileResourceServer({ resource }, []),
        () => true,
        (message) => messages.push(message),
      );
      const ctx = ctxWith(origin('https', 'acme.test'), 'https://acme.test/x');
      expect(resourceOf(hosts, ctx), resource).toBe(expected);
    }
  });
});
