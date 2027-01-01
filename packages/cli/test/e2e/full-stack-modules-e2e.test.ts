/**
 * Generated-output gate: articles --page and notes --page --api pass the
 * project's own gates, then write through page actions and the optional API.
 *
 * Every step runs the GENERATED project with its own scripts; nothing here is
 * hand-wired, which is the point: a page uses a module's service with no hand
 * edit to `setu.config.ts` (the ROADMAP gate).
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../test/node-helpers.ts';
import { runCli } from '../../src/cli.ts';
import { createCommandRunner } from '../../src/utils/run-command.ts';
import { npmInstall, npmRun, startOverlay, withNodeServer } from '../fixtures/node-project.ts';

/** The CSRF token of the first form in a page, or an empty string. */
function csrfTokenIn(html: string): string {
  return new RegExp('name="_csrf"\\s+value="([^"]+)"').exec(html)?.[1] ?? '';
}

/** The id of the record whose link in the page's list has this text, or an empty string. */
function recordLinkedAs(html: string, module: string, text: string): string {
  return new RegExp(`href="/${module}/([^"]+)"[^>]*>${text}</a>`).exec(html)?.[1] ?? '';
}

/** Cookie header from a response's Set-Cookie lines. */
function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((line) => line.split(';', 1)[0])
    .join('; ');
}

it(
  'page-only and page + API modules: project gates, sync and built route manifest',
  { timeout: 900_000 },
  async () => {
    const root = await tempDir({ prefix: 'full-stack-modules-' });
    const runtime = createNodeRuntimeServices();
    const output: string[] = [];
    const cli = (args: readonly string[]) =>
      runCli(args, {
        fs: runtime.fs!,
        cwd: root,
        now: () => runtime.now(),
        log: (line) => output.push(line),
        error: (line) => output.push(line),
        runCommand: createCommandRunner(),
      });
    const overlay = await startOverlay();
    try {
      expect(
        await cli(['new', 'shop', '--template', 'full-stack', '--runtime', 'node']),
        output.join('\n'),
      ).toBe(0);
      const project = `${root}/shop`;
      const installed = await npmInstall(project, overlay);
      expect(installed.code, installed.output).toBe(0);

      // (6) Baseline: the page uses the module's service with NO edit to setu.config.ts.
      const configBefore = await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8');
      // (1) The module and its page, exactly as a developer generates them.
      expect(
        await cli(['g', 'module', 'articles', '--page', '--dir', project]),
        output.join('\n'),
      ).toBe(0);
      expect(await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8')).toBe(configBefore);
      expect(
        await nodeFs.readFile(`${project}/src/modules/articles/articles.token.ts`, 'utf8'),
      ).toContain('requestServiceToken<ArticlesService>');
      await expect(
        nodeFs.stat(`${project}/src/modules/articles/articles.controller.ts`),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      // A stale managed index must be derived again without inventing a controller.
      const beforeSync = await nodeFs.readFile(`${project}/src/modules/articles/index.ts`, 'utf8');
      expect(beforeSync).not.toContain('controller');
      await nodeFs.writeFile(`${project}/src/modules/articles/index.ts`, beforeSync + '// stale\n');
      expect(await cli(['sync', '--dir', project]), output.join('\n')).toBe(0);
      const articleIndex = await nodeFs.readFile(
        `${project}/src/modules/articles/index.ts`,
        'utf8',
      );
      expect(articleIndex).toContain('requestService(articlesService)');
      expect(articleIndex).not.toContain('controller');
      expect(
        await cli(['g', 'module', 'notes', '--page', '--api', '--dir', project]),
        output.join('\n'),
      ).toBe(0);

      expect(
        await cli(['g', 'route', 'summary', '--module', 'notes', '--dir', project]),
        output.join('\n'),
      ).toBe(0);

      // A module with every field shape: the record pages are driven by hand below.
      expect(
        await cli([
          'g',
          'module',
          'tasks',
          '--page',
          '--fields',
          'title:string,done:boolean?,note:string?',
          '--dir',
          project,
        ]),
        output.join('\n'),
      ).toBe(0);

      // The project's own gates: setu check is part of `check`.
      const checked = await npmRun(project, 'check');
      expect(checked.code, checked.output).toBe(0);
      const formatted = await npmRun(project, 'format:check');
      expect(formatted.code, formatted.output).toBe(0);
      const linted = await npmRun(project, 'lint');
      expect(linted.code, linted.output).toBe(0);
      const built = await npmRun(project, 'build');
      expect(built.code, built.output).toBe(0);
      // Inspect the compiled route registry, not the source route filename.
      const build = await import(`${project}/build/server/index.js`);
      const articleRoute = Object.values(build.routes as Record<string, { id: string }>).find(
        (route) => route.id === 'routes/_app/articles._index',
      );
      expect(articleRoute?.id).toBe('routes/_app/articles._index');
      // The built manifest holds every page a module writes: list, record, edit.
      const routeIds = Object.values(build.routes as Record<string, { id: string }>).map(
        (route) => route.id,
      );
      for (const name of ['articles', 'tasks']) {
        for (const suffix of ['._index', '.$id._index', '.$id.edit']) {
          expect(routeIds, `routes/_app/${name}${suffix}`).toContain(
            `routes/_app/${name}${suffix}`,
          );
        }
      }
      process.stdout.write(`Built manifest route id: ${articleRoute!.id}\n`);
      // (1, X91-2) The generated module tests pass with no hand edit: they sign a
      // session and send its CSRF token.
      // A fresh clone has no dotenv file: the committed `.env.test` stands in.
      await nodeFs.rename(`${project}/.env`, `${project}/.env.aside`);
      const unit = await npmRun(project, 'test');
      expect(unit.code, unit.output).toBe(0);
      process.stdout.write(
        `Generated unit tests:\n${unit.output
          .split('\n')
          .filter((line) => /(?:tests|pass|fail|skipped) \d+$/.test(line))
          .join('\n')}\n`,
      );
      const e2e = await npmRun(project, 'test:e2e');
      expect(e2e.code, e2e.output).toBe(0);
      expect(e2e.output).not.toContain('Could not delete the test record');
      process.stdout.write(
        `Generated e2e tests:\n${e2e.output
          .split('\n')
          .filter((line) => /(?:tests|pass|fail|skipped) \d+$/.test(line))
          .join('\n')}\n`,
      );

      // The server itself takes no test secrets: it needs the project's own file.
      await nodeFs.rename(`${project}/.env.aside`, `${project}/.env`);
      const { result, output: serverOutput } = await withNodeServer(project, async (origin) => {
        const summary = await fetch(`${origin}/api/notes/summary`);
        expect(summary.status).toBe(200);
        expect(await summary.json()).toEqual({ items: [] });
        // Sign in through /login; regeneration invalidates this anonymous form token.
        const loginPage = await fetch(`${origin}/login`);
        const token = csrfTokenIn(await loginPage.text());
        const submitted = await fetch(`${origin}/login`, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            cookie: cookiesOf(loginPage),
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ _csrf: token, email: 'ada@example.com', password: 'x' }),
        });
        await submitted.body?.cancel();
        let cookie = cookiesOf(submitted);
        const stale = await fetch(`${origin}/api/notes`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': token, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Stale token' }),
        });
        await stale.body?.cancel();
        const freshForm = await fetch(`${origin}/login`, { headers: { cookie } });
        const freshToken = csrfTokenIn(await freshForm.text());
        expect(freshToken).not.toBe('');
        expect(freshToken).not.toBe(token);
        cookie = cookiesOf(freshForm) || cookie;

        // (O3) An unsafe /api request without the token is refused; with it, created.
        const refused = await fetch(`${origin}/api/notes`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Refused' }),
        });
        await refused.body?.cancel();
        // A bearer header without an auth arm is not an exemption.
        const bearer = await fetch(`${origin}/api/notes`, {
          method: 'POST',
          headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Bearer' }),
        });
        await bearer.body?.cancel();
        // (2) Seed through the API with the session cookie and CSRF token.
        const seeded = await fetch(`${origin}/api/notes`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': freshToken, 'content-type': 'application/json' },
          body: JSON.stringify({ name: '  Hello from the module  ' }),
        });
        const record = (await seeded.json()) as { id: string; name: string };
        // V12-90: application errors pass through the starter's RFC 9457 renderer.
        for (const [path, init, status, title, detail] of [
          ['/api/notes/missing', { headers: { cookie } }, 404, 'Not Found', 'Note not found.'],
          [
            '/api/notes',
            {
              method: 'POST',
              headers: { cookie, 'x-csrf-token': freshToken, 'content-type': 'application/json' },
              body: JSON.stringify({ name: '' }),
            },
            400,
            'Bad Request',
            'A non-empty name is required.',
          ],
        ] as const) {
          const response = await fetch(`${origin}${path}`, init);
          expect(response.status).toBe(status);
          expect(response.headers.get('content-type')).toContain('application/problem+json');
          const problem = await response.json();
          expect(problem).toMatchObject({ type: 'about:blank', title, status, detail });
          expect(problem).not.toHaveProperty('message');
        }

        // (2) The page lists what the module's service holds.
        const direct = await fetch(`${origin}/articles?index`, {
          method: 'POST',
          redirect: 'manual',
          headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ name: '  Article from action  ', _csrf: freshToken }),
        });
        expect(direct.status).toBe(303);
        expect(direct.headers.get('location')).toBe('/articles');
        await direct.text();
        const articlesPage = await fetch(`${origin}/articles`, { headers: { cookie } });
        expect(articlesPage.status).toBe(200);
        const articlesHtml = await articlesPage.text();
        expect(articlesHtml).toContain('Article from action');
        // The table links to the record, which shows it and edits through its form.
        const articleId = recordLinkedAs(articlesHtml, 'articles', 'Article from action');
        expect(articleId).not.toBe('');
        const articleDetail = await fetch(`${origin}/articles/${articleId}`, {
          headers: { cookie },
        });
        expect(articleDetail.status).toBe(200);
        expect(await articleDetail.text()).toContain('<dd>Article from action</dd>');
        const articleEditPage = await fetch(`${origin}/articles/${articleId}/edit`, {
          headers: { cookie },
        });
        expect(articleEditPage.status).toBe(200);
        const articleEditHtml = await articleEditPage.text();
        expect(articleEditHtml).toContain('value="Article from action"');
        const articleEdited = await fetch(`${origin}/articles/${articleId}/edit`, {
          method: 'POST',
          redirect: 'manual',
          headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            name: 'Article, edited',
            _csrf: csrfTokenIn(articleEditHtml),
          }),
        });
        expect(articleEdited.status).toBe(303);
        expect(articleEdited.headers.get('location')).toBe(`/articles/${articleId}`);
        await articleEdited.text();
        const articleReread = await fetch(`${origin}/articles/${articleId}`, {
          headers: { cookie },
        });
        expect(await articleReread.text()).toContain('<dd>Article, edited</dd>');
        const articleMissing = await fetch(`${origin}/articles/no-such-record`, {
          headers: { cookie },
        });
        expect(articleMissing.status).toBe(404);
        await articleMissing.text();
        const noArticleApi = await fetch(`${origin}/api/articles`);
        expect(noArticleApi.status).toBe(404);
        await noArticleApi.text();

        // The tasks pages drive every field shape: create, read, clear an
        // optional field, untick the checkbox, delete, and refuse.
        const tasksPage = await fetch(`${origin}/tasks`, { headers: { cookie } });
        expect(tasksPage.status).toBe(200);
        const tasksHtml = await tasksPage.text();
        const tasksToken = csrfTokenIn(tasksHtml);
        const taskTitle = `Task ${crypto.randomUUID()}`;
        const taskCreated = await fetch(`${origin}/tasks?index`, {
          method: 'POST',
          redirect: 'manual',
          headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            title: taskTitle,
            note: 'Keep me',
            done: 'on',
            _csrf: tasksToken,
          }),
        });
        expect(taskCreated.status).toBe(303);
        expect(taskCreated.headers.get('location')).toBe('/tasks');
        await taskCreated.text();
        const taskListHtml = await (await fetch(`${origin}/tasks`, { headers: { cookie } })).text();
        const taskId = recordLinkedAs(taskListHtml, 'tasks', taskTitle);
        expect(taskId).not.toBe('');
        const taskDetail = await fetch(`${origin}/tasks/${taskId}`, { headers: { cookie } });
        expect(taskDetail.status).toBe(200);
        const taskDetailHtml = await taskDetail.text();
        expect(taskDetailHtml).toContain('<dd>Keep me</dd>');
        expect(taskDetailHtml).toContain('<dd>Yes</dd>');
        const taskEditPage = await fetch(`${origin}/tasks/${taskId}/edit`, {
          headers: { cookie },
        });
        expect(taskEditPage.status).toBe(200);
        const taskEditHtml = await taskEditPage.text();
        expect(taskEditHtml).toContain('value="Keep me"');
        expect(taskEditHtml).toMatch(/name="done"[^>]*checked/);
        const taskEditToken = csrfTokenIn(taskEditHtml);
        // The edit sends every field: an emptied note clears and a missing
        // checkbox saves false.
        const taskEdited = await fetch(`${origin}/tasks/${taskId}/edit`, {
          method: 'POST',
          redirect: 'manual',
          headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ title: taskTitle, note: '', _csrf: taskEditToken }),
        });
        expect(taskEdited.status).toBe(303);
        expect(taskEdited.headers.get('location')).toBe(`/tasks/${taskId}`);
        await taskEdited.text();
        const taskReread = await fetch(`${origin}/tasks/${taskId}`, { headers: { cookie } });
        const taskRereadHtml = await taskReread.text();
        expect(taskRereadHtml).toContain('<dd></dd>');
        expect(taskRereadHtml).toContain('<dd>No</dd>');
        // A refused edit keeps what the user typed, without JavaScript.
        const taskRefused = await fetch(`${origin}/tasks/${taskId}/edit`, {
          method: 'POST',
          redirect: 'manual',
          headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ title: '', note: 'Typed', _csrf: taskEditToken }),
        });
        expect(taskRefused.status).toBe(200);
        const taskRefusedHtml = await taskRefused.text();
        expect(taskRefusedHtml).toMatch(/name="note"[^>]*value="Typed"/);
        expect(taskRefusedHtml).toContain('A non-empty title is required.');
        // Delete through the delete form; the record is gone afterwards.
        const taskDeletePage = await fetch(`${origin}/tasks/${taskId}`, { headers: { cookie } });
        const taskDeleteHtml = await taskDeletePage.text();
        const taskDeleted = await fetch(`${origin}/tasks/${taskId}`, {
          method: 'POST',
          redirect: 'manual',
          headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            _csrf: csrfTokenIn(taskDeleteHtml),
          }),
        });
        expect(taskDeleted.status).toBe(303);
        expect(taskDeleted.headers.get('location')).toBe('/tasks');
        await taskDeleted.text();
        const taskGone = await fetch(`${origin}/tasks/${taskId}`, { headers: { cookie } });
        expect(taskGone.status).toBe(404);
        await taskGone.text();
        // An unsafe page post without the token is refused; signed out, the
        // page itself redirects to /login.
        const taskNoToken = await fetch(`${origin}/tasks?index`, {
          method: 'POST',
          redirect: 'manual',
          headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ title: 'Refused' }),
        });
        expect(taskNoToken.status).toBe(403);
        await taskNoToken.text();
        const taskSignedOut = await fetch(`${origin}/tasks`, { redirect: 'manual' });
        expect(taskSignedOut.status).toBe(302);
        expect(taskSignedOut.headers.get('location')).toBe('/login');
        await taskSignedOut.text();
        const page = await fetch(`${origin}/notes`, { headers: { cookie } });
        const html = await page.text();
        // (3) The API returns the same list.
        const api = (await (
          await fetch(`${origin}/api/notes`, { headers: { cookie } })
        ).json()) as {
          items: { id: string; name: string }[];
        };
        // The template's own module: page and API agree too.
        const products = await fetch(`${origin}/products`, { headers: { cookie } });
        const productsHtml = await products.text();
        const productsApi = (await (await fetch(`${origin}/api/products`)).json()) as {
          items: { name: string }[];
        };
        // (4) The document lists the module APIs and no page, asset or dev-proxy route.
        const spec = (await (await fetch(`${origin}/openapi.json`)).json()) as {
          paths: Record<string, unknown>;
        };
        // (5) Ten unknown URLs: 404, and no stack trace on stderr.
        const unknown: number[] = [];
        for (let i = 0; i < 10; i++) {
          const response = await fetch(`${origin}/no-such-page-${i}`);
          await response.text();
          unknown.push(response.status);
        }
        return {
          submitted: submitted.status,
          refused: refused.status,
          bearer: bearer.status,
          stale: stale.status,
          seeded: seeded.status,
          record,
          page: { status: page.status, html },
          api,
          products: { status: products.status, html: productsHtml },
          productsApi,
          paths: Object.keys(spec.paths),
          unknown,
        };
      });

      expect(result.submitted, serverOutput).toBe(302);
      expect(result.refused).toBe(403);
      expect(result.bearer).toBe(403);
      expect(result.stale).toBe(403);
      expect(result.seeded).toBe(201);
      expect(result.record.name).toBe('Hello from the module');
      expect(result.page.status).toBe(200);
      expect(result.page.html).toContain('Hello from the module');
      expect(result.api.items).toEqual([result.record]);
      expect(result.products.status).toBe(200);
      for (const product of result.productsApi.items)
        expect(result.products.html).toContain(product.name);
      expect(result.paths).toContain('/api/notes');
      expect(result.paths).not.toContain('/api/articles');
      expect(result.paths).toContain('/api/products');
      for (const path of result.paths) {
        expect(path.startsWith('/assets'), path).toBe(false);
        expect(path.startsWith('/__vite'), path).toBe(false);
        expect(path === '/*' || path === '/{wildcard}', path).toBe(false);
      }
      expect(result.unknown).toEqual(Array.from({ length: 10 }, () => 404));
      expect(serverOutput).not.toMatch(/\n\s+at .+:\d+:\d+/);
      expect(serverOutput).not.toContain('No route matches URL');

      // (7) A page that imports kernel code by value fails setu check with setu.E017.
      const route = `${project}/app/routes/_app/articles._index.tsx`;
      const source = await nodeFs.readFile(route, 'utf8');
      await nodeFs.writeFile(
        route,
        `import { productsService } from '~kernel/modules/products/products.service.ts';\nvoid productsService;\n${source}`,
      );
      output.length = 0;
      expect(await cli(['check', '--dir', project])).toBe(1);
      expect(output.join('\n')).toContain(
        'setu.E017: app/routes/_app/articles._index.tsx:1 imports ~kernel/modules/products/products.service.ts by value',
      );
    } finally {
      await overlay.close();
      await nodeFs.rm(root, { recursive: true, force: true });
    }
  },
);
