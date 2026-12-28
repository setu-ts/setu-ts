/**
 * Swagger UI HTML generator.
 *
 * Serves self-hosted assets by default, or pinned external assets with SRI.
 *
 * @module
 */
import { describeValueKind, optionChecks } from '@setu-ts/common';

import { checks, checkObjects, checkString, requireString } from '../generators/read-options.ts';
import { createIdempotencyKeyPlugin } from './swagger-idempotency-key.ts';
import { createCsrfRequestInterceptor } from './swagger-interceptor.ts';

/**
 * Swagger UI asset delivery. Self-hosting requires swagger-ui-dist and runtime.fs;
 * CDN and baseUrl modes serve the pinned 5.33.3 files with integrity checks.
 * @since 0.10.0
 */
export type SwaggerOptions = {
  /** Defaults to 'self'. A custom base must serve the pinned, unmodified files. */
  readonly assets?: 'self' | 'cdn' | { readonly baseUrl: string };
  /**
   * The document name to load first in the spec selector. Must name a
   * registered document (refused at construction) or be the implicit
   * `'default'` whole document.
   * @since 0.14.0
   */
  readonly primary?: string;
  /**
   * Persists the Swagger UI Authorize credentials in `localStorage` across
   * reloads. Default `false`, passed through to the page.
   * @since 0.14.0
   */
  readonly persistAuthorization?: boolean;
};

/** Fixed asset inventory; no request path is ever used as a filesystem path. */
export const SWAGGER_ASSETS = [
  {
    file: 'swagger-ui.css',
    contentType: 'text/css; charset=utf-8',
    integrity: 'sha384-Ov4/wv3j2bmct8cDc5X4ngJZohVPzEmc6uDPH8WeljUxO5vtoykvMEfbu9Vh6RaW',
  },
  {
    file: 'swagger-ui-bundle.js',
    contentType: 'application/javascript; charset=utf-8',
    integrity: 'sha384-h00llMzD1afyNow1pDmnZKlHsUZgp9KE9HXLFXF2CvbwsBY0+WBO4f75SfGwvM4K',
  },
  {
    file: 'swagger-ui-standalone-preset.js',
    contentType: 'application/javascript; charset=utf-8',
    integrity: 'sha384-My2aDM4r2Mbm3ybHcubKm9O9U8FEjvF/O5nGvE9YK5dzqOTbWEKa79RPJ1krdMaF',
  },
] as const;

/** Refuses a `swagger` value that is neither a boolean nor an options object. */
function requireSwaggerOptions(swagger: SwaggerOptions): void {
  optionChecks('openapi-plugin', {
    error: (message) => new TypeError(`${message} Or use true or false.`),
  }).required.object('swagger', swagger);
}

/** Resolves and validates delivery options at plugin construction. @internal */
export function resolveSwaggerAssets(
  swagger: boolean | SwaggerOptions,
): NonNullable<SwaggerOptions['assets']> {
  if (typeof swagger !== 'boolean') requireSwaggerOptions(swagger);
  const assets =
    typeof swagger === 'boolean' || swagger.assets === undefined ? 'self' : swagger.assets;
  if (assets === 'self' || assets === 'cdn') return assets;
  if (typeof assets === 'object' && assets !== null && typeof assets.baseUrl === 'string') {
    const base = assets.baseUrl;
    const trimmed = base.replace(/\/+$/, '');
    // Printable ASCII without a backslash, `?` or `#`: a browser resolves
    // `/\host` to another host, `new URL()` silently trims whitespace that the
    // emitted attribute would still carry, and the file names are appended to
    // the base, so a query or fragment would swallow them.
    if (/^[\x21-\x22\x24-\x3e\x40-\x5b\x5d-\x7e]+$/.test(base)) {
      if (/^\/(?!\/)/.test(base)) return { baseUrl: trimmed };
      try {
        const url = new URL(base);
        // Only a base that is already its own serialization: what the
        // validator saw is exactly what the browser will request.
        // Credentials are refused: the base is written into a public page.
        if (
          (url.protocol === 'https:' || url.protocol === 'http:') &&
          url.username === '' &&
          url.password === '' &&
          url.href.replace(/\/+$/, '') === trimmed
        )
          return { baseUrl: trimmed };
      } catch {
        // Report the fixed configuration error below without echoing input.
      }
    }
  }
  throw new TypeError(
    'OpenApiPlugin swagger.assets must be self, cdn, or { baseUrl } with an absolute HTTP(S) URL ' +
      `or / path, without credentials, query or fragment; received ${describeValueKind(assets)}.`,
  );
}

/**
 * Options for Swagger UI HTML generation. On Execute, the page supplies a fresh key for an empty
 * required header marked with `x-setu-idempotency-key: true`.
 *
 * @since 0.1.0
 */
export interface SwaggerUiOptions {
  /** Asset delivery mode, defaulting to self-hosting. @since 0.10.0 */
  readonly assets?: SwaggerOptions['assets'];
  /** Self-hosted route prefix. Defaults to '/docs'. @since 0.10.0 */
  readonly endpoint?: string;
  /** The URL of the OpenAPI spec JSON. */
  readonly specUrl: string;
  /** The title of the page. */
  readonly title?: string;
  /**
   * The plugin's form-CSRF token route. When set, the page installs a request interceptor that
   * sends the token on same-origin unsafe Try-it-out calls.
   * @since 0.14.0
   */
  readonly csrfTokenUrl?: string;
  /**
   * The specs to list in the Swagger UI spec selector, in order. When set,
   * the page uses `urls` (and drops the single `url`); when absent the page
   * is byte-identical to the single-spec page.
   * @since 0.14.0
   */
  readonly urls?: readonly { readonly name: string; readonly url: string }[];
  /**
   * The name of the spec to load first. Set through the flat
   * `urls.primaryName` config key, which Swagger UI's config merge re-attaches
   * onto the `urls` array.
   * @since 0.14.0
   */
  readonly primaryName?: string;
  /**
   * Persists the Authorize credentials in `localStorage` across reloads.
   * Emitted only when `true`.
   * @since 0.14.0
   */
  readonly persistAuthorization?: boolean;
  /**
   * A Content-Security-Policy nonce written as `nonce="…"` on every `<script>`,
   * `<style>` and stylesheet `<link>` the page emits. The plugin's `/docs`
   * route passes the request's `cspNonceOf(ctx)`.
   * @since 0.14.0
   */
  readonly nonce?: string;
}

/**
 * Cached HTML template (built once at module load).
 *
 * @since 0.1.0
 */
const HTML_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>API Documentation</title>
  <link__NONCE__
    rel="stylesheet"
    __CSS_ASSET__
  />
  <style__NONCE__>
    body {
      margin: 0;
      padding: 0;
    }
    #swagger-ui {
      max-width: 1460px;
      margin: 0 auto;
    }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script__NONCE__ __BUNDLE_ASSET__></script>
  <script__NONCE__ __PRESET_ASSET__></script>
  <script__NONCE__>
    window.onload = function () {
      window.ui = SwaggerUIBundle({
        __SPEC_URLS__
        dom_id: "#swagger-ui",
        deepLinking: true,
        presets: [
          SwaggerUIBundle.presets.apis,
          SwaggerUIStandalonePreset,
        ],
        layout: "StandaloneLayout",__PLUGINS____INTERCEPTOR__
      });
    };
  </script>
</body>
</html>
`;
/** The title element and every marker in {@linkcode HTML_TEMPLATE}, matched in one pass. */
const TEMPLATE_SLOTS =
  /<title>.*?<\/title>|__(?:SPEC_URLS|CSS_ASSET|BUNDLE_ASSET|PRESET_ASSET|PLUGINS|INTERCEPTOR)__/g;

const AMP_ENTITY = '&amp;';
const LT_ENTITY = '&lt;';
const GT_ENTITY = '&gt;';
const QUOT_ENTITY = '&quot;';
const APOS_ENTITY = '&apos;';

/**
 * HTML-escapes a string for safe embedding in HTML.
 *
 * @param str - The string to escape
 * @returns The escaped string
 */
function htmlEscape(str: string): string {
  let result = '';
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (char === '&') {
      result += AMP_ENTITY;
    } else if (char === '<') {
      result += LT_ENTITY;
    } else if (char === '>') {
      result += GT_ENTITY;
    } else if (char === '"') {
      result += QUOT_ENTITY;
    } else if (char === '\x27') {
      result += APOS_ENTITY;
    } else {
      result += char;
    }
  }
  return result;
}

/**
 * Generates the Swagger UI HTML page. With `nonce`, every `<script>`,
 * `<style>` and stylesheet `<link>` carries it. On Execute, the page supplies a fresh key for an
 * empty required header marked with `x-setu-idempotency-key: true`.
 *
 * @param options - Options for the UI
 * @returns The complete HTML document
 * @throws {TypeError} If an option has the wrong type, or the asset mode or custom base URL is invalid
 * @since 0.1.0
 */
export function swaggerUiHtml(options: SwaggerUiOptions | string): string {
  return swaggerUiPageParts(options).join(
    nonceAttribute(typeof options === 'string' ? undefined : options.nonce),
  );
}

/**
 * The ` nonce="…"` attribute joined between the page's parts, escaped, or
 * `''` without a nonce.
 *
 * @param nonce - The request's CSP nonce
 * @returns The attribute text
 * @internal
 */
export function nonceAttribute(nonce: string | undefined): string {
  return nonce === undefined ? '' : ` nonce="${htmlEscape(nonce)}"`;
}

/**
 * The page split at each nonce attribute site, so a route can build it once
 * and join the request's ` nonce="…"` (or nothing) per request.
 *
 * @param options - Options for the UI; any `nonce` is ignored
 * @returns The literal segments between the nonce sites
 * @throws {TypeError} If an option has the wrong type, or the asset mode or custom base URL is invalid
 * @internal
 */
export function swaggerUiPageParts(options: SwaggerUiOptions | string): readonly string[] {
  if (typeof options !== 'string') checkPageOptions(options);
  const assets = resolveSwaggerAssets(
    typeof options === 'string'
      ? true
      : { ...(options.assets === undefined ? {} : { assets: options.assets }) },
  );
  const endpoint = typeof options === 'string' ? '/docs' : (options.endpoint ?? '/docs');
  const baseUrl =
    assets === 'self'
      ? endpoint.replace(/\/+$/, '')
      : assets === 'cdn'
        ? 'https://unpkg.com/swagger-ui-dist@5.33.3'
        : assets.baseUrl;
  const attributes = SWAGGER_ASSETS.map(
    (asset, i) =>
      `${i === 0 ? 'href' : 'src'}="${htmlEscape(`${baseUrl}/${asset.file}`)}"` +
      (assets === 'self' ? '' : ` integrity="${asset.integrity}" crossorigin="anonymous"`),
  );
  const specUrl = typeof options === 'string' ? options : options.specUrl;
  const title =
    typeof options === 'string' ? 'API Documentation' : (options.title ?? 'API Documentation');

  // Escape both title and specUrl to prevent XSS via malicious input
  const escapedTitle = htmlEscape(title);
  const interceptor = interceptorOption(
    typeof options === 'string' ? undefined : options.csrfTokenUrl,
  );
  const specUrls = specUrlsOption(
    specUrl,
    typeof options === 'string' ? undefined : options.urls,
    typeof options === 'string' ? undefined : options.primaryName,
    typeof options === 'string' ? undefined : options.persistAuthorization,
  );

  const fills: Readonly<Record<string, string>> = {
    __SPEC_URLS__: specUrls,
    __CSS_ASSET__: attributes[0]!,
    __BUNDLE_ASSET__: attributes[1]!,
    __PRESET_ASSET__: attributes[2]!,
    __PLUGINS__: `\n        plugins: [(${createIdempotencyKeyPlugin.toString()})(window)],`,
    __INTERCEPTOR__: interceptor,
  };
  // The template is split at its nonce sites first, then each part filled in
  // one pass: an inserted value (a title reading `__SPEC_URLS__` or
  // `__NONCE__`, say) is never scanned again, so it stays literal text rather
  // than receiving a later marker's value or a nonce. A function replacement
  // also keeps `$&`, `$1`… in a value from being read as replacement patterns.
  return HTML_TEMPLATE.split('__NONCE__').map((part) =>
    part.replace(TEMPLATE_SLOTS, (slot) =>
      slot.startsWith('<title>') ? `<title>${escapedTitle}</title>` : fills[slot]!,
    ),
  );
}

/** Checks the page's options; `assets` is checked where it is resolved. */
function checkPageOptions(options: SwaggerUiOptions): void {
  checks.required.object('options', options);
  requireString('specUrl', options.specUrl);
  checkString('title', options.title);
  checks.path('endpoint', options.endpoint);
  checkString('csrfTokenUrl', options.csrfTokenUrl);
  checkString('nonce', options.nonce);
  checkString('primaryName', options.primaryName);
  checks.boolean('persistAuthorization', options.persistAuthorization);
  checkObjects('urls', options.urls, (name, entry) => {
    requireString(`${name}.name`, entry.name);
    requireString(`${name}.url`, entry.url);
  });
}

/**
 * JSON-encodes a string with `<` escaped, so the value cannot close the
 * script element. (`specUrl` itself is HTML-escaped, not JSON-encoded.)
 */
function escapeJson(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/**
 * The spec-selection option lines for the page. Every returned line ends with
 * a comma, so the template splices it directly before `dom_id`.
 *
 * The flat `"urls.primaryName": "…"` key (Swagger UI's config merge re-attaches
 * it onto the `urls` array, which the spec selector reads as `urls.primaryName`)
 * and `persistAuthorization: true` are emitted on both arms, so a single-document
 * app still carries them. The `urls` array and `primaryName` are JSON-escaped
 * with `<` escaped, so they cannot close the script element.
 *
 * With `urls` set: `urls: [ … ]` (the spec selector). Without: `url:
 * "<htmlEscape(specUrl)>"` — the single-spec line, byte-identical to today when
 * neither option is set (the template's own quotes wrap the htmlEscape value).
 */
function specUrlsOption(
  specUrl: string,
  urls: readonly { readonly name: string; readonly url: string }[] | undefined,
  primaryName: string | undefined,
  persistAuthorization: boolean | undefined,
): string {
  const primary =
    primaryName === undefined ? '' : `\n        "urls.primaryName": ${escapeJson(primaryName)},`;
  const persist = persistAuthorization === true ? '\n        persistAuthorization: true,' : '';
  if (urls === undefined) {
    return `url: "${htmlEscape(specUrl)}",${primary}${persist}`;
  }
  const escapedUrls = JSON.stringify(urls).replace(/</g, '\\u003c');
  return `urls: ${escapedUrls},${primary}${persist}`;
}

/**
 * The `requestInterceptor` option line for the page, or `''` without a token route. The URL is
 * JSON-encoded with `<` escaped, so it cannot close the script element.
 */
function interceptorOption(tokenUrl: string | undefined): string {
  if (tokenUrl === undefined) {
    return '';
  }
  const url = JSON.stringify(tokenUrl).replace(/</g, '\\u003c');
  return `\n        requestInterceptor: (${createCsrfRequestInterceptor.toString()})(${url}, window),`;
}
