/**
 * The documented WebAssembly and worker recipe for a nonce-based CSP, in real
 * Chromium: with `'wasm-unsafe-eval'` and `workerSrc` a page instantiates a
 * WebAssembly module and starts a worker with no violation; with the
 * template's policy alone, WebAssembly is refused while a worker the nonced
 * script creates still starts ('strict-dynamic' trust reaches it in Chromium).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Browser, chromium } from 'playwright';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { cspNonceOf } from '@setu-ts/common';
import {
  HttpSecurityPlugin,
  type ContentSecurityPolicyOptions,
} from '../../../packages/http-security-plugin/src/index.ts';
import { REPO_ROOT } from '../../../packages/cli/test/fixtures/generated-project.ts';
import { unusedPort } from '../../../test/node-helpers.ts';
import { browserTempDir } from './harness.ts';

/** `(module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))`. */
const ADD_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01,
  0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x0a, 0x09,
  0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

/** The full-stack template's policy. */
const TEMPLATE: ContentSecurityPolicyOptions = {
  nonce: true,
  defaultSrc: "'self'",
  scriptSrc: "'self' 'strict-dynamic'",
  styleSrc: "'self' 'unsafe-inline'",
  connectSrc: "'self'",
  objectSrc: "'none'",
  baseUri: "'self'",
};

/** The README recipe: the template plus WebAssembly and workers. */
const RECIPE: ContentSecurityPolicyOptions = {
  ...TEMPLATE,
  scriptSrc: "'self' 'strict-dynamic' 'wasm-unsafe-eval'",
  workerSrc: "'self' blob:",
};

/** The page's inline script: instantiate the module, start a worker, report in the title. */
const PROBE = `(async () => {
  const parts = [];
  try {
    const { instance } = await WebAssembly.instantiateStreaming(fetch('/add.wasm'));
    parts.push('wasm=' + instance.exports.add(2, 3));
  } catch (error) {
    parts.push('wasm=refused');
  }
  try {
    const url = URL.createObjectURL(new Blob(['postMessage(21 * 2)'], { type: 'text/javascript' }));
    const worker = new Worker(url);
    const reply = await new Promise((resolve, reject) => {
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = () => reject(new Error('worker'));
      setTimeout(() => reject(new Error('timeout')), 3000);
    });
    parts.push('worker=' + reply);
  } catch (error) {
    parts.push('worker=refused');
  }
  document.title = parts.join(' ');
})();`;

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({
    channel: 'chromium',
    env: { ...process.env, TMPDIR: browserTempDir(process.cwd(), REPO_ROOT) },
  });
});

afterAll(async () => {
  await browser?.close();
});

/** Serves the probe page under `policy` and reports the page title and CSP console lines. */
async function probe(
  policy: ContentSecurityPolicyOptions,
): Promise<{ title: string; violations: string[] }> {
  const app = createApplication({
    plugins: [RuntimePlugin(), HttpSecurityPlugin({ headers: { contentSecurityPolicy: policy } })],
  });
  app.router.get('/', (ctx) => {
    const nonce = cspNonceOf(ctx) ?? '';
    return ctx.response.html(
      `<!doctype html><html><head><title>pending</title></head><body>` +
        `<script nonce="${nonce}">${PROBE}</script></body></html>`,
    );
  });
  app.router.get('/add.wasm', (ctx) =>
    ctx.response.header('Content-Type', 'application/wasm').send(ADD_WASM),
  );
  const port = await unusedPort();
  await app.start({ port, hostname: '127.0.0.1' });
  try {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const violations: string[] = [];
      page.on('console', (message) => {
        if (/Content.Security.Policy|wasm-unsafe-eval/i.test(message.text())) {
          violations.push(message.text());
        }
      });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForFunction(() => document.title !== 'pending', undefined, {
        timeout: 10_000,
      });
      return { title: await page.title(), violations };
    } finally {
      await context.close();
    }
  } finally {
    await app.stop();
  }
}

describe('CSP recipe for WebAssembly and workers', () => {
  it('instantiates a module and starts a worker under the recipe, with no violation', async () => {
    const result = await probe(RECIPE);
    expect(result.title).toBe('wasm=5 worker=42');
    expect(result.violations).toEqual([]);
  });

  it('refuses WebAssembly under the template policy alone, while the nonced worker starts', async () => {
    const result = await probe(TEMPLATE);
    // The title is the evidence: Chromium refuses the compile without logging a
    // console line the probe's filter sees.
    expect(result.title).toBe('wasm=refused worker=42');
  });
});
