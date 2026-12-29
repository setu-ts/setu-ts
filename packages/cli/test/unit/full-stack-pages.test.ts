/**
 * Page titles, the window-scrolling shell and `handleError` logging of the
 * generated full-stack project, checked against the rendered text.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import {
  FULL_STACK_APP_FILES,
  FULL_STACK_README_SECTION,
} from '../../src/templates/full-stack-app-files.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { generateFullStackModule } from '../../src/schematics/module-full-stack.ts';
import { deriveNames } from '../../src/utils/names.ts';
import type { TargetRuntime } from '../../src/constants.ts';

function contentsOf(files: readonly { path: string; contents: string }[], path: string): string {
  const file = files.find((entry) => entry.path === path);
  if (file === undefined) throw new Error(`Missing ${path}`);
  return file.contents;
}

const runtimes = [
  'node',
  'bun',
  'deno',
  'cloudflare-workers',
] as const satisfies readonly TargetRuntime[];

const pageTitles = [
  ['app/routes/_app/_index.tsx', 'Welcome'],
  ['app/routes/_app/products._index.tsx', 'Products'],
  ['app/routes/_app/logout.tsx', 'Sign out'],
  ['app/routes/_auth/login.tsx', 'Sign in'],
] as const;

/** The route-error predicate React Router ships, restated for the extracted `meta`. */
const isRouteErrorResponseStub = `const isRouteErrorResponse = (error) => error != null && typeof error.status === 'number' && typeof error.statusText === 'string' && typeof error.internal === 'boolean' && 'data' in error;`;

async function evaluateMeta(
  source: string,
  isRouteErrorResponse = false,
): Promise<(args: { error?: unknown }) => unknown> {
  const start = source.indexOf('export function meta(');
  const end = source.indexOf('\n/**', start);
  if (start < 0 || end < 0) throw new Error('No meta export found');
  const { transform } = await import('esbuild');
  const compiled = await transform(
    `${isRouteErrorResponse ? isRouteErrorResponseStub : ''}\n${source.slice(start, end)}`,
    { loader: 'ts', format: 'esm' },
  );
  const loaded = (await import(
    `data:text/javascript;base64,${Buffer.from(compiled.code).toString('base64')}`
  )) as { meta: (args: { error?: unknown }) => unknown };
  return loaded.meta;
}

describe('full-stack page titles', () => {
  it.each(pageTitles)('%s renders one title: %s', async (path, title) => {
    const meta = await evaluateMeta(contentsOf(FULL_STACK_APP_FILES, path));
    expect(meta({})).toEqual([{ title }]);
    expect(contentsOf(FULL_STACK_APP_FILES, path).match(/export function meta\(/g)).toHaveLength(1);
  });

  it('offers a home link for either root error', () => {
    const root = contentsOf(FULL_STACK_APP_FILES, 'app/root.tsx');
    const boundary = root.slice(root.indexOf('export function ErrorBoundary'));
    expect(boundary.match(/<a href='\/'>Back to home<\/a>/g)).toHaveLength(2);
  });

  it('applies the product name limit in the form and both sample services', async () => {
    const page = contentsOf(FULL_STACK_APP_FILES, 'app/routes/_app/products._index.tsx');
    expect(page).toMatch(/name='name'\s+required\s+maxLength=\{200\}/);
    const path = 'src/modules/products/products.service.ts';
    const files = projectFiles('shop', 'node', resolveHost(FULL_STACK_TEMPLATE, 'node'));
    const example = await readFile(
      new URL(`../../../../apps/full-stack/${path}`, import.meta.url),
      'utf8',
    );
    const { transform } = await import('esbuild');
    for (const service of [contentsOf(files, path), example]) {
      const parse = service.slice(
        service.indexOf('    parse: (value)'),
        service.indexOf('    list()', service.indexOf('    parse: (value)')),
      );
      const compiled = await transform(`export const { parse } = { ${parse} };`, {
        loader: 'ts',
        format: 'esm',
      });
      const { parse: parseProduct } = (await import(
        `data:text/javascript,${encodeURIComponent(compiled.code)}`
      )) as { parse: (value: { name: string; price: string }) => unknown };
      const name = 'x'.repeat(200);
      expect(parseProduct({ name, price: '4.99' })).toEqual({ name, priceCents: 499 });
      expect(parseProduct({ name: name + 'x', price: '4.99' })).toBe(
        'Use at most 200 characters for name.',
      );
    }
  });

  it('identifies the credentials to browser autofill', () => {
    const login = contentsOf(FULL_STACK_APP_FILES, 'app/routes/_auth/login.tsx');
    expect(login).toMatch(/name='email'\s+autoComplete='username'/);
    expect(login).toMatch(/name='password'\s+autoComplete='current-password'/);
  });

  it('renders the project name inside the header as a JSX string', () => {
    const name = "shop<&>{'quoted'}";
    const files = projectFiles(name, 'node', resolveHost(FULL_STACK_TEMPLATE, 'node'));
    expect(contentsOf(files, 'app/components/layouts/AppLayout.tsx')).toContain(
      `<span className='font-semibold'>{${JSON.stringify(name)}}</span>`,
    );
  });

  it.each(runtimes)('documents clone setup and complete HTML for %s', (runtime) => {
    const files = projectFiles('shop', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime));
    const readme = contentsOf(files, 'README.md');
    const env = runtime === 'cloudflare-workers' ? '.dev.vars' : '.env';
    const tool = runtime === 'bun' ? 'bun' : runtime === 'deno' ? 'deno' : 'npm';
    expect(readme).toContain(`Run \`${tool} install\` to install dependencies.`);
    expect(readme).toContain(`Copy \`${env}.example\` to \`${env}\``);
    expect(readme).toContain(`Set \`SESSION_SECRET\` in \`${env}\``);
    expect(readme.replace(/\s+/g, ' ')).toContain('values from the tracked `.env.test`');
    expect(contentsOf(files, `${env}.example`)).toMatch(/^SESSION_SECRET=$/m);
    expect(contentsOf(files, '.env.test')).toMatch(/^SESSION_SECRET=test-only-/m);
    expect(readme).toContain('waits for every `Suspense` boundary before sending the page');
  });

  it('the root meta titles a route error by status and status text', async () => {
    const meta = await evaluateMeta(contentsOf(FULL_STACK_APP_FILES, 'app/root.tsx'), true);
    expect(
      meta({ error: { status: 404, statusText: 'Not Found', internal: true, data: null } }),
    ).toEqual([{ title: '404 Not Found' }]);
    expect(
      meta({
        error: { status: 503, statusText: 'Service Unavailable', internal: true, data: null },
      }),
    ).toEqual([{ title: '503 Service Unavailable' }]);
    expect(meta({ error: { status: 403, statusText: '', internal: true, data: null } })).toEqual([
      { title: '403' },
    ]);
  });

  it('the root meta titles any other error as Something went wrong and no error as nothing', async () => {
    const meta = await evaluateMeta(contentsOf(FULL_STACK_APP_FILES, 'app/root.tsx'), true);
    expect(meta({ error: new Error('boom') })).toEqual([{ title: 'Something went wrong' }]);
    // React Router passes null, not undefined, to a page that did not fail.
    expect(meta({ error: null })).toEqual([]);
    expect(meta({})).toEqual([]);
  });

  it('a generated module page is titled with the module name', async () => {
    const files = generateFullStackModule(deriveNames('order-created'), {
      runtime: 'node',
      page: true,
    });
    const page = contentsOf(files, 'app/routes/_app/order-created._index.tsx');
    const meta = await evaluateMeta(page);
    expect(meta({})).toEqual([{ title: 'OrderCreated' }]);
  });

  it.each(runtimes)(
    'renders the page titles for %s, standalone and as a workspace member',
    (runtime) => {
      for (const member of [false, true]) {
        const files = projectFiles(
          'shop',
          runtime,
          resolveHost(FULL_STACK_TEMPLATE, runtime),
          member ? { symbol: 'SERVICE_PORT', from: './src/discovery/services.ts' } : undefined,
        );
        for (const [path, title] of pageTitles) {
          expect(contentsOf(files, path), `${runtime} member=${member} ${path}`).toContain(
            `return [{ title: '${title}' }];`,
          );
        }
        expect(contentsOf(files, 'app/root.tsx')).toContain(
          "return error == null ? [] : [{ title: 'Something went wrong' }];",
        );
        expect(files.some((file) => file.path === 'dev.ts')).toBe(runtime !== 'cloudflare-workers');
      }
    },
  );
});

describe('full-stack window scrolling', () => {
  it.each(runtimes)(
    'the AppLayout lets the window scroll for %s, standalone and as a workspace member',
    (runtime) => {
      for (const member of [false, true]) {
        const files = projectFiles(
          'shop',
          runtime,
          resolveHost(FULL_STACK_TEMPLATE, runtime),
          member ? { symbol: 'SERVICE_PORT', from: './src/discovery/services.ts' } : undefined,
        );
        const layout = contentsOf(files, 'app/components/layouts/AppLayout.tsx');
        expect(layout).not.toContain('useEffect');
        expect(layout).not.toContain('useRef');
        expect(layout).not.toContain('content.current.scrollTop');
        expect(layout).not.toContain('h-dvh');
        expect(layout).not.toContain('overflow-hidden');
        expect(layout).toContain(
          "className='sticky top-0 z-40 flex h-14 items-center justify-between border-b bg-background px-6'",
        );
        expect(layout).toContain(
          "className='sticky top-14 hidden h-[calc(100dvh-3.5rem)] w-56 shrink-0 overflow-y-auto border-r p-3 md:block'",
        );
        expect(layout).toContain("className='min-w-0 flex-1 p-6 [&_[id]]:scroll-mt-14'");
        expect(layout).not.toContain("className='min-w-0 flex-1 overflow-y-auto p-6'");
        expect(layout).toContain("aria-label='Mobile navigation' className='flex overflow-x-auto");
        expect(layout).not.toContain("aria-label='Mobile navigation' className='sticky");
        expect(contentsOf(files, 'app/root.tsx')).toContain('<ScrollRestoration />');
      }
    },
  );

  it('the example AppLayout matches the template layout', async () => {
    const example = await readFile(
      new URL('../../../../apps/full-stack/app/components/layouts/AppLayout.tsx', import.meta.url),
      'utf8',
    );
    expect(example).not.toContain('useEffect');
    expect(example).not.toContain('useRef');
    expect(example).toContain(
      'className="sticky top-0 z-40 flex h-14 items-center justify-between border-b bg-background px-6"',
    );
    expect(example).toContain(
      'className="sticky top-14 hidden h-[calc(100dvh-3.5rem)] w-56 shrink-0 overflow-y-auto border-r p-3 md:block"',
    );
    expect(example).toContain('className="min-w-0 flex-1 p-6 [&_[id]]:scroll-mt-14"');
  });

  it('the generated README describes the window-scrolling shell', () => {
    for (const runtime of runtimes) {
      for (const member of [false, true]) {
        const readme = FULL_STACK_README_SECTION('setu', runtime, member);
        expect(readme).toContain(
          'The app shell has a sticky header and sidebar and the window scrolls.',
        );
        expect(readme).not.toContain('one scrolling content region');
        expect(readme).not.toContain('navigation resets');
      }
    }
  });

  it('the example pages carry the same titles as the template', async () => {
    for (const [path, title] of pageTitles) {
      const example = await readFile(
        new URL(`../../../../apps/full-stack/${path}`, import.meta.url),
        'utf8',
      );
      expect(example, path).toContain(`return [{ title: '${title}' }];`);
    }
  });
});

async function loadHandleError(source: string): Promise<{
  handleError: (
    error: unknown,
    args: {
      request: Request;
      context: { get: (key: unknown) => string };
    },
  ) => void;
  logCalls: { message: string; fields: Record<string, unknown> }[];
}> {
  const start = source.indexOf('export function handleError(');
  if (start < 0) throw new Error('No handleError export found');
  const preamble = `const isRouteErrorResponse = (error) => error != null && typeof error.status === 'number' && typeof error.statusText === 'string' && typeof error.internal === 'boolean' && 'data' in error;
const CAPABILITIES = { LOGGER: 'logger' };
const logCalls = [];
const getService = () => ({ error: (message, fields) => { logCalls.push({ message, fields }); } });
const describeError = (value) => value instanceof Error ? \`\${value.name}: \${value.message}\` : String(value);
const maskUrlUserinfo = (text) => text.replace(/:\\/\\/[^/\\s@]+:[^/\\s@]*@/g, '://***@');
const requestIdContext = Symbol('request-id');
`;
  const { transform } = await import('esbuild');
  const compiled = await transform(`${preamble}\n${source.slice(start)}\nexport { logCalls };\n`, {
    loader: 'ts',
    format: 'esm',
  });
  return (await import(
    `data:text/javascript;base64,${Buffer.from(compiled.code).toString('base64')}`
  )) as never;
}

async function assertHandleErrorBehaviour(source: string): Promise<void> {
  const { handleError, logCalls } = await loadHandleError(source);
  const context = { get: (_key: unknown): string => 'req-42' };
  const request = (signal?: AbortSignal): Request =>
    new Request('http://localhost/products', signal === undefined ? {} : { signal });
  const routeError = (status: number, statusText: string, data: unknown) => ({
    status,
    statusText,
    internal: true,
    data,
  });

  for (const [status, statusText] of [
    [403, 'Forbidden'],
    [404, 'Not Found'],
    [405, 'Method Not Allowed'],
  ] as const) {
    logCalls.length = 0;
    handleError(routeError(status, statusText, 'secret-data'), { request: request(), context });
    expect(logCalls, `status ${status}`).toEqual([]);
  }

  logCalls.length = 0;
  handleError(routeError(503, 'Service Unavailable', 'secret-data'), {
    request: request(),
    context,
  });
  expect(logCalls).toEqual([
    {
      message: 'SSR request failed',
      fields: {
        path: '/products',
        requestId: 'req-42',
        status: 503,
        statusText: 'Service Unavailable',
      },
    },
  ]);

  logCalls.length = 0;
  handleError(routeError(500, 'Internal Server Error', null), { request: request(), context });
  expect(logCalls).toHaveLength(1);
  expect(logCalls[0]!.fields).toEqual({
    path: '/products',
    requestId: 'req-42',
    status: 500,
    statusText: 'Internal Server Error',
  });

  const failure = new Error('boom');
  failure.stack = `Error: boom\nhttps://user:secret@example.test/${'x'.repeat(9000)}`;
  logCalls.length = 0;
  handleError(failure, { request: request(), context });
  expect(logCalls).toHaveLength(1);
  expect(logCalls[0]!.message).toBe('SSR request failed');
  expect(logCalls[0]!.fields['path']).toBe('/products');
  expect(logCalls[0]!.fields['requestId']).toBe('req-42');
  expect(logCalls[0]!.fields['error']).toBe('Error: boom');
  expect(logCalls[0]!.fields['stack']).toHaveLength(8192);
  expect(String(logCalls[0]!.fields['stack'])).not.toContain('secret');
  expect(logCalls[0]!.fields).not.toHaveProperty('status');

  logCalls.length = 0;
  handleError('plain failure', { request: request(), context });
  expect(logCalls).toHaveLength(1);
  expect(logCalls[0]!.fields['error']).toBe('plain failure');
  expect(logCalls[0]!.fields).not.toHaveProperty('stack');

  const controller = new AbortController();
  controller.abort();
  logCalls.length = 0;
  handleError(failure, { request: request(controller.signal), context });
  expect(logCalls).toEqual([]);
  logCalls.length = 0;
  handleError(routeError(503, 'Service Unavailable', null), {
    request: request(controller.signal),
    context,
  });
  expect(logCalls).toEqual([]);
}

describe('handleError', () => {
  it('logs faults only in the template entry', async () => {
    await assertHandleErrorBehaviour(contentsOf(FULL_STACK_APP_FILES, 'app/entry.server.tsx'));
  });

  it('logs faults only in the example entry', async () => {
    const example = await readFile(
      new URL('../../../../apps/full-stack/app/entry.server.tsx', import.meta.url),
      'utf8',
    );
    await assertHandleErrorBehaviour(example);
  });
});
