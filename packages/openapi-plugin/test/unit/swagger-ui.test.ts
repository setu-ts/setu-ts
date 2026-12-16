/**
 * Tests for Swagger UI HTML generator.
 *
 * @module
 */
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { createIdempotencyKeyPlugin } from '../../src/ui/swagger-idempotency-key.ts';
import { createCsrfRequestInterceptor } from '../../src/ui/swagger-interceptor.ts';
import { nonceAttribute, swaggerUiHtml } from '../../src/ui/swagger-ui.ts';

const PLUGIN_LINE = `plugins: [(${createIdempotencyKeyPlugin.toString()})(window)],`;

describe('swaggerUiHtml', () => {
  it('embeds the idempotency key plugin on every page, including with the CSRF interceptor', () => {
    const csrfPage = swaggerUiHtml({ specUrl: '/openapi.json', csrfTokenUrl: '/docs/csrf-token' });
    const pages = [
      swaggerUiHtml('/openapi.json'),
      swaggerUiHtml({ specUrl: '/openapi.json' }),
      swaggerUiHtml({
        specUrl: '/openapi.json',
        urls: [{ name: 'default', url: '/openapi.json' }],
      }),
      csrfPage,
    ];
    for (const html of pages) expect(html).toContain(PLUGIN_LINE);
    expect(csrfPage).toContain('requestInterceptor: (');
  });

  it('should generate HTML with spec URL', () => {
    const html = swaggerUiHtml('/openapi.json');

    expect(html).toContain('/openapi.json');
  });

  it('should include Swagger UI CDN script tags', () => {
    const html = swaggerUiHtml({ specUrl: '/openapi.json', assets: 'cdn' });

    expect(html).toContain('unpkg.com/swagger-ui-dist@5.33.3');
    expect(html).toContain('swagger-ui-bundle.js');
    expect(html).toContain('swagger-ui-standalone-preset.js');
  });

  it('should include Swagger UI CDN CSS link', () => {
    const html = swaggerUiHtml('/openapi.json');

    expect(html).toContain('swagger-ui.css');
  });

  it('should use custom spec URL when provided in options', () => {
    const html = swaggerUiHtml({
      specUrl: '/api/docs.json',
    });

    expect(html).toContain('/api/docs.json');
  });

  it('should use custom title when provided', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: 'My API Docs',
    });

    expect(html).toContain('<title>My API Docs</title>');
  });

  it('should use default title when not provided', () => {
    const html = swaggerUiHtml('/openapi.json');

    expect(html).toContain('<title>API Documentation</title>');
  });

  it('should produce different HTML for different spec URLs', () => {
    const html1 = swaggerUiHtml('/openapi.json');
    const html2 = swaggerUiHtml('/api/spec.json');

    expect(html1).not.toBe(html2);
    expect(html1).toContain('/openapi.json');
    expect(html2).toContain('/api/spec.json');
  });

  it('should include Swagger UI initialization script', () => {
    const html = swaggerUiHtml('/openapi.json');

    expect(html).toContain('SwaggerUIBundle');
    expect(html).toContain('dom_id: "#swagger-ui"');
    expect(html).toContain('deepLinking: true');
  });

  it('should include basic styling', () => {
    const html = swaggerUiHtml('/openapi.json');

    expect(html).toContain('#swagger-ui');
    expect(html).toContain('max-width: 1460px');
  });

  it('should escape ampersand characters', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: 'Test & Demo',
    });

    expect(html).toContain('Test ' + String.fromCharCode(38) + 'amp; Demo');
  });

  it('should escape less-than characters', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: 'Test <Demo>',
    });

    expect(html).toContain(
      'Test ' + String.fromCharCode(38) + 'lt;Demo' + String.fromCharCode(38) + 'gt;',
    );
  });

  it('should escape greater-than characters', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: 'Test >Demo<',
    });

    expect(html).toContain(
      'Test ' + String.fromCharCode(38) + 'gt;Demo' + String.fromCharCode(38) + 'lt;',
    );
  });

  it('should escape double quote characters', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: 'Test "Demo"',
    });

    expect(html).toContain(
      'Test ' + String.fromCharCode(38) + 'quot;Demo' + String.fromCharCode(38) + 'quot;',
    );
  });

  it('should escape single quote characters', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: "Test 'Demo'",
    });

    expect(html).toContain(
      'Test ' + String.fromCharCode(38) + 'apos;Demo' + String.fromCharCode(38) + 'apos;',
    );
  });

  it('should escape multiple special characters', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: '<script>alert("XSS")</script>',
    });

    expect(html).toContain(
      String.fromCharCode(38) +
        'lt;script' +
        String.fromCharCode(38) +
        'gt;alert(' +
        String.fromCharCode(38) +
        'quot;XSS' +
        String.fromCharCode(38) +
        'quot;)' +
        String.fromCharCode(38) +
        'lt;/script' +
        String.fromCharCode(38) +
        'gt;',
    );
  });

  it('should escape ampersand in spec URL', () => {
    const html = swaggerUiHtml({
      specUrl: '/api/spec.json?foo=1&bar=2',
      title: 'Test',
    });

    expect(html).toContain('/api/spec.json?foo=1' + String.fromCharCode(38) + 'amp;bar=2');
  });

  it('should prevent XSS via malicious title input', () => {
    const maliciousTitle = '<script>alert("XSS")</script>';
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: maliciousTitle,
    });

    // The malicious script should be escaped, not executed
    expect(html).not.toContain('<script>alert("XSS")</script>');
    expect(html).toContain(String.fromCharCode(38) + 'lt;script' + String.fromCharCode(38) + 'gt;');
  });

  // N1 regression tests: $-patterns in replacement strings must not be interpreted
  it('should render $-patterns in title verbatim (not as .replace() backreferences)', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: 'Pricing: $1 plan & $2 plan',
    });

    // The escaped title preserves $1/$2 literally, & becomes &amp;
    expect(html).toContain('Pricing: $1 plan &amp; $2 plan');
    expect(html).toContain('<title>Pricing: $1 plan &amp; $2 plan</title>');
  });

  it('should render $& in title verbatim (not as .replace() whole-match reference)', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      title: 'Price: $&',
    });

    // $& is preserved literally, & becomes &amp;
    expect(html).toContain('Price: $&amp;');
    expect(html).toContain('<title>Price: $&amp;</title>');
  });

  it('keeps marker text in the title literal and fills every marker once', () => {
    const html = swaggerUiHtml({
      specUrl: '/__PLUGINS__/openapi.json',
      title: '__SPEC_URLS__ __CSS_ASSET__ __INTERCEPTOR__ __PLUGINS__',
      assets: 'cdn',
    });
    // The title holds the literal text, not the spec option or asset attributes.
    expect(html).toContain(
      '<title>__SPEC_URLS__ __CSS_ASSET__ __INTERCEPTOR__ __PLUGINS__</title>',
    );
    // Both user inputs keep their marker text. The template's plugin slot is filled.
    expect(html).toContain('url: "/__PLUGINS__/openapi.json",');
    expect(html).toContain(PLUGIN_LINE);
    expect(html).toContain('href="https://unpkg.com/swagger-ui-dist@5.33.3/swagger-ui.css"');
    const outsideInputs = html
      .replace(/<title>.*?<\/title>/, '')
      .replace('url: "/__PLUGINS__/openapi.json",', '');
    expect(outsideInputs).not.toMatch(
      /__(?:SPEC_URLS|CSS_ASSET|BUNDLE_ASSET|PRESET_ASSET|INTERCEPTOR|PLUGINS)__/,
    );
  });

  it('should render $-patterns in specUrl verbatim', () => {
    const html = swaggerUiHtml({
      specUrl: '/api/v1/$1/$2/spec.json',
      title: 'Test',
    });

    expect(html).toContain('/api/v1/$1/$2/spec.json');
  });

  it('should render $& (whole-match backreference) in specUrl without injection', () => {
    const html = swaggerUiHtml({
      specUrl: '/api/v1/$&/spec.json',
      title: 'Test',
    });

    // $& is preserved literally; & becomes &amp; via htmlEscape
    expect(html).toContain('/api/v1/$&amp;/spec.json');
    // The old string-replacement bug would corrupt $& into the matched substring (__SPEC_URL__)
    // Function replacement preserves it literally
    expect(html).not.toContain('__SPEC_URL__');
  });

  it('should render $` (pre-match backreference) in specUrl without injection', () => {
    const html = swaggerUiHtml({
      specUrl: '/api/v1/$`/spec.json',
      title: 'Test',
    });

    // $` is preserved literally; ` is not escaped by htmlEscape
    expect(html).toContain('/api/v1/$`/spec.json');
    expect(html).not.toContain('__SPEC_URL__');
  });

  it("should render $' (post-match backreference) in specUrl without injection", () => {
    const html = swaggerUiHtml({
      specUrl: "/api/v1/$'/spec.json",
      title: 'Test',
    });

    // $' is preserved literally; ' is not escaped by htmlEscape
    expect(html).toContain('/api/v1/$&apos;/spec.json');
    expect(html).not.toContain('__SPEC_URL__');
  });
});

describe('swaggerUiHtml CSRF interceptor', () => {
  it('embeds the interceptor and the token URL when a token route is given', () => {
    const html = swaggerUiHtml({ specUrl: '/openapi.json', csrfTokenUrl: '/docs/csrf-token' });
    expect(html).toContain('requestInterceptor: (');
    expect(html).toContain(createCsrfRequestInterceptor.toString());
    expect(html).toContain('("/docs/csrf-token", window)');
  });

  it('escapes < in the token URL so it cannot close the script element', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      csrfTokenUrl: '/d</script>/csrf-token',
    });
    expect(html).not.toContain('/d</script>');
    expect(html).toContain('\\u003c/script>');
  });

  it('embeds no interceptor without a token route', () => {
    expect(swaggerUiHtml({ specUrl: '/openapi.json' })).not.toContain('requestInterceptor');
    expect(swaggerUiHtml('/openapi.json')).not.toContain('requestInterceptor');
  });

  it.each(['cdn', 'self'] as const)(
    'writes an escaped nonce on every script, style and stylesheet link (%s assets)',
    (assets) => {
      const html = swaggerUiHtml({ specUrl: '/openapi.json', assets, nonce: 'a"b' });
      expect(html).toContain(PLUGIN_LINE);
      const tags = html.match(/<(script|style|link)\b[^>]*>/g) ?? [];
      expect(tags).toHaveLength(5);
      for (const tag of tags) expect(tag).toContain(' nonce="a&quot;b"');
    },
  );

  it('writes no nonce attribute without a nonce', () => {
    expect(swaggerUiHtml({ specUrl: '/openapi.json' })).not.toContain('nonce');
    expect(nonceAttribute(undefined)).toBe('');
  });
});

describe('swaggerUiHtml multi-document options (§3.6)', () => {
  it('emits the urls array when provided', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      urls: [
        { name: 'default', url: '/openapi.json' },
        { name: 'v1', url: '/openapi/v1.json' },
      ],
    });
    // The array is JSON-escaped exactly like specUrl is today.
    expect(html).toContain(
      'urls: [{"name":"default","url":"/openapi.json"},{"name":"v1","url":"/openapi/v1.json"}]',
    );
    // The single-spec `url:` line is NOT present when urls is provided.
    expect(html).not.toContain('url: ');
  });

  it('sets urls.primaryName when primaryName is provided', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      urls: [
        { name: 'default', url: '/openapi.json' },
        { name: 'v1', url: '/openapi/v1.json' },
      ],
      primaryName: 'v1',
    });
    // Swagger UI reads `primaryName` as a property of the `urls` array; the
    // page sets it through the flat `urls.primaryName` config key, which the
    // config merge re-attaches onto the array.
    expect(html).toContain('"urls.primaryName": "v1"');
    expect(html).toContain('urls: [');
  });

  it('does not set urls.primaryName when primaryName is absent', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      urls: [{ name: 'default', url: '/openapi.json' }],
    });
    expect(html).not.toContain('urls.primaryName');
  });

  it('emits persistAuthorization: true when set', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      urls: [{ name: 'default', url: '/openapi.json' }],
      persistAuthorization: true,
    });
    expect(html).toContain('persistAuthorization: true');
  });

  it('does not emit persistAuthorization when unset', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      urls: [{ name: 'default', url: '/openapi.json' }],
    });
    expect(html).not.toContain('persistAuthorization');
  });

  it('escapes a </script> in a urls name so it cannot close the script element', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      urls: [{ name: 'a</script>', url: '/openapi.json' }],
    });
    expect(html).not.toContain('a</script>');
    expect(html).toContain('\\u003c/script>');
  });

  it('escapes a </script> in the primaryName so it cannot close the script element', () => {
    const html = swaggerUiHtml({
      specUrl: '/openapi.json',
      urls: [{ name: 'default', url: '/openapi.json' }],
      primaryName: 'a</script>',
    });
    expect(html).not.toContain('a</script>');
    expect(html).toContain('\\u003c/script>');
  });

  it('keeps the page byte-identical to today when urls is absent', () => {
    const baseline = swaggerUiHtml({ specUrl: '/openapi.json' });
    // An app with no `documents` passes no multi-doc options; the legacy
    // string form and that call both produce the single-spec page.
    const stringPage = swaggerUiHtml('/openapi.json');
    expect(stringPage).toBe(baseline);
    expect(stringPage).toContain(PLUGIN_LINE);
    expect(baseline).toContain(PLUGIN_LINE);
    // The single-spec line is unchanged, and no multi-doc option leaks in.
    expect(baseline).toContain('url: "/openapi.json"');
    expect(baseline).not.toContain('urls:');
    expect(baseline).not.toContain('persistAuthorization');
  });
});

describe('swaggerUiHtml emitted script parses (§3.6, review round 1)', () => {
  /** The inline config script is the only `<script>` tag without attributes. */
  function inlineConfigScript(html: string): string {
    const match = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/);
    if (match === null) throw new Error('inline config script not found');
    return match[1];
  }

  /** Compiles the inline script and throws on a syntax error. */
  function parseScript(body: string): void {
    expect(body).toContain(PLUGIN_LINE);
    expect(() => new Script(body)).not.toThrow();
  }

  it('parses for a single document without an interceptor', () => {
    parseScript(inlineConfigScript(swaggerUiHtml({ specUrl: '/openapi.json' })));
  });

  it('parses for a single document with an interceptor', () => {
    parseScript(
      inlineConfigScript(
        swaggerUiHtml({ specUrl: '/openapi.json', csrfTokenUrl: '/docs/csrf-token' }),
      ),
    );
  });

  it('parses for urls without an interceptor', () => {
    parseScript(
      inlineConfigScript(
        swaggerUiHtml({
          specUrl: '/openapi.json',
          urls: [
            { name: 'default', url: '/openapi.json' },
            { name: 'v1', url: '/openapi/v1.json' },
          ],
        }),
      ),
    );
  });

  it('parses for urls with an interceptor', () => {
    parseScript(
      inlineConfigScript(
        swaggerUiHtml({
          specUrl: '/openapi.json',
          csrfTokenUrl: '/docs/csrf-token',
          urls: [
            { name: 'default', url: '/openapi.json' },
            { name: 'v1', url: '/openapi/v1.json' },
          ],
          primaryName: 'v1',
          persistAuthorization: true,
        }),
      ),
    );
  });

  it('carries persistAuthorization to the page with a single document', () => {
    const html = swaggerUiHtml({ specUrl: '/openapi.json', persistAuthorization: true });
    expect(html).toContain('persistAuthorization: true');
    parseScript(inlineConfigScript(html));
  });

  it('carries primaryName to the page with a single document', () => {
    const html = swaggerUiHtml({ specUrl: '/openapi.json', primaryName: 'default' });
    expect(html).toContain('"urls.primaryName": "default"');
    parseScript(inlineConfigScript(html));
  });
});
