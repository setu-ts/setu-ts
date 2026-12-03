/**
 * GraphiQL UI — serve an interactive GraphQL IDE.
 *
 * @module
 */

/**
 * Escape an HTML string.
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&' + 'amp;')
    .replace(/</g, '&' + 'lt;')
    .replace(/>/g, '&' + 'gt;')
    .replace(/"/g, '&' + 'quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Options for producing the GraphiQL page.
 */
export interface GraphiQLOptions {
  endpoint: string;
  title?: string;
  /**
   * A Content-Security-Policy nonce written as `nonce="…"` on every `<script>`,
   * `<style>` and stylesheet `<link>`. The handler passes the request's
   * `cspNonceOf(ctx)`. The page loads pinned files from unpkg.com, each with
   * a SHA-384 `integrity` hash. The nonce alone admits the scripts; never add
   * `https://unpkg.com` to `script-src`, which would admit any unpkg package on
   * every page. The stylesheet needs the style nonce or `https://unpkg.com` in
   * `style-src`, and its `data:` fonts and images need `data:` in `font-src`
   * and `img-src`.
   * @since 0.14.0
   */
  nonce?: string;
}

/**
 * Generate a GraphiQL HTML page. With `nonce`, every `<script>`, `<style>`
 * and stylesheet `<link>` carries it.
 *
 * The page loads `graphiql@4.1.2` with `react` and `react-dom@18.3.1` from
 * unpkg.com, each with a SHA-384 `integrity` hash, so the browser refuses a
 * file that differs from the published one. 4.1.2 is the last stable
 * GraphiQL release with a browser (UMD) build: no stable 5.x or 6.x release
 * publishes `graphiql.min.js`.
 *
 * @param options - The options
 * @returns An HTML string
 */
export function graphiqlHtml(options: GraphiQLOptions): string {
  return graphiqlPageParts(options).join(nonceAttribute(options.nonce));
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
  return nonce === undefined ? '' : ` nonce="${escapeHtml(nonce)}"`;
}

/**
 * The page split at each nonce attribute site, so the handler can build it
 * once and join the request's ` nonce="…"` (or nothing) per request.
 *
 * @param options - The options; any `nonce` is ignored
 * @returns The literal segments between the nonce sites
 * @internal
 */
export function graphiqlPageParts(options: GraphiQLOptions): readonly string[] {
  const endpoint = escapeHtml(options.endpoint);
  const title = escapeHtml(options.title ?? 'GraphiQL');

  return (
    `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>__TITLE__</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style__NONCE__>
    body { margin: 0; padding: 0; height: 100vh; overflow: hidden; }
    #root { height: 100vh; }
  </style>
  <script__NONCE__ crossorigin="anonymous" src="https://unpkg.com/react@18.3.1/umd/react.production.min.js" integrity="sha384-DGyLxAyjq0f9SPpVevD6IgztCFlnMF6oW/XQGmfe+IsZ8TqEiDrcHkMLKI6fiB/Z"></script>
  <script__NONCE__ crossorigin="anonymous" src="https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js" integrity="sha384-gTGxhz21lVGYNMcdJOyq01Edg0jhn/c22nsx0kyqP0TxaV5WVdsSH1fSDUf5YJj1"></script>
  <link__NONCE__ rel="stylesheet" crossorigin="anonymous" href="https://unpkg.com/graphiql@4.1.2/graphiql.min.css" integrity="sha384-1el1QShFBnnXTx9x/Cprg82hZWKt0ry29OAYIXt05swbi0KcZDFoj0CWguMpopJr" />
</head>
<body>
  <div id="root"></div>
  <script__NONCE__>
    // GraphiQL puts this nonce on the style elements it creates at run time.
    window.__webpack_nonce__ = (document.currentScript && document.currentScript.nonce) || undefined;
  </script>
  <script__NONCE__ crossorigin="anonymous" src="https://unpkg.com/graphiql@4.1.2/graphiql.min.js" integrity="sha384-9XdHu7ajgGJziD4J1zNBKQ842Q/+zZfDv+ib1eMhZWBH6hPAs806x+Jbcf0yNO6B"></script>
  <script__NONCE__>
    const fetcher = GraphiQL.createFetcher({ url: '__ENDPOINT__' });
    ReactDOM.createRoot(document.getElementById('root')).render(
      React.createElement(GraphiQL, { fetcher: fetcher })
    );
  </script>
</body>
</html>`
      .split('__NONCE__')
      // Filled after the split, in one pass: an endpoint or title holding
      // `__NONCE__` stays literal text and never becomes a nonce site.
      .map((part) =>
        part.replace(/__TITLE__|__ENDPOINT__/g, (slot) =>
          slot === '__TITLE__' ? title : endpoint,
        ),
      )
  );
}
