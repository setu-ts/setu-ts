/**
 * Generated module pages and the template's own forms: styled inputs, the
 * template's button, and a pending state scoped to the form being sent.
 *
 * @module
 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { transform } from 'esbuild';

import { FULL_STACK_APP_FILES } from '../../src/templates/full-stack-app-files.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import {
  generateFullStackModule,
  modulePagePath,
  PAGES_SUPPORT_PATH,
  renderPagesSupport,
} from '../../src/schematics/module-full-stack.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { parseFields } from '../../src/utils/fields.ts';
import { assertDistinctIdentifiers } from '../../src/utils/template-identifiers.ts';
import type { TargetRuntime } from '../../src/constants.ts';

function byPath(files: readonly { path: string; contents: string }[], path: string): string {
  const file = files.find((candidate) => candidate.path === path);
  if (file === undefined) throw new Error(`no ${path}`);
  return file.contents;
}

const runtimes = [
  'node',
  'bun',
  'deno',
  'cloudflare-workers',
] as const satisfies readonly TargetRuntime[];

const INPUT_CLASS = 'h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs';

/** The markup with each run of whitespace as one space, however the elements are wrapped. */
const flat = (markup: string): string => markup.replace(/\s+/g, ' ');
const LABEL_CLASS = 'grid gap-2 text-sm font-medium';
const CHECKBOX_LABEL_CLASS = 'flex items-center gap-2 text-sm font-medium';

function pageFor(name: string, runtime: TargetRuntime = 'node'): string {
  return byPath(
    generateFullStackModule(deriveNames(name), { runtime, page: true }),
    modulePagePath(deriveNames(name)),
  );
}

describe('generated module page form', () => {
  it.each(runtimes)(
    'uses the products classes, the template button and a pending state for %s',
    (runtime) => {
      const page = pageFor('articles', runtime);
      expect(page).toContain(`import { Button } from '~/components/ui/button.tsx';`);
      expect(page).toContain('  useFormAction,\n  useLoaderData,\n  useNavigation,');
      expect(page).toContain('const submitting = navigation.formAction === formAction');
      expect(page).toContain('navigation.formAction === formAction');
      expect(page).toContain(
        "<Button type='submit' disabled={submitting}>{submitting ? 'Creating…' : 'Create'}</Button>",
      );
      expect(page).toContain(`<label className='${LABEL_CLASS}'>`);
      expect(flat(page)).toContain(
        `<input name='name' maxLength={200} readOnly={submitting} className='${INPUT_CLASS}' />`,
      );
      expect(page).toContain(
        "{result?.error\n            ? <p role='alert' className='text-sm text-destructive'>{result.error}</p>\n            : null}",
      );
      expect(page).not.toContain("<button type='submit'>Create</button>");
      expect(page).not.toContain("<p role='alert'>{result.error}</p>");
    },
  );

  it('renders the default name field with the products classes and no required flag', () => {
    const page = pageFor('articles');
    expect(page).toContain(`<label className='${LABEL_CLASS}'>\n            Name`);
    expect(flat(page)).toContain(
      `<input name='name' maxLength={200} readOnly={submitting} className='${INPUT_CLASS}' />`,
    );
    expect(flat(page)).not.toContain("<input name='name' required");
    // One attribute a line, as Prettier and `deno fmt` lay an input of this length out.
    expect(page).toContain(
      `            <input\n              name='name'\n              maxLength={200}\n              readOnly={submitting}\n              className='${INPUT_CLASS}'\n            />\n`,
    );
  });

  it.each([
    [
      'title:string',
      "<input name='title' required maxLength={200} readOnly={submitting} className='" +
        INPUT_CLASS +
        "' />",
    ],
    [
      'title:string?',
      "<input name='title' maxLength={200} readOnly={submitting} className='" +
        INPUT_CLASS +
        "' />",
    ],
    [
      'price:number',
      "<input type='number' name='price' required step='any' readOnly={submitting} className='" +
        INPUT_CLASS +
        "' />",
    ],
    [
      'price:number?',
      "<input type='number' name='price' step='any' readOnly={submitting} className='" +
        INPUT_CLASS +
        "' />",
    ],
    ['active:boolean', "<input type='checkbox' name='active' disabled={submitting} />"],
    ['active:boolean?', "<input type='checkbox' name='active' disabled={submitting} />"],
  ] as const)('renders %s with the products classes', (spec, input) => {
    const parsed = parseFields(spec);
    if ('message' in parsed) throw new Error(parsed.message);
    const page = byPath(
      generateFullStackModule(deriveNames('items'), {
        runtime: 'node',
        page: true,
        fields: parsed.fields,
      }),
      modulePagePath(deriveNames('items')),
    );
    expect(flat(page)).toContain(input);
    expect(page).toContain(
      spec.endsWith(':boolean') || spec.endsWith(':boolean?')
        ? `<label className='${CHECKBOX_LABEL_CLASS}'>`
        : `<label className='${LABEL_CLASS}'>`,
    );
  });

  it('gives a checkbox a small label row, not the full-width label class', () => {
    const parsed = parseFields('title:string,active:boolean');
    if ('message' in parsed) throw new Error(parsed.message);
    const page = byPath(
      generateFullStackModule(deriveNames('items'), {
        runtime: 'node',
        page: true,
        fields: parsed.fields,
      }),
      modulePagePath(deriveNames('items')),
    );
    const checkboxLabel = page.slice(page.indexOf('Active\n'));
    expect(checkboxLabel.startsWith(`Active\n            <input type='checkbox'`)).toBe(true);
    expect(page.match(new RegExp(`<label className='${CHECKBOX_LABEL_CLASS}'`, 'g'))).toHaveLength(
      1,
    );
    expect(page.match(new RegExp(`<label className='${LABEL_CLASS}'`, 'g'))).toHaveLength(1);
    expect(flat(page)).not.toContain(
      `<input type='checkbox' name='active' className='${INPUT_CLASS}'`,
    );
  });

  it('returns a duplicate to the form and redirects after a successful write', async () => {
    const page = pageFor('articles');
    const { pageAction } = await import('@setu-ts/react-router-plugin');
    const { conflict } = await import('@setu-ts/exceptions');
    const compiled = await transform(
      `export function pageActionUnderTest(getService, pageAction, redirect) {
        ${page.slice(page.indexOf('export async function action('), page.indexOf('export default function')).replace('export async', 'async')}
        const ARTICLES = Symbol();
        return action;
      }`,
      { loader: 'ts', format: 'esm' },
    );
    const { pageActionUnderTest } = (await import(
      `data:text/javascript,${encodeURIComponent(compiled.code)}`
    )) as {
      pageActionUnderTest: (
        getService: () => { parse: (input: unknown) => unknown; create: () => void },
        wrap: typeof pageAction,
        redirect: (location: string, status: number) => Response,
      ) => (args: { request: Request; context: object }) => Promise<unknown>;
    };
    let written = false;
    const action = pageActionUnderTest(
      () => ({
        parse: (input) => input,
        create: () => {
          if (written) throw conflict('An article with that name already exists.');
          written = true;
        },
      }),
      pageAction,
      (location, status) => new Response(null, { status, headers: { location } }),
    );
    const submit = () =>
      action({
        request: new Request('http://localhost/articles?index', {
          method: 'POST',
          body: new URLSearchParams({ name: 'Example' }),
        }),
        context: {},
      });
    expect(await submit()).toMatchObject({ status: 303 });
    expect(await submit()).toEqual({ error: 'An article with that name already exists.' });
  });

  it.each([
    ['module', pageFor('articles')],
    ['products', byPath(FULL_STACK_APP_FILES, 'app/routes/_app/products._index.tsx')],
  ])('resets the %s form after success and preserves it after refusal', async (kind, page) => {
    const component = page.slice(page.indexOf('export default function'));
    const compiled = await transform(
      `export function render(useRef, useEffect, useLoaderData, useActionData, useNavigation, useFormAction, HTMLFormElement) {
        ${component.slice(0, component.indexOf('  return (')).replace('export default function', 'function')}
        }
        ${component.match(/export default function (\w+)/)?.[1]}();
      }`,
      { loader: 'ts', format: 'esm' },
    );
    const { render } = (await import(
      `data:text/javascript,${encodeURIComponent(compiled.code)}`
    )) as {
      render: (
        useRef: (initial: unknown) => object,
        useEffect: (effect: () => void) => void,
        useLoaderData: () => object,
        useActionData: () => { error: string } | undefined,
        useNavigation: () => { state: string; formAction?: string },
        useFormAction: () => string,
        HTMLFormElement: { prototype: { reset: () => void } },
      ) => void;
    };
    let resets = 0;
    const formClass = {
      prototype: {
        reset: () => {
          resets++;
        },
      },
    };
    // A generated module may have a field named reset, which hides the form's own method.
    const formRef = {
      current: kind === 'module' ? { reset: 'an input' } : formClass.prototype,
    };
    const wasSubmitting = { current: false };
    const redraw = (state: string, formAction?: string, error?: string) =>
      render(
        (initial) => (initial === null ? formRef : wasSubmitting),
        (effect) => effect(),
        () => ({}),
        () => (error === undefined ? undefined : { error }),
        () => (formAction === undefined ? { state } : { state, formAction }),
        () => '/articles',
        formClass,
      );
    expect(page).toContain('ref={formRef}');
    redraw('idle');
    redraw('loading', '/other-form');
    redraw('idle');
    expect(resets).toBe(0);
    redraw('submitting', '/articles');
    redraw('loading', '/articles');
    expect(resets).toBe(0);
    redraw('idle', undefined, 'Try again');
    expect(resets).toBe(0);
    redraw('submitting', '/articles', 'Try again');
    redraw('loading', '/articles');
    redraw('idle');
    redraw('idle');
    expect(resets).toBe(1);
  });

  it('keeps the title and window layout already in the tree', () => {
    const page = pageFor('articles');
    expect(page).toContain("return [{ title: 'Articles' }];");
    expect(page).toContain("<CardContent className='grid gap-4'>");
    expect(page).toContain("<h1 className='text-2xl font-semibold'>Articles ({items.length})</h1>");
  });
});

describe('template forms pending state', () => {
  it.each([
    ['app/routes/_app/products._index.tsx', 'Adding…', 'Add product'],
    ['app/routes/_auth/login.tsx', 'Signing in…', 'Sign in'],
    ['app/routes/_app/logout.tsx', 'Signing out…', 'Sign out'],
  ] as const)('%s disables only its own form while submitting', (path, pending, idle) => {
    const source = byPath(FULL_STACK_APP_FILES, path);
    expect(source).toContain('useFormAction, useLoaderData, useNavigation');
    expect(source).toContain('const submitting = navigation.formAction === formAction');
    expect(source).toContain('navigation.formAction === formAction');
    expect(source).toContain('disabled={submitting}');
    expect(source).toContain(`{submitting ? '${pending}' : '${idle}'}`);
    expect(source).not.toContain(`<Button type='submit'>${idle}</Button>`);
  });

  it.each(runtimes)(
    'renders the pending forms for %s, standalone and as a workspace member',
    (runtime) => {
      for (const member of [false, true]) {
        const files = projectFiles(
          'shop',
          runtime,
          resolveHost(FULL_STACK_TEMPLATE, runtime),
          member ? { symbol: 'SERVICE_PORT', from: './src/discovery/services.ts' } : undefined,
        );
        expect(byPath(files, 'app/routes/_app/products._index.tsx')).toContain('Adding…');
        expect(byPath(files, 'app/routes/_auth/login.tsx')).toContain('Signing in…');
        expect(byPath(files, 'app/routes/_app/logout.tsx')).toContain('Signing out…');
        expect(files.some((file) => file.path === 'dev.ts')).toBe(runtime !== 'cloudflare-workers');
      }
    },
  );

  it('the example forms carry the same pending state as the template', async () => {
    const cases = [
      ['app/routes/_app/products._index.tsx', 'Adding…', 'Add product'],
      ['app/routes/_auth/login.tsx', 'Signing in…', 'Sign in'],
      ['app/routes/_app/logout.tsx', 'Signing out…', 'Sign out'],
    ] as const;
    for (const [path, pending, idle] of cases) {
      const example = await readFile(
        new URL(`../../../../apps/full-stack/${path}`, import.meta.url),
        'utf8',
      );
      expect(example, path).toContain('navigation.formAction === formAction');
      expect(example, path).toContain('disabled={submitting}');
      expect(example, path).toContain(`{submitting ? '${pending}' : '${idle}'}`);
    }
  });
});

describe('module names that collide with the page template', () => {
  it.each([
    [
      'button',
      "import { Button as UiButton } from '~/components/ui/button.tsx';",
      '<UiButton',
      'ButtonPage',
    ],
    [
      'card',
      "import { Card as UiCard, CardContent } from '~/components/ui/card.tsx';",
      '<UiCard',
      'CardPage',
    ],
    ['form', 'Form as RouterForm', '<RouterForm', 'FormPage'],
    [
      'navigation',
      'const routerNavigation = useNavigation();',
      'routerNavigation.formAction === formAction',
      'NavigationPage',
    ],
  ] as const)(
    'renders a %s page without a duplicate declaration',
    async (name, fragment, usage, component) => {
      const files = generateFullStackModule(deriveNames(name), { runtime: 'node', page: true });
      expect(assertDistinctIdentifiers(files)).toBe(files);
      const page = byPath(files, modulePagePath(deriveNames(name)));
      expect(page).toContain(fragment);
      expect(page).toContain(usage);
      expect(page).toContain(`export default function ${component}()`);
      const compiled = await transform(page, { loader: 'tsx', format: 'esm' });
      expect(compiled.code).toContain('Creating');
    },
  );

  it('keeps ordinary names on the plain template identifiers', () => {
    const page = pageFor('articles');
    expect(page).toContain("import { Button } from '~/components/ui/button.tsx';");
    expect(page).toContain("import { Card, CardContent } from '~/components/ui/card.tsx';");
    expect(page).toContain('const navigation = useNavigation();');
  });
});

interface IRecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly cookie: string | undefined;
  readonly contentType: string | undefined;
  readonly body: string;
}

async function loadPagesSupport(): Promise<{
  submitForm: (
    baseUrl: string,
    path: string,
    html: string,
    values: Record<string, string>,
    session: { readonly cookie: string },
  ) => Promise<Response>;
}> {
  const { code } = await transform(renderPagesSupport(), { loader: 'ts', format: 'esm' });
  const stubbed = code.replace(
    /import \{ UNSAFE_decodeViaTurboStream as decodeViaTurboStream \} from ["']react-router["'];/,
    'const decodeViaTurboStream = async () => { throw new Error("stubbed"); };',
  );
  if (stubbed === code) throw new Error('pages support import not found');
  return import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(stubbed)}`);
}

async function startRecordingServer(): Promise<{
  readonly baseUrl: string;
  readonly requests: IRecordedRequest[];
  readonly stop: () => Promise<void>;
}> {
  const requests: IRecordedRequest[] = [];
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        method: request.method,
        url: request.url,
        cookie: request.headers.cookie,
        contentType: request.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      response.writeHead(303, { location: '/created' });
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    stop: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

describe('rendered submitForm', () => {
  it('keeps postForm and pageData, and ships submitForm as a managed refresh', () => {
    const pages = renderPagesSupport();
    expect(pages).toContain('export function postForm(');
    expect(pages).toContain('export async function pageData<T>(');
    expect(pages).toContain(
      "export function submitForm(\n  baseUrl: string,\n  path: string,\n  html: string,\n  values: Record<string, string>,\n  session: Pick<PageSession, 'cookie'>,\n): Promise<Response>",
    );
    expect(pages).toContain('made\n * for the HTML React renders');
    const entry = generateFullStackModule(deriveNames('articles'), {
      runtime: 'node',
      page: true,
    }).find((file) => file.path === PAGES_SUPPORT_PATH);
    expect(entry).toMatchObject({
      path: PAGES_SUPPORT_PATH,
      managed: true,
      ownedMarker: '// Regenerated by setu g module; do not edit this file.',
    });
    expect(entry?.contents).toContain('export function submitForm(');
  });

  it('sends hidden inputs and given values, a checkbox only when given, decoding entities', async () => {
    const { submitForm } = await loadPagesSupport();
    const server = await startRecordingServer();
    try {
      const html =
        '<form method="get"><input name="name" /></form>' +
        '<form method="post" action="/target?x=1&amp;y=2">' +
        '<input type="hidden" name="_csrf" value="tok&amp;en&#39;" />' +
        '<input name="name" />' +
        '<input type="checkbox" name="active" />' +
        '<input type="checkbox" name="other" />' +
        '<input name="note" />' +
        '<button type="submit">Create</button></form>';
      const response = await submitForm(
        server.baseUrl,
        '/fallback',
        html,
        { name: 'Example', active: 'on' },
        {
          cookie: 'session=abc',
        },
      );
      expect(response.status).toBe(303);
      await response.text();
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]).toMatchObject({
        method: 'POST',
        url: '/target?x=1&y=2',
        cookie: 'session=abc',
        contentType: 'application/x-www-form-urlencoded',
      });
      expect(new URLSearchParams(server.requests[0]!.body)).toEqual(
        new URLSearchParams({ _csrf: "tok&en'", name: 'Example', active: 'on' }),
      );
    } finally {
      await server.stop();
    }
  });

  it('sends a value given for a hidden input in place of the rendered one', async () => {
    const { submitForm } = await loadPagesSupport();
    const server = await startRecordingServer();
    try {
      const html =
        '<form method="post"><input type="hidden" name="_csrf" value="rendered" />' +
        '<input type="hidden" name="version" value="1" />' +
        '<input name="name" /><button>Go</button></form>';
      const response = await submitForm(
        server.baseUrl,
        '/target',
        html,
        { name: 'Example', _csrf: 'given' },
        { cookie: 'session=abc' },
      );
      await response.text();
      expect(new URLSearchParams(server.requests[0]!.body)).toEqual(
        new URLSearchParams({ _csrf: 'given', version: '1', name: 'Example' }),
      );
    } finally {
      await server.stop();
    }
  });

  it('sends repeated names as a browser does', async () => {
    const { submitForm } = await loadPagesSupport();
    const server = await startRecordingServer();
    try {
      const html =
        '<form method="post"><input type="hidden" name="tag" value="a" />' +
        '<input type="hidden" name="tag" value="b" />' +
        '<input type="hidden" name="done" value="false" /><input type="checkbox" name="done" />' +
        '<input type="radio" name="size" value="s" disabled="" />' +
        '<input type="radio" name="size" value="m" /><input type="radio" name="size" value="l" />' +
        '<button>Go</button></form>';
      const response = await submitForm(
        server.baseUrl,
        '/target',
        html,
        { done: 'true', size: 'l' },
        { cookie: 'session=abc' },
      );
      await response.text();
      expect(server.requests[0]!.body).toBe('tag=a&tag=b&done=false&done=true&size=l');
    } finally {
      await server.stop();
    }
  });

  it('falls back to the given path when the form has no action', async () => {
    const { submitForm } = await loadPagesSupport();
    const server = await startRecordingServer();
    try {
      const html =
        '<form method="post"><input type="hidden" name="_csrf" value="t" /><input name="name" /><button>Go</button></form>';
      const response = await submitForm(
        server.baseUrl,
        '/things?index',
        html,
        { name: 'Example' },
        {
          cookie: 'session=abc',
        },
      );
      expect(response.status).toBe(303);
      await response.text();
      expect(server.requests[0]?.url).toBe('/things?index');
    } finally {
      await server.stop();
    }
  });

  it('takes the first POST form that has a control for every key', async () => {
    const { submitForm } = await loadPagesSupport();
    const server = await startRecordingServer();
    try {
      const html =
        '<form method="post" action="/first"><input name="name" /><button type="submit">First</button></form>' +
        '<form method="post" action="/second"><input name="name" /><input name="extra" /><button type="submit">Second</button></form>';
      const response = await submitForm(
        server.baseUrl,
        '/fallback',
        html,
        { name: 'Example', extra: 'yes' },
        { cookie: 'session=abc' },
      );
      expect(response.status).toBe(303);
      await response.text();
      expect(server.requests[0]?.url).toBe('/second');
      expect(new URLSearchParams(server.requests[0]!.body).get('extra')).toBe('yes');
    } finally {
      await server.stop();
    }
  });

  it('throws naming the reason when no POST form exists', async () => {
    const { submitForm } = await loadPagesSupport();
    expect(() =>
      submitForm(
        'http://127.0.0.1:1',
        '/x',
        '<form method="get"><input name="name" /></form>',
        { name: 'x' },
        { cookie: 'c' },
      ),
    ).toThrow('no POST form found');
  });

  it('throws naming the key when no form has a control for it', async () => {
    const { submitForm } = await loadPagesSupport();
    expect(() =>
      submitForm(
        'http://127.0.0.1:1',
        '/x',
        '<form method="post"><input name="name" /><button type="submit">Go</button></form>',
        { name: 'x', missing: 'y' },
        { cookie: 'c' },
      ),
    ).toThrow('no POST form has a control named "missing"');
  });

  it('fills a drop-down and a multi-line field', async () => {
    const { submitForm } = await loadPagesSupport();
    const server = await startRecordingServer();
    try {
      const html =
        '<form method="post"><select name="size"><option value="s">S</option><option value="l">L</option></select>' +
        '<textarea name="note">Old</textarea><button data-x1="disabled" class="disabled:opacity-50">Go</button></form>';
      const response = await submitForm(
        server.baseUrl,
        '/things',
        html,
        { size: 'l', note: 'New' },
        { cookie: 'session=abc' },
      );
      expect(response.status).toBe(303);
      await response.text();
      expect(server.requests[0]?.body).toBe('size=l&note=New');
    } finally {
      await server.stop();
    }
  });

  it('throws naming the disabled control', async () => {
    const { submitForm } = await loadPagesSupport();
    expect(() =>
      submitForm(
        'http://127.0.0.1:1',
        '/x',
        '<form method="post"><input disabled="" name="name"/><button type="submit">Go</button></form>',
        { name: 'x' },
        { cookie: 'c' },
      ),
    ).toThrow('the control named "name" is disabled');
    // Its enabled hidden companion does not stand in for it.
    const hidden = '<input type="hidden" name="done" value="false" />';
    const checkbox = '<input type="checkbox" name="done" disabled="" />';
    for (const controls of [hidden + checkbox, checkbox + hidden])
      expect(() =>
        submitForm(
          'http://127.0.0.1:1',
          '/x',
          `<form method="post">${controls}<button>Go</button></form>`,
          { done: 'true' },
          { cookie: 'c' },
        ),
      ).toThrow('the control named "done" is disabled');
  });

  it.each([
    ['a button of type button', '<button type="button">Go</button>'],
    ['a disabled submit button', '<button type="submit" disabled="">Go</button>'],
    ['a disabled submit input', '<input type="submit" disabled=""/>'],
  ])('throws when the form has no enabled submit button: %s', async (_label, button) => {
    const { submitForm } = await loadPagesSupport();
    expect(() =>
      submitForm(
        'http://127.0.0.1:1',
        '/x',
        `<form method="post"><input name="name" />${button}</form>`,
        { name: 'x' },
        { cookie: 'c' },
      ),
    ).toThrow('no enabled submit button');
  });
});

describe('generated page test', () => {
  it('creates through submitForm and expects the record in the list', () => {
    const files = generateFullStackModule(deriveNames('articles'), { runtime: 'node', page: true });
    const test = byPath(files, 'src/modules/articles/articles.e2e.test.ts');
    expect(test).toContain(
      "import { pageData, type PageSession, postForm, submitForm } from '../../../test/support/pages.ts';",
    );
    expect(test).toContain('const page = await fetch(server.baseUrl');
    expect(test).toContain(
      "await submitForm(\n        server.baseUrl,\n        '/articles?index',\n        await page.text(),\n        { name: unique },",
    );
    expect(test).toContain('createdResponse.status, 303');
    expect(test).toContain(
      `/data-list="articles"[^>]*>([\\s\\S]*?)<\\/table>/.exec(html)?.[1] ?? ''`,
    );
    expect(test).toContain("list.includes('>' + unique + '</a>')");
    // Only the clean-up posts past the form; what the test checks goes through it.
    expect(test.split('postForm(')).toHaveLength(2);
    expect(test).not.toContain("(await read.text()).includes('Example')");
    // The record is opened by the id the value lookup found, and every record
    // is deleted through its page's action, even when an assertion fails.
    expect(test).toContain(
      'const record = loaded.items.find((item) => String(item.name) === unique);',
    );
    expect(test).toContain('const detail = await fetch(server.baseUrl');
    expect(test).toContain("'/articles/' + record.id + '/edit'");
    expect(test).toContain('missing.status, 404');
    expect(test).toContain('for (const { id, session } of created)');
    expect(test).toContain('const deleted = await postForm(server.baseUrl, path, {}, session);');
  });

  it('checks the refusal inside role="alert", not anywhere in the page', () => {
    const files = generateFullStackModule(deriveNames('articles'), { runtime: 'node', page: true });
    const test = byPath(files, 'src/modules/articles/articles.e2e.test.ts');
    expect(test).toContain(
      'const alertText = /<[^>]*\\brole="alert"[^>]*>([^<]*)<\\/[^>]+>/.exec(invalidHtml)?.[1] ?? \'\';',
    );
    expect(test).toContain("alertText, 'A non-empty name is required.'");
    expect(test).not.toContain("invalidHtml.includes('A non-empty name is required.')");
  });

  it('keeps the missing-token, unsigned and data-request checks', () => {
    const files = generateFullStackModule(deriveNames('articles'), { runtime: 'node', page: true });
    const test = byPath(files, 'src/modules/articles/articles.e2e.test.ts');
    expect(test).toContain('refused.status, 403');
    expect(test).toContain('unsigned.status, 302');
    expect(test).toContain("unsigned.headers.get('location'), '/login'");
    expect(test).toContain("'/articles.data?index'");
    expect(test).toContain('data.status < 400');
    expect(test).toContain('pageData<{ items: readonly { id: string; name: string }[] }>');
  });

  it('submits an invalid value through submitForm for --fields', () => {
    const parsed = parseFields('title:string,price:number,active:boolean?');
    if ('message' in parsed) throw new Error(parsed.message);
    const files = generateFullStackModule(deriveNames('articles'), {
      runtime: 'node',
      page: true,
      fields: parsed.fields,
    });
    const test = byPath(files, 'src/modules/articles/articles.e2e.test.ts');
    expect(test).toContain("title: '', price: '1'");
    expect(test).toContain("alertText, 'A non-empty title is required.'");
    expect(test).toContain('const invalid = await submitForm(');
    expect(test).toContain('createdResponse.status, 303');
    // The edit form edits the asserted field and the record is found by value.
    expect(test).toContain("{ title: editedValue, price: '1' }");
    expect(test).toContain("const editedValue = unique + ' edited';");
  });
});
