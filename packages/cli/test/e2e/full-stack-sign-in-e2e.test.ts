/**
 * Generated-output gate: the ready-made sign-in of the full-stack template,
 * run for real. One Node project on SQLite is scaffolded, gated, migrated and
 * built once; one server serves every rule.
 *
 * Each rule drives the server from its own loopback source address with its
 * own users, so the login limit (20 posts per 15 minutes per caller) of one
 * rule never reaches another.
 *
 * @module
 */
import * as nodeFs from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { afterAll, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
// The barrel of `@setu-ts/session-plugin` exports no reader for a sealed
// cookie, and the session id lives only inside one. This suite opens the
// cookie with the plugin's own codec so the assertion reads the id the
// application wrote, not a stand-in for it.
import { deriveKeyRing, open } from '../../../session-plugin/src/codec/crypto.ts';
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
  SESSION_COOKIE,
  anonymousSession,
  fetchFrom,
  freshSession,
  postForm,
  runInProject,
  runUserAdd,
  sessionCookieOf,
  signIn,
  startProjectServer,
  type Fetched,
  type ProjectServer,
  type Session,
} from '../fixtures/sign-in-browser.ts';

/** One loopback source address per rule: the login limit counts each apart. */
const ADDRESS = {
  rule2: '127.0.0.2',
  rule3: '127.0.0.3',
  rule4: '127.0.0.4',
  rule5: '127.0.0.5',
  rule6: '127.0.0.6',
  rule7: '127.0.0.7',
  rule8: '127.0.0.8',
  rule9: '127.0.0.9',
  rule10: '127.0.0.10',
} as const;

/**
 * Row-level work on the project's own database, run inside the project so its
 * installed `@libsql/client` and `PasswordHasher` resolve. `DATABASE_URL`
 * points the actions at the file the server uses.
 */
const ACCOUNT_FIXTURES = `import { createClient } from '@libsql/client';
import { PasswordHasher } from '@setu-ts/auth-plugin';
import { createRuntimeServices } from '@setu-ts/runtime';

const [action, email, value] = process.argv.slice(2);
const database = createClient({ url: process.env.DATABASE_URL });
const hasher = new PasswordHasher(createRuntimeServices());
const address = email === undefined ? '' : email.trim().toLowerCase();
try {
  if (action === 'set-hash') {
    await database.execute({
      sql: 'update users set password_hash = ? where email = ?',
      args: [await hasher.hash(value), address],
    });
  } else if (action === 'set-old-hash') {
    const hash = await new PasswordHasher(createRuntimeServices(), {
      algorithm: 'pbkdf2',
      iterations: 100_000,
    }).hash(value);
    await database.execute({
      sql: 'update users set password_hash = ? where email = ?',
      args: [hash, address],
    });
  } else if (action === 'delete-user') {
    await database.execute({ sql: 'delete from users where email = ?', args: [address] });
  } else if (action === 'get-hash') {
    const found = await database.execute({
      sql: 'select password_hash from users where email = ?',
      args: [address],
    });
    console.log(String(found.rows[0]?.password_hash));
  } else {
    console.error('Unknown action ' + String(action));
    process.exitCode = 1;
  }
} finally {
  database.close();
}
`;

let root = '';
let project = '';
let overlay: RegistryOverlay | undefined;
let server: ProjectServer | undefined;
let serverOrigin = '';
let userAddOutput = '';
let adaPassword = '';
const runtime = createNodeRuntimeServices();

/** Every password this suite ever uses; rule 11 searches the log for each. */
const usedPasswords: string[] = [];

/** Remembers a password so rule 11 can search for it. */
function rememberPassword(password: string): string {
  usedPasswords.push(password);
  return password;
}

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

/** Runs the project's account-fixtures script against the server's database. */
async function fixture(action: string, args: readonly string[] = []): Promise<string> {
  const result = await runInProject(
    project,
    'node',
    ['.tmp-account-fixtures.mjs', action, ...args],
    {
      DATABASE_URL: 'file:./local.db',
    },
  );
  expect(result.code, `${action} ${args.join(' ')}: ${result.output}`).toBe(0);
  return result.output;
}

/** Adds a user with the project's own script, keeping what it prints for rule 11. */
async function addUser(email: string, password: string): Promise<void> {
  const added = await runUserAdd(project, email, password);
  userAddOutput += added.output;
  expect(added.code, added.output).toBe(0);
}

/**
 * Opens a sealed session cookie and reads the session id the application
 * wrote into it, with the secret the project's own dotenv file holds.
 */
async function sessionIdOf(cookie: string): Promise<string> {
  const secret = parseEnv(await nodeFs.readFile(`${project}/.env`, 'utf8'))['SESSION_SECRET'];
  expect(secret, '.env names no SESSION_SECRET').toBeDefined();
  const ring = await deriveKeyRing(runtime.subtle, [secret!], 'encrypt');
  const plain = await open(runtime.subtle, ring, cookie.slice(SESSION_COOKIE.length));
  expect(plain, 'the session cookie did not open').not.toBeNull();
  const snapshot = JSON.parse(plain!) as { readonly id?: unknown };
  expect(typeof snapshot.id, 'the opened session holds no id').toBe('string');
  return snapshot.id as string;
}

/** Replaces every per-request nonce so two renders of one page compare equal. */
function withoutPerRequestValues(text: string): string {
  return text.replaceAll(/nonce(-|=")[A-Za-z0-9+/=]+/g, 'nonce$1per-request');
}

/** The names of every response header, sorted. */
function headerNamesOf(response: Fetched): readonly string[] {
  return [...response.headers.keys()].sort();
}

afterAll(async () => {
  await server?.stop();
  await overlay?.close();
  if (root !== '') await nodeFs.rm(root, { recursive: true, force: true });
});

it(
  'rule 1: the project scaffolds, gates, migrates and adds its first user',
  { timeout: 900_000 },
  async () => {
    root = await tempDir({ prefix: 'full-stack-sign-in-' });
    overlay = await startOverlay();
    project = `${root}/shop`;
    expect(await cli(['new', 'shop', '--template', 'full-stack', '--runtime', 'node'])).toBe(0);
    expect(
      await cli(['add', 'database', '--type', 'drizzle', '--dialect', 'sqlite', '--dir', project]),
    ).toBe(0);
    expect(await cli(['g', 'module', 'orders', '--page', '--api', '--dir', project])).toBe(0);
    expect(await cli(['add', 'auth', '--sign-in', '--dir', project])).toBe(0);
    const installed = await npmInstall(project, overlay!);
    expect(installed.code, installed.output).toBe(0);
    const formatted = await npmRun(project, 'format:check');
    expect(formatted.code, formatted.output).toBe(0);
    const linted = await npmRun(project, 'lint');
    expect(linted.code, linted.output).toBe(0);
    const checked = await npmRun(project, 'check');
    expect(checked.code, checked.output).toBe(0);
    expect(await cli(['check', '--strict', '--dir', project])).toBe(0);
    const generated = await npmRun(project, 'db:generate');
    expect(generated.code, generated.output).toBe(0);
    const migrated = await npmRun(project, 'db:migrate');
    expect(migrated.code, migrated.output).toBe(0);
    const built = await npmRun(project, 'build');
    expect(built.code, built.output).toBe(0);
    await nodeFs.writeFile(`${project}/.tmp-account-fixtures.mjs`, ACCOUNT_FIXTURES);
    adaPassword = rememberPassword('correct horse battery staple');
    await addUser('ada@example.test', adaPassword);
    expect(userAddOutput).toContain('Added ada@example.test.');
    server = await startProjectServer(project);
    serverOrigin = server.origin;
  },
);

it(
  'rule 2: signed out, the page redirects to /login, /api/orders answers 401 as Problem Details, and the home page says not signed in',
  { timeout: 120_000 },
  async () => {
    expect(project, 'rule 1 builds the project first').not.toBe('');
    const page = await fetchFrom(ADDRESS.rule2, `${serverOrigin}/products`);
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/login');
    const api = await fetchFrom(ADDRESS.rule2, `${serverOrigin}/api/orders`);
    expect(api.status).toBe(401);
    expect(api.headers.get('content-type')).toContain('application/problem+json');
    const problem = JSON.parse(api.text) as Record<string, unknown>;
    expect(problem['title']).toBe('Unauthorized');
    expect(problem['detail']).toBe('Sign in first.');
    expect(problem['status']).toBe(401);
    expect(problem).not.toHaveProperty('message');
    const home = await fetchFrom(ADDRESS.rule2, `${serverOrigin}/`);
    expect(home.status).toBe(200);
    expect(home.text).toContain('You are not signed in.');
  },
);

it(
  'rule 3: sign in, also with capitals and spaces around the email; page, API and home page work, and the home page shows the email',
  { timeout: 120_000 },
  async () => {
    for (const email of ['ada@example.test', '  Ada@Example.TEST ']) {
      const session = await anonymousSession(serverOrigin, ADDRESS.rule3);
      const submitted = await signIn(serverOrigin, ADDRESS.rule3, session, email, adaPassword);
      expect(submitted.status, submitted.text).toBe(303);
      expect(submitted.headers.get('location')).toBe('/products');
      const cookie = sessionCookieOf(submitted);
      expect(cookie, 'sign-in set no rotated session cookie').not.toBe('');
      const home = await fetchFrom(ADDRESS.rule3, `${serverOrigin}/`, { headers: { cookie } });
      expect(home.status).toBe(200);
      expect(home.text).toContain('Signed in as <strong>ada@example.test</strong>');
      const ordersPage = await fetchFrom(ADDRESS.rule3, `${serverOrigin}/orders`, {
        headers: { cookie },
      });
      expect(ordersPage.status).toBe(200);
      const ordersApi = await fetchFrom(ADDRESS.rule3, `${serverOrigin}/api/orders`, {
        headers: { cookie },
      });
      expect(ordersApi.status).toBe(200);
      expect(JSON.parse(ordersApi.text)).toEqual({ items: [], total: 0 });
    }
  },
);

it('rule 4: a wrong password and an unknown email answer alike', { timeout: 120_000 }, async () => {
  await addUser('wrong-password@example.test', rememberPassword('rule4-password'));
  const session = await anonymousSession(serverOrigin, ADDRESS.rule4);
  const attempts = [
    await signIn(
      serverOrigin,
      ADDRESS.rule4,
      session,
      'wrong-password@example.test',
      rememberPassword('not-the-password'),
    ),
    await signIn(
      serverOrigin,
      ADDRESS.rule4,
      session,
      'nobody@example.test',
      rememberPassword('not-the-password-either'),
    ),
  ];
  const [wrong, unknown] = attempts;
  // What differs between any two responses: these headers, and the CSP nonce.
  const perRequest = new Set(['date', 'ratelimit', 'x-request-id']);
  for (const response of attempts) {
    expect(response.status, response.text).toBe(200);
    expect(response.text).toContain('Invalid email or password.');
  }
  expect(headerNamesOf(wrong!)).toEqual(headerNamesOf(unknown!));
  for (const name of headerNamesOf(wrong!)) {
    if (perRequest.has(name)) continue;
    expect(withoutPerRequestValues(wrong!.headers.get(name) ?? ''), name).toBe(
      withoutPerRequestValues(unknown!.headers.get(name) ?? ''),
    );
  }
  expect(withoutPerRequestValues(wrong!.text)).toBe(withoutPerRequestValues(unknown!.text));
});

it(
  'rule 5: sign-in changes the session id and the CSRF token, and the old cookie is signed out',
  { timeout: 120_000 },
  async () => {
    const before = await anonymousSession(serverOrigin, ADDRESS.rule5);
    const idBefore = await sessionIdOf(before.cookie);
    const submitted = await signIn(
      serverOrigin,
      ADDRESS.rule5,
      before,
      'ada@example.test',
      adaPassword,
    );
    expect(submitted.status, submitted.text).toBe(303);
    const after = sessionCookieOf(submitted);
    expect(after, 'sign-in set no rotated session cookie').not.toBe('');
    const idAfter = await sessionIdOf(after);
    expect(idAfter, 'the session id did not change at sign-in').not.toBe(idBefore);
    const refreshed = await freshSession(serverOrigin, ADDRESS.rule5, after);
    expect(refreshed.token, 'the CSRF token did not change at sign-in').not.toBe(before.token);
    // The old cookie holds no signed-in session any more.
    const oldHome = await fetchFrom(ADDRESS.rule5, `${serverOrigin}/`, {
      headers: { cookie: before.cookie },
    });
    expect(oldHome.text).toContain('You are not signed in.');
    const oldPage = await fetchFrom(ADDRESS.rule5, `${serverOrigin}/products`, {
      headers: { cookie: before.cookie },
    });
    expect(oldPage.status).toBe(302);
    expect(oldPage.headers.get('location')).toBe('/login');
  },
);

it(
  'rule 6: without the CSRF field sign-in and sign-out are refused 403, and after sign-out the browser cookie is signed out',
  { timeout: 120_000 },
  async () => {
    const session = await anonymousSession(serverOrigin, ADDRESS.rule6);
    const noTokenIn = await postForm(
      serverOrigin,
      ADDRESS.rule6,
      '/login',
      { email: 'ada@example.test', password: adaPassword },
      session.cookie,
    );
    expect(noTokenIn.status, noTokenIn.text).toBe(403);
    expect(noTokenIn.headers.get('content-type')).toContain('application/problem+json');
    const refusedIn = JSON.parse(noTokenIn.text) as Record<string, unknown>;
    expect(refusedIn['title']).toBe('Forbidden');
    expect(refusedIn['detail']).toBe('CSRF token validation failed');
    expect(refusedIn['status']).toBe(403);

    // The control: with the field, the same sign-in succeeds.
    const entered = await signIn(
      serverOrigin,
      ADDRESS.rule6,
      session,
      'ada@example.test',
      adaPassword,
    );
    expect(entered.status, entered.text).toBe(303);
    const signedIn = await freshSession(serverOrigin, ADDRESS.rule6, sessionCookieOf(entered));

    const noTokenOut = await postForm(serverOrigin, ADDRESS.rule6, '/logout', {}, signedIn.cookie);
    expect(noTokenOut.status, noTokenOut.text).toBe(403);
    const refusedOut = JSON.parse(noTokenOut.text) as Record<string, unknown>;
    expect(refusedOut['title']).toBe('Forbidden');
    expect(refusedOut['detail']).toBe('CSRF token validation failed');

    // The control: with the field, sign-out succeeds.
    const signOut = await postForm(
      serverOrigin,
      ADDRESS.rule6,
      '/logout',
      { _csrf: signedIn.token },
      signedIn.cookie,
    );
    expect(signOut.status).toBe(303);
    expect(signOut.headers.get('location')).toBe('/login');
    const browserCookie = sessionCookieOf(signOut);
    expect(browserCookie, 'sign-out set no session cookie').not.toBe('');
    const home = await fetchFrom(ADDRESS.rule6, `${serverOrigin}/`, {
      headers: { cookie: browserCookie },
    });
    expect(home.text).toContain('You are not signed in.');
  },
);

it(
  'rule 7: a deleted user and a user whose password changed are signed out, and a sign-in renews an old hash',
  { timeout: 300_000 },
  async () => {
    const victim = {
      deleted: 'victim7-deleted@example.test',
      password: 'victim7-password@example.test',
      oldHash: 'victim7-old-hash@example.test',
    };
    const control = {
      deleted: 'control7-deleted@example.test',
      password: 'control7-password@example.test',
      oldHash: 'control7-old-hash@example.test',
    };
    const deletedPassword = rememberPassword('rule7-deleted-victim');
    const deletedControlPassword = rememberPassword('rule7-deleted-control');
    const passwordVictimPassword = rememberPassword('rule7-password-victim');
    const passwordControlPassword = rememberPassword('rule7-password-control');
    const oldHashPassword = rememberPassword('rule7-old-hash');
    const oldHashControlPassword = rememberPassword('rule7-old-hash-control');
    await addUser(victim.deleted, deletedPassword);
    await addUser(control.deleted, deletedControlPassword);
    await addUser(victim.password, passwordVictimPassword);
    await addUser(control.password, passwordControlPassword);
    await addUser(victim.oldHash, oldHashPassword);
    await addUser(control.oldHash, oldHashControlPassword);

    const signInAs = async (email: string, password: string): Promise<string> => {
      const session = await anonymousSession(serverOrigin, ADDRESS.rule7);
      const submitted = await signIn(serverOrigin, ADDRESS.rule7, session, email, password);
      expect(submitted.status, `${email}: ${submitted.text}`).toBe(303);
      const cookie = sessionCookieOf(submitted);
      expect(cookie, `${email} got no rotated cookie`).not.toBe('');
      return cookie;
    };
    const stillSignedIn = async (email: string, cookie: string): Promise<void> => {
      const home = await fetchFrom(ADDRESS.rule7, `${serverOrigin}/`, { headers: { cookie } });
      expect(home.status, email).toBe(200);
      expect(home.text, email).toContain(`Signed in as <strong>${email}</strong>`);
    };
    const signedOutOnPage = async (name: string, cookie: string): Promise<void> => {
      const page = await fetchFrom(ADDRESS.rule7, `${serverOrigin}/products`, {
        headers: { cookie },
      });
      expect(page.status, name).toBe(302);
      expect(page.headers.get('location'), name).toBe('/login');
    };
    const signedOutOnApi = async (name: string, cookie: string): Promise<void> => {
      const api = await fetchFrom(ADDRESS.rule7, `${serverOrigin}/api/orders`, {
        headers: { cookie },
      });
      expect(api.status, name).toBe(401);
      expect(api.headers.get('content-type'), name).toContain('application/problem+json');
    };

    // A deleted user is signed out on the next request; the control stays.
    const deleted = await signInAs(victim.deleted, deletedPassword);
    await stillSignedIn(victim.deleted, deleted);
    const deletedControl = await signInAs(control.deleted, deletedControlPassword);
    await fixture('delete-user', [victim.deleted]);
    await signedOutOnPage('the deleted user', deleted);
    await signedOutOnApi('the deleted user', deleted);
    await stillSignedIn(control.deleted, deletedControl);
    await signedOutOnApi('the deleted user, again', deleted);

    // A user whose password changed is signed out on the next request; the control stays.
    const passwordChanged = await signInAs(victim.password, passwordVictimPassword);
    const passwordControl = await signInAs(control.password, passwordControlPassword);
    await fixture('set-hash', [victim.password, rememberPassword('rule7-brand-new-password')]);
    await signedOutOnPage('the user whose password changed', passwordChanged);
    await signedOutOnApi('the user whose password changed', passwordChanged);
    await stillSignedIn(control.password, passwordControl);
    await signedOutOnApi('the user whose password changed, again', passwordChanged);

    // A user with a pbkdf2$ hash of another day signs in. The sign-in stores a
    // renewed hash, and its own session still works on the next request. The
    // earlier session ends because its stamp was the hash the fixture replaced.
    const olderSession = await signInAs(victim.oldHash, oldHashPassword);
    await stillSignedIn(victim.oldHash, olderSession);
    const oldHashControl = await signInAs(control.oldHash, oldHashControlPassword);
    await fixture('set-old-hash', [victim.oldHash, oldHashPassword]);
    const oldHash = (await fixture('get-hash', [victim.oldHash])).trim();
    expect(oldHash).toMatch(/^pbkdf2\$/);
    const renewedSession = await signInAs(victim.oldHash, oldHashPassword);
    const renewedHash = (await fixture('get-hash', [victim.oldHash])).trim();
    expect(renewedHash).toMatch(/^[a-z0-9-]+\$/);
    expect(renewedHash === oldHash, 'the sign-in kept the old hash').toBe(false);
    await stillSignedIn(victim.oldHash, renewedSession);
    await signedOutOnPage('the session from before the old-hash sign-in', olderSession);
    await signedOutOnApi('the session from before the old-hash sign-in', olderSession);
    await stillSignedIn(control.oldHash, oldHashControl);
  },
);

it(
  'rule 8: the 21st attempt answers 429 with Retry-After, for an address whatever X-Forwarded-For says and for a signed-in caller apart from it',
  { timeout: 300_000 },
  async () => {
    const email = 'limit8@example.test';
    const password = rememberPassword('rule8-signs-in');
    const wrong = rememberPassword('rule8-not-the-password');
    await addUser(email, password);
    const attempt = (session: Session, forwardedFor?: string): Promise<Fetched> =>
      fetchFrom(ADDRESS.rule8, `${serverOrigin}/login`, {
        method: 'POST',
        headers: {
          cookie: session.cookie,
          'content-type': 'application/x-www-form-urlencoded',
          ...(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }),
        },
        body: new URLSearchParams({ email, password: wrong, _csrf: session.token }).toString(),
      });
    const expectRefused = (response: Fetched): void => {
      expect(response.status, response.text).toBe(429);
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(JSON.parse(response.text)).toMatchObject({
        status: 429,
        title: 'Quota Exceeded',
        'violated-policies': ['login'],
      });
    };

    // The address: this sign-in is its first attempt, nineteen wrong ones follow.
    const entered = await signIn(
      serverOrigin,
      ADDRESS.rule8,
      await anonymousSession(serverOrigin, ADDRESS.rule8),
      email,
      password,
    );
    expect(entered.status, entered.text).toBe(303);
    const signedOut = await anonymousSession(serverOrigin, ADDRESS.rule8);
    for (let count = 2; count <= 20; count++) {
      expect((await attempt(signedOut)).status, `attempt ${count}`).toBe(200);
    }
    expectRefused(await attempt(signedOut));
    expectRefused(await attempt(signedOut, '198.51.100.7'));

    // The signed-in caller at the same address is counted by user id.
    const signedIn = await freshSession(serverOrigin, ADDRESS.rule8, sessionCookieOf(entered));
    for (let count = 1; count <= 20; count++) {
      expect((await attempt(signedIn)).status, `signed-in attempt ${count}`).toBe(200);
    }
    expectRefused(await attempt(signedIn));
  },
);

it(
  'rule 9: very long, non-ASCII and zero characters never answer 500 and sign nobody in',
  { timeout: 120_000 },
  async () => {
    const session = await anonymousSession(serverOrigin, ADDRESS.rule9);
    const attempts = [
      { email: 'a'.repeat(10_000), password: rememberPassword('rule9-plain-password') },
      { email: 'üser@exämple.test', password: rememberPassword('rule9-plain-password') },
      {
        email: 'bad\u0000address@example.test',
        password: rememberPassword('rule9-plain-password'),
      },
      { email: 'someone@example.test', password: rememberPassword(`rule9-${'x'.repeat(10_000)}`) },
      { email: 'someone@example.test', password: rememberPassword('rule9-påsswörd-✓') },
      { email: 'someone@example.test', password: rememberPassword('rule9-with\u0000zero') },
    ];
    for (const [index, attempt] of attempts.entries()) {
      const response = await signIn(
        serverOrigin,
        ADDRESS.rule9,
        session,
        attempt.email,
        attempt.password,
      );
      expect(response.status, `attempt ${index}: ${response.text}`).toBeLessThan(500);
      expect(response.text, `attempt ${index}`).toContain('Invalid email or password.');
      // A sign-in would hand the browser a rotated session cookie; none came.
      expect(response.headers.getSetCookie(), `attempt ${index}`).toEqual([]);
    }
    const products = await fetchFrom(ADDRESS.rule9, `${serverOrigin}/products`, {
      headers: { cookie: session.cookie },
    });
    expect(products.status).toBe(302);
    expect(products.headers.get('location')).toBe('/login');
  },
);

it(
  'rule 10: the generated tests pass twice in a row and leave nothing behind',
  { timeout: 900_000 },
  async () => {
    // The generated tests use the project's own test database; migrating it is
    // the documented step before them.
    const testMigrated = await npmRun(project, 'db:migrate:test');
    expect(testMigrated.code, testMigrated.output).toBe(0);
    for (let run = 1; run <= 2; run++) {
      // The tests take their values from `.env.test`; the server's own dotenv
      // file stays out of their way, as the neighbouring suite arranges it.
      await nodeFs.rename(`${project}/.env`, `${project}/.env.aside`);
      try {
        const unit = await npmRun(project, 'test');
        expect(unit.code, `run ${run}: ${unit.output}`).toBe(0);
        const e2e = await npmRun(project, 'test:e2e');
        expect(e2e.code, `run ${run}: ${e2e.output}`).toBe(0);
        // The generated tests delete the records they create; a failed clean-up
        // is printed, not thrown, so the marker is what a leftover row shows as.
        expect(e2e.output, `run ${run}`).not.toContain('Could not delete the test record');
      } finally {
        await nodeFs.rename(`${project}/.env.aside`, `${project}/.env`);
      }
    }
    // The running server's own module store holds nothing the tests wrote: the
    // generated orders module keeps its records in process memory (the
    // repository is the application's choice), so its list is what "no row in
    // orders" reads as here.
    const session = await anonymousSession(serverOrigin, ADDRESS.rule10);
    const entered = await signIn(
      serverOrigin,
      ADDRESS.rule10,
      session,
      'ada@example.test',
      adaPassword,
    );
    expect(entered.status, entered.text).toBe(303);
    const api = await fetchFrom(ADDRESS.rule10, `${serverOrigin}/api/orders`, {
      headers: { cookie: sessionCookieOf(entered) },
    });
    expect(api.status, api.text).toBe(200);
    expect(JSON.parse(api.text)).toEqual({ items: [], total: 0 });
  },
);

it(
  'rule 11: no password and no hash reach the server log or the user:add output',
  { timeout: 120_000 },
  async () => {
    const hashes = [
      (await fixture('get-hash', ['ada@example.test'])).trim(),
      (await fixture('get-hash', ['limit8@example.test'])).trim(),
    ];
    for (const hash of hashes) expect(hash).toContain('$');
    const serverOutput = server!.output();
    // The control: the server's log does carry the sign-in requests.
    expect(serverOutput).toContain('"path":"/login"');
    expect(serverOutput).toContain('"method":"POST"');
    for (const password of usedPasswords) {
      expect(serverOutput, 'the server log holds a password').not.toContain(password);
      expect(userAddOutput, 'the user:add output holds a password').not.toContain(password);
    }
    for (const hash of hashes) {
      expect(serverOutput, 'the server log holds a password hash').not.toContain(hash);
      expect(userAddOutput, 'the user:add output holds a hash').not.toContain(hash);
    }
  },
);
