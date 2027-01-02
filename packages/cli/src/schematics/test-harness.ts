/**
 * The test harness a generated test imports, chosen by target runtime.
 *
 * `@std/testing/bdd` is not portable, which review established by running it
 * rather than by reading it: `describe()` reaches `Deno.test` inside
 * `_test_suite.js`, so on Bun the generated `*.service.test.ts` dies with
 * `ReferenceError: Deno is not defined` before a single assertion runs, and on
 * Node the same. Emitting it into a `--runtime node|bun` project produced a file
 * that could not execute at all — and A3, which made every template declare a
 * `test` task, would have pointed those two runtimes at exactly that file.
 *
 * So the harness is per target rather than fixed. Each runtime's own is used,
 * all three spell `describe`/`it`/`expect` the same way, and the emitted test
 * body is therefore identical across targets — only the import line moves.
 *
 * Bun and Node need no dependency for this (`bun:test` and `node:test` are
 * built in), which is why `@std/testing` and `@std/expect` are declared only for
 * Deno targets: declaring them elsewhere shipped two dependencies that could not
 * work.
 *
 * @module
 */

import type { TargetRuntime } from '../constants.ts';
import type { DerivedNames } from '../utils/names.ts';
import {
  clearedFieldExample,
  examplePayloadObject,
  fieldExampleValue,
  type Field,
} from '../utils/fields.ts';
import { stringLiteral } from '../workspace/runtime-profile.ts';

/** How a generated test reaches `describe`, `it` and `expect` on one runtime. */
export interface TestHarness {
  /** The import statement(s) the test file opens with. */
  readonly imports: string;
  /** Whether this runtime needs `@std/testing`/`@std/expect` declared. */
  readonly needsStdDeps: boolean;
}

/**
 * Resolves the test harness for a target runtime.
 *
 * Cloudflare Workers takes the Node harness: its tests boot the real Worker on
 * workerd through wrangler and run under `tsx --test`, exactly as the Node
 * arm's do, so they use `node:test` and `node:assert` rather than the Deno
 * modules a Workers project does not import.
 *
 * @param runtime - The scaffolded project's target
 * @returns The harness that runtime can actually execute
 */
export function testHarnessFor(runtime: TargetRuntime): TestHarness {
  if (runtime === 'bun') {
    return {
      imports: "import { describe, expect, it } from 'bun:test';",
      needsStdDeps: false,
    };
  }

  if (runtime === 'node' || runtime === 'cloudflare-workers') {
    // `node:test` exposes `describe`/`it`; `expect` is not built in, so the
    // assertion goes through `node:assert`, which is. Reaching for a matcher
    // library would add a dependency to satisfy a generated stub.
    return {
      imports: "import { describe, it } from 'node:test';\nimport assert from 'node:assert';",
      needsStdDeps: false,
    };
  }

  return {
    imports:
      "import { describe, it } from '@std/testing/bdd';\nimport { expect } from '@std/expect';",
    needsStdDeps: true,
  };
}

/**
 * Renders one equality assertion in the target's own idiom.
 *
 * Node has no `expect`, so the emitted body cannot be shared verbatim across all
 * three. Keeping the difference in ONE function means a generated test never
 * mixes idioms. Workers runs through `node:test`, so it follows Node's idiom.
 *
 * @param runtime - The scaffolded project's target
 * @param actual - The expression under test
 * @param expected - The expected value, in source form
 * @returns The assertion statement
 */
export function renderEquals(runtime: TargetRuntime, actual: string, expected: string): string {
  if (runtime === 'node' || runtime === 'cloudflare-workers') {
    return `assert.deepStrictEqual(${actual}, ${expected});`;
  }
  return `expect(${actual}).toEqual(${expected});`;
}

/**
 * Path of the application-owned helper every non-Workers generated test builds
 * its application through. `setu new` and `g module` write it when absent.
 */
export const APP_SUPPORT_PATH = 'test/support/app.ts';

/** Path of the CLI-owned file every end-to-end test starts the real application through. */
export const TEST_SERVER_PATH = 'test/support/server.ts';

/**
 * Renders the application-owned test-application helper.
 *
 * `setu add database` replaces the plain form with the database one while the
 * file still holds what the CLI wrote.
 *
 * @param database - Whether the project uses `@setu-ts/database-plugin`
 * @returns The create-only `test/support/app.ts` contents
 */
export function renderTestAppSupport(database = false): string {
  const imports = database
    ? `import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
`
    : '';
  return `${imports}import { createTestApp } from '@setu-ts/testing';
import type { IKernelApplication } from '@setu-ts/kernel';

import { createApp } from '../../setu.config.ts';

${database ? `${ASSERT_TEST_DATABASE}\n` : ''}/**
 * This file belongs to the application: setu writes it once and never overwrites
 * it. Every generated test that boots the application in process (\`npm test\`)
 * builds it here, so one edit keeps them all offline: when \`setu add\` wires
 * a backend the tests cannot reach, its note shows the \`without\`/\`overrides\`
 * to add inside this function. (A full-stack module's \`<name>.test.ts\` drives
 * its service directly and does not import this file.) The \`*.e2e.test.ts\`
 * files boot the real application through \`test/support/server.ts\` instead.
 */
export async function createTestApplication(): Promise<IKernelApplication> {
${database ? '  assertTestDatabase();\n' : ''}  return createTestApp({ app: await createApp() });
}
`;
}

/** Path of the application-owned helper a full-stack module's unit test gets its context from. */
export const MODULE_CONTEXT_PATH = 'test/support/context.ts';

/**
 * Renders the application-owned context helper of full-stack module tests.
 *
 * `setu add database` replaces the plain form with the database one while the
 * file still holds what the CLI wrote.
 *
 * @param database - Whether the project uses `@setu-ts/database-plugin`
 * @returns The create-only `test/support/context.ts` contents
 */
export function renderModuleContextSupport(database: boolean): string {
  const lead = `/**
 * Runs a module's unit test with a request context of its own.
 *
 * This file belongs to the application: setu writes it once. When a service
 * needs another capability, add it here, the one place every generated
 * \`<name>.test.ts\` gets its context from.
`;
  return database
    ? `import type { IRequestContext } from '@setu-ts/common';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createTestApp, createTestContext } from '@setu-ts/testing';

${lead} *
 * Each test gets an empty in-memory database, so none reaches a real one.
 */
export async function withModuleContext(
  test: (context: IRequestContext) => Promise<void> | void,
): Promise<void> {
  const app = await createTestApp({
    plugins: [RuntimePlugin(), DatabasePlugin({ type: 'memory' })],
  });
  try {
    await test(createTestContext({ services: app.services }));
  } finally {
    await app.stop();
  }
}
`
    : `import type { IRequestContext } from '@setu-ts/common';
import { createTestContext } from '@setu-ts/testing';

${lead} */
export async function withModuleContext(
  test: (context: IRequestContext) => Promise<void> | void,
): Promise<void> {
  await test(createTestContext());
}
`;
}

/**
 * Test support that boots the real application for a generated test.
 *
 * A socket target starts the application on a free loopback port. A Workers
 * project cannot: `wrangler dev` serves a `fetch` export, and a template may
 * need the bindings its `wrangler.toml` declares to boot at all. So it starts
 * the Worker on workerd through wrangler's test harness instead, which supplies
 * those bindings. Both variants export the same `startTestServer()` signature,
 * so every generated test body is runtime-independent.
 *
 * @param runtime - The scaffolded project's target
 * @returns The `test/support/server.ts` contents
 */
export function renderTestServer(runtime: TargetRuntime): string {
  return runtime === 'cloudflare-workers'
    ? renderWorkersTestServer(true)
    : renderSocketTestServer();
}

/**
 * The Workers test server as releases before 0.15 wrote it, without the secrets.
 *
 * `setu add` replaces a file that holds this text, however it is laid out, so an
 * existing project's tests read `.env.test`; anything else is the developer's.
 *
 * @returns The earlier `test/support/server.ts` contents
 */
export function renderWorkersTestServerWithoutSecrets(): string {
  return renderWorkersTestServer(false);
}

/** Renders the workerd-backed test server, with or without the `.env.test` read. */
function renderWorkersTestServer(secrets: boolean): string {
  return `${secrets ? "import { existsSync, readdirSync, readFileSync } from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nimport { parseEnv } from 'node:util';\n" : ''}import { createTestHarness } from 'wrangler';
${
  secrets
    ? `
/** The secrets \`.env.test\` holds, when the project has that file. */
function testSecrets(): Record<string, string> {
  try {
    // A path, not the URL: with the Workers types loaded, the global URL is not Node's.
    const text = readFileSync(
      fileURLToPath(new URL('../../.env.test', import.meta.url).href),
      'utf8',
    );
    return Object.fromEntries(
      Object.entries(parseEnv(text)).map(([name, value]) => [name, value ?? '']),
    );
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {};
    throw error;
  }
}

/** A file or folder of this project. */
const projectPath = (path: string): string =>
  fileURLToPath(new URL(\`../../\${path}\`, import.meta.url).href);

/**
 * Applies the SQL files of the D1 database \`wrangler.toml\` declares: every test
 * server starts with an empty one. With several databases, apply each one's
 * files here yourself.
 */
async function applyMigrations(readEnv: () => Promise<Record<string, unknown>>): Promise<void> {
  const toml = readFileSync(projectPath('wrangler.toml'), 'utf8');
  const [table, ...others] = toml
    .split(/^(?=\\[)/m)
    .filter((text) => text.startsWith('[[d1_databases]]'));
  if (table === undefined || others.length > 0) return;
  const setting = (name: string): string | undefined =>
    new RegExp(\`^\${name}\\\\s*=\\\\s*["']([^"']+)\`, 'm').exec(table)?.[1];
  const binding = setting('binding');
  const folder = projectPath(setting('migrations_dir') ?? 'migrations');
  if (binding === undefined || !existsSync(folder)) return;
  const database = (await readEnv())[binding] as {
    prepare(sql: string): { run(): Promise<unknown> };
  };
  const files = readdirSync(folder).filter((file) => file.endsWith('.sql'));
  for (const file of files.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    // D1 refuses text that ends in a comment, so a statement always comes last.
    await database
      .prepare(\`\${readFileSync(\`\${folder}/\${file}\`, 'utf8')}\\nSELECT 1;\`)
      .run();
  }
}
`
    : ''
}
/**
 * Boots the real Worker on workerd, with the bindings \`wrangler.toml\` declares.
 *
 * The config is located from this file, not the working directory: wrangler
 * resolves a relative path from \`process.cwd()\`, so tests started elsewhere would
 * load that directory's \`wrangler.toml\`, build command included.
 * List any bound Worker in \`createTestHarness({ workers })\`.
 */
export async function startTestServer(): Promise<
  { readonly baseUrl: string; readonly stop: () => Promise<void> }
> {
  const harness = createTestHarness({
    workers: [${
      secrets
        ? `
      {
        configPath: new URL('../../wrangler.toml', import.meta.url),
        secrets: testSecrets(),
      },
    `
        : "{ configPath: new URL('../../wrangler.toml', import.meta.url) }"
    }],
  });
  let url: URL;
  try {
    ({ url } = await harness.listen());
  } catch (error) {
    // Show the Worker's log, so the test says why it did not start.
    harness.debug();
    throw error;
  }${
    secrets
      ? `
  try {
    await applyMigrations(() => harness.getWorker().getEnv());
  } catch (error) {
    await harness.close();
    throw error;
  }`
      : ''
  }
  return {
    baseUrl: url.origin,
    stop: async () => {
      await harness.close();
    },
  };
}
`;
}

/** Matches the protocol and empty path of a parsed PostgreSQL address. */
const POSTGRES_WITHOUT_DATABASE = /^postgres(?:ql)?:\/?$/;

export const TEST_DATABASE_NAME_REQUIRED = 'Add the database name to DATABASE_URL in .env.test.';
export const TEST_DATABASE_REFERENCE: string =
  'DATABASE_URL in .env.test refers to another variable. ' +
  'Write the address in full, with %24 for a literal $.';

/** Whether an address leaves the PostgreSQL database name to driver defaults. */
export function postgresAddressNeedsDatabase(address: string): boolean {
  const target = URL.parse(address);
  return target !== null && POSTGRES_WITHOUT_DATABASE.test(target.protocol + target.pathname);
}

/** The check every support file runs before it opens the application or its database. */
export const ASSERT_TEST_DATABASE: string = `/**
 * Stops the tests when DATABASE_URL is not the test database \`.env.test\` names, or when
 * \`setu add database\` configured them and the file names none. PostgreSQL addresses
 * must name a database. A variable exported in the shell wins over the file.
 */
function assertTestDatabase(): void {
  let text = '';
  try {
    const file = new URL('../../.env.test', import.meta.url);
    text = readFileSync(fileURLToPath(file.href), 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  const expected = parseEnv(text).DATABASE_URL;
  if (expected === undefined || expected.trim() === '') {
    // \`setu add database\` writes this script when it gives the tests a database.
    if (!existsSync(fileURLToPath(new URL('./migrate.ts', import.meta.url).href))) return;
    // An unset DATABASE_URL is no protection: the application may have a default of its own.
    throw new Error(
      '.env.test names no test database, and these tests write records. ' +
        'Set DATABASE_URL in .env.test to a database they may change.',
    );
  }
  if (expected.includes('\${')) {
    // ConfigPlugin fills references in from the environment, so the application can open
    // another database than the one this file seems to name.
    throw new Error(
      '${TEST_DATABASE_REFERENCE}',
    );
  }
  const target = URL.parse(expected);
  if (target !== null && ${POSTGRES_WITHOUT_DATABASE}.test(target.protocol + target.pathname)) {
    throw new Error('${TEST_DATABASE_NAME_REQUIRED}');
  }
  if (process.env.DATABASE_URL === expected) return;
  const literal = expected.includes('$')
    ? ' Write each $ in the address as %24: some runtimes expand $NAME.'
    : '';
  throw new Error(
    'DATABASE_URL is not the test database .env.test names. Unset it in this shell, ' +
      'and run the tests through scripts that load .env.test.' +
      literal,
  );
}
`;

/**
 * Renders the test server of a Node, Bun or Deno project as earlier releases wrote
 * it, without the test-database check, so that `setu add database` can recognize an
 * unedited one.
 *
 * @returns The earlier `test/support/server.ts` contents
 */
export function renderTestServerWithoutDatabaseCheck(): string {
  return renderSocketTestServer(false);
}

/** Renders the test server that starts the application on a free loopback port. */
function renderSocketTestServer(checked = true): string {
  return `${checked ? "import { existsSync, readFileSync } from 'node:fs';\n" : ''}import { createServer } from 'node:net';
${
  checked
    ? `import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
`
    : ''
}import { createApp } from '../../setu.config.ts';

${checked ? `${ASSERT_TEST_DATABASE}\n` : ''}async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP port');
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => error ? reject(error) : resolve())
  );
  return port;
}

/** Boots the real application on a free loopback port. */
export async function startTestServer(): Promise<
  { readonly baseUrl: string; readonly stop: () => Promise<void> }
> {
${checked ? '  assertTestDatabase();\n' : ''}  for (let attempt = 0;; attempt++) {
    const port = await freePort();
    const app = await createApp();
    try {
      await app.start({ port, hostname: '127.0.0.1' });
      return {
        baseUrl: \`http://127.0.0.1:\${port}\`,
        stop: async () => {
          await app.stop();
        },
      };
    } catch (error) {
      try {
        await app.stop();
      } catch {
        // Cleanup must not replace the start error or prevent a bind retry.
      }
      if (
        attempt >= 2 || !(error instanceof Error) ||
        !(('code' in error && error.code === 'EADDRINUSE') ||
          /EADDRINUSE|address already in use/i.test(error.message))
      ) throw error;
    }
  }
}
`;
}

/**
 * The example create payload, the record type and the assertion a module test
 * uses. Without `--fields` it is today's `{ name: 'Example' }`; with fields it
 * carries one value per REQUIRED field and asserts the first required field —
 * or only the `id` when every field is optional.
 */
function moduleExample(
  fields: readonly Field[] | undefined,
  runtime: TargetRuntime,
): { readonly payload: string; readonly recordType: string; readonly assertion: string } {
  const eq = (actual: string, expected: string): string => renderEquals(runtime, actual, expected);
  if (fields === undefined) {
    return {
      payload: "{ name: 'Example' }",
      recordType: '{ id: string; name: string }',
      assertion: eq('record.name', "'Example'"),
    };
  }
  const payload = examplePayloadObject(fields);
  const first = fields.find((field) => !field.optional);
  if (first === undefined) {
    return { payload, recordType: '{ id: string }', assertion: eq('typeof record.id', "'string'") };
  }
  return {
    payload,
    recordType: `{ id: string; ${first.name}: ${first.type} }`,
    assertion: eq(`record.${first.name}`, fieldExampleValue(first)),
  };
}

/** Module contract that survives replacing the in-memory store. */
export function renderModuleTest(
  names: DerivedNames,
  runtime: TargetRuntime,
  fields?: readonly Field[],
): string {
  const eq = (actual: string, expected: string): string => renderEquals(runtime, actual, expected);
  const example = moduleExample(fields, runtime);
  const cleared = fields === undefined ? undefined : clearedFieldExample(fields);
  const clearedType = cleared === undefined ? '' : `{ ${cleared.name}?: unknown }`;
  if (runtime === 'cloudflare-workers') {
    const clearCase =
      cleared === undefined
        ? ''
        : `  it('clears an optional field with null and leaves an absent one alone', async () => {
    const server = await startTestServer();
    // The record this test creates; the clean-up below deletes it.
    let recordId: string | undefined;
    try {
      const send = (method: string, path: string, body: unknown) =>
        fetch(server.baseUrl + path, {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const created = await send('POST', '/${names.kebab}', ${cleared.payload});
      ${eq('created.status', '201')}
      const record: { id: string } = await created.json();
      recordId = record.id;
      const kept = await send('PATCH', '/${names.kebab}/' + record.id, {});
      ${eq('kept.status', '200')}
      const unchanged: ${clearedType} = await kept.json();
      ${eq(`unchanged.${cleared.name}`, cleared.value)}
      const patched = await send('PATCH', '/${names.kebab}/' + record.id, { ${cleared.name}: null });
      ${eq('patched.status', '200')}
      await patched.text();
      const read = await fetch(server.baseUrl + '/${names.kebab}/' + record.id);
      ${eq('read.status', '200')}
      const stored: ${clearedType} = await read.json();
      ${eq(`stored.${cleared.name} ?? null`, 'null')}
    } finally {
      // A failed clean-up is printed, not thrown: it must not hide the test's own error.
      if (recordId !== undefined) {
        try {
          const path = '/${names.kebab}/' + recordId;
          const removed = await fetch(server.baseUrl + path, {
            method: 'DELETE',
          });
          await removed.text();
          if (removed.status !== 204) {
            console.error(
              'Could not delete the test record ' + recordId + ': ' + removed.status,
            );
          }
        } catch (error) {
          console.error(
            'Could not delete the test record ' + recordId + '.',
            error,
          );
        }
      }
      await server.stop();
    }
  });
`;
    return `${testHarnessFor(runtime).imports}
import { startTestServer } from '../../../test/support/server.ts';

describe('${names.kebab} module', () => {
  it('lists, creates, reads and deletes a record', async () => {
    const server = await startTestServer();
    try {
      const list = await fetch(server.baseUrl + '/${names.kebab}');
      ${eq('list.status', '200')}
      const listed: { items: unknown[]; total: number } = await list.json();
      ${eq('Array.isArray(listed.items)', 'true')}
      const created = await fetch(server.baseUrl + '/${names.kebab}', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(${example.payload}),
      });
      ${eq('created.status', '201')}
      const record: ${example.recordType} = await created.json();
      ${example.assertion}
      const read = await fetch(server.baseUrl + '/${names.kebab}/' + record.id);
      ${eq('read.status', '200')}
      ${eq('await read.json()', 'record')}
      const removed = await fetch(server.baseUrl + '/${names.kebab}/' + record.id, {
        method: 'DELETE',
      });
      ${eq('removed.status', '204')}
      const gone = await fetch(server.baseUrl + '/${names.kebab}/' + record.id);
      ${eq('gone.status', '404')}
      await gone.text();
    } finally {
      await server.stop();
    }
  });
${clearCase}});
`;
  }
  const clearCase =
    cleared === undefined
      ? ''
      : `  it('clears an optional field with null and leaves an absent one alone', async () => {
    const app = await createTestApplication();
    // The record this test creates; the clean-up below deletes it.
    let recordId: string | undefined;
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/${names.kebab}',
        body: ${cleared.payload},
      });
      ${eq('created.statusCode', '201')}
      recordId = created.json<{ id: string }>().id;
      const url = \`/${names.kebab}/\${recordId}\`;
      const kept = await app.inject({ method: 'PATCH', url, body: {} });
      ${eq('kept.statusCode', '200')}
      ${eq(`kept.json<${clearedType}>().${cleared.name}`, cleared.value)}
      const patched = await app.inject({ method: 'PATCH', url, body: { ${cleared.name}: null } });
      ${eq('patched.statusCode', '200')}
      const read = await app.inject({ method: 'GET', url });
      ${eq('read.statusCode', '200')}
      ${eq(`read.json<${clearedType}>().${cleared.name} ?? null`, 'null')}
    } finally {
      // A failed clean-up is printed, not thrown: it must not hide the test's own error.
      if (recordId !== undefined) {
        try {
          const removed = await app.inject({
            method: 'DELETE',
            url: \`/${names.kebab}/\${recordId}\`,
          });
          if (removed.statusCode !== 204) {
            console.error(
              'Could not delete the test record ' + recordId + ': ' + removed.statusCode,
            );
          }
        } catch (error) {
          console.error(
            'Could not delete the test record ' + recordId + '.',
            error,
          );
        }
      }
      await app.stop();
    }
  });
`;
  return `${testHarnessFor(runtime).imports}
import { createTestApplication } from '../../../test/support/app.ts';

describe('${names.kebab} module', () => {
  it('lists, creates, reads and deletes a record', async () => {
    const app = await createTestApplication();
    try {
      const list = await app.inject({ method: 'GET', url: '/${names.kebab}' });
      ${eq('list.statusCode', '200')}
      const before = list.json<{ items: unknown[]; total: number }>();
      ${eq('Array.isArray(before.items)', 'true')}
      const created = await app.inject({
        method: 'POST',
        url: '/${names.kebab}',
        body: ${example.payload},
      });
      ${eq('created.statusCode', '201')}
      const record = created.json<${example.recordType}>();
      ${example.assertion}
      const read = await app.inject({ method: 'GET', url: \`/${names.kebab}/\${record.id}\` });
      ${eq('read.statusCode', '200')}
      ${eq('read.json()', 'record')}
      const after = await app.inject({ method: 'GET', url: '/${names.kebab}' });
      ${eq('after.json<{ total: number }>().total', 'before.total + 1')}
      const removed = await app.inject({ method: 'DELETE', url: \`/${names.kebab}/\${record.id}\` });
      ${eq('removed.statusCode', '204')}
      const gone = await app.inject({ method: 'GET', url: \`/${names.kebab}/\${record.id}\` });
      ${eq('gone.statusCode', '404')}
    } finally {
      await app.stop();
    }
  });
${clearCase}});
`;
}

/** Real-socket module contract, including validation and OpenAPI when installed. */
export function renderModuleE2e(
  names: DerivedNames,
  runtime: TargetRuntime,
  validation: boolean,
  openapi: boolean,
  fields?: readonly Field[],
): string {
  const eq = (actual: string, expected: string): string => renderEquals(runtime, actual, expected);
  const example = moduleExample(fields, runtime);
  // \`{}\` is refused only while a field is required; with every field optional
  // the first one is sent with a value of the wrong type instead.
  const allOptional = fields !== undefined && fields.every((field) => field.optional);
  const wrong = fields?.[0];
  const invalidBody =
    allOptional && wrong !== undefined
      ? `JSON.stringify({ ${wrong.name}: ${wrong.type === 'string' ? '42' : "'x'"} })`
      : "'{}'";
  return `${testHarnessFor(runtime).imports}
import { startTestServer } from '../../../test/support/server.ts';

describe('${names.kebab} e2e', () => {
  it('creates and reads a record over HTTP', async () => {
    const server = await startTestServer();
    // The record this test creates; the clean-up below deletes it.
    let recordId: string | undefined;
    try {
      const created = await fetch(server.baseUrl + '/${names.kebab}', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(${example.payload}),
      });
      ${eq('created.status', '201')}
      const record: ${example.recordType} = await created.json();
      recordId = record.id;
      ${example.assertion}
      const read = await fetch(server.baseUrl + '/${names.kebab}/' + record.id);
      ${eq('read.status', '200')}
      ${eq('await read.json()', 'record')}
      ${validation ? `const invalid = await fetch(server.baseUrl + '/${names.kebab}', {\n        method: 'POST',\n        headers: { 'content-type': 'application/json' },\n        body: ${invalidBody},\n      });\n      ${eq('invalid.status', '400')}\n      await invalid.text();` : ''}
      ${openapi ? `const spec = await fetch(server.baseUrl + '/openapi.json');\n      const document: { paths: Record<string, unknown> } = await spec.json();\n      ${eq(`Object.hasOwn(document.paths, '/${names.kebab}')`, 'true')}` : ''}
    } finally {
      // A failed clean-up is printed, not thrown: it must not hide the test's own error.
      if (recordId !== undefined) {
        try {
          const path = '/${names.kebab}/' + recordId;
          const removed = await fetch(server.baseUrl + path, {
            method: 'DELETE',
          });
          await removed.text();
          if (removed.status !== 204) {
            console.error(
              'Could not delete the test record ' + recordId + ': ' + removed.status,
            );
          }
        } catch (error) {
          console.error(
            'Could not delete the test record ' + recordId + '.',
            error,
          );
        }
      }
      await server.stop();
    }
  });
});
`.replace(/^[ \t]+\n/gm, '');
}

/** App-level socket smoke test requesting each advertised probe. */
export function renderAppE2e(
  runtime: TargetRuntime,
  paths: readonly string[],
  support = '../support/server.ts',
): string {
  return `${testHarnessFor(runtime).imports}
import { startTestServer } from '${support}';

describe('application e2e', () => {
  it('serves its public endpoints over HTTP', async () => {
    const server = await startTestServer();
    try {
      for (const path of [${paths.map(stringLiteral).join(', ')}]) {
        const response = await fetch(server.baseUrl + path);
        ${renderEquals(runtime, 'response.status', '200')}
        await response.text();
      }
    } finally {
      await server.stop();
    }
  });
});
`;
}
