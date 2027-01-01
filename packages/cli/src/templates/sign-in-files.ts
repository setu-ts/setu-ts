/**
 * The application files `setu add auth --sign-in` writes: the users table, the
 * account module the login page calls, the pages and guards a real sign-in
 * needs, and the literals it writes into `setu.config.ts`.
 *
 * Every rendered file is written in the layout the project's formatter keeps,
 * at the 100 columns generated projects use, the way
 * `templates/database-module.ts` does. The module's managed index is rendered
 * by the same function `setu g module` uses, so `setu sync` finds nothing to
 * change.
 *
 * @module
 */

import type { GeneratedFile } from '../utils/file-writer.ts';
import type { TargetRuntime } from '../constants.ts';
import { deriveNames } from '../utils/names.ts';
import { MODULE_SERVICE_ARTIFACTS, renderFunctionalModuleIndex } from '../seams/modules.ts';
import { ASSERT_TEST_DATABASE } from '../schematics/test-harness.ts';
import type { DatabaseDialect } from './database-module.ts';
import { nodeDotenvFlags } from './env-file.ts';

/** The users table's path, relative to the project root. */
export const USER_TABLE_PATH = 'src/database/user-table.ts';

/** The line that makes the users table part of the Drizzle schema. */
export const USER_TABLE_EXPORT = "export * from './user-table.ts';";

/** The account module's directory, relative to the project root. */
export const ACCOUNT_MODULE_DIR = 'src/modules/account';

/** The user-add script module's path, relative to the project root.
 *
 * @since 0.15.0
 */
export const ADD_USER_PATH: string = `${ACCOUNT_MODULE_DIR}/add-user.ts`;

/** The name the manifest records the user-add script under.
 *
 * @since 0.15.0
 */
export const ADD_USER_SCRIPT_NAME: string = 'user:add';

/** The session-stamp module's path, relative to the project root. */
export const SESSION_STAMP_PATH: string = `${ACCOUNT_MODULE_DIR}/session-stamp.ts`;

/** The account module's token path, relative to the project root. */
export const ACCOUNT_TOKEN_PATH: string = `${ACCOUNT_MODULE_DIR}/account.token.ts`;

/** The login page's path, relative to the project root. */
export const LOGIN_ROUTE_PATH = 'app/routes/_auth/login.tsx';

/** The sign-out page's path, relative to the project root. */
export const LOGOUT_ROUTE_PATH = 'app/routes/_app/logout.tsx';

/** The home page's path, relative to the project root. */
export const INDEX_ROUTE_PATH = 'app/routes/_app/_index.tsx';

/** The page guard's path, relative to the project root. */
export const REQUIRE_USER_PATH = 'app/server/require-user.server.ts';

/** The middleware `g module` writes for `/api` routes, relative to the project root. */
export const REQUIRE_SIGNED_IN_PATH = 'src/shared/require-signed-in.ts';

/** The test sign-in step's path, relative to the project root. */
export const SIGN_IN_SUPPORT_PATH = 'test/support/sign-in.ts';

/** React Router's route id of the login page, under `flatRoutes` in `routes/_auth`. */
export const LOGIN_PAGE_POLICY_KEY = 'routes/_auth/login';

/**
 * The users table, for the dialect the project runs.
 *
 * @param dialect - The dialect the generated client module speaks
 * @returns The generated `src/database/user-table.ts`
 */
export function userTableFile(dialect: DatabaseDialect): GeneratedFile {
  const imports =
    dialect === 'postgresql'
      ? "import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';"
      : "import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';";
  const tableName = dialect === 'postgresql' ? 'pgTable' : 'sqliteTable';
  const createdAt =
    dialect === 'postgresql'
      ? "  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),"
      : "  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull().$defaultFn(() => new Date()),";
  return {
    path: USER_TABLE_PATH,
    contents: `/**
 * The users of this application.
 *
 * The export's name is the name getRepository() takes, so this table is
 * "users". When you add a column, run db:generate and then db:migrate.
 */
${imports}

export const users = ${tableName}('users', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
${createdAt}
});
`,
  };
}

/**
 * The address normalizer every write and every lookup of an address uses.
 *
 * @returns The generated `src/modules/account/email.ts`
 */
export function accountEmailFile(): GeneratedFile {
  return {
    path: `${ACCOUNT_MODULE_DIR}/email.ts`,
    contents: `/** The longest address the account table holds. */
const MAX_EMAIL_LENGTH = 254;

/**
 * Trims and lower-cases an address, and refuses one the table cannot hold.
 * Every write and every lookup goes through this function, so an address
 * typed with a capital or a surrounding space is the same user every time.
 *
 * @param value - The address as a client typed it
 * @returns The normalized address, or undefined when it is empty, longer than
 *   254 characters, or holds a control character
 */
export function normalizeEmail(value: string): string | undefined {
  const address = value.trim().toLowerCase();
  if (address === '' || address.length > MAX_EMAIL_LENGTH) return undefined;
  for (const character of address) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return address;
}
`,
  };
}

/**
 * The account module's token, in the shape `setu g module` renders.
 *
 * @returns The generated `src/modules/account/account.token.ts`
 */
export function accountTokenFile(): GeneratedFile {
  const names = deriveNames('account');
  return {
    path: ACCOUNT_TOKEN_PATH,
    contents: `import { requestServiceToken } from '@setu-ts/common';

import type { AccountService } from './account.service.ts';

/**
 * The account service's token. Pages import this module by value, so it
 * holds nothing else: \`setu check\` admits \`*.token.ts\` imports from \`~kernel/*\`
 * and data modules under \`src/shared/\`, and refuses every other value import
 * (setu.E017), except in React Router .server modules.
 */
export const ${names.screaming} = requestServiceToken<${names.pascal}Service>('module.${names.kebab}');
`,
  };
}

/**
 * The request-bound sign-in service: the lookup through the database
 * capability, the hash check that always runs, the renewed hash, and the
 * recorded session.
 *
 * @returns The generated `src/modules/account/account.service.ts`
 */
export function accountServiceFile(): GeneratedFile {
  return {
    path: `${ACCOUNT_MODULE_DIR}/account.service.ts`,
    contents: `import {
  CAPABILITIES,
  authenticationFailureInit,
  type IAuthSessionService,
  type IRequestContext,
} from '@setu-ts/common';
import { PasswordHasher } from '@setu-ts/auth-plugin';
import { createRuntimeServices } from '@setu-ts/runtime';
import { normalizeEmail } from './email.ts';

/** One row of the users table, as this service reads it. */
interface UserRow {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
}

/** One hasher for the process: building it reads no secret and opens nothing. */
const hasher = new PasswordHasher(createRuntimeServices());

/**
 * What the sign-in page calls. Built once per request, so it can write the
 * session.
 */
export interface AccountService {
  /**
   * Checks the password and records the principal.
   *
   * @param email - The address as the form typed it
   * @param password - The password as the form typed it
   * @returns Whether the user is signed in
   * @throws The database's or the session service's own error, so a fault is
   *   never answered with the failed-sign-in message
   */
  signIn(email: string, password: string): Promise<boolean>;
  /** Ends the signed-in session. */
  signOut(): void;
  /**
   * The status to answer with when the sign-in could not be checked, or
   * undefined when it was checked and gave an answer. A page guard asks this
   * first, because a failed check also has no principal, and sending the
   * request to the login page would hide the fault.
   */
  authenticationFailure(): number | undefined;
}

/**
 * Builds the service for one request.
 *
 * @param ctx - The kernel request context
 * @returns The request's account service
 */
export function accountService(ctx: IRequestContext): AccountService {
  const users = ctx.services.get(CAPABILITIES.DATABASE).getRepository<UserRow>('users');
  const authSession = ctx.services.get<IAuthSessionService>(CAPABILITIES.AUTH_SESSION);
  return {
    async signIn(email, password) {
      const address = normalizeEmail(email);
      // The hash check runs for every attempt, a refused address and an
      // unknown one included, so every refusal takes the same work and only
      // the check itself decides false.
      const user =
        address === undefined ? null : await users.findOne({ where: { email: address } });
      const matches = await hasher.verify(user?.passwordHash, password);
      if (!matches || user === null || address === undefined) return false;
      // A hash of another algorithm or a lower cost is replaced now, while
      // the password is here, unless the password changed in the meantime. A
      // store that fails does not stop the sign-in: the next one renews the hash.
      if (hasher.needsRehash(user.passwordHash)) {
        try {
          await users.updateWhere?.(
            user.id,
            { passwordHash: user.passwordHash },
            { passwordHash: await hasher.hash(password) },
          );
        } catch {
          // The stored hash stays the older one; nothing about this sign-in changes.
        }
      }
      await authSession.signIn(ctx, { id: user.id, claims: { email: address } }, {
        methods: ['pwd'],
      });
      return true;
    },
    signOut() {
      authSession.signOut(ctx);
    },
    authenticationFailure() {
      return authenticationFailureInit(ctx)?.status;
    },
  };
}
`,
  };
}

/**
 * The session-stamp reader the `auth` arm calls with the application's
 * services.
 *
 * @returns The generated `src/modules/account/session-stamp.ts`
 */
export function accountSessionStampFile(): GeneratedFile {
  return {
    path: SESSION_STAMP_PATH,
    contents: `import { CAPABILITIES, type IPrincipal, type IServiceRegistry } from '@setu-ts/common';

/** One row of the users table, as the stamp reads it. */
interface UserRow {
  readonly passwordHash: string;
}

/**
 * Reads the stamp that ends a user's sessions: the stored password hash.
 *
 * @param services - The application's services (\`app.services\`)
 * @param principal - The principal the request resolved
 * @returns The stored password hash, or null when there is no such user
 * @throws The database's own error: a throw keeps the session, and a route
 *   that needs a user answers 503, while null would end the session
 */
export async function sessionStamp(
  services: IServiceRegistry,
  principal: IPrincipal,
): Promise<string | null> {
  const database = services.get(CAPABILITIES.DATABASE);
  const user = await database.getRepository<UserRow>('users').findById(principal.id);
  return user?.passwordHash ?? null;
}
`,
  };
}

/**
 * The account module's managed index, rendered by the renderer `setu g module`
 * uses, so `setu sync` re-renders it byte for byte.
 *
 * @returns The generated `src/modules/account/index.ts`
 */
export function accountModuleIndexFile(): GeneratedFile {
  const names = deriveNames('account');
  return {
    path: `${ACCOUNT_MODULE_DIR}/index.ts`,
    managed: true,
    contents: renderFunctionalModuleIndex(names, {
      [MODULE_SERVICE_ARTIFACTS]: [names.kebab],
    }),
  };
}

/**
 * The command the manifest records the user-add script under. It loads the
 * dotenv files the way the `start:dev` script does, so a variable the shell set
 * wins. On Deno the command asks for the environment, its own files and what the
 * database driver needs: the network, or a native library for SQLite.
 *
 * @param runtime - The project's runtime
 * @param dialect - The dialect the generated client module speaks
 * @param envFiles - The dotenv files the configuration loads, strongest first
 * @returns The command line
 * @since 0.15.0
 */
export function userAddScriptCommand(
  runtime: TargetRuntime,
  dialect: DatabaseDialect,
  envFiles: readonly string[],
): string {
  if (runtime !== 'deno' && runtime !== 'bun') {
    return `tsx ${nodeDotenvFlags(envFiles)}${ADD_USER_PATH}`;
  }
  // A later flag wins, and Bun loads `.env` by itself.
  const env =
    runtime === 'bun' && envFiles.length === 1 && envFiles[0] === '.env'
      ? ''
      : envFiles
          .toReversed()
          .map((file) => `--env-file=${file} `)
          .join('');
  if (runtime === 'bun') return `bun ${env}${ADD_USER_PATH}`;
  const database = dialect === 'sqlite' ? '--allow-ffi' : '--allow-net';
  return `deno run --allow-env --allow-read --allow-sys ${database} ${env}${ADD_USER_PATH}`;
}

/**
 * The module behind the `user:add` script, and the row writer the generated
 * tests share with it.
 *
 * @param runtime - The project's runtime, for the check that the file is run
 *   and not imported
 * @returns The generated `src/modules/account/add-user.ts`
 * @since 0.15.0
 */
export function addUserModuleFile(runtime: TargetRuntime): GeneratedFile {
  const onDeno = runtime === 'deno';
  // Node has `import.meta.main` from 24.2 and generated projects run on 22. Node
  // resolves links in `import.meta.url` and not in `argv`, hence realpathSync.
  const guard = onDeno
    ? 'import.meta.main'
    : "import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? '.')).href";
  return {
    path: ADD_USER_PATH,
    contents: `/**
 * user:add <email>: creates a user who can sign in.
 *
 * The password is asked for without showing it, or read from standard input. It is
 * never an argument, because a shell keeps those in its history.
 */
${onDeno ? '' : "import { realpathSync } from 'node:fs';\n"}import process from 'node:process';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
${onDeno ? '' : "import { pathToFileURL } from 'node:url';\n"}import { PasswordHasher } from '@setu-ts/auth-plugin';
import { CAPABILITIES, describeError, DuplicateKeyError, isConnectionFault } from '@setu-ts/common';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { createApplication } from '@setu-ts/kernel';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { databaseOptions } from '../../database/client.ts';
import { normalizeEmail } from './email.ts';

/** What the script reads from and prints to. */
export interface AddUserIo {
  /** The arguments after the script's name. */
  readonly argv: readonly string[];
  /** Whether a person types the password; they are asked for it twice. */
  readonly terminal: boolean;
  /** Reads the password. Undefined when the person cancels. */
  readonly readPassword: (question: string) => Promise<string | undefined>;
  readonly write: (line: string) => void;
  readonly writeError: (line: string) => void;
}

/**
 * Stores a user. The unique constraint on the email decides whether it is taken.
 *
 * @param email - The address, already through normalizeEmail
 * @param passwordHash - The hash from PasswordHasher
 * @throws {DuplicateKeyError} When a user with this email exists
 */
export async function addUserRow(email: string, passwordHash: string): Promise<void> {
  const app = createApplication({
    plugins: [RuntimePlugin(), DatabasePlugin({ type: 'drizzle', options: databaseOptions() })],
  });
  await app.start();
  try {
    const users = app.services.get(CAPABILITIES.DATABASE).getRepository('users');
    await users.create({ email, passwordHash });
  } finally {
    await app.stop();
  }
}

/**
 * Runs the script.
 *
 * @returns The exit code: 0 added, 1 refused, 2 wrong use, 130 cancelled
 */
export async function addUser(io: AddUserIo): Promise<number> {
  const [argument, ...rest] = io.argv;
  if (argument === undefined || argument.startsWith('-') || rest.length > 0) {
    io.writeError('Usage: user:add <email>. The password is asked for afterwards.');
    if (rest.length > 0) {
      io.writeError('If you typed a password here, it may now be in your shell history.');
    }
    return 2;
  }
  const email = normalizeEmail(argument);
  if (email === undefined) {
    io.writeError('The email must have 1 to 254 characters and no control characters.');
    return 1;
  }

  const password = await io.readPassword('Password: ');
  const repeated = password && io.terminal ? await io.readPassword('Repeat password: ') : password;
  if (password === undefined || repeated === undefined) {
    io.writeError('Cancelled. Nobody was added.');
    return 130;
  }
  if (repeated !== password) {
    io.writeError('The two passwords are not the same. Nobody was added.');
    return 1;
  }
  // Add your own password rules here.
  if (password === '') {
    io.writeError('The password is empty. Nobody was added.');
    return 1;
  }

  try {
    await addUserRow(email, await new PasswordHasher(createRuntimeServices()).hash(password));
  } catch (error) {
    io.writeError(failureLine(email, error));
    return 1;
  }
  io.write(\`Added \${email}.\`);
  return 0;
}

/** Says in one line why the user was not stored, and what to do. */
function failureLine(email: string, error: unknown): string {
  if (error instanceof DuplicateKeyError) return \`\${email} already exists.\`;
  if (isConnectionFault(error)) {
    return 'The database does not answer. Check that it runs and that DATABASE_URL is right.';
  }
  const reason = describeError(error);
  // 42P01 is PostgreSQL's code for a missing table; the words are SQLite's.
  if (/42P01|no such table/.test(reason)) {
    return 'The users table does not exist. Run db:migrate first.';
  }
  return \`Nobody was added: \${reason}\`;
}

/** Asks in the terminal without showing what is typed. Ctrl-C and Ctrl-D cancel. */
function askHidden(question: string): Promise<string | undefined> {
  // readline repeats every key on its output, so that output drops everything.
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({
    input: process.stdin,
    output: nowhere,
    terminal: true,
    historySize: 0,
  });
  process.stdout.write(question);
  return new Promise((resolve) => {
    // Closing gives the terminal back. After an answer, this resolve does nothing.
    reader.once('close', () => {
      process.stdout.write('\\n');
      resolve(undefined);
    });
    reader.question('', (answer) => {
      resolve(answer);
      reader.close();
    });
  });
}

/** Reads all of standard input, without one final line break. */
async function readPiped(): Promise<string> {
  return (await text(process.stdin)).replace(/\\r?\\n$/, '');
}

// Only when this file is run, not when a test imports it.
if (${guard}) {
  const terminal = process.stdin.isTTY === true;
  process.exitCode = await addUser({
    argv: process.argv.slice(2),
    terminal,
    readPassword: terminal ? askHidden : readPiped,
    write: (line) => process.stdout.write(\`\${line}\\n\`),
    writeError: (line) => process.stderr.write(\`\${line}\\n\`),
  });
}
`,
  };
}

/**
 * The login page: the action calls the account service, an unknown email and
 * a wrong password get one answer, and a fault is thrown for the page's error
 * boundary.
 *
 * @returns The generated `app/routes/_auth/login.tsx`
 */
export function loginRouteFile(): GeneratedFile {
  return {
    path: LOGIN_ROUTE_PATH,
    contents: `import {
  Form,
  redirect,
  useActionData,
  useFormAction,
  useLoaderData,
  useNavigation,
} from 'react-router';
import { getService } from '@setu-ts/react-router-plugin';

import { Button } from '~/components/ui/button.tsx';
import type { AppLoadContext } from '~/lib/load-context.ts';
import { getCsrfToken } from '~/server/session.server.ts';
import { ACCOUNT } from '~kernel/modules/account/account.token.ts';

export function meta() {
  return [{ title: 'Sign in' }];
}

/**
 * Hands the form its CSRF token.
 *
 * The token comes from the session, placed on the request context by
 * \`setu.config.ts\`. A progressive-enhancement \`<Form>\` cannot set a custom
 * header, which is why the synchronizer-token strategy — not the stateless
 * Origin check — is what guards this action.
 */
export function loader({ context }: { context: AppLoadContext }) {
  // Not \`?? ''\`: an absent token means the wiring is broken, and a form posting
  // an empty token would fail the check at submit time instead of here.
  return { csrfToken: getCsrfToken(context) };
}

/**
 * Signs the user in through the account module.
 *
 * The CSRF token is NOT checked here: the session plugin's form-CSRF
 * middleware runs before this route is ever reached, and answers 403 on a
 * missing or mismatched token. So this action only runs for a request that
 * already passed the check.
 *
 * An unknown email and a wrong password get the same answer. A database or
 * session fault is thrown, so the visitor sees the error page and not this
 * form's message.
 */
export async function action({ request, context }: { request: Request; context: AppLoadContext }) {
  const form = await request.formData();
  const signedIn = await getService(context, ACCOUNT).signIn(
    String(form.get('email') ?? ''),
    String(form.get('password') ?? ''),
  );
  if (!signedIn) return { error: 'Invalid email or password.' };
  // 303: post/redirect/get, so a reload does not post again.
  return redirect('/products', 303);
}

export default function LoginRoute() {
  const { csrfToken } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const formAction = useFormAction();
  // Until the page has loaded again too, so a second click cannot send the form twice.
  const submitting = navigation.formAction === formAction;

  return (
    <Form method='post' className='grid gap-4'>
      {actionData?.error
        ? <p role='alert' className='text-sm text-destructive'>{actionData.error}</p>
        : null}
      <input type='hidden' name='_csrf' value={csrfToken} />
      <label className='grid gap-2 text-sm font-medium'>
        Email
        <input
          type='email'
          name='email'
          autoComplete='username'
          required
          className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs'
        />
      </label>
      <label className='grid gap-2 text-sm font-medium'>
        Password
        <input
          type='password'
          name='password'
          autoComplete='current-password'
          required
          className='h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs'
        />
      </label>
      <Button type='submit' disabled={submitting}>{submitting ? 'Signing in…' : 'Sign in'}</Button>
    </Form>
  );
}
`,
  };
}

/**
 * The sign-out page: its action ends the signed-in session through the
 * account service.
 *
 * @returns The generated `app/routes/_app/logout.tsx`
 */
export function logoutRouteFile(): GeneratedFile {
  return {
    path: LOGOUT_ROUTE_PATH,
    contents: `import {
  Form,
  redirect,
  useFormAction,
  useLoaderData,
  useNavigation,
} from 'react-router';
import { getService } from '@setu-ts/react-router-plugin';

import { Button } from '~/components/ui/button.tsx';
import { Card, CardContent } from '~/components/ui/card.tsx';
import type { AppLoadContext } from '~/lib/load-context.ts';
import { getCsrfToken } from '~/server/session.server.ts';
import { requireUser } from '~/server/require-user.server.ts';
import { ACCOUNT } from '~kernel/modules/account/account.token.ts';

/**
 * Only a signed-in visitor has anything to sign out of; others go to /login.
 *
 * Sign-out is this page, which the layout links to, because the form needs a
 * CSRF token: a loader on the layout could supply it, but React Router renders
 * a child route's middleware refusal at the highest route with a loader, so
 * every child's refusal would move up to the layout's error boundary.
 */
export const middleware = [requireUser];

export function meta() {
  return [{ title: 'Sign out' }];
}

/** Hands the sign-out form its CSRF token. */
export function loader({ context }: { context: AppLoadContext }) {
  return { csrfToken: getCsrfToken(context) };
}

/**
 * Signs out through the account module, which ends the signed-in session the
 * login action recorded. A POST, so a link or a prefetch cannot sign anyone
 * out, and the session plugin's form-CSRF check has already passed when this
 * runs.
 *
 * With the default cookie-held session this does not revoke a copy of the old
 * cookie; use the session plugin's store strategy when sign-out must end every
 * copy.
 */
export function action({ context }: { context: AppLoadContext }) {
  getService(context, ACCOUNT).signOut();
  // 303: post/redirect/get, so a reload does not post again.
  return redirect('/login', 303);
}

export default function LogoutRoute() {
  const { csrfToken } = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const formAction = useFormAction();
  // Until the page has loaded again too, so a second click cannot send the form twice.
  const submitting = navigation.formAction === formAction;

  return (
    <Card>
      <CardContent className='grid gap-4'>
        <h1 className='text-2xl font-semibold'>Sign out</h1>
        <Form method='post' className='flex gap-3'>
          <input type='hidden' name='_csrf' value={csrfToken} />
          <Button type='submit' disabled={submitting}>{submitting ? 'Signing out…' : 'Sign out'}</Button>
        </Form>
      </CardContent>
    </Card>
  );
}
`,
  };
}

/**
 * The home page: its loader reads the signed-in principal, so the greeting
 * reflects the session.
 *
 * @returns The generated `app/routes/_app/_index.tsx`
 */
export function indexRouteFile(): GeneratedFile {
  return {
    path: INDEX_ROUTE_PATH,
    contents: `import { Link, useLoaderData } from 'react-router';
import { userContext } from '@setu-ts/react-router-plugin';

import { Card, CardContent } from '~/components/ui/card.tsx';
import type { AppLoadContext } from '~/lib/load-context.ts';

export function meta() {
  return [{ title: 'Welcome' }];
}

/**
 * Reads the signed-in principal on the server, so the greeting reflects the
 * session. The page has no guard, so a visitor who is not signed in sees it too.
 */
export function loader({ context }: { context: AppLoadContext }) {
  const principal = context.get(userContext);
  const email = principal?.claims?.email;
  return { signedInAs: typeof email === 'string' ? email : principal?.id ?? null };
}

export default function IndexRoute() {
  const { signedInAs } = useLoaderData<typeof loader>();

  return (
    <Card>
      <CardContent className='grid gap-4'>
        <h1 className='text-2xl font-semibold'>Welcome</h1>
        <p>
          A React Router application server-rendered by the kernel through{' '}
          <code className='rounded bg-muted px-1 font-mono text-sm'>react-router-plugin</code>.
        </p>
        <p>
          {signedInAs === null ? <>You are not signed in.</> : (
            <>
              Signed in as <strong>{signedInAs}</strong>{' '}
              — the session is server-authoritative and the cookie is HttpOnly.
            </>
          )}
        </p>
        <ul className='list-disc space-y-2 pl-5'>
          <li>
            <Link to='/products' className='font-medium underline underline-offset-4'>
              Products
            </Link>{' '}
            — rows read by a loader, behind a route middleware that sends you to sign in first.
          </li>
          <li>
            <Link to='/login' className='font-medium underline underline-offset-4'>
              Sign in
            </Link>{' '}
            — a form guarded by the session's synchronizer CSRF token.
          </li>
        </ul>
      </CardContent>
    </Card>
  );
}
`,
  };
}

/**
 * The page guard: it first asks the account service whether the sign-in could
 * be checked at all, then reads the principal.
 *
 * @param cli - How the project runs the CLI, for the command its comment names
 * @returns The generated `app/server/require-user.server.ts`
 */
export function requireUserServerFile(cli: string): GeneratedFile {
  return {
    path: REQUIRE_USER_PATH,
    contents: `import { type MiddlewareFunction, redirect } from 'react-router';
import { getService, userContext } from '@setu-ts/react-router-plugin';

import { currentUserContext } from '~/server/context-keys.server.ts';
import { ACCOUNT } from '~kernel/modules/account/account.token.ts';

/**
 * React Router route middleware: only a signed-in user gets past it.
 *
 * This project has two middleware layers, and this is the second one:
 *
 * - **Kernel middleware** (\`${cli} generate middleware <name>\`,
 *   in \`src/middleware/\`)
 *   runs for EVERY request the application serves — health probes, API routes,
 *   static files and SSR pages alike — and works on the kernel request context.
 *   Use it for cross-cutting concerns: headers, auditing, rate limits.
 * - **Route middleware** (this module) runs only for the SSR routes it is attached
 *   to, for both the document request and the client-side navigation's data
 *   request. It reads and writes React Router's context, so it can read the
 *   signed-in principal and hand a loader a value. Use it for page-level rules.
 *
 * Attach it by exporting a \`middleware\` array from a route module:
 *
 * \`\`\`ts
 * export const middleware = [requireUser];
 * \`\`\`
 *
 * Exported from a LAYOUT module (\`app/components/layouts/AppLayout.tsx\`) it guards
 * every route in that group. This scaffold attaches it page by page: each guarded
 * page exports \`middleware = [requireUser]\`.
 *
 * The \`.server.ts\` suffix is safe here: React Router strips the \`middleware\`
 * export — and the imports only it uses — from the browser bundle.
 *
 * A refusal from this layer is rendered by React Router's route error boundary,
 * not by the kernel error responder. Throw \`redirect()\` for anonymous document
 * requests or \`data(..., { status: 403 })\` for a forbidden page; API callers
 * that require Problem Details should call a kernel API route.
 */
export const requireUser: MiddlewareFunction<Response> = ({ context }, next) => {
  // A sign-in that could not be checked has no principal either. Answer with
  // its status, because the login page would hide the fault.
  const failed = getService(context, ACCOUNT).authenticationFailure();
  if (failed !== undefined) throw new Response(null, { status: failed });
  const principal = context.get(userContext);
  // A thrown redirect ends the chain: no loader and no later middleware runs.
  if (principal === null) throw redirect('/login');
  // Loaders below this middleware read it with getCurrentUser(context).
  const email = principal.claims?.email;
  context.set(currentUserContext, { email: typeof email === 'string' ? email : principal.id });
  return next();
};
`,
  };
}

/**
 * The kernel middleware behind every `/api` route a generated module writes:
 * it reads the authenticated principal, not the session key, and answers a
 * failed check with its own status.
 *
 * @returns The generated `src/shared/require-signed-in.ts`
 */
export function requireSignedInFile(): GeneratedFile {
  return {
    path: REQUIRE_SIGNED_IN_PATH,
    contents: `/**
 * This file belongs to the application: setu writes it once and never overwrites
 * it, the way it treats test/support/sign-in.ts.
 */

import { authenticationFailureInit, respondWithError } from '@setu-ts/common';
import type { MiddlewareFunction } from '@setu-ts/common';
import { unauthorized } from '@setu-ts/exceptions';

/**
 * Kernel route middleware: only a signed-in user reaches the routes that list it.
 *
 * This mirrors the page guard \`requireUser\`, which reads the same principal
 * through React Router's context; a page without a principal is redirected to
 * \`/login\`, while an API caller gets a Problem Details 401.
 */
export const requireSignedIn: MiddlewareFunction = async (ctx, next) => {
  if (ctx.request.user === undefined) {
    // When the check itself failed, answer with its status: a 401 would tell a
    // signed-in caller to sign in again.
    const failure = authenticationFailureInit(ctx);
    if (failure === undefined) throw unauthorized('Sign in first.');
    respondWithError(ctx, failure);
    return;
  }
  await next();
};
`,
  };
}

/**
 * The test sign-in step: it makes sure its one fixed user exists, then posts
 * the login form the way the browser does.
 *
 * @returns The generated `test/support/sign-in.ts`
 */
export function signInSupportFile(): GeneratedFile {
  return {
    path: SIGN_IN_SUPPORT_PATH,
    contents: `/**
 * This file belongs to the application: setu writes it once and never overwrites it.
 */

import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { PasswordHasher } from '@setu-ts/auth-plugin';
import { DuplicateKeyError } from '@setu-ts/common';
import { createRuntimeServices } from '@setu-ts/runtime';
import { addUserRow } from '../../src/modules/account/add-user.ts';

/** The one user these tests sign in as. Its row stays in the test database. */
const EMAIL = 'e2e@example.test';
const PASSWORD = 'e2e-password';

${ASSERT_TEST_DATABASE}
/** Adds the fixed test user when it is missing, through the user:add row writer. */
async function ensureTestUser(): Promise<void> {
  assertTestDatabase();
  try {
    await addUserRow(EMAIL, await new PasswordHasher(createRuntimeServices()).hash(PASSWORD));
  } catch (error) {
    // Another test file added the user in the meantime. The stored hash stays:
    // replacing it would end the sessions a test file running at the same time holds.
    if (!(error instanceof DuplicateKeyError)) throw error;
  }
}

/** Signs in through the login form and returns the rotated cookie. */
export async function signIn(
  baseUrl: string,
  session: { readonly cookie: string; readonly token: string },
  email = EMAIL,
  password = PASSWORD,
): Promise<string> {
  await ensureTestUser();
  const signedIn = await fetch(baseUrl + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: session.cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email, password, _csrf: session.token }),
  });
  await signedIn.text();
  if (signedIn.status !== 302 && signedIn.status !== 303) {
    throw new Error('POST /login did not redirect after sign-in.');
  }
  const cookies = signedIn.headers.getSetCookie();
  const cookie = cookies.map((line) => line.split(';', 1)[0]).join('; ');
  if (cookie.length === 0) throw new Error('POST /login returned no rotated session cookie.');
  return cookie;
}
`,
  };
}

/**
 * The `auth` arm the command writes into `setu.config.ts`, laid out at the
 * depth the arm-insertion helper re-indents from. `app` is the constant the
 * callback's own call fills, so the reader runs later, per request.
 */
export const AUTH_ARM_LITERAL: string = `{
          signIn: {
            providers: [],
            // A deleted user or a changed password ends that user's sessions. It costs
            // one read for each request of a signed-in user. Delete this setting and
            // its import to switch it off.
            sessionStamp: (principal) => sessionStamp(app.services, principal),
          },
        }`;

/**
 * The `pagePolicies` entry the command writes into the starter's
 * `reactRouter` arm: 20 sign-in posts per 15 minutes for each caller.
 */
export const LOGIN_PAGE_POLICY_LITERAL: string = `'${LOGIN_PAGE_POLICY_KEY}': {
  on: 'action',
  middleware: [rateLimitMiddleware({ policyName: 'login', windowMs: 15 * 60_000, max: 20 })],
}`;
