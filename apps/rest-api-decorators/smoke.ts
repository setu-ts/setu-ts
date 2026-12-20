import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CAPABILITIES } from '@setu-ts/common';
import type { IRouteUrls } from '@setu-ts/common';
import type { IKernelApplication } from '@setu-ts/kernel';
import { issueDemoToken } from './src/auth/demo-token.ts';
import { createApp } from './setu.config.ts';

interface OpenApiDocument {
  readonly security?: unknown;
  readonly components?: { readonly securitySchemes?: Record<string, unknown> };
  readonly paths: Record<
    string,
    Record<string, { readonly parameters?: readonly { readonly schema?: unknown }[] }>
  >;
}

describe('rest-api example', () => {
  let app: IKernelApplication;
  let authorization: { authorization: string };

  before(async () => {
    app = createApp();
    await app.start();
    authorization = { authorization: `Bearer ${await issueDemoToken(app)}` };
  });

  after(async () => {
    await app.stop();
  });

  it('refuses an unauthenticated write', async () => {
    const response = await app.inject({ method: 'POST', url: '/todos', body: { title: 'x' } });

    assert.equal(response.statusCode, 401);
  });

  it('refuses an invalid body before creating anything', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/todos',
      headers: authorization,
      body: { title: '' },
    });

    assert.equal(response.statusCode, 400);
  });

  it('reads back a todo it created', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/todos',
      headers: authorization,
      body: { title: 'Write an example' },
    });
    assert.equal(created.statusCode, 201);
    const todo = created.json<{ id: string; title: string }>();

    const read = await app.inject({
      method: 'GET',
      url: `/todos/${todo.id}`,
      headers: authorization,
    });

    assert.equal(read.statusCode, 200);
    assert.deepEqual(read.json(), todo);
  });

  it('answers Location with the named show route for the created todo', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/todos',
      headers: authorization,
      body: { title: 'Locate me' },
    });
    assert.equal(created.statusCode, 201);
    const { id } = created.json<{ id: string }>();

    const urls = app.services.get<IRouteUrls>(CAPABILITIES.ROUTE_URLS);

    // The header is the URL the named route builds for the new id — which for
    // the show route is the resource path itself.
    assert.equal(created.headers.get('location'), urls.urlFor('todos.show', { id }));
    assert.equal(created.headers.get('location'), `/todos/${id}`);
  });

  it('exports JSON stripped to the declared fields, and CSV built from them', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/todos',
      headers: authorization,
      body: { title: 'Exported' },
    });
    assert.equal(created.statusCode, 201);

    const exported = await app.inject({
      method: 'GET',
      url: '/todos/export',
      headers: { ...authorization, accept: 'application/json' },
    });
    assert.equal(exported.statusCode, 200);
    const items = exported.json<Array<Record<string, unknown>>>();
    assert.ok(items.length > 0, 'the export lists the stored todos');
    // The store keeps an internal `revision`, and the declared response schema
    // strips it here too: each exported item carries exactly the declared
    // fields, in the order the schema shapes them.
    for (const item of items) {
      assert.deepEqual(Object.keys(item), ['title', 'id']);
    }
  });

  it('strips a handler field the declared response schema does not list', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/todos',
      headers: authorization,
      body: { title: 'Stripped' },
    });
    assert.equal(created.statusCode, 201);

    const read = await app.inject({
      method: 'GET',
      url: `/todos/${created.json<{ id: string }>().id}`,
      headers: authorization,
    });
    assert.equal(read.statusCode, 200);

    // The store keeps an internal `revision`, but neither declared response
    // schema lists it, so no body carries it.
    assert.deepEqual(Object.keys(read.json<Record<string, unknown>>()).sort(), ['id', 'title']);
    assert.equal('revision' in created.json<Record<string, unknown>>(), false);
  });

  it('answers Accept: text/csv with CSV', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/todos/export',
      headers: { ...authorization, accept: 'text/csv' },
    });

    assert.equal(response.statusCode, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/csv/);
    const rows = (response.body ?? '').split('\n');
    assert.equal(rows[0], 'id,title');
    assert.ok(rows.slice(1).every((row) => /^[^,]+,/.test(row)));
  });

  it('quotes CSV titles, a carriage return included, and defuses a formula', async () => {
    const cases = [
      { title: 'first\rsecond', field: '"first\rsecond"' },
      { title: '=HYPERLINK("x")', field: `"'=HYPERLINK(""x"")"` },
    ];
    const ids: string[] = [];
    for (const { title } of cases) {
      const created = await app.inject({
        method: 'POST',
        url: '/todos',
        headers: authorization,
        body: { title },
      });
      assert.equal(created.statusCode, 201);
      ids.push(created.json<{ id: string }>().id);
    }

    const response = await app.inject({
      method: 'GET',
      url: '/todos/export',
      headers: { ...authorization, accept: 'text/csv' },
    });
    assert.equal(response.statusCode, 200);
    cases.forEach(({ field }, index) => {
      assert.ok(
        (response.body ?? '').includes(`${ids[index]},${field}`),
        `${field} in ${response.body ?? ''}`,
      );
    });
  });

  it('answers an unacceptable Accept with 406 Problem Details and Vary: Accept', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/todos/export',
      headers: { ...authorization, accept: 'image/png' },
    });

    assert.equal(response.statusCode, 406);
    assert.equal(response.headers.get('vary'), 'Accept');
    const problem = response.json<{ status: number; title: string; offered: string[] }>();
    assert.equal(problem.status, 406);
    assert.equal(problem.title, 'Not Acceptable');
    assert.deepEqual(problem.offered, ['application/json', 'text/csv']);
  });

  it('keeps each application its own store', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/todos',
      headers: authorization,
      body: { title: 'Only in the first application' },
    });
    const { id } = created.json<{ id: string }>();

    const other = createApp();
    await other.start();
    try {
      const token = { authorization: `Bearer ${await issueDemoToken(other)}` };
      const read = await other.inject({ method: 'GET', url: `/todos/${id}`, headers: token });

      assert.equal(read.statusCode, 404);
    } finally {
      await other.stop();
    }
  });

  it('answers an unknown todo with a Problem Details 404', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/todos/missing',
      headers: authorization,
    });

    assert.equal(response.statusCode, 404);
    assert.equal(response.json<{ status: number }>().status, 404);
  });

  describe('the OpenAPI document', () => {
    let spec: OpenApiDocument;

    before(async () => {
      const response = await app.inject({ method: 'GET', url: '/openapi.json' });
      assert.equal(response.statusCode, 200);
      spec = response.json<OpenApiDocument>();
    });

    it('declares the bearer scheme Swagger UI needs for its Authorize button', () => {
      assert.ok(spec.components?.securitySchemes?.['bearerAuth']);
      assert.deepEqual(spec.security, [{ bearerAuth: [] }]);
    });

    it('documents exactly the todo operations', () => {
      assert.deepEqual(Object.keys(spec.paths).sort(), ['/todos', '/todos/export', '/todos/{id}']);
    });

    it('types the undeclared id path parameter as a string', () => {
      const parameter = spec.paths['/todos/{id}']?.['get']?.parameters?.[0];
      assert.deepEqual(parameter?.schema, { type: 'string' });
    });
  });
});
