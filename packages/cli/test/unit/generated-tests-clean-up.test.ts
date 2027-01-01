/**
 * Generated tests delete the records they create. Each generated REST test
 * runs here against a small API in memory, in the cases where a clean-up is
 * easy to lose: a failed check, a refused create and a refused delete.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { transform } from 'esbuild';
import { renderModuleE2e, renderModuleTest } from '../../src/schematics/test-harness.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { parseFields, type Field } from '../../src/utils/fields.ts';

const names = deriveNames('articles');
const CLEAR = 'clears an optional field with null and leaves an absent one alone';
const E2E = 'creates and reads a record over HTTP';

function fieldsOf(spec: string): readonly Field[] {
  const parsed = parseFields(spec);
  if ('message' in parsed) throw new Error(parsed.message);
  return parsed.fields;
}

interface Answers {
  readonly create?: number;
  readonly read?: number;
  /** `'throws'` rejects the DELETE request itself. */
  readonly delete?: number | 'throws';
}

/** A module's API over a `Map`; a status in `answers` replaces that call's own answer. */
function memoryApi(answers: Answers) {
  const records = new Map<string, Record<string, unknown>>();
  const methods: string[] = [];
  const call = (method: string, path: string, body: unknown): { status: number; body: unknown } => {
    methods.push(method);
    const id = path.split('/')[2] ?? '';
    const sent = typeof body === 'string' ? JSON.parse(body) : body;
    if (method === 'POST') {
      if (answers.create !== undefined) return { status: answers.create, body: {} };
      const record = { ...sent, id: `record-${records.size + 1}` };
      records.set(record.id, record);
      return { status: 201, body: record };
    }
    if (method === 'DELETE') {
      if (answers.delete === 'throws') throw new Error('connection refused');
      if (answers.delete !== undefined) return { status: answers.delete, body: {} };
      return { status: records.delete(id) ? 204 : 404, body: null };
    }
    if (method === 'GET' && answers.read !== undefined) return { status: answers.read, body: {} };
    const record = { ...records.get(id), ...sent };
    records.set(id, record);
    return { status: 200, body: record };
  };
  return { records, methods, call };
}

/** Runs one case of a rendered Node test on `api`, and returns what it threw. */
async function runCase(
  source: string,
  title: string,
  api: ReturnType<typeof memoryApi>,
): Promise<unknown> {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const { status, body } = await api.call(init.method ?? 'GET', new URL(url).pathname, init.body);
    return new Response(body === null ? null : JSON.stringify(body), { status });
  });
  vi.stubGlobal(
    'injectRequest',
    async (request: { method: string; url: string; body?: unknown }) => {
      const { status, body } = await api.call(request.method, request.url, request.body);
      return { statusCode: status, json: () => body };
    },
  );
  const { code } = await transform(
    `import assert from 'node:assert';
const cases = {};
const describe = (_, body) => body();
const it = (title, body) => { cases[title] = body; };
const stop = () => Promise.resolve();
const startTestServer = () => Promise.resolve({ baseUrl: 'http://app.test', stop });
const createTestApplication = () => Promise.resolve({ inject: globalThis.injectRequest, stop });
${source.replace(/^import .*$/gm, '')}
export { cases };
// ${crypto.randomUUID()}`,
    { loader: 'ts', format: 'esm' },
  );
  const { cases } = await import(
    /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(code)}`
  );
  try {
    await cases[title]();
    return undefined;
  } catch (error) {
    return error;
  }
}

const TESTS = [
  ['the module test', CLEAR, renderModuleTest(names, 'node', fieldsOf('name:string,note:string?'))],
  [
    'the module test, all optional',
    CLEAR,
    renderModuleTest(names, 'node', fieldsOf('note:string?')),
  ],
  ['the e2e test', E2E, renderModuleE2e(names, 'node', false, false)],
  [
    'the e2e test with --fields',
    E2E,
    renderModuleE2e(names, 'node', false, false, fieldsOf('name:string')),
  ],
] as const;

describe('generated tests clean up what they create', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(TESTS)('%s deletes its record when it passes', async (_label, title, source) => {
    const api = memoryApi({});
    expect(await runCase(source, title, api)).toBeUndefined();
    expect(api.methods).toContain('DELETE');
    expect(api.records.size).toBe(0);
  });

  it.each(TESTS)('%s deletes its record when a check fails', async (_label, title, source) => {
    const api = memoryApi({ read: 500 });
    expect(String(await runCase(source, title, api))).toContain('500');
    expect(api.records.size).toBe(0);
  });

  it.each(TESTS)('%s deletes nothing after a refused create', async (_label, title, source) => {
    const api = memoryApi({ create: 400 });
    expect(String(await runCase(source, title, api))).toContain('400');
    expect(api.methods).toEqual(['POST']);
  });

  it.each(TESTS)(
    '%s prints a refused delete and keeps its own error',
    async (_l, title, source) => {
      const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
      const error = await runCase(source, title, memoryApi({ read: 503, delete: 500 }));
      expect(String(error)).toContain('503');
      expect(printed).toHaveBeenCalledTimes(1);
      expect(printed.mock.calls[0]?.[0]).toBe('Could not delete the test record record-1: 500');
    },
  );

  it.each(TESTS)(
    '%s prints a delete that never answered and keeps its own error',
    async (_l, title, source) => {
      const printed = vi.spyOn(console, 'error').mockImplementation(() => {});
      const error = await runCase(source, title, memoryApi({ read: 503, delete: 'throws' }));
      expect(String(error)).toContain('503');
      expect(printed).toHaveBeenCalledTimes(1);
      expect(printed.mock.calls[0]?.[0]).toBe('Could not delete the test record record-1.');
      expect(String(printed.mock.calls[0]?.[1])).toContain('connection refused');
    },
  );

  it('notices a test that leaves its record', async () => {
    const source = renderModuleE2e(names, 'node', false, false);
    const api = memoryApi({});
    await runCase(source.replace('recordId = record.id;', ''), E2E, api);
    expect(api.records.size).toBe(1);
  });

  it('never throws inside the finally block, which a generated project lints against', () => {
    for (const [label, , source] of TESTS) {
      expect(source.slice(source.lastIndexOf('} finally {')), label).not.toContain('throw ');
    }
  });

  it('writes the same clean-up for every runtime', () => {
    const fields = fieldsOf('name:string,note:string?');
    for (const runtime of ['node', 'deno', 'bun', 'cloudflare-workers'] as const) {
      for (const source of [
        renderModuleTest(names, runtime, fields),
        renderModuleE2e(names, runtime, true, true, fields),
      ]) {
        const cleanUp = source.slice(source.lastIndexOf('} finally {'));
        expect(cleanUp, runtime).toContain("method: 'DELETE'");
        expect(cleanUp, runtime).toContain("'Could not delete the test record '");
      }
    }
  });
});
