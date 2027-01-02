/**
 * `setu g module` in a full-stack project, and `--page` (M130 §3.6, §3.8).
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { transform } from 'esbuild';
import * as esbuild from 'esbuild';
import { format } from 'prettier';
import { fileURLToPath } from 'node:url';
import { CAPABILITIES, httpStatusHintOf } from '@setu-ts/common';
import { generateModule } from '../../../src/schematics/module.ts';
import {
  generateFullStackModule,
  modulePagePath,
  PAGES_SUPPORT_PATH,
  renderPagesSupport,
  renderRequireSignedIn,
  renderSessionSupport,
  renderSignInSupport,
  SIGN_IN_SUPPORT_PATH,
} from '../../../src/schematics/module-full-stack.ts';
import ts from 'typescript';
import { deriveNames } from '../../../src/utils/names.ts';
import { parseFields } from '../../../src/utils/fields.ts';
import { PARSE_LOCAL_NAMES } from '../../../src/schematics/module-full-stack.ts';
import { moduleRecordPagePath } from '../../../src/schematics/module-record-pages.ts';
import { parseArgs } from '../../../src/args.ts';
import { runGenerateCommand } from '../../../src/commands/generate.ts';
import {
  MODULE_CONTEXT_PATH,
  renderModuleContextSupport,
  renderTestAppSupport,
} from '../../../src/schematics/test-harness.ts';
import { createFakeFs, createRecorder } from '../../fixtures/fake-fs.ts';
import { typeCheckVirtual } from './_shared.ts';
import defaults from '../../fixtures/fields-default-output.json' with { type: 'json' };

const names = deriveNames('articles');
const FULL_STACK = new Set(['react-router-plugin', 'session-plugin', 'common']);

/** One workspace package's source entry, for bundling rendered modules against the real code. */
function relativePackageSource(name: string): string {
  return fileURLToPath(new URL(`../../../../${name}/src/index.ts`, import.meta.url));
}

function byPath(files: readonly { path: string; contents: string }[], path: string): string {
  const file = files.find((candidate) => candidate.path === path);
  if (file === undefined) throw new Error(`no ${path}`);
  return file.contents;
}

interface ITestSession {
  readonly cookie: string;
  readonly token: string;
  readonly headers: (extra?: Record<string, string>) => Record<string, string>;
}

async function sessionHelpers(): Promise<{
  signIn: (baseUrl: string, session: ITestSession, email?: string) => Promise<string>;
  anonymousSession: (baseUrl: string) => Promise<ITestSession>;
  signedInSession: (baseUrl: string, email?: string) => Promise<ITestSession>;
}> {
  const source =
    renderSignInSupport() +
    renderSessionSupport().replace("import { signIn } from './sign-in.ts';", '');
  const { code } = await transform(source, { loader: 'ts', format: 'esm' });
  return import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(code)}`);
}

describe('rendered session helpers', () => {
  it.each(['node', 'deno', 'bun'] as const)(
    'keeps %s helpers and page tests formatted',
    async (runtime) => {
      const generated = generateFullStackModule(names, { runtime, page: true });
      for (const path of [
        'test/support/session.ts',
        SIGN_IN_SUPPORT_PATH,
        'src/modules/articles/articles.e2e.test.ts',
      ]) {
        const source = byPath(generated, path);
        expect(
          await format(source, {
            parser: 'typescript',
            printWidth: 100,
            singleQuote: true,
          }),
          path,
        ).toBe(source);
      }
    },
  );

  it.each([302, 303])(
    'signs in with the default email and joins cookies after %s',
    async (status) => {
      const helpers = await sessionHelpers();
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(null, {
          status,
          headers: [
            ['set-cookie', 'session=rotated; HttpOnly'],
            ['set-cookie', 'other=value; Path=/'],
          ],
        }),
      );
      try {
        expect(
          await helpers.signIn('http://app', {
            cookie: 'session=anonymous',
            token: 'csrf',
            headers: () => ({}),
          }),
        ).toBe('session=rotated; other=value');
        const [url, init] = fetch.mock.calls[0]!;
        expect(url).toBe('http://app/login');
        expect(init).toMatchObject({
          method: 'POST',
          redirect: 'manual',
          headers: {
            cookie: 'session=anonymous',
            'content-type': 'application/x-www-form-urlencoded',
          },
        });
        expect(String(init?.body)).toBe('email=e2e%40example.test&_csrf=csrf');
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it.each([
    [200, 'session=unexpected', 'POST /login did not redirect after sign-in.'],
    [303, '', 'POST /login returned no rotated session cookie.'],
  ] as const)('rejects a broken placeholder sign-in (%s)', async (status, cookie, error) => {
    const helpers = await sessionHelpers();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status,
        headers: cookie === '' ? {} : { 'set-cookie': cookie },
      }),
    );
    try {
      await expect(
        helpers.signIn('http://app', {
          cookie: 'session=anonymous',
          token: 'csrf',
          headers: () => ({}),
        }),
      ).rejects.toThrow(error);
    } finally {
      fetch.mockRestore();
    }
  });

  it('uses the anonymous token to sign in and returns the rotated cookie, token and headers', async () => {
    const helpers = await sessionHelpers();
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response('<input name="_csrf" value="anonymous-token">', {
          headers: { 'set-cookie': 'session=anonymous; HttpOnly' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 303,
          headers: { 'set-cookie': 'session=signed-in; HttpOnly' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('<input name="_csrf" value="rotated-token">', {
          headers: { 'set-cookie': 'session=refreshed; HttpOnly' },
        }),
      );
    try {
      const session = await helpers.signedInSession('http://app', 'custom@example.test');
      expect(session.cookie).toBe('session=refreshed');
      expect(session.token).toBe('rotated-token');
      expect(session.headers({ accept: 'text/html' })).toEqual({
        cookie: 'session=refreshed',
        'x-csrf-token': 'rotated-token',
        accept: 'text/html',
      });
      expect(String(fetch.mock.calls[1]?.[1]?.body)).toBe(
        'email=custom%40example.test&_csrf=anonymous-token',
      );
      expect(fetch.mock.calls[2]).toEqual([
        'http://app/login',
        {
          headers: { cookie: 'session=signed-in' },
        },
      ]);
    } finally {
      fetch.mockRestore();
    }
  });
});

describe('generateModule in a full-stack project', () => {
  const files = generateModule(names, {
    runtime: 'node',
    plugins: FULL_STACK,
    modules: ['products'],
  });

  it('writes the request-bound module shape', () => {
    expect(files.map((file) => file.path)).toEqual([
      'src/modules/articles/articles.types.ts',
      'src/modules/articles/articles.service.ts',
      'src/modules/articles/articles.token.ts',
      'src/modules/articles/articles.controller.ts',
      'src/modules/articles/index.ts',
      'src/modules/index.ts',
      'src/modules/articles/articles.test.ts',
      'test/support/context.ts',
      'src/modules/articles/articles.e2e.test.ts',
      'test/support/server.ts',
      'test/support/session.ts',
      'test/support/sign-in.ts',
      'src/shared/require-signed-in.ts',
      'test/support/app.ts',
    ]);
  });

  it('names the token module.<name> and serves /api/<name> through resolveRequestService', () => {
    expect(byPath(files, 'src/modules/articles/articles.token.ts')).toContain(
      "export const ARTICLES = requestServiceToken<ArticlesService>('module.articles');",
    );
    const controller = byPath(files, 'src/modules/articles/articles.controller.ts');
    expect(controller).toContain("router.group('/api/articles'");
    expect(controller).toContain('resolveRequestService(ctx, ARTICLES)');
    // Every route is behind sign-in (V13-186): the middleware `g module` writes
    // once to src/shared, imported by the controller that lists it.
    expect(controller).not.toContain('Not behind sign-in');
    expect(controller).toContain(
      "import { requireSignedIn } from '../../shared/require-signed-in.ts';",
    );
    expect(controller.match(/middleware: \[requireSignedIn\]/g)).toHaveLength(5);
    expect(byPath(files, 'src/modules/articles/articles.service.ts')).toContain(
      'export function articlesService(ctx: IRequestContext): ArticlesService',
    );
  });

  it('writes the sign-in middleware create-only, owned by the application', () => {
    const guard = files.find((file) => file.path === 'src/shared/require-signed-in.ts');
    expect(guard).toEqual({
      path: 'src/shared/require-signed-in.ts',
      createOnly: true,
      contents: renderRequireSignedIn(),
    });
    const contents = renderRequireSignedIn();
    expect(contents).toContain("import { getSession } from '@setu-ts/session-plugin';");
    expect(contents).toContain("unauthorized('Sign in first.')");
    // It mirrors the page guard and names where a bearer check goes.
    expect(contents).toContain('mirrors the page guard `requireUser`');
    expect(contents).toContain('bearer check');
    expect(contents).toContain('`authenticationFailureInit(ctx)`');
  });

  it('answers an anonymous request 401 without running the pipeline below the middleware', async () => {
    // The rendered module's bare imports are bundled from the REAL workspace
    // sources, so this drives the real `getSession` and the real `unauthorized`
    // factory — the same `errorHandler` input the template answers with.
    const bundled = await esbuild.build({
      stdin: {
        contents: renderRequireSignedIn(),
        loader: 'ts',
        resolveDir: '/',
        sourcefile: 'require-signed-in.ts',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      alias: {
        '@setu-ts/common': relativePackageSource('common'),
        '@setu-ts/exceptions': relativePackageSource('exceptions'),
        '@setu-ts/session-plugin': relativePackageSource('session-plugin'),
      },
    });
    const code = bundled.outputFiles[0]!.text;
    const mod: {
      requireSignedIn: (ctx: unknown, next: () => Promise<void>) => Promise<void>;
    } = await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(code)}`);
    const ctxOf = (email: unknown) => ({
      services: {
        get: (token: string) =>
          token === CAPABILITIES.SESSION
            ? { from: () => ({ get: (key: string) => (key === 'userEmail' ? email : undefined) }) }
            : undefined,
      },
    });
    let downstream = 0;
    const next = (): Promise<void> => {
      downstream += 1;
      return Promise.resolve();
    };
    // Signed in: the pipeline below the middleware runs.
    await mod.requireSignedIn(ctxOf('reader@example.test'), next);
    expect(downstream).toBe(1);
    // Anonymous: the middleware throws before next(), so no handler below runs.
    downstream = 0;
    const failure = await mod.requireSignedIn(ctxOf(undefined), next).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(downstream).toBe(0);
    expect(failure).toMatchObject({ statusCode: 401, message: 'Sign in first.' });
    // The template's errorHandler builds the 401 body from this error's status
    // hint — the ONE source of its Problem Details members, in the shape
    // `respondWithError` takes: `title`/`status`/`detail` present, and no
    // `message` member for the caller (the wire-level field-by-field assertion
    // is the generated e2e case, which runs against the real formatter).
    const hint = httpStatusHintOf(failure as Error);
    expect(hint).toMatchObject({ status: 401, title: 'Unauthorized', detail: 'Sign in first.' });
    expect(hint !== undefined && 'message' in hint).toBe(false);
  });

  it('registers the service from the managed index and lists every module', () => {
    expect(byPath(files, 'src/modules/articles/index.ts')).toContain(
      'services.register(ARTICLES, requestService(articlesService));',
    );
    const barrel = byPath(files, 'src/modules/index.ts');
    expect(barrel).toContain('registerArticlesModule(router, services);');
    expect(barrel).toContain('registerProductsModule(router, services);');
  });

  it('writes tests that sign in and send the session token on unsafe requests (X91-2)', () => {
    for (const path of ['src/modules/articles/articles.e2e.test.ts']) {
      const test = byPath(files, path);
      expect(test, path).toContain(
        "import { anonymousSession, signedInSession } from '../../../test/support/session.ts';",
      );
      expect(test, path).toContain(
        "headers: session.headers({ 'content-type': 'application/json' })",
      );
    }
    const e2e = byPath(files, 'src/modules/articles/articles.e2e.test.ts');
    // The API is behind sign-in: the happy path signs in, and the anonymous
    // session drives the 401 refusal (V13-186, V13-188).
    expect(e2e).toContain('const session = await signedInSession(server.baseUrl);');
    expect(e2e).toContain('assert.deepStrictEqual(refused.status, 401);');
    expect(e2e).toContain('await anonymousSession(server.baseUrl)');
    const support = renderSessionSupport();
    expect(support).toContain("await fetch(baseUrl + '/login')");
    expect(support).toContain("'x-csrf-token': token");
    expect(support).toContain('getSetCookie()');
  });

  it('writes no page without --page, and the page with it', () => {
    expect(files.some((file) => file.path === modulePagePath(names))).toBe(false);
    const withPage = generateFullStackModule(names, { runtime: 'deno', page: true });
    const page = byPath(withPage, 'app/routes/_app/articles._index.tsx');
    expect(page).toContain('export const middleware = [requireUser];');
    expect(page).toContain('await getService(context, ARTICLES).list()');
    expect(page).toContain(
      "import type { Article } from '~kernel/modules/articles/articles.types.ts';",
    );
    expect(page).toContain(
      "import { ARTICLES } from '~kernel/modules/articles/articles.token.ts';",
    );
    // A page imports nothing else from the kernel by value (setu.E017).
    expect(page.match(/from '~kernel\//g)).toHaveLength(2);
  });

  it.each([
    [false, FULL_STACK],
    [true, new Set([...FULL_STACK, 'database-plugin'])],
  ])('gives the unit test a context with a memory database: %s', (database, plugins) => {
    const generated = generateModule(names, { runtime: 'node', plugins });
    const context = generated.find((file) => file.path === MODULE_CONTEXT_PATH);
    expect(context?.createOnly).toBe(true);
    expect(context?.contents).toBe(renderModuleContextSupport(database));
    expect(context?.contents.includes("DatabasePlugin({ type: 'memory' })")).toBe(database);
    const test = byPath(generated, 'src/modules/articles/articles.test.ts');
    expect(test).toContain("import { withModuleContext } from '../../../test/support/context.ts';");
    expect(test).not.toContain('createTestContext');
    expect(test.match(/await withModuleContext\(/g)).toHaveLength(2);
  });

  it.each([undefined, 'title:string,count:number,done:boolean?', 'b:boolean'])(
    'lays the Deno tests out as deno fmt does, fields %s',
    async (spec) => {
      const parsed = spec === undefined ? undefined : parseFields(spec);
      if (parsed !== undefined && !('fields' in parsed)) throw new Error(parsed.message);
      const generated = generateFullStackModule(names, {
        runtime: 'deno',
        page: true,
        api: true,
        database: true,
        ...(parsed === undefined ? {} : { fields: parsed.fields }),
      });
      for (const path of [
        MODULE_CONTEXT_PATH,
        'src/modules/articles/articles.test.ts',
        'src/modules/articles/articles.e2e.test.ts',
        'test/support/pages.ts',
      ]) {
        const source = byPath(generated, path);
        expect(
          await format(source, { parser: 'typescript', printWidth: 100, singleQuote: true }),
          path,
        ).toBe(source);
      }
    },
  );

  it('uses the Deno harness idiom on Deno', () => {
    const deno = generateFullStackModule(names, { runtime: 'deno' });
    expect(byPath(deno, 'src/modules/articles/articles.test.ts')).toContain(
      'expect(await service.get(record.id)).toEqual(record);',
    );
  });

  it.each([
    [{}, true, false],
    [{ page: true }, false, true],
    [{ page: true, api: true }, true, true],
  ] as const)('selects controller, index and e2e paths for %j', (options, api, page) => {
    const generated = generateFullStackModule(names, { runtime: 'node', ...options });
    expect(generated.some((file) => file.path.endsWith('.controller.ts'))).toBe(api);
    expect(
      byPath(generated, 'src/modules/articles/index.ts').includes('articles.controller.ts'),
    ).toBe(api);
    // The guard file exists exactly when a controller does: it is the
    // middleware that controller lists.
    expect(generated.some((file) => file.path === 'src/shared/require-signed-in.ts')).toBe(api);
    // The offline-test helper is written for every non-Workers target (V12-70).
    expect(generated.some((file) => file.path === 'test/support/app.ts')).toBe(true);
    const test = byPath(generated, 'src/modules/articles/articles.e2e.test.ts');
    expect(test.includes('await anonymousSession(')).toBe(true);
    expect(test.includes('await signedInSession(')).toBe(api || page);
    expect(generated.find((file) => file.path === SIGN_IN_SUPPORT_PATH)).toEqual({
      path: SIGN_IN_SUPPORT_PATH,
      createOnly: true,
      contents: renderSignInSupport(),
    });
    expect(byPath(generated, 'test/support/session.ts')).toContain(
      "import { signIn } from './sign-in.ts';",
    );
    if (page) {
      const source = byPath(generated, modulePagePath(names));
      for (const fragment of [
        'export async function action',
        'getCsrfToken(context)',
        "service.parse({ name: form.get('name') })",
        "redirect('/articles', 303)",
        "'routes/_app/articles._index'",
        "on: 'action'",
        "<Form ref={formRef} method='post' className='space-y-4'>",
        "name='_csrf'",
        'useActionData<typeof action>()',
      ])
        expect(source).toContain(fragment);
      for (const fragment of [
        "'/articles.data?index'",
        'A non-empty name is required.',
        'session.token',
        "createdResponse.headers.get('location')",
        // The .data request creates a record of its own, found by its value.
        '...{ name: uniqueData }, _csrf: session.token',
        'dataRecord !== undefined, true',
        'import { anonymousSession, signedInSession }',
        'unsigned.status, 302',
        "unsigned.headers.get('location'), '/login'",
        "name: 'Anonymous refusal', _csrf: anonymous.token",
        "(await afterUnsigned.text()).includes('Anonymous refusal'), false",
      ])
        expect(test).toContain(fragment);
      expect(test).toContain("createdResponse.headers.get('location'), '/articles'");
      expect(test).toContain(
        "import { pageData, type PageSession, postForm, submitForm } from '../../../test/support/pages.ts';",
      );
      expect(test).toContain("submitForm(\n        server.baseUrl,\n        '/articles?index',");
      expect(test).toContain("'routes/_app/articles._index',\n        session,");
      expect(test).toContain('String(item.name) === unique');
      for (const request of ['refused', 'unsigned']) {
        expect(test).toContain(
          `const ${request} = await fetch(server.baseUrl + '/articles?index',`,
        );
      }
      expect(test).toContain('const invalid = await submitForm(');
      expect(test).toContain("alertText, 'A non-empty name is required.'");
      expect(test).not.toContain('${names.');
    }
  });

  it('shares trimmed-name parsing across both write paths and tests it', () => {
    const service = byPath(files, 'src/modules/articles/articles.service.ts');
    expect(service).toContain('parse(value: { readonly name?: unknown }): ArticleInput | string');
    expect(service).toContain('_raw.name.trim()');
    const controller = byPath(files, 'src/modules/articles/articles.controller.ts');
    expect(controller).not.toContain('inputOf');
    // Create parses the whole shape; PATCH parses only what the body carries.
    expect(controller.match(/service\.parse\(/g)).toHaveLength(1);
    expect(controller.match(/service\.parsePatch\(/g)).toHaveLength(1);
    expect(controller).toContain('throw badRequest(input)');
    // Both writes refuse a body that is not a JSON object instead of reading it as {}.
    expect(
      controller.match(
        /if \(typeof body !== 'object' \|\| body === null \|\| Array\.isArray\(body\)\) \{\n\s+throw badRequest\('The request body must be a JSON object\.'\);/g,
      ),
    ).toHaveLength(2);
    expect(controller).not.toContain('? body : {}');
    expect(byPath(files, 'src/modules/articles/articles.test.ts')).toContain('service.parse(');
    const support = renderSessionSupport();
    const signIn = renderSignInSupport();
    expect(signIn).toContain("email = 'e2e@example.test'");
    expect(signIn).toContain('placeholder sign-in');
    expect(signIn).toContain('setu writes it once and never overwrites it');
    expect(support).toContain('Regenerated by setu g module; do not edit');
    expect(support).toContain('test/support/sign-in.ts, which the application owns');
    expect(support).toContain('await signIn(baseUrl, anonymous, email)');
    expect(support).not.toContain("method: 'POST'");
    expect(support).toContain('cookie =');
    expect(support.match(/await fetch\(baseUrl \+ '\/login'/g)).toHaveLength(2);
  });

  it('refuses api without page in the schematic itself', () => {
    expect(() => generateFullStackModule(names, { runtime: 'node', api: true })).toThrow(
      '--api applies with --page: a module without a page is already reached through its /api routes.',
    );
    expect(() =>
      generateModule(names, { runtime: 'node', plugins: FULL_STACK, api: true }),
    ).toThrow('--api applies with --page');
    expect(
      generateModule(names, { runtime: 'node', plugins: FULL_STACK, page: true, api: true }).some(
        (file) => file.path.endsWith('.controller.ts'),
      ),
    ).toBe(true);
    expect(
      generateFullStackModule(names, { runtime: 'cloudflare-workers', page: true }).some((file) =>
        file.path.endsWith('/articles.test.ts'),
      ),
    ).toBe(false);
    // Workers output is unchanged by the offline-test helper: its tests boot the
    // real Worker through wrangler and take no test/support/app.ts (V12-70).
    expect(
      generateFullStackModule(names, { runtime: 'cloudflare-workers', page: true }).some(
        (file) => file.path === 'test/support/app.ts',
      ),
    ).toBe(false);
    for (const plugins of [
      new Set<string>(),
      new Set(['react-router-plugin', 'decorator-plugin']),
    ]) {
      expect(() =>
        generateModule(names, { runtime: 'node', plugins, page: true, api: true }),
      ).toThrow();
    }
  });
});

describe('test/support/app.ts', () => {
  it('is written create-only and exports createTestApplication over the project root', () => {
    const files = generateFullStackModule(names, { runtime: 'node' });
    const app = files.find((file) => file.path === 'test/support/app.ts');
    expect(app).toEqual({
      path: 'test/support/app.ts',
      createOnly: true,
      contents: renderTestAppSupport(),
    });
    const contents = renderTestAppSupport();
    expect(contents).toContain("import { createTestApp } from '@setu-ts/testing';");
    expect(contents).toContain("import { createApp } from '../../setu.config.ts';");
    expect(contents).toContain(
      'export async function createTestApplication(): Promise<IKernelApplication> {',
    );
    expect(contents).toContain('return createTestApp({ app: await createApp() });');
  });
});

describe('generateModule outside full-stack is unchanged', () => {
  it('keeps the REST module shape, with no token, page or session helper', () => {
    const files = generateModule(names, { runtime: 'node', plugins: new Set() });
    const paths = files.map((file) => file.path);
    expect(paths).not.toContain('src/modules/articles/articles.token.ts');
    expect(paths).not.toContain('test/support/session.ts');
    expect(paths).not.toContain(modulePagePath(names));
    expect(byPath(files, 'src/modules/articles/articles.controller.ts')).toContain(
      "router.group('/articles'",
    );
  });
});

describe('setu generate module --page', () => {
  function project(manifest: Record<string, string>) {
    const fs = createFakeFs({
      '/app/package.json': JSON.stringify({ dependencies: manifest }),
      '/app/setu.config.ts': 'registerModules(app.router, app.services);',
      '/app/app/routes.ts': 'export default [];\n',
    });
    const out = createRecorder();
    const err = createRecorder();
    const run = (argv: readonly string[]) =>
      runGenerateCommand(parseArgs(argv), {
        warnAboutAncestorManifest: () => {},
        fs,
        cwd: '/app',
        now: () => 0,
        log: out.sink,
        error: err.sink,
        runCommand: () => Promise.resolve({ code: 0, stdout: '[]', stderr: '' }),
      });
    return { fs, out, err, run };
  }

  it('writes the page route in a full-stack project', async () => {
    const h = project({ '@setu-ts/react-router-plugin': '^0.11.0', '@setu-ts/common': '^0.11.0' });
    expect(await h.run(['module', 'articles', '--page']), h.err.text()).toBe(0);
    expect(h.fs.has('/app/app/routes/_app/articles._index.tsx')).toBe(true);
    expect(h.fs.has('/app/src/modules/articles/articles.controller.ts')).toBe(false);
    expect(h.fs.read('/app/src/modules/articles/index.ts')).toContain(
      'services.register(ARTICLES, requestService(articlesService));',
    );
  });

  it('passes --api through only with --page', async () => {
    const h = project({ '@setu-ts/react-router-plugin': '^0.13.0' });
    expect(await h.run(['module', 'articles', '--api'])).toBe(2);
    expect(h.err.text()).toContain(
      '--api applies with --page: a module without a page is already reached through its /api routes.',
    );
    expect(await h.run(['module', 'articles', '--page', '--api']), h.err.text()).toBe(0);
    expect(h.fs.has('/app/src/modules/articles/articles.controller.ts')).toBe(true);
  });

  it.each([
    [{}, ['module', 'articles'], 'full-stack template', 1],
    [
      { '@setu-ts/react-router-plugin': '^0.13.0', '@setu-ts/decorator-plugin': '^0.13.0' },
      ['module', 'articles'],
      'functional generation',
      1,
    ],
    [{ '@setu-ts/react-router-plugin': '^0.13.0' }, ['service', 'billing'], 'applies only', 2],
  ] as const)('refuses --page --api for %j', async (manifest, args, message, code) => {
    const h = project(manifest);
    expect(await h.run([...args, '--page', '--api'])).toBe(code);
    expect(h.err.text()).toContain(message);
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('lists the page route under --dry-run without writing it', async () => {
    const h = project({ '@setu-ts/react-router-plugin': '^0.11.0' });
    expect(await h.run(['module', 'articles', '--page', '--dry-run']), h.err.text()).toBe(0);
    expect(h.out.text()).toContain('app/routes/_app/articles._index.tsx');
    expect(h.fs.has('/app/app/routes/_app/articles._index.tsx')).toBe(false);
  });

  it('refuses --page outside full-stack, naming the template', async () => {
    const h = project({});
    expect(await h.run(['module', 'articles', '--page'])).toBe(1);
    expect(h.err.text()).toContain('--page needs the full-stack template');
    expect(h.fs.has('/app/src/modules/articles/index.ts')).toBe(false);
  });

  it('refuses --page in a class-based full-stack project (PR review)', async () => {
    const h = project({
      '@setu-ts/react-router-plugin': '^0.11.0',
      '@setu-ts/decorator-plugin': '^0.11.0',
    });
    expect(await h.run(['module', 'articles', '--page'])).toBe(1);
    expect(h.err.text()).toContain('--page needs functional generation');
    expect(h.fs.has('/app/src/modules/articles/index.ts')).toBe(false);
  });

  it('refuses --page on any schematic but module', async () => {
    const h = project({ '@setu-ts/react-router-plugin': '^0.11.0' });
    expect(await h.run(['service', 'billing', '--page'])).toBe(2);
    expect(h.err.text()).toContain('--page applies only to `g module`');
  });
});

describe('page test support', () => {
  it('writes a managed pages.ts only with a page', () => {
    const paths = (options: { page?: boolean; api?: boolean }) =>
      generateFullStackModule(names, { runtime: 'node', ...options })
        .filter((file) => file.path === PAGES_SUPPORT_PATH)
        .map((file) => file.managed);
    expect(paths({})).toEqual([]);
    expect(paths({ page: true })).toEqual([true]);
    expect(paths({ page: true, api: true })).toEqual([true]);
    const api = generateFullStackModule(names, { runtime: 'node' });
    expect(byPath(api, 'src/modules/articles/articles.e2e.test.ts')).not.toContain('pages.ts');
  });

  it('posts a CSRF form and decodes loader data with React Router', () => {
    const pages = renderPagesSupport();
    expect(pages).toContain(
      "import { UNSAFE_decodeViaTurboStream as decodeViaTurboStream } from 'react-router';",
    );
    expect(pages).toContain('body: new URLSearchParams({ ...fields, _csrf: session.token })');
    expect(pages).toContain("redirect: 'manual'");
    expect(pages).toContain("'.data?_routes=' + encodeURIComponent(routeId)");
    expect(pages).toContain('globalThis as unknown as Parameters<typeof decodeViaTurboStream>[1]');
    expect(pages).not.toContain('decodeViaTurboStream(response.body, globalThis)');
    expect(pages).toContain("!('data' in route)");
  });
});

describe('full-stack module --fields', () => {
  const parsed = parseFields('title:string,price:number,active:boolean?');
  if ('message' in parsed) throw new Error(parsed.message);
  const fields = parsed.fields;
  const files = generateFullStackModule(names, { runtime: 'node', page: true, api: true, fields });

  it('types list the fields on the record and the input, plus id on the record', () => {
    const types = byPath(files, 'src/modules/articles/articles.types.ts');
    expect(types).toContain('readonly title: string;');
    expect(types).toContain('readonly price: number;');
    expect(types.match(/readonly active\?: boolean \| null;/g)).toHaveLength(2);
    expect(types).toContain('readonly id: string;');
    expect(types).not.toContain('readonly name: string;');
  });

  it('parse carries one rule per field and the parameter type lists them', () => {
    const service = byPath(files, 'src/modules/articles/articles.service.ts');
    expect(service).toContain(
      'parse(value: { readonly title?: unknown; readonly price?: unknown; readonly active?: unknown })',
    );
    expect(service).toContain("return 'A non-empty title is required.'");
    expect(service).toContain("return 'A number is required for price.'");
    expect(service).toContain("_raw.active === 'on'");
    expect(service).toContain('a.title.localeCompare(b.title)');
  });

  it('the e2e reads the module table, not the first row a layout renders', () => {
    const page = byPath(files, modulePagePath(names));
    expect(page).toContain("<table data-list='articles'");
    const e2e = byPath(files, 'src/modules/articles/articles.e2e.test.ts');
    const source = /(\/data-list=[^\n]*?\/)\.exec\(html\)/.exec(e2e)?.[1];
    expect(source).toBeDefined();
    const body = source!.slice(1, -1);
    const pattern = new RegExp(body);
    const html =
      '<nav><ul><li>Dashboard</li></ul></nav>' +
      '<table data-list="articles" class="w-full text-sm"><tr><td><a href="/articles/x">Example</a></td></tr></table>';
    expect(pattern.exec(html)?.[1]).toBe('<tr><td><a href="/articles/x">Example</a></td></tr>');
  });

  it('page renders one input per field and passes them to parse', () => {
    const page = byPath(files, modulePagePath(names));
    const flat = page.replace(/\s+/g, ' ');
    expect(flat).toContain(
      "<input name='title' required maxLength={200} readOnly={submitting} className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs' />",
    );
    expect(flat).toContain(
      "<input type='number' name='price' required step='any' readOnly={submitting} className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs' />",
    );
    expect(page).toContain("<input type='checkbox' name='active' disabled={submitting} />");
    expect(page).toContain("<label className='flex items-center gap-2 text-sm font-medium'>");
    expect(page).toContain(
      "service.parse({ title: form.get('title'), price: form.get('price'), active: form.get('active') ?? undefined })",
    );
    expect(page).toContain('>{item.title}</Link>');
  });

  it('type-checks the types and service under strict + exactOptionalPropertyTypes', () => {
    const virtual = new Map<string, string>(
      [
        [
          'src/modules/articles/articles.types.ts',
          byPath(files, 'src/modules/articles/articles.types.ts'),
        ],
        [
          'src/modules/articles/articles.service.ts',
          byPath(files, 'src/modules/articles/articles.service.ts'),
        ],
      ].map(([path, contents]) => [`/app/${path}`, contents]),
    );
    expect(typeCheckVirtual(virtual)).toEqual([]);
  });

  it('runtime: parse reads form and JSON shapes, refuses missing required, omits absent optional', async () => {
    const service = byPath(files, 'src/modules/articles/articles.service.ts');
    const js = ts.transpileModule(service, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod: {
      articlesService: (ctx: unknown) => {
        parse: (value: Record<string, unknown>) => Record<string, unknown> | string;
        parsePatch: (value: Record<string, unknown>) => Record<string, unknown> | string;
        create: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
        get: (id: string) => Promise<Record<string, unknown> | undefined>;
      };
    } = await import(`data:text/javascript,${encodeURIComponent(js)}`);
    const svc = mod.articlesService({});
    // create assigns its own id last: an id in the input cannot replace it.
    const created = await svc.create({ title: 'Copy', price: 1, id: 'caller' });
    expect(created['id']).not.toBe('caller');
    expect(await svc.get(String(created['id']))).toEqual(created);
    // Form-shaped: strings, checkbox 'on'.
    expect(svc.parse({ title: '  Example  ', price: '1', active: 'on' })).toStrictEqual({
      title: 'Example',
      price: 1,
      active: true,
    });
    // JSON-shaped: native types.
    expect(svc.parse({ title: 'Example', price: 1, active: true })).toStrictEqual({
      title: 'Example',
      price: 1,
      active: true,
    });
    // Required missing → the field's message.
    expect(svc.parse({})).toBe('A non-empty title is required.');
    expect(svc.parse({ title: 'Example' })).toBe('A number is required for price.');
    expect(svc.parse({ title: 'Example', price: 'abc' })).toBe('A number is required for price.');
    // Optional absent → the key is absent.
    expect(svc.parse({ title: 'Example', price: 1 })).toStrictEqual({ title: 'Example', price: 1 });
    // 'on' → true; 'false' → false when present.
    expect(svc.parse({ title: 'Example', price: 1, active: 'on' })).toMatchObject({ active: true });
    expect(svc.parse({ title: 'Example', price: 1, active: 'false' })).toMatchObject({
      active: false,
    });
    // Partial (parsePatch): present fields are validated exactly like create;
    // absent fields are left out, so an omitted boolean is never written.
    expect(svc.parsePatch({ title: 'Renamed' })).toStrictEqual({ title: 'Renamed' });
    expect(svc.parsePatch({})).toStrictEqual({});
    expect(svc.parsePatch({ title: '', price: 1 })).toBe('A non-empty title is required.');
    expect(svc.parsePatch({ title: 'Example', price: 'abc' })).toBe(
      'A number is required for price.',
    );
    expect(svc.parsePatch({ active: false })).toStrictEqual({ active: false });
    expect(svc.parsePatch({ title: 'Renamed', price: 2 })).toStrictEqual({
      title: 'Renamed',
      price: 2,
    });
  });

  it('runtime: a value of the wrong type is refused, never dropped or read as false', async () => {
    const all = parseFields('title:string,done:boolean,note:string?,count:number?,flag:boolean?');
    if ('message' in all) throw new Error(all.message);
    const generated = generateFullStackModule(deriveNames('tasks'), {
      runtime: 'node',
      page: true,
      api: true,
      fields: all.fields,
    });
    const js = ts.transpileModule(byPath(generated, 'src/modules/tasks/tasks.service.ts'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod: {
      tasksService: (ctx: unknown) => {
        parse: (value: Record<string, unknown>) => Record<string, unknown> | string;
        parsePatch: (value: Record<string, unknown>) => Record<string, unknown> | string;
      };
    } = await import(`data:text/javascript,${encodeURIComponent(js)}`);
    const svc = mod.tasksService({});
    // An unchecked checkbox sends nothing: the page action reads the form's
    // `null` as absent (`form.get(f) ?? undefined`), and the required boolean is
    // false. A JSON `null` for it is refused.
    const form = new FormData();
    form.set('title', 'A');
    expect(
      svc.parse({ title: form.get('title'), done: form.get('done') ?? undefined }),
    ).toStrictEqual({
      title: 'A',
      done: false,
    });
    expect(svc.parse({ title: 'A', done: null })).toBe('A boolean is required for done.');
    expect(svc.parse({ title: 'A', done: 'false' })).toStrictEqual({ title: 'A', done: false });
    expect(svc.parse({ title: 'A', done: 'invalid' })).toBe('A boolean is required for done.');
    expect(svc.parsePatch({ done: 'invalid' })).toBe('A boolean is required for done.');
    expect(svc.parsePatch({ done: 1 })).toBe('A boolean is required for done.');
    expect(svc.parsePatch({ flag: 'invalid' })).toBe('A boolean is required for flag.');
    expect(svc.parsePatch({ flag: 'on' })).toStrictEqual({ flag: true });
    expect(svc.parsePatch({ note: 42 })).toBe('Text is required for note.');
    expect(svc.parsePatch({ count: true })).toBe('A number is required for count.');
    // In a PATCH, null and blank clear an optional field; an absent one is left out.
    const cleared = { note: null, count: null, flag: null };
    expect(svc.parsePatch({ note: null, count: '', flag: '' })).toStrictEqual(cleared);
    expect(svc.parsePatch({ note: '  ', count: null, flag: null })).toStrictEqual(cleared);
    expect(svc.parsePatch({})).toStrictEqual({});
    // On create, null is stored as sent and blank is a field that was not given.
    const base = { title: 'A', done: false };
    expect(svc.parse({ title: 'A', ...cleared })).toStrictEqual({ ...base, ...cleared });
    expect(svc.parse({ title: 'A', note: ' ', count: ' ', flag: '' })).toStrictEqual(base);
    // A required field takes no null.
    expect(svc.parsePatch({ title: null })).toBe('A non-empty title is required.');
  });

  it('is byte-identical to the default without --fields', () => {
    expect(
      generateFullStackModule(deriveNames('products'), {
        runtime: 'node',
        modules: [],
        page: true,
        api: true,
      }),
    ).toEqual(defaults['module-full-stack']);
  });

  it('the default parser patches nothing when the name is absent', async () => {
    const files = generateFullStackModule(deriveNames('products'), {
      runtime: 'node',
      modules: [],
      page: true,
      api: true,
    });
    const js = ts.transpileModule(byPath(files, 'src/modules/products/products.service.ts'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod: {
      productsService: (ctx: unknown) => {
        parse: (input: Record<string, unknown>) => Record<string, unknown> | string;
        parsePatch: (input: Record<string, unknown>) => Record<string, unknown> | string;
      };
    } = await import(`data:text/javascript,${encodeURIComponent(js)}`);
    const svc = mod.productsService({});
    // PATCH {} changes nothing; PATCH { name: '' } is refused like create.
    expect(svc.parsePatch({})).toStrictEqual({});
    expect(svc.parsePatch({ name: '' })).toBe('A non-empty name is required.');
    expect(svc.parsePatch({ name: 'Renamed' })).toStrictEqual({ name: 'Renamed' });
    expect(svc.parse({})).toBe('A non-empty name is required.');
    const name = 'a'.repeat(201);
    expect(svc.parse({ name })).toBe('Use at most 200 characters for name.');
    expect(svc.parsePatch({ name })).toBe('Use at most 200 characters for name.');
  });
});

describe('full-stack module --fields rendering arms', () => {
  const names = deriveNames('items');
  const fieldsOf = (value: string) => {
    const parsed = parseFields(value);
    if ('message' in parsed) throw new Error(parsed.message);
    return parsed.fields;
  };
  const render = (value: string, opts: { page?: boolean; api?: boolean } = {}) =>
    generateFullStackModule(names, { runtime: 'node', fields: fieldsOf(value), ...opts });
  const serviceOf = (value: string) => byPath(render(value), 'src/modules/items/items.service.ts');
  const parseOf = async (value: string) => {
    const js = ts.transpileModule(serviceOf(value), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod: {
      itemsService: (ctx: unknown) => {
        parse: (input: Record<string, unknown>) => Record<string, unknown> | string;
        parsePatch: (input: Record<string, unknown>) => Record<string, unknown> | string;
      };
    } = await import(`data:text/javascript,${encodeURIComponent(js)}`);
    return mod.itemsService({}).parse;
  };
  const parsePatchOf = async (value: string) => {
    const js = ts.transpileModule(serviceOf(value), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod: {
      itemsService: (ctx: unknown) => {
        parsePatch: (input: Record<string, unknown>) => Record<string, unknown> | string;
      };
    } = await import(`data:text/javascript,${encodeURIComponent(js)}`);
    return mod.itemsService({}).parsePatch;
  };

  it('renders every type required and optional, and parse handles each', async () => {
    const value = 's:string,n:number,b:boolean,so:string?,no:number?,bo:boolean?';
    const service = serviceOf(value);
    expect(service).toContain('const b = _raw.b === undefined ? false : _raw.b === true');
    expect(service).toContain(
      "if (typeof _raw.so !== 'string') return 'Text is required for so.';",
    );
    for (const field of ['so', 'no', 'bo']) {
      expect(service).toContain(`if (_raw.${field} === null) {\n      _input.${field} = null;`);
    }
    const parse = await parseOf(value);
    // Required boolean is always present (absent = false); optional keys absent.
    expect(parse({ s: 'x', n: 1 })).toStrictEqual({ s: 'x', n: 1, b: false });
    // Optional number present but not finite is refused.
    expect(parse({ s: 'x', n: 1, no: 'abc' })).toBe('A number is required for no.');
    // Optional string empty after trimming is omitted.
    expect(parse({ s: 'x', n: 1, so: '   ' })).toStrictEqual({ s: 'x', n: 1, b: false });
    // Optional boolean 'on' → true.
    expect(parse({ s: 'x', n: 1, bo: 'on' })).toMatchObject({ bo: true });
    // Optional string non-empty is included.
    expect(parse({ s: 'x', n: 1, so: ' note ' })).toMatchObject({ so: 'note' });
  });

  it('whitespace is not the number 0, in either branch of parse', async () => {
    // The required branch refuses whitespace outright; the optional branch
    // trims before its emptiness test, so '  ' is an absent field rather than
    // Number('  ') === 0 stored on the record.
    const parse = await parseOf('s:string,n:number,no:number?');
    expect(parse({ s: 'x', n: '  ' })).toBe('A number is required for n.');
    expect(parse({ s: 'x', n: 1, no: '  ' })).toStrictEqual({ s: 'x', n: 1 });
  });

  it('renders one shared rule body; the PATCH flag gates presence', async () => {
    const service = serviceOf('title:string,active:boolean');
    // One rule per field: the flag gates presence, and the rule itself is
    // create's own — there is no second copy of either.
    expect(service).toContain('if (!_partial || _raw.title !== undefined) {');
    expect(service).toContain('if (!_partial || _raw.active !== undefined) {');
    expect(service).toContain(
      'parse(value: { readonly title?: unknown; readonly active?: unknown }): ItemInput | string;',
    );
    expect(service).toContain(
      'parsePatch(value: { readonly title?: unknown; readonly active?: unknown }): Partial<ItemInput> | string;',
    );
    const parsePatch = await parsePatchOf('title:string,active:boolean');
    // Present fields are validated exactly like create; absent fields patch
    // nothing — an omitted boolean is never written, an explicit false is.
    expect(parsePatch({ title: 'Renamed' })).toStrictEqual({ title: 'Renamed' });
    expect(parsePatch({})).toStrictEqual({});
    expect(parsePatch({ title: '' })).toBe('A non-empty title is required.');
    expect(parsePatch({ active: false })).toStrictEqual({ active: false });
  });

  it('limits required and optional text on create and patch', async () => {
    const fields = 'title:string,note:string?';
    const parse = await parseOf(fields);
    const parsePatch = await parsePatchOf(fields);
    const limit = 'x'.repeat(200);
    const over = limit + 'x';
    expect(parse({ title: limit, note: limit })).toEqual({ title: limit, note: limit });
    expect(parse({ title: over })).toBe('Use at most 200 characters for title.');
    expect(parse({ title: limit, note: over })).toBe('Use at most 200 characters for note.');
    expect(parsePatch({ title: over })).toBe('Use at most 200 characters for title.');
    expect(parsePatch({ note: over })).toBe('Use at most 200 characters for note.');
    expect(serviceOf(fields)).not.toContain('PARSE_LOCAL_NAMES');
  });

  it('generates persisted PATCH and numeric validation assertions for every required number', () => {
    const test = byPath(
      render('title:string,price:number,quantity:number'),
      'src/modules/items/items.test.ts',
    );
    expect(test).toContain('await service.get(record.id), patched');
    for (const field of ['price', 'quantity']) {
      expect(test).toContain(`${field}: 'invalid'`);
      expect(test).toContain(`A number is required for ${field}.`);
    }
  });

  it('the PATCH route parses only what the body carries', () => {
    const files = render('title:string,active:boolean', { page: true, api: true });
    const controller = byPath(files, 'src/modules/items/items.controller.ts');
    expect(controller).toContain('service.parsePatch(');
    // Create still parses the whole shape; PATCH is the only partial caller.
    expect(controller.match(/service\.parse\(/g)).toHaveLength(1);
  });

  it('a field named after a parser local name type-checks and loads', async () => {
    // parse binds its payload, accumulator and text scratch under
    // PARSE_LOCAL_NAMES, all leading-underscore, which the --fields grammar
    // (`^[a-z]`) refuses — so the table walks the renderer's ACTUAL local
    // names and no field can ever take one. The admitted near-names (`raw`,
    // `input`, `text`, the local without its underscore) each render a
    // service that compiles and imports; `text` once shadowed the
    // optional-number scratch into a TDZ.
    for (const local of PARSE_LOCAL_NAMES) {
      expect('message' in parseFields(`${local}:number`), local).toBe(true);
    }
    // One program type-checks every entry, each in a directory named after it:
    // a program per entry re-checked the whole framework source twenty times.
    const virtual = new Map<string, string>();
    const services: [entry: string, service: string][] = [];
    for (const local of PARSE_LOCAL_NAMES) {
      const name = local.replace(/^_/, '');
      for (const entry of [
        `${name}:string`,
        `${name}:number`,
        `${name}:boolean`,
        `${name}:number?`,
      ]) {
        const files = render(entry, { page: true, api: true });
        const service = byPath(files, 'src/modules/items/items.service.ts');
        const dir = `/app/${encodeURIComponent(entry)}/src/modules/items`;
        virtual.set(`${dir}/items.types.ts`, byPath(files, 'src/modules/items/items.types.ts'));
        virtual.set(`${dir}/items.service.ts`, service);
        services.push([entry, service]);
      }
    }
    expect(services).toHaveLength(PARSE_LOCAL_NAMES.length * 4);
    expect(typeCheckVirtual(virtual)).toEqual([]);
    for (const [entry, service] of services) {
      const js = ts.transpileModule(service, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const mod: { itemsService: (ctx: unknown) => unknown } = await import(
        `data:text/javascript,${encodeURIComponent(js)}`
      );
      expect(typeof mod.itemsService, entry).toBe('function');
    }
  }, 120_000);

  it('stores an optional number sent as a JSON number', async () => {
    // The trimmed-text scratch only applies to strings: a JSON number used to
    // compute an empty text, and the field was silently dropped.
    const parse = await parseOf('title:string,count:number?');
    expect(parse({ title: 'a', count: 5 })).toStrictEqual({ title: 'a', count: 5 });
  });

  it('a field named text does not shadow the generated scratch', async () => {
    const parse = await parseOf('text:number?');
    expect(parse({ text: '5' })).toStrictEqual({ text: 5 });
    expect(parse({})).toStrictEqual({});
  });

  it('the page e2e posts and asserts the first REQUIRED field when the first field is optional', () => {
    // payloadForm posts the required fields only, so asserting on the FIRST
    // field (optional here) named a value the test never posted, and a freshly
    // generated project's test:e2e failed. The asserted field is the first
    // required one, exactly what moduleExample picks for the unit test.
    const files = render('note:string?,count:number', { page: true, api: true });
    const e2e = byPath(files, 'src/modules/items/items.e2e.test.ts');
    expect(e2e).toContain("count: '1'");
    // The asserted value is read OUT of the rendered table row, so a heading
    // that merely contains the same digits cannot satisfy the assertion.
    expect(e2e).toContain('const html = await read.text();');
    expect(e2e).toContain(`/data-list="items"[^>]*>([\\s\\S]*?)<\\/table>/.exec(html)?.[1] ?? ''`);
    expect(e2e).toContain('const unique = String(1 + Math.floor(Math.random() * 2_000_000_000));');
    expect(e2e).toContain('{ count: unique }');
    expect(e2e).toContain("list.includes('>' + unique + '</a>')");
    expect(e2e).toContain('String(item.count)');
    expect(e2e).not.toContain("(await read.text()).includes('1')");
    expect(e2e).not.toContain("note: '");
    expect(e2e).not.toContain("includes('Example')");
  });

  it('with no required field the page e2e posts the first field and asserts on it', () => {
    const files = render('note:string?', { page: true, api: true });
    const e2e = byPath(files, 'src/modules/items/items.e2e.test.ts');
    expect(e2e).toContain("note: 'Example'");
    expect(e2e).toContain('const html = await read.text();');
    expect(e2e).toContain(`/data-list="items"[^>]*>([\\s\\S]*?)<\\/table>/.exec(html)?.[1] ?? ''`);
    expect(e2e).toContain("const unique = 'Example ' + crypto.randomUUID();");
    expect(e2e).toContain('{ note: unique }');
    expect(e2e).toContain("list.includes('>' + unique + '</a>')");
    expect(e2e).toContain('String(item.note)');
    expect(e2e).not.toContain("(await read.text()).includes('Example')");
  });

  it('a list with no string field lists in insertion order', () => {
    const service = serviceOf('n:number,b:boolean');
    expect(service).toContain('return Promise.resolve(all);');
    expect(service).toContain('Every record, in insertion order.');
    expect(service).not.toContain('localeCompare');
    const files = render('n:number,b:boolean', { page: true, api: true });
    const page = byPath(files, modulePagePath(names));
    expect(page).toContain('>{item.n}</Link>');
    const e2e = byPath(files, 'src/modules/items/items.e2e.test.ts');
    expect(e2e).toContain("n: '1'");
    expect(e2e).toContain("b: 'on'");
  });

  it('a list whose only required field is a boolean omits the invalid-input assertion', () => {
    const files = render('b:boolean', { page: true, api: true });
    const test = byPath(files, 'src/modules/items/items.test.ts');
    expect(test).not.toContain('service.parse({})');
    expect(test).toContain('record.b');
    const e2e = byPath(files, 'src/modules/items/items.e2e.test.ts');
    expect(e2e).not.toContain('A non-empty');
    expect(e2e).not.toContain('A number is required');
    // A boolean has no value of its own, so the created record is the id the
    // list did not hold before.
    expect(e2e).not.toContain('const unique');
    expect(e2e).toContain("list.includes('>Yes</a>')");
    expect(e2e).toContain('const known = new Set(before.items.map((item) => item.id));');
    expect(e2e).toContain('loaded.items.find((item) => !known.has(item.id))');
    const page = byPath(files, modulePagePath(names));
    expect(page).toContain("{item.b ? 'Yes' : 'No'}</Link>");
    // The record page shows the boolean as Yes, not as the stored value.
    expect(byPath(files, moduleRecordPagePath(names))).toContain("{record.b ? 'Yes' : 'No'}");
  });

  it('a list whose only field is optional sorts and displays it guardedly', () => {
    const service = serviceOf('so:string?');
    expect(service).toContain("(a.so ?? '').localeCompare(b.so ?? '')");
    const files = render('so:string?', { page: true, api: true });
    const page = byPath(files, modulePagePath(names));
    expect(page).toContain('>{item.so || item.id}</Link>');
    const flat = page.replace(/\s+/g, ' ');
    expect(flat).toContain(
      "<input name='so' maxLength={200} readOnly={submitting} className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs' />",
    );
    expect(flat).not.toContain("<input name='so' required");
    const e2e = byPath(files, 'src/modules/items/items.e2e.test.ts');
    expect(e2e).toContain('const record: { id: string } = await created.json();');
    expect(e2e).toContain('typeof record.id');
  });

  it('renders a page without an API controller, and an API controller without a page', () => {
    const pageOnly = render('title:string', { page: true });
    expect(pageOnly.some((f) => f.path === modulePagePath(names))).toBe(true);
    expect(pageOnly.some((f) => f.path.endsWith('items.controller.ts'))).toBe(false);
    const apiOnly = render('title:string');
    expect(apiOnly.some((f) => f.path.endsWith('items.controller.ts'))).toBe(true);
    expect(apiOnly.some((f) => f.path === modulePagePath(names))).toBe(false);
    expect(() => render('title:string', { api: true })).toThrow();
  });
});
