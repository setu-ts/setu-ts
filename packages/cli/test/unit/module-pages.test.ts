/**
 * The record pages `setu g module <name> --page` writes beside the list page:
 * the list table and its link column, the detail page with its delete form,
 * the edit form that keeps what the user typed, the 404s, the collisions the
 * command refuses before anything is written, and the names that never collide.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { transform } from 'esbuild';

import { generateFullStackModule, modulePagePath } from '../../src/schematics/module-full-stack.ts';
import {
  moduleEditPagePath,
  moduleRecordPagePath,
} from '../../src/schematics/module-record-pages.ts';
import { runCli } from '../../src/cli.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { assertDistinctIdentifiers } from '../../src/utils/template-identifiers.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { modulePageAddresses, pageOccupies } from '../../src/utils/react-router-routes.ts';
import { parseFields, type Field } from '../../src/utils/fields.ts';
import type { CommandRunner } from '../../src/utils/run-command.ts';
import type { TargetRuntime } from '../../src/constants.ts';

function byPath(files: readonly { path: string; contents: string }[], path: string): string {
  const file = files.find((candidate) => candidate.path === path);
  if (file === undefined) throw new Error(`no ${path}`);
  return file.contents;
}

function pagesOf(
  name: string,
  fields?: readonly Field[],
  runtime: TargetRuntime = 'node',
): readonly { path: string; contents: string }[] {
  return generateFullStackModule(deriveNames(name), {
    runtime,
    page: true,
    ...(fields === undefined ? {} : { fields }),
  });
}

function listPageOf(name: string, fields?: readonly Field[]): string {
  return byPath(pagesOf(name, fields), modulePagePath(deriveNames(name)));
}

function recordPageOf(name: string, fields?: readonly Field[]): string {
  return byPath(pagesOf(name, fields), moduleRecordPagePath(deriveNames(name)));
}

function editPageOf(name: string, fields?: readonly Field[]): string {
  return byPath(pagesOf(name, fields), moduleEditPagePath(deriveNames(name)));
}

function fieldsOf(spec: string): readonly Field[] {
  const parsed = parseFields(spec);
  if ('message' in parsed) throw new Error(parsed.message);
  return parsed.fields;
}

/** The action's slice of a page source, between its export and the component. */
function actionOf(page: string): string {
  return page.slice(page.indexOf('export async function action'), page.indexOf('export default'));
}

const NOT_FOUND = "new Response('Not Found', { status: 404, statusText: 'Not Found' })";

describe('rule 1 — the list keeps its create form and its action, and its list becomes a table', () => {
  it('1 keeps the create form and its action byte for byte as the list page has always written them', () => {
    const page = listPageOf('articles');
    expect(page).toContain(
      "        <Form ref={formRef} method='post' className='space-y-4'>\n          <input type='hidden' name='_csrf' value={csrfToken} />\n          <label className='grid gap-2 text-sm font-medium'>\n            Name\n            <input\n              name='name'\n              maxLength={200}\n              readOnly={submitting}\n              className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs'\n            />\n          </label>\n          <Button type='submit' disabled={submitting}>{submitting ? 'Creating…' : 'Create'}</Button>\n          {result?.error\n            ? <p role='alert' className='text-sm text-destructive'>{result.error}</p>\n            : null}\n        </Form>",
    );
    expect(page).toContain(
      "export async function action({ request, context }: { request: Request; context: AppLoadContext }) {\n  const form = await request.formData();\n  const service = getService(context, ARTICLES);\n  const input = service.parse({ name: form.get('name') });\n  if (typeof input === 'string') return { error: input };\n  const result = await pageAction('create', () => service.create(input));\n  return result.ok ? redirect('/articles', 303) : { error: result.error };\n}",
    );
  });

  it('1 renders the list as a table with data-list, a scrolling wrapper and no ul', () => {
    const page = listPageOf('articles');
    expect(page).toContain(`<table data-list='articles' className='w-full text-sm'>`);
    expect(page).toContain(`<div className='overflow-x-auto'>`);
    expect(page).not.toContain('<ul');
    expect(page).not.toContain('<li');
  });

  it.each([
    ['tasks', 'New task'],
    ['user-profiles', 'New user profile'],
  ])(
    '1 names the record of %s in a second-level heading right above the create form',
    (name, text) => {
      expect(listPageOf(name)).toMatch(
        new RegExp(`<h2 className='text-lg font-semibold'>${text}</h2>\\s*<Form ref=`),
      );
    },
  );

  it('1 lays a header row out with one th scope=col per field', () => {
    const page = listPageOf('articles', fieldsOf('title:string,price:number,active:boolean'));
    for (const label of ['Title', 'Price', 'Active']) {
      expect(page).toContain(
        `<th scope='col' className='border-b px-2 py-1 text-left font-medium'>${label}</th>`,
      );
    }
  });

  it('1 makes the cell listItem shows a link to the record, showing the id when its text is empty', () => {
    const required = listPageOf('articles');
    expect(required).toContain(
      `<Link to={\`/articles/\${item.id}\`} className='font-medium underline underline-offset-4'>{item.name}</Link>`,
    );
    const shown = (spec: string): string => listPageOf('articles', fieldsOf(spec));
    expect(shown('note:string?')).toContain('>{item.note || item.id}</Link>');
    expect(shown('price:number?')).toContain('>{item.price ?? item.id}</Link>');
    expect(shown('active:boolean?')).toContain(
      ">{item.active === true ? 'Yes' : item.active === false ? 'No' : item.id}</Link>",
    );
    // The first REQUIRED field carries the link, in its own column.
    const second = shown('note:string?,count:number');
    expect(second).toContain('>{item.count}</Link>');
    expect(second).toContain(">{item.note ?? ''}</td>");
  });

  it('1 keeps one column per field in the row, with the link in the first required one', () => {
    const page = listPageOf('articles', fieldsOf('title:string,count:number'));
    expect(page).toContain('>{item.title}</Link>');
    expect(page).toContain('{item.count}');
  });
});

describe('rule 2 — booleans show as Yes or No and an optional field without a value is empty', () => {
  it('2 shows a required boolean as Yes or No and an optional one without a value as empty', () => {
    const page = listPageOf('articles', fieldsOf('active:boolean,retired:boolean?'));
    expect(page).toContain(`{item.active ? 'Yes' : 'No'}`);
    expect(page).toContain(`{item.retired === true ? 'Yes' : item.retired === false ? 'No' : ''}`);
  });

  it('2 shows an optional field without a value as an empty cell', () => {
    const page = listPageOf('articles', fieldsOf('title:string,note:string?'));
    expect(page).toContain(`{item.note ?? ''}`);
  });
});

describe('rule 3 — the detail page shows every field, links both ways and only deletes', () => {
  it('3 shows every field with its label', () => {
    const page = recordPageOf('articles', fieldsOf('title:string,count:number,active:boolean?'));
    expect(page).toContain(`<dt className='text-sm font-medium'>Title</dt>`);
    expect(page).toContain(`<dt className='text-sm font-medium'>Count</dt>`);
    expect(page).toContain(`<dt className='text-sm font-medium'>Active</dt>`);
    expect(page).toContain('{record.title}');
    expect(page).toContain('{record.count}');
    expect(page).toContain(
      `{record.active === true ? 'Yes' : record.active === false ? 'No' : ''}`,
    );
  });

  it('3 links to the edit page and back to the list', () => {
    const page = recordPageOf('articles');
    expect(page).toContain(
      `<Link to={\`/articles/\${record.id}/edit\`} className='font-medium underline underline-offset-4'>Edit</Link>`,
    );
    expect(page).toContain(
      `<Link to='/articles' className='font-medium underline underline-offset-4'>Back to Articles</Link>`,
    );
  });

  it('3 carries the delete form, and its action only deletes and redirects 303 to the list', () => {
    const page = recordPageOf('articles');
    const action = actionOf(page);
    expect(action).toContain(`pageAction('delete', () => service.delete(id))`);
    expect(action).toContain(`redirect('/articles', 303)`);
    expect(action).not.toContain('service.parse');
    expect(action).not.toContain('service.create');
    expect(action).not.toContain('service.update');
    expect(page).toContain(`<input type='hidden' name='_csrf' value={csrfToken} />`);
    expect(page).toContain(`{submitting ? 'Deleting…' : 'Delete'}`);
  });
});

describe('rule 4 — the edit form holds the record, Save and a way back, and keeps refused input', () => {
  it('4 renders the create inputs with the record values, Save, and a link back to the record', () => {
    const page = editPageOf('articles');
    expect(page).toContain(`defaultValue={values?.name ?? record.name}`);
    expect(page).toContain(`{submitting ? 'Saving…' : 'Save'}`);
    expect(page).toContain(
      `<Link to={\`/articles/\${record.id}\`} className='font-medium underline underline-offset-4'>Back to Article</Link>`,
    );
    expect(page).toContain(`<input type='hidden' name='_csrf' value={csrfToken} />`);
  });

  it('4 keeps what the user typed when the action refuses the input', () => {
    const page = editPageOf('articles');
    const action = actionOf(page);
    expect(action).toContain(`if (typeof input === 'string') return { error: input, values };`);
    expect(action).toContain(`if (!updated.ok) return { error: updated.error, values };`);
    // Without JavaScript the reload renders defaultValue from the action data.
    expect(page).toContain(`defaultValue={values?.name ?? record.name}`);
  });

  it('4 redirects 303 to the record after the update, and only updates', () => {
    const page = editPageOf('articles');
    const action = actionOf(page);
    expect(action).toContain(`redirect(\`/articles/\${id}\`, 303)`);
    expect(action).toContain(`pageAction('update', () => service.update(id, input))`);
    expect(action).not.toContain('service.create');
    expect(action).not.toContain('service.delete');
  });
});

describe('rule 5 — the edit action sends every field to parsePatch, clearing and unticking', () => {
  it('5 sends every field, so an emptied optional field clears', () => {
    const page = editPageOf('articles', fieldsOf('title:string,note:string?,price:number?'));
    expect(page).toContain(
      "service.parsePatch({ title: form.get('title'), note: form.get('note'), price: form.get('price') })",
    );
  });

  it('5 saves false for an unticked checkbox, never absent', () => {
    const page = editPageOf('articles', fieldsOf('title:string,active:boolean,retired:boolean?'));
    expect(page).toContain(`active: form.get('active') ?? false`);
    expect(page).toContain(`retired: form.get('retired') ?? false`);
    // The checkbox itself remembers what the user did with it.
    expect(page).toContain(`defaultChecked={values?.active ?? record.active}`);
    expect(page).toContain(`defaultChecked={values?.retired ?? record.retired === true}`);
  });
});

describe('rule 6 — an unknown id answers 404 in both loaders and both actions', () => {
  it('6 answers 404 from the detail loader and the delete action, also when already deleted', () => {
    const page = recordPageOf('articles');
    expect(page.split(NOT_FOUND)).toHaveLength(3);
    expect(page).toContain(`if (!deleted.value) {`);
  });

  it('6 answers 404 from the edit loader and the update action, also when already deleted', () => {
    const page = editPageOf('articles');
    expect(page.split(NOT_FOUND)).toHaveLength(3);
    expect(page).toContain(`if (updated.value === undefined) {`);
  });
});

describe('rule 7 — every loader and action is guarded, tokenized and CSRF-fed', () => {
  it('7 guards both record pages with requireUser', () => {
    for (const page of [recordPageOf('articles'), editPageOf('articles')]) {
      expect(page).toContain('export const middleware = [requireUser];');
    }
  });

  it('7 resolves the service with the token and wraps every write in pageAction', () => {
    for (const page of [recordPageOf('articles'), editPageOf('articles')]) {
      expect(page).toContain('getService(context, ARTICLES)');
      expect(page).toContain('pageAction(');
      expect(page).toContain(`name='_csrf'`);
    }
    expect(recordPageOf('articles')).toContain(`pageAction('delete'`);
    expect(editPageOf('articles')).toContain(`pageAction('update'`);
  });

  it('7 imports only the token from ~kernel, by value', () => {
    for (const page of [recordPageOf('articles'), editPageOf('articles')]) {
      expect(page.match(/from '~kernel\//g)).toHaveLength(1);
      expect(page).toContain(
        "import { ARTICLES } from '~kernel/modules/articles/articles.token.ts';",
      );
      expect(page).not.toContain('~kernel/modules/articles/articles.service.ts');
    }
  });
});

describe('rule 8 — everything works without JavaScript, and with it deleting asks first', () => {
  it('8 posts plain forms and asks globalThis.confirm before a delete, only when JavaScript runs', () => {
    const page = recordPageOf('articles');
    expect(page).toContain(
      "<Form\n          method='post'\n          onSubmit={(event) => {\n            if (!globalThis.confirm('Delete this record?')) event.preventDefault();\n          }}\n        >",
    );
    expect(page).toContain(`disabled={submitting}`);
    expect(page).not.toContain('<script');
  });

  it('8 keeps a second click from sending the form again on every page', () => {
    for (const page of [listPageOf('articles'), recordPageOf('articles'), editPageOf('articles')]) {
      expect(page).toContain('const submitting = navigation.formAction === formAction;');
    }
  });
});

describe('rule 9 — every action names its pagePolicies key', () => {
  it('9 names the record page key and on: action in the delete comment', () => {
    const page = recordPageOf('articles');
    expect(page).toContain(`'routes/_app/articles.$id._index' and on: 'action'.`);
  });

  it('9 names the edit page key and on: action in the update comment', () => {
    const page = editPageOf('articles');
    expect(page).toContain(`'routes/_app/articles.$id.edit' and on: 'action'.`);
  });
});

describe('rule 10 — generated names never collide', () => {
  const FIELD_SPEC = 'error:string,result:number?,item:boolean,record:string?';

  it.each([
    ['request'],
    ['link'],
    ['form'],
    ['table'],
    ['data'],
    ['x'],
    ['v2'],
    ['csrf-token'],
    ['record'],
    ['values'],
  ] as const)(
    '10 renders a %s module whose three pages never collide and compile',
    async (name) => {
      const files = assertDistinctIdentifiers(pagesOf(name, fieldsOf(FIELD_SPEC)));
      for (const path of [
        modulePagePath(deriveNames(name)),
        moduleRecordPagePath(deriveNames(name)),
        moduleEditPagePath(deriveNames(name)),
      ]) {
        await transform(byPath(files, path), { loader: 'tsx', format: 'esm' });
      }
    },
  );

  it.each([['error'], ['result'], ['item'], ['record']] as const)(
    '10 renders a field named %s through the three pages and compiles them',
    async (field) => {
      const files = assertDistinctIdentifiers(
        pagesOf('articles', fieldsOf(`${field}:string,count:number?`)),
      );
      for (const path of [
        modulePagePath(deriveNames('articles')),
        moduleRecordPagePath(deriveNames('articles')),
        moduleEditPagePath(deriveNames('articles')),
      ]) {
        await transform(byPath(files, path), { loader: 'tsx', format: 'esm' });
      }
    },
  );

  it('10 keeps the ordinary names on the plain template identifiers', () => {
    for (const page of [recordPageOf('articles'), editPageOf('articles')]) {
      expect(page).toContain("import { Button } from '~/components/ui/button.tsx';");
      expect(page).toContain("import { Card, CardContent } from '~/components/ui/card.tsx';");
      expect(page).toContain('const navigation = useNavigation();');
    }
    expect(recordPageOf('articles')).toContain(
      "<Link to='/articles' className='font-medium underline underline-offset-4'>Back to Articles</Link>",
    );
    // A module named link takes RouterLink for React Router's own Link.
    const linked = editPageOf('link');
    expect(linked).toContain('  Link as RouterLink,');
    expect(linked).toContain('<RouterLink');
    expect(linked).toContain('export default function LinkEditPage()');
  });
});

describe('rule 11 — an existing page at any of the three addresses refuses before anything is written', () => {
  interface ITree {
    readonly id: string;
    readonly path?: string;
    readonly file?: string;
    readonly index?: boolean;
    readonly children?: readonly ITree[];
  }

  function harness(tree: readonly ITree[]): {
    readonly fs: ReturnType<typeof createFakeFs>;
    readonly out: ReturnType<typeof createRecorder>;
    readonly err: ReturnType<typeof createRecorder>;
    readonly run: (args: readonly string[]) => Promise<number>;
  } {
    const fs = createFakeFs({
      '/app/node_modules/.bin/react-router': '',
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/react-router-plugin': '^0.10.0' },
      }),
    });
    const out = createRecorder();
    const err = createRecorder();
    const runCommand: CommandRunner = () =>
      Promise.resolve({ code: 0, stdout: JSON.stringify(tree), stderr: '' });
    return {
      fs,
      out,
      err,
      run: (args) =>
        runCli(args, {
          fs,
          cwd: '/app',
          now: () => 0,
          log: out.sink,
          error: err.sink,
          runCommand: vi.fn(runCommand),
        }),
    };
  }

  const at = (path: string, file: string): ITree => ({
    id: file,
    path,
    file: file.replace(/^app\//, ''),
    ...(path.endsWith('/') || path.split('/').length < 3 ? { index: true } : {}),
  });

  it.each([
    ['/orders', 'app/routes/_app/orders.tsx'],
    ['/orders/:orderId', 'app/routes/_app/orders.show.tsx'],
    ['/orders/:orderRef/edit', 'app/routes/_app/orders.edit-page.tsx'],
  ] as const)(
    '11 refuses --page where %s exists, names the file, and writes nothing',
    async (treePath, file) => {
      for (const extra of [[], ['--dry-run']]) {
        const fresh = harness([at(treePath, file)]);
        expect(await fresh.run(['g', 'module', 'orders', '--page', ...extra])).toBe(1);
        expect(fresh.err.text()).toContain(`the page ${treePath} already exists`);
        expect(fresh.err.text()).toContain(file);
        expect(fresh.err.text()).toContain('Choose another module name');
        expect(fresh.out.lines).toEqual([]);
        expect(fresh.fs.projectWrites).toEqual([]);
      }
    },
  );

  it('11 does not collide a fixed page such as /orders/new with /orders/:id', async () => {
    const h = harness([at('/orders/new', 'app/routes/_app/orders.new.tsx')]);
    expect(await h.run(['g', 'module', 'orders', '--page']), h.err.text()).toBe(0);
    expect(h.fs.has('/app/app/routes/_app/orders._index.tsx')).toBe(true);
    expect(h.fs.has('/app/app/routes/_app/orders.$id._index.tsx')).toBe(true);
    expect(h.fs.has('/app/app/routes/_app/orders.$id.edit.tsx')).toBe(true);
  });

  it('11 allows --page where no page exists at all, writing all three route files', async () => {
    const h = harness([]);
    expect(await h.run(['g', 'module', 'orders', '--page']), h.err.text()).toBe(0);
    expect(h.fs.has('/app/app/routes/_app/orders._index.tsx')).toBe(true);
    expect(h.fs.has('/app/app/routes/_app/orders.$id._index.tsx')).toBe(true);
    expect(h.fs.has('/app/app/routes/_app/orders.$id.edit.tsx')).toBe(true);
  });

  it('11 compares segment shapes: a splat, a fixed page and another depth occupy nothing', () => {
    const shapes = modulePageAddresses('orders');
    const occupied = (path: string): readonly string[] =>
      shapes.filter((shape) => pageOccupies(path, shape));
    expect(occupied('orders/')).toEqual(['/orders']);
    expect(occupied('/orders/:ref')).toEqual(['/orders/:id']);
    expect(occupied('/orders/:ref/edit')).toEqual(['/orders/:id/edit']);
    for (const path of ['/', '/orders/*', '/orders/new', '/orders/:id/history', '/other/:id']) {
      expect(occupied(path), path).toEqual([]);
    }
  });

  it('11 keeps the list refusal working when only the record pages are free', async () => {
    const h = harness([at('/orders', 'app/routes/_app/orders.tsx')]);
    expect(await h.run(['g', 'module', 'orders', '--page'])).toBe(1);
    expect(h.err.text()).toContain('the page /orders already exists');
    expect(h.fs.has('/app/app/routes/_app/orders.$id._index.tsx')).toBe(false);
  });
});

describe('rule 12 — an existing page module, sync and page-less modules are as they were', () => {
  interface ITree {
    readonly id: string;
    readonly path?: string;
    readonly file?: string;
    readonly index?: boolean;
  }

  function harness(tree: readonly ITree[]): {
    readonly fs: ReturnType<typeof createFakeFs>;
    readonly err: ReturnType<typeof createRecorder>;
    readonly run: (args: readonly string[]) => Promise<number>;
  } {
    const fs = createFakeFs({
      '/app/node_modules/.bin/react-router': '',
      '/app/package.json': JSON.stringify({
        dependencies: { '@setu-ts/react-router-plugin': '^0.10.0' },
      }),
    });
    const err = createRecorder();
    const runCommand: CommandRunner = () =>
      Promise.resolve({ code: 0, stdout: JSON.stringify(tree), stderr: '' });
    return {
      fs,
      err,
      run: (args) =>
        runCli(args, {
          fs,
          cwd: '/app',
          now: () => 0,
          log: () => {},
          error: err.sink,
          runCommand: vi.fn(runCommand),
        }),
    };
  }

  it('12 refuses a module that already has its page, as today', async () => {
    const h = harness([
      { id: 'products', path: 'products', index: true, file: 'routes/_app/products._index.tsx' },
    ]);
    expect(await h.run(['g', 'module', 'products', '--page'])).toBe(1);
    expect(h.err.text()).toContain('the page /products already exists');
    expect(h.fs.projectWrites).toEqual([]);
  });

  it('12 generates a module without --page beside an existing page, as today', async () => {
    const h = harness([
      { id: 'orders', path: 'orders', index: true, file: 'routes/_app/orders._index.tsx' },
    ]);
    expect(await h.run(['g', 'module', 'orders']), h.err.text()).toBe(0);
    expect(h.fs.has('/app/src/modules/orders/orders.controller.ts')).toBe(true);
    expect(h.fs.has('/app/app/routes/_app/orders._index.tsx')).toBe(false);
    expect(h.fs.has('/app/app/routes/_app/orders.$id._index.tsx')).toBe(false);
    expect(h.fs.has('/app/app/routes/_app/orders.$id.edit.tsx')).toBe(false);
  });
});

describe('rule 13 — the pages use the template building blocks and the theme tokens only', () => {
  it('13 connects every label to its input by wrapping it', () => {
    const page = editPageOf('articles', fieldsOf('title:string,active:boolean'));
    expect(page).toContain(
      `<label className='grid gap-2 text-sm font-medium'>\n            Title\n            <input`,
    );
    expect(page).toContain(
      `<label className='flex items-center gap-2 text-sm font-medium'>\n            Active\n            <input`,
    );
    expect(listPageOf('articles')).toContain(
      `<label className='grid gap-2 text-sm font-medium'>\n            Name\n            <input`,
    );
  });

  it('13 uses th scope=col for the header row and no colour outside the theme tokens', () => {
    for (const page of [listPageOf('articles'), recordPageOf('articles'), editPageOf('articles')]) {
      expect(page).not.toMatch(
        /-(?:gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}/,
      );
    }
    expect(listPageOf('articles')).toContain(`<th scope='col'`);
  });

  it('13 renders the pages with the template Button and Card', () => {
    for (const page of [recordPageOf('articles'), editPageOf('articles')]) {
      expect(page).toContain(`<Card>`);
      expect(page).toContain(`<CardContent className='grid gap-4'>`);
      expect(page).toContain(`<Button type='submit'`);
    }
  });
});

describe('the generated page test (pageCase)', () => {
  it.each([
    ['the default name shape', undefined],
    ['a --fields list', fieldsOf('title:string,note:string?,active:boolean')],
  ] as const)('reads the table, opens the record, edits it and cleans up: %s', (_label, fields) => {
    const files = pagesOf('articles', fields);
    const test = byPath(files, 'src/modules/articles/articles.e2e.test.ts');
    // The list is read as a table, never as the ul a layout may render.
    expect(test).toContain(`<\\/table>/.exec(html)?.[1] ?? ''`);
    expect(test).not.toContain('</ul>');
    // The record is opened by value, edited through its form, and read back.
    expect(test).toContain('const record = loaded.items.find((item) => String(item.');
    expect(test).toContain("'/articles/' + record.id + '/edit'");
    expect(test).toContain('missing.status, 404');
    // Both records are set aside before the first check that could fail, and the
    // clean-up reports a failure instead of throwing it.
    const pushed = [...test.matchAll(/created\.push\(/g)].map((match) => match.index);
    expect(pushed).toHaveLength(2);
    expect(pushed[0]!).toBeLessThan(test.indexOf('createdResponse.status'));
    expect(pushed[1]!).toBeLessThan(test.indexOf('data.status < 400'));
    const cleanUp = test.slice(test.indexOf('    } finally {'));
    // Posted to the record's own action: a form in the project's layout is never submitted.
    expect(cleanUp).toContain("'/articles/' + id + '?index'");
    expect(cleanUp).toContain('postForm(server.baseUrl, path, {}, session)');
    expect(cleanUp).toContain("console.error('Could not delete the test record '");
    expect(cleanUp.indexOf('console.error')).toBeLessThan(cleanUp.indexOf('server.stop()'));
    // Never the last row: no positional lookup anywhere.
    expect(test).not.toContain('items[items.length - 1]');
    expect(test).not.toContain('.at(-1)');
  });

  it('sends every required field with the edit, not only the one it changes', () => {
    const files = pagesOf(
      'articles',
      fieldsOf('title:string,owner:string,price:number,note:string?'),
    );
    expect(byPath(files, 'src/modules/articles/articles.e2e.test.ts')).toContain(
      "{ title: editedValue, owner: 'Example', price: '1' }",
    );
  });

  it('looks a boolean-first module up by the id the list did not hold before', () => {
    const files = pagesOf('articles', fieldsOf('b:boolean'));
    const test = byPath(files, 'src/modules/articles/articles.e2e.test.ts');
    expect(test).toContain('const known = new Set(before.items.map((item) => item.id));');
    expect(test).toContain('loaded.items.find((item) => !known.has(item.id))');
    expect(test).toContain('known.add(record.id);');
    expect(test).toContain(`(await detail.text()).includes('<dd>Yes</dd>')`);
    // The edit unticks the boolean, so the record page shows No.
    expect(test).toContain(`(await reread.text()).includes('<dd>No</dd>')`);
  });
});

describe('rule 13 — the record pages', () => {
  it('13 imports the existing building blocks in the record pages', () => {
    for (const page of [recordPageOf('articles'), editPageOf('articles')]) {
      expect(page).toContain("import { Button } from '~/components/ui/button.tsx';");
      expect(page).toContain("import { Card, CardContent } from '~/components/ui/card.tsx';");
    }
  });
});
