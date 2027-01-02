/**
 * The generated sign-in over a real PostgreSQL: one project is built against
 * a test-owned database reached through a small TCP proxy this file controls,
 * so "the database is gone" is the proxy closing and nothing else.
 *
 * Guarded on `POSTGRES_URL`, skipped without it like its neighbours. Each
 * test drives the server from its own loopback source address with its own
 * user, so the login limit of one test never reaches another.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import process from 'node:process';
import { afterAll, describe, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../test/node-helpers.ts';
import { runCli } from '../../src/cli.ts';
import { createCommandRunner } from '../../src/utils/run-command.ts';
import {
  npmInstall,
  npmRun,
  startOverlay,
  type RegistryOverlay,
} from '../fixtures/node-project.ts';
import {
  anonymousSession,
  fetchFrom,
  runInProject,
  runUserAdd,
  sessionCookieOf,
  signIn,
  startProjectServer,
  type ProjectServer,
} from '../fixtures/sign-in-browser.ts';

/** The database this suite creates in the server `POSTGRES_URL` names. */
const DATABASE_NAME = 'setu_sign_in_pg_test';

/** The user the setup creates and the sign-in tests keep using. */
const EMAIL = 'ada@example.test';
const PASSWORD = 'correct horse battery staple';

/** The user the two simultaneous `user:add` runs race about. */
const RACED_EMAIL = 'at-once@example.test';

/** One loopback source address per test, so one login limit stays its own. */
const ADDRESS = {
  signIn: '127.0.0.2',
  gone: '127.0.0.4',
  back: '127.0.0.5',
} as const;

/**
 * Database work run inside the project, so its installed `pg`,
 * `@setu-ts/auth-plugin` and `@setu-ts/runtime` resolve. The admin actions
 * use `POSTGRES_URL` directly; the user actions use the project's own
 * `DATABASE_URL`, which is the proxy.
 */
const PG_FIXTURES = `import pg from 'pg';

const [action, name] = process.argv.slice(2);
const admin = new pg.Client({ connectionString: process.env.POSTGRES_URL });
try {
  await admin.connect();
  if (action === 'create-database') {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (found.rowCount === 0) {
      await admin.query('CREATE DATABASE "' + name.replaceAll('"', '""') + '"');
    }
  } else if (action === 'drop-database') {
    await admin.query('DROP DATABASE IF EXISTS "' + name.replaceAll('"', '""') + '" WITH (FORCE)');
  } else if (action === 'count-users') {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      const found = await client.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [name]);
      console.log(String(found.rows[0]?.n));
    } finally {
      await client.end();
    }
  } else {
    console.error('Unknown action ' + String(action));
    process.exitCode = 1;
  }
} finally {
  await admin.end();
}
`;

const livePgUrl = process.env['POSTGRES_URL'];
const runtime = createNodeRuntimeServices();

let root = '';
let project = '';
let overlay: RegistryOverlay | undefined;
let server: ProjectServer | undefined;
let serverOrigin = '';
let databaseUrl = '';
let signedInCookie = '';

/** A forwarding socket for the project's database connections. */
interface DatabaseProxy {
  readonly port: number;
  /** Stops listening and drops every open connection. */
  close(): Promise<void>;
  /** Listens again on the same port. */
  open(): Promise<void>;
}

/** Starts the TCP proxy that stands between the project and PostgreSQL. */
function startDatabaseProxy(target: {
  readonly host: string;
  readonly port: number;
}): Promise<DatabaseProxy> {
  const server = createServer((socket) => {
    const upstream = createConnection({ host: target.host, port: target.port });
    const drop = (): void => {
      socket.destroy();
      upstream.destroy();
    };
    socket.on('error', drop);
    upstream.on('error', drop);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  // Tracked by hand: closing must end the open connections a pool holds, so
  // "the database is gone" is true for them at once.
  const connected = new Set<Socket>();
  server.on('connection', (socket) => {
    connected.add(socket);
    socket.once('close', () => connected.delete(socket));
  });
  const listenOn = (port: number): Promise<void> =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  const shutdown = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
      for (const socket of connected) socket.destroy();
    });
  return listenOn(0).then(() => {
    const address = server.address() as AddressInfo;
    return {
      port: address.port,
      close: shutdown,
      open: () => listenOn(address.port),
    };
  });
}

let proxy: DatabaseProxy | undefined;

/** Runs one CLI command in the scaffolded tree and returns its exit code. */
async function cli(args: readonly string[]): Promise<number> {
  const output: string[] = [];
  return await runCli(args, {
    fs: runtime.fs!,
    cwd: root,
    now: () => runtime.now(),
    log: (line) => output.push(line),
    error: (line) => output.push(line),
    runCommand: createCommandRunner(),
  });
}

/** Runs the project's PostgreSQL fixtures script. */
async function pgFixture(action: string, name: string): Promise<string> {
  const result = await runInProject(project, 'node', ['.tmp-pg-fixtures.mjs', action, name], {
    DATABASE_URL: databaseUrl,
    POSTGRES_URL: livePgUrl ?? '',
  });
  expect(result.code, `${action} ${name}: ${result.output}`).toBe(0);
  return result.output;
}

afterAll(async () => {
  await server?.stop();
  await proxy?.close();
  if (databaseUrl !== '') await pgFixture('drop-database', DATABASE_NAME);
  await overlay?.close();
  if (root !== '') await nodeFs.rm(root, { recursive: true, force: true });
});

describe.skipIf(livePgUrl === undefined)('the generated sign-in over a live PostgreSQL', () => {
  it(
    'setup: the project scaffolds, migrates through the proxy, adds its user and boots',
    { timeout: 900_000 },
    async () => {
      root = await tempDir({ prefix: 'sign-in-postgres-' });
      overlay = await startOverlay();
      project = `${root}/shop`;
      const target = new URL(livePgUrl!);
      expect(await cli(['new', 'shop', '--template', 'full-stack', '--runtime', 'node'])).toBe(0);
      expect(
        await cli([
          'add',
          'database',
          '--type',
          'drizzle',
          '--dialect',
          'postgresql',
          '--dir',
          project,
        ]),
      ).toBe(0);
      expect(await cli(['g', 'module', 'orders', '--page', '--api', '--dir', project])).toBe(0);
      expect(await cli(['add', 'auth', '--sign-in', '--dir', project])).toBe(0);
      expect((await npmInstall(project, overlay!)).code).toBe(0);
      await nodeFs.writeFile(`${project}/.tmp-pg-fixtures.mjs`, PG_FIXTURES);
      proxy = await startDatabaseProxy({
        host: target.hostname,
        port: Number(target.port || 5432),
      });
      databaseUrl = `postgres://${target.username}:${target.password}@127.0.0.1:${proxy.port}/${DATABASE_NAME}`;
      const dotenv = await nodeFs.readFile(`${project}/.env`, 'utf8');
      await nodeFs.writeFile(
        `${project}/.env`,
        dotenv.replace(/^DATABASE_URL=.*$/m, () => `DATABASE_URL=${databaseUrl}`),
      );
      await pgFixture('create-database', DATABASE_NAME);
      const generated = await npmRun(project, 'db:generate');
      expect(generated.code, generated.output).toBe(0);
      const migrated = await npmRun(project, 'db:migrate');
      expect(migrated.code, migrated.output).toBe(0);
      const built = await npmRun(project, 'build');
      expect(built.code, built.output).toBe(0);
      server = await startProjectServer(project);
      serverOrigin = server.origin;
      const added = await runUserAdd(project, EMAIL, PASSWORD);
      expect(added.code, added.output).toBe(0);
      // Signed in while the database is up; the cookie below is the one the
      // outage tests read.
      const session = await anonymousSession(serverOrigin, ADDRESS.signIn);
      const entered = await signIn(serverOrigin, ADDRESS.signIn, session, EMAIL, PASSWORD);
      expect(entered.status, entered.text).toBe(303);
      signedInCookie = sessionCookieOf(entered);
      expect(signedInCookie).not.toBe('');
    },
  );

  it('two user:add at the same moment give one user', { timeout: 180_000 }, async () => {
    const first = runUserAdd(project, RACED_EMAIL, PASSWORD);
    const second = runUserAdd(project, RACED_EMAIL, PASSWORD);
    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
    expect(results.some((result) => result.output.includes(`Added ${RACED_EMAIL}.`))).toBe(true);
    expect(results.some((result) => result.output.includes(`${RACED_EMAIL} already exists.`))).toBe(
      true,
    );
    expect((await pgFixture('count-users', RACED_EMAIL)).trim()).toBe('1');
  });

  it(
    'with the database gone, sign-in answers 500 and not "Invalid email or password"',
    { timeout: 180_000 },
    async () => {
      await proxy!.close();
      const session = await anonymousSession(serverOrigin, ADDRESS.gone);
      const submitted = await signIn(serverOrigin, ADDRESS.gone, session, EMAIL, PASSWORD);
      expect(submitted.status, submitted.text).toBe(500);
      expect(submitted.text).not.toContain('Invalid email or password');
    },
  );

  it(
    'with the database still gone, a signed-in request answers 503 on a page and on /api',
    { timeout: 180_000 },
    async () => {
      // A page: 503, and no redirect to /login.
      const page = await fetchFrom(ADDRESS.gone, `${serverOrigin}/products`, {
        headers: { cookie: signedInCookie },
      });
      expect(page.status, page.text).toBe(503);
      // /api: 503 as Problem Details.
      const api = await fetchFrom(ADDRESS.gone, `${serverOrigin}/api/orders`, {
        headers: { cookie: signedInCookie },
      });
      expect(api.status).toBe(503);
      expect(api.headers.get('content-type')).toContain('application/problem+json');
      const problem = JSON.parse(api.text) as Record<string, unknown>;
      expect(problem['title']).toBe('Service Unavailable');
      expect(problem['detail']).toBe('Authentication is temporarily unavailable.');
      expect(problem['status']).toBe(503);
    },
  );

  it('when the database is back, the same cookie still works', { timeout: 180_000 }, async () => {
    await proxy!.open();
    const home = await fetchFrom(ADDRESS.back, `${serverOrigin}/`, {
      headers: { cookie: signedInCookie },
    });
    expect(home.status, home.text).toBe(200);
    expect(home.text).toContain(`Signed in as <strong>${EMAIL}</strong>`);
  });
});
