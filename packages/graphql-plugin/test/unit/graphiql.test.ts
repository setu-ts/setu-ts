/**
 * Tests for graphiql.ts
 */

import { describe, expect, it } from 'vitest';
import { graphiqlHtml, nonceAttribute } from '../../src/ui/graphiql.ts';

describe('graphiqlHtml', () => {
  it('generates HTML with endpoint', () => {
    const html = graphiqlHtml({ endpoint: '/graphql' });

    expect(html).toContain('<title>GraphiQL</title>');
    expect(html).toContain("url: '/graphql'");
    expect(html).toContain('GraphiQL.createFetcher');
  });

  it('uses custom title', () => {
    const html = graphiqlHtml({ endpoint: '/graphql', title: 'My GraphQL IDE' });

    expect(html).toContain('<title>My GraphQL IDE</title>');
  });

  it('escapes HTML in endpoint', () => {
    const html = graphiqlHtml({ endpoint: "/graphql' onclick='alert(1)'//" });

    expect(html).not.toContain("onclick='alert(1)'");
    expect(html).toContain('&#039;');
  });

  it('escapes HTML in title', () => {
    const html = graphiqlHtml({ endpoint: '/graphql', title: '<script>alert(1)</script>' });

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('<script>');
  });

  // Hashes computed from the files unpkg serves at these URLs, which match the
  // files in the npm tarballs of the same versions byte for byte.
  const PINNED_FILES: readonly { tag: 'script' | 'link'; url: string; integrity: string }[] = [
    {
      tag: 'script',
      url: 'https://unpkg.com/react@18.3.1/umd/react.production.min.js',
      integrity: 'sha384-DGyLxAyjq0f9SPpVevD6IgztCFlnMF6oW/XQGmfe+IsZ8TqEiDrcHkMLKI6fiB/Z',
    },
    {
      tag: 'script',
      url: 'https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js',
      integrity: 'sha384-gTGxhz21lVGYNMcdJOyq01Edg0jhn/c22nsx0kyqP0TxaV5WVdsSH1fSDUf5YJj1',
    },
    {
      tag: 'link',
      url: 'https://unpkg.com/graphiql@4.1.2/graphiql.min.css',
      integrity: 'sha384-1el1QShFBnnXTx9x/Cprg82hZWKt0ry29OAYIXt05swbi0KcZDFoj0CWguMpopJr',
    },
    {
      tag: 'script',
      url: 'https://unpkg.com/graphiql@4.1.2/graphiql.min.js',
      integrity: 'sha384-9XdHu7ajgGJziD4J1zNBKQ842Q/+zZfDv+ib1eMhZWBH6hPAs806x+Jbcf0yNO6B',
    },
  ];

  it('loads exactly the pinned files, each with its integrity hash and CORS mode', () => {
    const html = graphiqlHtml({ endpoint: '/graphql' });
    const external = html.match(/<(script|link)\b[^>]*\b(src|href)="https:[^"]*"[^>]*>/g) ?? [];

    expect(external).toHaveLength(PINNED_FILES.length);
    PINNED_FILES.forEach((file, index) => {
      const tag = external[index] ?? '';
      const attribute = file.tag === 'link' ? 'href' : 'src';
      expect(tag.startsWith(`<${file.tag}`)).toBe(true);
      expect(tag).toContain(` ${attribute}="${file.url}"`);
      expect(tag).toContain(` integrity="${file.integrity}"`);
      expect(tag).toContain(' crossorigin="anonymous"');
    });
  });

  it('writes an escaped nonce on every script, style and stylesheet link', () => {
    const html = graphiqlHtml({ endpoint: '/graphql', nonce: 'a"b' });
    const tags = html.match(/<(script|style|link)\b[^>]*>/g) ?? [];
    expect(tags).toHaveLength(7);
    for (const tag of tags) expect(tag).toContain(' nonce="a&quot;b"');
    expect(nonceAttribute(undefined)).toBe('');
  });

  it('keeps an endpoint or title holding the nonce marker literal', () => {
    const html = graphiqlHtml({
      endpoint: '/__NONCE__/graphql',
      title: 'a __NONCE__ b',
      nonce: 'n',
    });
    expect(html).toContain("url: '/__NONCE__/graphql'");
    expect(html).toContain('<title>a __NONCE__ b</title>');
    expect(html.match(/ nonce="n"/g)).toHaveLength(7);
    expect(graphiqlHtml({ endpoint: '/__NONCE__/graphql' })).toContain("url: '/__NONCE__/graphql'");
  });

  it("hands the script's nonce to GraphiQL's run-time styles before the bundle loads", () => {
    const html = graphiqlHtml({ endpoint: '/graphql', nonce: 'n' });
    const handOff = html.indexOf('window.__webpack_nonce__ = ');
    expect(handOff).toBeGreaterThan(-1);
    expect(handOff).toBeLessThan(html.indexOf('graphiql@4.1.2/graphiql.min.js'));
  });
});
