/**
 * Runs generated modules that have optional fields on the real kernel, over both kinds of store: one
 * that leaves an unset field out (the generated in-memory service) and one that answers `null` for
 * it (a SQL table, here `node:sqlite`).
 *
 * The response schema is enforced AFTER the handler wrote the record, so a schema that refuses what
 * the store answers is a 500 over a saved row.
 *
 * @module
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Constructor, IPlugin, IRouterApi } from '@setu-ts/common';
import { createApplication, type IKernelApplication } from '@setu-ts/kernel';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { DiPlugin } from '@setu-ts/di-plugin';
import { OpenApiPlugin } from '@setu-ts/openapi-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { McpPlugin, mcpTool } from '../../../mcp-plugin/src/index.ts';
import { clientFor } from '../../../mcp-plugin/test/integration/app.ts';
import { generateFullStackModule } from '../../src/schematics/module-full-stack.ts';
import { generateModule } from '../../src/schematics/module.ts';
import { parseFields } from '../../src/utils/fields.ts';
import { deriveNames } from '../../src/utils/names.ts';

const names = deriveNames('bookmarks');
const parsed = parseFields('title:string,note:string?,rating:number?,pinned:boolean?');
if ('message' in parsed) throw new Error(parsed.message);
const fields = parsed.fields;
const DIR = 'src/modules/bookmarks';

/** One value per optional field, and the values a client clears it with. */
const OPTIONAL = [
  { field: 'note', value: 'Read later' },
  { field: 'rating', value: 5 },
  { field: 'pinned', value: true },
] as const;

/** A repository over a real SQL table: an unset column is read back as `null`. */
const SQL_STORE = `import { DatabaseSync } from 'node:sqlite';

type Row = { id: string; title: string; note: string | null; rating: number | null; pinned: boolean | null };
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE bookmarks (id TEXT PRIMARY KEY, title TEXT NOT NULL, note TEXT, rating REAL, pinned INTEGER)');
const toRow = (row: Record<string, unknown>): Row =>
  ({ ...row, pinned: row['pinned'] === null ? null : row['pinned'] === 1 }) as Row;
const column = (value: unknown) =>
  (value === undefined ? null : typeof value === 'boolean' ? Number(value) : value) as string | number | null;
export const table = {
  list: (): { items: Row[]; total: number } => {
    const items = db.prepare('SELECT * FROM bookmarks').all().map(toRow);
    return { items, total: items.length };
  },
  get: (id: string): Row | undefined => {
    const row = db.prepare('SELECT * FROM bookmarks WHERE id = ?').get(id);
    return row === undefined ? undefined : toRow(row);
  },
  create: (body: Record<string, unknown>): Row => {
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO bookmarks VALUES (?, ?, ?, ?, ?)').run(
      id, column(body['title']), column(body['note']), column(body['rating']), column(body['pinned']),
    );
    return table.get(id)!;
  },
  update: (id: string, body: Record<string, unknown>): Row | undefined => {
    for (const [name, value] of Object.entries(body)) {
      db.prepare(\`UPDATE bookmarks SET \${name} = ? WHERE id = ?\`).run(column(value), id);
    }
    return table.get(id);
  },
  delete: (id: string): boolean => db.prepare('DELETE FROM bookmarks WHERE id = ?').run(id).changes > 0,
};
`;

const SQL_SERVICE = {
  functional: `import type { BookmarkListResponse, BookmarkResponse, CreateBookmarkBody, UpdateBookmarkBody } from './bookmarks.schemas.ts';
import { table } from './table.ts';
export const listBookmarks = async (): Promise<BookmarkListResponse> => table.list();
export const getBookmark = async (id: string): Promise<BookmarkResponse | undefined> => table.get(id);
export const createBookmark = async (body: CreateBookmarkBody): Promise<BookmarkResponse> => table.create(body);
export const updateBookmark = async (id: string, body: UpdateBookmarkBody): Promise<BookmarkResponse | undefined> =>
  table.update(id, body);
export const deleteBookmark = async (id: string): Promise<boolean> => table.delete(id);
`,
  'class-based': `import { Injectable } from '@setu-ts/decorator-plugin';
import type { BookmarkListResponse, BookmarkResponse, CreateBookmarkBody, UpdateBookmarkBody } from './bookmarks.schemas.ts';
import { table } from './table.ts';
@Injectable({ token: 'bookmarks-service' })
export class BookmarksService {
  async list(): Promise<BookmarkListResponse> { return table.list(); }
  async get(id: string): Promise<BookmarkResponse | undefined> { return table.get(id); }
  async create(body: CreateBookmarkBody): Promise<BookmarkResponse> { return table.create(body); }
  async update(id: string, body: UpdateBookmarkBody): Promise<BookmarkResponse | undefined> { return table.update(id, body); }
  async delete(id: string): Promise<boolean> { return table.delete(id); }
}
`,
} as const;

let root: string;
beforeAll(async () => {
  // Inside this package, so the generated \`zod\` import resolves.
  const parent = fileURLToPath(new URL('../../.tmp/', import.meta.url));
  await mkdir(parent, { recursive: true });
  root = await mkdtemp(join(parent, 'optional-fields-'));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(project: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [path, contents] of Object.entries(files)) {
    const target = join(root, project, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
}

const load = async (project: string, path: string): Promise<Record<string, unknown>> =>
  (await import(/* @vite-ignore */ pathToFileURL(join(root, project, path)).href)) as Record<
    string,
    unknown
  >;

/** Boots one generated module, in either style, over either store. */
async function boot(
  style: 'functional' | 'class-based',
  store: 'memory' | 'sql',
  withTools = false,
): Promise<IKernelApplication> {
  const project = withTools ? 'tools' : `${style}-${store}`;
  const classBased = style === 'class-based';
  const files = generateModule(names, {
    runtime: 'node',
    plugins: new Set([
      'common',
      'validation-plugin',
      'openapi-plugin',
      ...(classBased ? ['decorator-plugin', 'di-plugin'] : []),
    ]),
    now: () => 0,
    modules: [],
    artifacts: {},
    fields,
  });
  await write(
    project,
    Object.fromEntries(
      files.filter((file) => file.path.startsWith(DIR)).map((file) => [file.path, file.contents]),
    ),
  );
  if (store === 'sql') {
    await write(project, {
      [`${DIR}/bookmarks.service.ts`]: SQL_SERVICE[style],
      [`${DIR}/table.ts`]: SQL_STORE,
    });
  }
  const plugins: IPlugin[] = [
    RuntimePlugin(),
    ValidationPlugin(),
    OpenApiPlugin({ title: 'Bookmarks', version: '1.0.0' }),
    ...(withTools ? [McpPlugin({})] : []),
  ];
  if (classBased) {
    const module = await load(project, `${DIR}/bookmarks.module.ts`);
    plugins.push(
      DiPlugin(),
      DecoratorPlugin({ modules: [module['BookmarksModule'] as Constructor] }),
    );
  }
  const app = createApplication({ plugins });
  if (!classBased) {
    const { registerBookmarksModule } = (await load(project, `${DIR}/index.ts`)) as {
      registerBookmarksModule: (router: IRouterApi) => void;
    };
    const router: IRouterApi = withTools
      ? {
          ...app.router,
          group(prefix, configure) {
            app.router.group(prefix, (routes) => {
              const post = routes.post.bind(routes);
              const get = routes.get.bind(routes);
              routes.post = (path, route) => {
                if (typeof route === 'function') throw new Error('Expected a generated definition');
                post(path, {
                  ...route,
                  schema: { ...route.schema, security: [] },
                  middleware: [
                    ...(route.middleware ?? []),
                    mcpTool({
                      name: 'create_bookmark',
                      description: 'Create a bookmark',
                      repeatable: true,
                    }),
                  ],
                });
              };
              routes.get = (path, route) => {
                if (path !== '/:id' || typeof route === 'function') {
                  get(path, route);
                  return;
                }
                get(path, {
                  ...route,
                  schema: { ...route.schema, security: [] },
                  middleware: [
                    ...(route.middleware ?? []),
                    mcpTool({ name: 'read_bookmark', description: 'Read a bookmark' }),
                  ],
                });
              };
              configure(routes);
            });
          },
        }
      : app.router;
    registerBookmarksModule(router);
  }
  await app.start();
  return app;
}

type Row = Record<string, unknown> & { readonly id: string };

it('creates a record through a generated tool and reads it back through the generated get tool', async () => {
  const app = await boot('functional', 'memory', true);
  try {
    const { client } = await clientFor(app);
    try {
      const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
      for (const name of ['create_bookmark', 'read_bookmark']) {
        expect(tools.get(name)?.outputSchema).toMatchObject({
          type: 'object',
          properties: { id: { type: 'string' }, title: { type: 'string' } },
        });
      }
      const created = await client.callTool({
        name: 'create_bookmark',
        arguments: { title: 'Docs' },
      });
      expect(created.isError).toBeUndefined();
      expect(created.structuredContent).toMatchObject({ title: 'Docs', id: expect.any(String) });
      const read = await client.callTool({
        name: 'read_bookmark',
        arguments: { id: (created.structuredContent as Row).id },
      });
      expect(read.structuredContent).toEqual(created.structuredContent);
    } finally {
      await client.close();
    }
  } finally {
    await app.stop();
  }
});

for (const style of ['functional', 'class-based'] as const) {
  for (const store of ['memory', 'sql'] as const) {
    describe(`a ${style} module with optional fields over a ${store} store`, () => {
      let app: IKernelApplication;
      beforeAll(async () => {
        app = await boot(style, store);
      }, 60_000);
      afterAll(async () => {
        await app?.stop();
      });
      const send = async (
        method: 'GET' | 'POST' | 'PATCH',
        url: string,
        body?: Record<string, unknown>,
      ) => {
        const response = await app.inject({ method, url, ...(body === undefined ? {} : { body }) });
        return { status: response.statusCode, body: response.json<Row & { items: Row[] }>() };
      };

      it('answers for a record whose optional fields were never sent', async () => {
        const created = await send('POST', '/bookmarks', { title: 'Docs' });
        expect(created.status).toBe(201);
        const read = await send('GET', `/bookmarks/${created.body.id}`);
        expect(read.status).toBe(200);
        // What makes the two stores different kinds: the key is missing in one, null in the other.
        expect('note' in read.body).toBe(store === 'sql');
        expect(read.body['note'] ?? null).toBeNull();
        const list = await send('GET', '/bookmarks');
        expect(list.status).toBe(200);
        expect(list.body.items.map((item) => item.id)).toContain(created.body.id);
      });

      it.each(OPTIONAL)('stores a null $field on create and reads it back', async ({ field }) => {
        const created = await send('POST', '/bookmarks', { title: 'Docs', [field]: null });
        expect(created.status).toBe(201);
        expect(created.body[field]).toBeNull();
        const read = await send('GET', `/bookmarks/${created.body.id}`);
        expect(read.status).toBe(200);
        expect(read.body[field]).toBeNull();
      });

      it.each(OPTIONAL)(
        'clears $field with a null in PATCH, and leaves it alone when absent',
        async ({ field, value }) => {
          const created = await send('POST', '/bookmarks', { title: 'Docs', [field]: value });
          const url = `/bookmarks/${created.body.id}`;
          const kept = await send('PATCH', url, { title: 'Renamed' });
          expect(kept.status).toBe(200);
          expect(kept.body[field]).toBe(value);
          expect((await send('PATCH', url, { [field]: null })).status).toBe(200);
          const read = await send('GET', url);
          expect(read.status).toBe(200);
          expect(read.body[field]).toBeNull();
          expect(read.body['title']).toBe('Renamed');
        },
      );

      it('still refuses a null required field and a wrong-typed optional one', async () => {
        expect((await send('POST', '/bookmarks', { title: null })).status).toBe(400);
        expect((await send('POST', '/bookmarks', { title: 'Docs', note: 4 })).status).toBe(400);
        const created = await send('POST', '/bookmarks', { title: 'Docs' });
        const patch = await send('PATCH', `/bookmarks/${created.body.id}`, { title: null });
        expect(patch.status).toBe(400);
      });

      it('documents each optional field as nullable and not required', async () => {
        const response = await app.inject({ method: 'GET', url: '/openapi.json' });
        const document = response.json<{
          components: { schemas: Record<string, Schema> };
          paths: Record<string, Record<string, { requestBody: unknown; responses: unknown }>>;
        }>();
        type Schema = {
          $ref?: string;
          required?: string[];
          properties?: Record<string, { type?: unknown; anyOf?: { type: string }[] }>;
        };
        const schemaOf = (part: unknown): Schema => {
          const schema = (part as { content: Record<string, { schema: Schema }> }).content[
            'application/json'
          ]!.schema;
          return schema.$ref === undefined
            ? schema
            : document.components.schemas[schema.$ref.split('/').pop()!]!;
        };
        const post = document.paths['/bookmarks']!['post']!;
        const created = (post.responses as Record<string, unknown>)['201'];
        for (const schema of [schemaOf(post.requestBody), schemaOf(created)]) {
          expect(schema.required).toContain('title');
          for (const { field } of OPTIONAL) {
            expect(schema.required).not.toContain(field);
            expect(schema.properties![field]!.anyOf!.map((arm) => arm.type)).toContain('null');
          }
        }
      });
    });
  }
}

describe('a full-stack module with optional fields', () => {
  type Service = {
    parse: (value: Record<string, unknown>) => Record<string, unknown> | string;
    parsePatch: (value: Record<string, unknown>) => Record<string, unknown> | string;
    create: (input: Record<string, unknown>) => Promise<Row>;
    update: (id: string, input: Record<string, unknown>) => Promise<Row | undefined>;
    get: (id: string) => Promise<Row | undefined>;
    list: () => Promise<readonly Row[]>;
  };
  let service: Service;
  beforeAll(async () => {
    const files = generateFullStackModule(names, {
      runtime: 'node',
      page: true,
      api: true,
      fields,
    });
    await write(
      'full-stack',
      Object.fromEntries(
        files.filter((file) => file.path.startsWith(DIR)).map((file) => [file.path, file.contents]),
      ),
    );
    const loaded = await load('full-stack', `${DIR}/bookmarks.service.ts`);
    service = (loaded['bookmarksService'] as (ctx: unknown) => Service)({});
  });
  const input = (value: Record<string, unknown> | string): Record<string, unknown> => {
    if (typeof value === 'string') throw new Error(value);
    return value;
  };

  it.each(OPTIONAL)('stores a null $field on create and reads it back', async ({ field }) => {
    const record = await service.create(input(service.parse({ title: 'Docs', [field]: null })));
    expect((await service.get(record.id))![field]).toBeNull();
    expect((await service.list()).map((item) => item.id)).toContain(record.id);
  });

  // An edit form cannot send `null`: an emptied input arrives as a blank string.
  const CLEARED = OPTIONAL.flatMap(({ field, value }) =>
    [null, '', ...(field === 'pinned' ? [] : ['  '])].map((cleared) => ({ field, value, cleared })),
  );
  it.each(CLEARED)(
    'clears $field with $cleared in PATCH, and leaves it alone when absent',
    async ({ field, value, cleared }) => {
      const record = await service.create(input(service.parse({ title: 'Docs', [field]: value })));
      await service.update(record.id, input(service.parsePatch({ title: 'Renamed' })));
      expect((await service.get(record.id))![field]).toBe(value);
      await service.update(record.id, input(service.parsePatch({ [field]: cleared })));
      const read = await service.get(record.id);
      expect(read![field]).toBeNull();
      expect(read!['title']).toBe('Renamed');
    },
  );

  it('reads a blank input of the create form as a field that was not given', () => {
    expect(service.parse({ title: 'Docs', note: '', rating: ' ', pinned: undefined })).toEqual({
      title: 'Docs',
    });
  });
});
