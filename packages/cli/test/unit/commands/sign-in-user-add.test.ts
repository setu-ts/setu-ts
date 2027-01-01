/**
 * The `user:add` script of the ready-made sign-in: the module
 * `src/modules/account/add-user.ts` runs, and the manifest entry `setu add
 * auth --sign-in` records. Each numbered rule of the task is one named test.
 * The rules the command decides are driven through the real command
 * (`runCli`); the rules the rendered module decides run its exported
 * `addUser` with fakes standing in for the terminal, the standard input and
 * the project's database client — a fake that behaves like the real one,
 * throwing the driver's own error shapes, so `DuplicateKeyError` is produced
 * by the real classification of the real database plugin.
 *
 * @module
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { runCli } from '../../../src/cli.ts';
import { loadConfigParser, parseFile } from '../../../src/diagnostics/config-ast.ts';
import { field, identifierName, isNode, visitNodes } from '../../../src/diagnostics/ast.ts';
import {
  ADD_USER_PATH,
  ADD_USER_SCRIPT_NAME,
  accountEmailFile,
  addUserModuleFile,
  signInSupportFile,
  userAddScriptCommand,
  userTableFile,
} from '../../../src/templates/sign-in-files.ts';
import { databaseClientFile } from '../../../src/templates/database-module.ts';
import { createFakeFs, createRecorder } from '../../fixtures/fake-fs.ts';
import { sameButFormatted } from '../../../src/utils/test-secrets.ts';

/** The password every run of the all-output test types or pipes. */
const PASSWORD = 'typed-secret-VALUE';

/** The stored address every success stores, after normalizeEmail. */
const EMAIL = 'user@example.com';

/** What one `addUser` call reads and answers through, as the module declares it. */
interface AddUserIo {
  readonly argv: readonly string[];
  readonly terminal: boolean;
  readonly write: (line: string) => void;
  readonly writeError: (line: string) => void;
  readonly readPassword: (question: string) => Promise<string | undefined>;
}

/** The rendered module's exports, as the tests call them. */
interface AddUserModule {
  addUser(io: AddUserIo): Promise<number>;
  addUserRow(email: string, passwordHash: string): Promise<void>;
  storedRows(): readonly { readonly email: unknown; readonly passwordHash: unknown }[];
  closeCount(): number;
}

/** What the fake database does with an insert. */
type Scenario = 'ok' | 'down' | 'no-table' | 'missing-column' | 'gate2';

/** One io over recording sinks and a queue of answers. */
interface IoHarness {
  readonly out: string[];
  readonly err: string[];
  readonly readMessages: string[];
  readonly io: AddUserIo;
}

/**
 * The io one `addUser` call reads through: the answer queue serves each
 * `readPassword` in order, and `undefined` is a person who cancels.
 */
function fakeIo(options: {
  readonly argv: readonly string[];
  readonly secrets?: readonly (string | undefined)[];
  readonly terminal?: boolean;
}): IoHarness {
  const out: string[] = [];
  const err: string[] = [];
  const readMessages: string[] = [];
  const queue = [...(options.secrets ?? [PASSWORD])];
  return {
    out,
    err,
    readMessages,
    io: {
      argv: options.argv,
      terminal: options.terminal === true,
      write: (line) => out.push(line),
      writeError: (line) => err.push(line),
      readPassword: (question) => {
        readMessages.push(question);
        return Promise.resolve(queue.shift());
      },
    },
  };
}

/** The usage lines every wrong invocation prints, as the module renders them. */
const USAGE = ['Usage: user:add <email>. The password is asked for afterwards.'];

/**
 * The rendered module, imported from .tmp beside its email module and a fake
 * project client. The fake stands where `src/database/client.ts` stands in the
 * project: `databaseOptions()` throws the same error when the address is
 * unset, and otherwise hands the real database plugin a fake Drizzle instance
 * whose insert answers like the driver — a unique violation carries
 * PostgreSQL's SQLSTATE, a lost database carries the socket error, a missing
 * table carries SQLSTATE 42P01.
 */
/** One-up counter, so every test imports a fresh module instance of its own. */
let scenarioCounter = 0;

async function importAddUser(scenario: Scenario): Promise<
  AddUserModule & {
    storedRows(): readonly { readonly email: unknown; readonly passwordHash: unknown }[];
    closeCount(): number;
  }
> {
  const directory = new URL(
    `../../../.tmp/sign-in-user-add/${scenario}-${(scenarioCounter += 1)}/`,
    import.meta.url,
  );
  await mkdir(new URL('src/modules/account/', directory), { recursive: true });
  await writeFile(new URL('src/modules/account/email.ts', directory), accountEmailFile().contents);
  await writeFile(
    new URL('src/modules/account/add-user.ts', directory),
    // The fake client stands where the project's own client.ts is imported.
    addUserModuleFile('node').contents.replace(
      "from '../../database/client.ts'",
      "from './client.ts'",
    ),
  );
  await writeFile(new URL('src/modules/account/client.ts', directory), fakeClient(scenario));
  const addUserModule = (await import(
    new URL('src/modules/account/add-user.ts', directory).href
  )) as unknown as AddUserModule;
  const client = (await import(
    new URL('src/modules/account/client.ts', directory).href
  )) as unknown as {
    storedRows(): readonly { readonly email: unknown; readonly passwordHash: unknown }[];
    closeCount(): number;
  };
  return { ...addUserModule, ...client };
}

/** Removes every rendered scenario's modules; each import made a fresh copy. */
async function removeScenarios(): Promise<void> {
  await rm(new URL('../../../.tmp/sign-in-user-add/', import.meta.url), {
    recursive: true,
    force: true,
  });
}

/** The insert body of the fake client, per scenario. */
function fakeClient(scenario: Scenario): string {
  const gate =
    scenario === 'gate2'
      ? `        // Both runs read before either writes, the way two processes do.
        await new Promise<void>((resolve) => {
          arrivals.push(resolve);
          if (arrivals.length === 2) {
            for (const release of arrivals.splice(0)) release();
          }
        });
`
      : '';
  const insert =
    scenario === 'down'
      ? `        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
          code: 'ECONNREFUSED',
          syscall: 'connect',
        });`
      : scenario === 'no-table'
        ? `        throw Object.assign(new Error('relation "users" does not exist'), {
          code: '42P01',
        });`
        : scenario === 'missing-column'
          ? // The application added a required column. Drizzle's wrapper and the
            // driver's detail both carry the values of the row.
            `        throw new DrizzleQueryError(
          'insert into "users"',
          [data.email, data.passwordHash],
          Object.assign(new Error('null value in column "name" violates not-null constraint'), {
            code: '23502',
            detail: 'Failing row contains (' + data.passwordHash + ').',
          }),
        );`
          : `        const email = String(data.email);
        if (stored.has(email)) {
          throw Object.assign(
            new Error('duplicate key value violates unique constraint "users_email_unique"'),
            { code: '23505', detail: 'Key (email)=(' + email + ') already exists.' },
          );
        }
        const row = { id: crypto.randomUUID(), ...data };
        stored.set(email, row);
        return [row];`;
  return `import { DrizzleQueryError } from 'drizzle-orm';
import { pgTable, text } from 'drizzle-orm/pg-core';
import { createDrizzleDatabase } from '@setu-ts/database-plugin';
import process from 'node:process';

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
});

const stored = new Map();
const arrivals: Array<() => void> = [];
let closed = 0;

export function storedRows(): Array<{ email: unknown; passwordHash: unknown }> {
  return [...stored.values()];
}

export function closeCount(): number {
  return closed;
}

export function databaseOptions(): Record<string, unknown> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set.');
  const database = {
    select: () => ({
      from: () => ({ where: () => Promise.resolve([]) }),
    }),
    insert: () => ({
      values: (data: { email: string; passwordHash: string }) => ({
        returning: async () => {
${gate}        ${insert}
        },
      }),
    }),
    update: () => ({
      set: () => ({ where: () => ({ returning: () => Promise.resolve([]) }) }),
    }),
    delete: () => ({
      where: () => ({ returning: () => Promise.resolve([]) }),
    }),
    transaction: async (work: (tx: unknown) => Promise<unknown>) => work(database),
  };
  return {
    drizzleInstance: createDrizzleDatabase(database, (db, work) => work(db)),
    drizzleTables: { users },
    onClose: () => {
      closed += 1;
    },
  };
}
`;
}

/** Sets and restores DATABASE_URL around one run. */
async function withDatabaseUrl(url: string | undefined, run: () => Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_URL;
  if (url === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = url;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
}

/** A scaffolded project and a runner inside it, the shape the tests need. */
async function project(runtime = 'node'): Promise<{
  fs: ReturnType<typeof createFakeFs>;
  out: ReturnType<typeof createRecorder>;
  err: ReturnType<typeof createRecorder>;
  run: (argv: readonly string[], cwd?: string) => Promise<number>;
  has: (path: string) => boolean;
  read: (path: string) => string;
  write: (path: string, text: string) => void;
  rm: (path: string) => Promise<void>;
  writesSince: (count: number) => number;
}> {
  const fs = createFakeFs();
  const out = createRecorder();
  const err = createRecorder();
  const run = async (argv: readonly string[], cwd = '/work/svc'): Promise<number> => {
    (out.lines as string[]).length = 0;
    (err.lines as string[]).length = 0;
    return await runCli(argv, { fs, cwd, now: () => 0, log: out.sink, error: err.sink });
  };
  const runtimeFlag = runtime === 'node' ? [] : ['--runtime', runtime];
  expect(
    await run(['new', 'svc', '--template', 'full-stack', '--yes', ...runtimeFlag], '/work'),
    err.text(),
  ).toBe(0);
  const dialect = runtime === 'node' ? 'postgresql' : 'sqlite';
  expect(
    await run(['add', 'database', '--type', 'drizzle', '--dialect', dialect]),
    err.text(),
  ).toBe(0);
  return {
    fs,
    out,
    err,
    run,
    has: (path) => fs.has(`/work/svc/${path}`),
    read: (path) => fs.read(`/work/svc/${path}`),
    write: (path, text) => fs.writeFile(`/work/svc/${path}`, new TextEncoder().encode(text)),
    rm: (path) => fs.rm(`/work/svc/${path}`),
    writesSince: (count) => fs.projectWrites.length - count,
  };
}

/** The console spies of the all-output test, silenced for the whole run. */
function silenceConsole(): readonly ReturnType<typeof vi.spyOn>[] {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  return spies;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the rendered user:add module, run with fakes', () => {
  it('rule 1: no email, a second argument or an option prints the usage and exits 2', async () => {
    const { addUser } = await importAddUser('ok');
    try {
      // No email.
      const none = fakeIo({ argv: [], secrets: [] });
      expect(await addUser(none.io)).toBe(2);
      expect(none.err).toEqual(USAGE);
      expect(none.out).toEqual([]);
      expect(none.readMessages).toEqual([]);

      // A second argument: most likely a password, so it is not printed back.
      const extra = fakeIo({ argv: [EMAIL, PASSWORD], secrets: [] });
      expect(await addUser(extra.io)).toBe(2);
      expect(extra.err).toEqual([
        ...USAGE,
        'If you typed a password here, it may now be in your shell history.',
      ]);
      expect(extra.out).toEqual([]);
      expect(extra.err.join('\n')).not.toContain(PASSWORD);
      expect(extra.readMessages).toEqual([]);

      // An unknown option.
      const option = fakeIo({ argv: ['--force'], secrets: [] });
      expect(await addUser(option.io)).toBe(2);
      expect(option.err).toEqual(USAGE);
      expect(option.readMessages).toEqual([]);
    } finally {
      await removeScenarios();
    }
  });

  it('rule 2: the terminal asks twice with its prompts; standard input is read once, whole', async () => {
    const { addUser } = await importAddUser('ok');
    try {
      const terminal = fakeIo({ argv: [EMAIL], terminal: true, secrets: [PASSWORD, PASSWORD] });
      await withDatabaseUrl('postgresql://user:secret@127.0.0.1:5432/app', async () => {
        expect(await addUser(terminal.io), `err: ${terminal.err.join('\n')}`).toBe(0);
      });
      expect(terminal.readMessages).toEqual(['Password: ', 'Repeat password: ']);
      expect(terminal.out).toEqual([`Added ${EMAIL}.`]);

      // Standard input: one read, the value taken as it comes.
      const piped = fakeIo({
        argv: ['piped@example.com'],
        secrets: ['a password with spaces and "quotes"'],
      });
      await withDatabaseUrl('postgresql://user:secret@127.0.0.1:5432/app', async () => {
        expect(await addUser(piped.io)).toBe(0);
      });
      expect(piped.readMessages).toHaveLength(1);
      expect(piped.out).toEqual(['Added piped@example.com.']);
    } finally {
      await removeScenarios();
    }
  });

  it('rule 2: passwords that do not match refuse with exit 1, and nobody is added', async () => {
    const { addUser, storedRows } = await importAddUser('ok');
    try {
      const mismatch = fakeIo({
        argv: [EMAIL],
        terminal: true,
        secrets: [PASSWORD, 'other-password'],
      });
      expect(await addUser(mismatch.io)).toBe(1);
      expect(mismatch.err).toEqual(['The two passwords are not the same. Nobody was added.']);
      expect(mismatch.out).toEqual([]);
      expect(storedRows()).toEqual([]);
    } finally {
      await removeScenarios();
    }
  });

  it.each([
    ['at the first question', [undefined]],
    ['at the second question', [PASSWORD, undefined]],
  ])('rule 3: cancelling %s answers 130 and adds nobody', async (_name, secrets) => {
    const { addUser, closeCount, storedRows } = await importAddUser('ok');
    try {
      const cancelled = fakeIo({ argv: [EMAIL], terminal: true, secrets });
      expect(await addUser(cancelled.io)).toBe(130);
      expect(cancelled.err).toEqual(['Cancelled. Nobody was added.']);
      expect(cancelled.out).toEqual([]);
      expect(storedRows()).toEqual([]);
      expect(closeCount()).toBe(0);
    } finally {
      await removeScenarios();
    }
  });

  it.each([
    ['empty', '   '],
    ['longer than the table holds', `${'a'.repeat(255)}@example.com`],
    ['holding a control character', 'bad\0address@example.com'],
  ])('rule 4: an address that is %s exits 1 with the reason', async (_name, address) => {
    const { addUser, storedRows } = await importAddUser('ok');
    try {
      const harness = fakeIo({ argv: [address], secrets: [] });
      expect(await addUser(harness.io)).toBe(1);
      expect(harness.err).toEqual([
        'The email must have 1 to 254 characters and no control characters.',
      ]);
      expect(harness.out).toEqual([]);
      expect(storedRows()).toEqual([]);
    } finally {
      await removeScenarios();
    }
  });

  it('rule 4: an empty password exits 1, and the module marks where password rules go', async () => {
    const { addUser, storedRows } = await importAddUser('ok');
    try {
      const empty = fakeIo({ argv: [EMAIL], secrets: [''] });
      expect(await addUser(empty.io)).toBe(1);
      expect(empty.err).toEqual(['The password is empty. Nobody was added.']);
      expect(empty.out).toEqual([]);
      expect(empty.readMessages).toHaveLength(1);
      expect(storedRows()).toEqual([]);
    } finally {
      await removeScenarios();
    }
    expect(addUserModuleFile('node').contents).toContain('// Add your own password rules here.');
  });

  it('rule 5: the stored hash comes from PasswordHasher and verifies against the typed password', async () => {
    const { addUser, storedRows } = await importAddUser('ok');
    try {
      await withDatabaseUrl('postgresql://user:secret@127.0.0.1:5432/app', async () => {
        expect(await addUser(fakeIo({ argv: [`  ${EMAIL.toUpperCase()} \t`] }).io)).toBe(0);
      });
      const rows = storedRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.email).toBe(EMAIL);
      const hash = String(rows[0]!.passwordHash);
      expect(hash).not.toContain(PASSWORD);
      expect(hash.startsWith('scrypt$')).toBe(true);
      // Read back through the same hasher the module hashes with.
      const { PasswordHasher } = await import('@setu-ts/auth-plugin');
      const { createRuntimeServices } = await import('@setu-ts/runtime');
      expect(await new PasswordHasher(createRuntimeServices()).verify(hash, PASSWORD)).toBe(true);

      // The row writer is one export, and the support file calls it too.
      const source = addUserModuleFile('node').contents;
      expect(source.match(/export async function addUserRow/g)).toHaveLength(1);
      const support = signInSupportFile().contents;
      expect(support).toContain("from '../../src/modules/account/add-user.ts'");
      expect(support.match(/addUserRow\(/g)).toHaveLength(1);
    } finally {
      await removeScenarios();
    }
  });

  it('rule 6: a stored address in any letter case refuses with exit 1 and keeps the row', async () => {
    const { addUser, storedRows } = await importAddUser('ok');
    try {
      await withDatabaseUrl('postgresql://user:secret@127.0.0.1:5432/app', async () => {
        expect(await addUser(fakeIo({ argv: [EMAIL] }).io)).toBe(0);
        const first = String(storedRows()[0]!.passwordHash);
        const again = fakeIo({ argv: ['USER@Example.COM'] });
        expect(await addUser(again.io)).toBe(1);
        expect(again.err).toEqual([`${EMAIL} already exists.`]);
        expect(again.out).toEqual([]);
        expect(storedRows()).toHaveLength(1);
        expect(String(storedRows()[0]!.passwordHash)).toBe(first);
      });
    } finally {
      await removeScenarios();
    }
  });

  it('rule 6: two runs at once store one user, decided by the unique constraint', async () => {
    const module_ = await importAddUser('gate2');
    try {
      await withDatabaseUrl('postgresql://user:secret@127.0.0.1:5432/app', async () => {
        const results = await Promise.allSettled([
          module_.addUserRow(EMAIL, 'scrypt$one'),
          module_.addUserRow(EMAIL, 'scrypt$two'),
        ]);
        const fulfilled = results.filter((result) => result.status === 'fulfilled');
        const rejected = results.filter((result) => result.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        // The refusal is the portable duplicate-key error, classified by the
        // real database plugin from the driver's SQLSTATE.
        expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
          name: 'DuplicateKeyError',
        });
        expect(module_.storedRows()).toHaveLength(1);
        expect(module_.closeCount()).toBe(2);
      });
    } finally {
      await removeScenarios();
    }
  });

  it.each([
    ['down', 'The database does not answer. Check that it runs and that DATABASE_URL is right.'],
    [
      'missing-column',
      'Nobody was added: NotNullViolationError: The database refused a constraint-violating write. ' +
        '<- Error: Failed query: insert into "users" ' +
        '<- Error: null value in column "name" violates not-null constraint (code=23502)',
    ],
    ['no-table', 'The users table does not exist. Run db:migrate first.'],
  ])(
    'rule 7: a database that is %s exits 1 with one line that says what to do',
    async (scenario, line) => {
      const { addUser, storedRows } = await importAddUser(scenario as Scenario);
      try {
        await withDatabaseUrl('postgresql://user:secret@127.0.0.1:5432/app', async () => {
          const harness = fakeIo({ argv: [EMAIL] });
          expect(await addUser(harness.io)).toBe(1);
          expect(harness.err).toEqual([line]);
          expect(harness.out).toEqual([]);
          // No stack, no address, no password, no hash.
          expect(harness.err.join('\n')).not.toContain('@');
          expect(harness.err.join('\n')).not.toContain(PASSWORD);
          expect(harness.err.join('\n')).not.toContain('scrypt$');
          expect(harness.err.join('\n')).not.toContain('\n');
          expect(storedRows()).toEqual([]);
        });
      } finally {
        await removeScenarios();
      }
    },
  );

  it('rule 7: a missing DATABASE_URL exits 1 and says so', async () => {
    const { addUser, storedRows } = await importAddUser('ok');
    try {
      await withDatabaseUrl(undefined, async () => {
        const harness = fakeIo({ argv: [EMAIL] });
        expect(await addUser(harness.io)).toBe(1);
        expect(harness.err).toEqual(['Nobody was added: Error: DATABASE_URL is not set.']);
        expect(harness.out).toEqual([]);
        expect(storedRows()).toEqual([]);
      });
    } finally {
      await removeScenarios();
    }
  });

  it('rule 8: the client is closed after every database outcome, and the process ends by itself', async () => {
    for (const scenario of ['ok', 'down', 'no-table'] as const) {
      const module_ = await importAddUser(scenario);
      try {
        await withDatabaseUrl('postgresql://user:secret@127.0.0.1:5432/app', async () => {
          await module_.addUser(fakeIo({ argv: [EMAIL] }).io);
          expect(module_.closeCount(), scenario).toBe(1);
        });
      } finally {
        await removeScenarios();
      }
    }
    const source = addUserModuleFile('node').contents;
    expect(source).toContain('process.exitCode = await addUser(');
    expect(source.includes('process.exit(')).toBe(false);
  });

  it('rule 9: success prints the stored email and exits 0', async () => {
    const { addUser } = await importAddUser('ok');
    try {
      const harness = fakeIo({ argv: [`  ${EMAIL.toUpperCase()} `] });
      await withDatabaseUrl('postgresql://user:secret@127.0.0.1:5432/app', async () => {
        expect(await addUser(harness.io)).toBe(0);
      });
      expect(harness.out).toEqual([`Added ${EMAIL}.`]);
      expect(harness.err).toEqual([]);
    } finally {
      await removeScenarios();
    }
  });

  it('every answer of every case is free of the password and the hash, and the app prints nothing of its own', async () => {
    const lines: string[] = [];
    const record = (harness: IoHarness): void => {
      lines.push(...harness.out, ...harness.err);
    };
    const spies = silenceConsole();
    const ok = await importAddUser('ok');
    const down = await importAddUser('down');
    const noTable = await importAddUser('no-table');
    const missingColumn = await importAddUser('missing-column');
    try {
      await withDatabaseUrl('postgresql://user:secret@127.0.0.1:5432/app', async () => {
        // Every usage case, run for real.
        const none = fakeIo({ argv: [], secrets: [] });
        expect(await ok.addUser(none.io)).toBe(2);
        record(none);
        const extra = fakeIo({ argv: [EMAIL, PASSWORD], secrets: [] });
        expect(await ok.addUser(extra.io)).toBe(2);
        record(extra);
        const option = fakeIo({ argv: ['--help'], secrets: [] });
        expect(await ok.addUser(option.io)).toBe(2);
        record(option);
        // Every address and password refusal.
        const badAddress = fakeIo({ argv: ['bad\0address@example.com'], secrets: [] });
        expect(await ok.addUser(badAddress.io)).toBe(1);
        record(badAddress);
        const empty = fakeIo({ argv: [EMAIL], secrets: [''] });
        expect(await ok.addUser(empty.io)).toBe(1);
        record(empty);
        const mismatch = fakeIo({ argv: [EMAIL], terminal: true, secrets: [PASSWORD, 'other'] });
        expect(await ok.addUser(mismatch.io)).toBe(1);
        record(mismatch);
        const interrupted = fakeIo({ argv: [EMAIL], secrets: [undefined] });
        expect(await ok.addUser(interrupted.io)).toBe(130);
        record(interrupted);
        // Every database outcome, in both spellings of the address.
        const success = fakeIo({ argv: [EMAIL], secrets: [PASSWORD, PASSWORD] });
        expect(await ok.addUser(success.io)).toBe(0);
        record(success);
        const duplicate = fakeIo({ argv: ['USER@example.COM'], secrets: [PASSWORD] });
        expect(await ok.addUser(duplicate.io)).toBe(1);
        record(duplicate);
        const downRun = fakeIo({ argv: [EMAIL] });
        expect(await down.addUser(downRun.io)).toBe(1);
        record(downRun);
        const tableRun = fakeIo({ argv: [EMAIL] });
        expect(await noTable.addUser(tableRun.io)).toBe(1);
        record(tableRun);
        const columnRun = fakeIo({ argv: [EMAIL] });
        expect(await missingColumn.addUser(columnRun.io)).toBe(1);
        record(columnRun);
      });
      await withDatabaseUrl(undefined, async () => {
        const withoutUrl = fakeIo({ argv: [EMAIL] });
        expect(await ok.addUser(withoutUrl.io)).toBe(1);
        record(withoutUrl);
      });
    } finally {
      await removeScenarios();
    }
    expect(lines.length).toBeGreaterThan(12);
    const printed = lines.join('\n');
    expect(printed).not.toContain(PASSWORD);
    expect(printed).not.toContain('scrypt$');
    // The small kernel application prints nothing of its own.
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('rule 10: importing the module runs nothing, and the work sits in exports behind the guard', async () => {
    // The import itself, with no address variable set: a module-level read or
    // connection would have thrown.
    await withDatabaseUrl(undefined, async () => {
      const module_ = await importAddUser('ok');
      expect(typeof module_.addUser).toBe('function');
      expect(typeof module_.addUserRow).toBe('function');
      expect(module_.storedRows()).toEqual([]);
      expect(module_.closeCount()).toBe(0);
      await removeScenarios();
    });
    const source = addUserModuleFile('node').contents;
    const deno = addUserModuleFile('deno').contents;
    expect(source).toContain(
      "if (import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? '.')).href)",
    );
    expect(deno).toContain('if (import.meta.main)');
  });

  it('rule 11: no async function without an await, read with the repository parser', async () => {
    const parsed = parseFile(
      await loadConfigParser(),
      addUserModuleFile('deno').contents,
      false,
      'add-user.ts',
    );
    expect(parsed).not.toBeUndefined();
    const awaits: Array<readonly [number, number]> = [];
    const asyncFns: Array<{ readonly range: readonly [number, number]; readonly name: string }> =
      [];
    visitNodes(parsed!.program, (node) => {
      // A `for await` loop carries no AwaitExpression node; its own `await`
      // flag is the mark that the function waits.
      if (node.type === 'AwaitExpression') {
        awaits.push([Number(node.start), Number(node.end)]);
      }
      if (node.type === 'ForOfStatement' && field(node, 'await') === true) {
        awaits.push([Number(node.start), Number(node.end)]);
      }
      if (
        (node.type === 'FunctionDeclaration' ||
          node.type === 'FunctionExpression' ||
          node.type === 'ArrowFunctionExpression') &&
        isNode(node) &&
        field(node, 'async') === true
      ) {
        asyncFns.push({
          range: [Number(node.start), Number(node.end)],
          name: identifierName(field(node, 'id')) ?? 'arrow function',
        });
      }
    });
    expect(asyncFns.length).toBeGreaterThan(2);
    for (const { range, name } of asyncFns) {
      const within = awaits.some(([start]) => start > range[0] && start < range[1]);
      expect(within, `async ${name} has no await`).toBe(true);
    }
  });

  it.each([
    ['node', ['.env'], '--env-file-if-exists=.env --env-file-if-exists=.env.local '],
    ['node', ['a.env', 'b.env'], '--env-file-if-exists=b.env --env-file-if-exists=a.env '],
    ['node', [], ''],
    ['bun', ['.env'], ''],
    ['bun', ['a.env', 'b.env'], '--env-file=b.env --env-file=a.env '],
    ['deno', ['.env'], '--env-file=.env '],
    ['deno', ['a.env', 'b.env'], '--env-file=b.env --env-file=a.env '],
  ] as const)('rule 11: on %s the script loads %j, the strongest last', (runtime, files, flags) => {
    const command = {
      node: 'tsx ',
      bun: 'bun ',
      deno: 'deno run --allow-env --allow-read --allow-sys --allow-net ',
    }[runtime];
    expect(userAddScriptCommand(runtime, 'postgresql', files)).toBe(
      `${command}${flags}${ADD_USER_PATH}`,
    );
  });
});

describe('the manifest entry the command records', () => {
  it('rule 11: setu add auth --sign-in writes the module and the script on Node, Bun and Deno', async () => {
    const node = await project('node');
    expect(await node.run(['add', 'auth', '--sign-in']), node.err.text()).toBe(0);
    expect(node.has(ADD_USER_PATH)).toBe(true);
    expect(JSON.parse(node.read('package.json')).scripts[ADD_USER_SCRIPT_NAME]).toBe(
      userAddScriptCommand('node', 'postgresql', ['.env']),
    );

    const bun = await project('bun');
    expect(await bun.run(['add', 'auth', '--sign-in']), bun.err.text()).toBe(0);
    expect(JSON.parse(bun.read('package.json')).scripts[ADD_USER_SCRIPT_NAME]).toBe(
      userAddScriptCommand('bun', 'sqlite', ['.env']),
    );

    const deno = await project('deno');
    expect(await deno.run(['add', 'auth', '--sign-in']), deno.err.text()).toBe(0);
    expect(deno.read('deno.json')).toContain(userAddScriptCommand('deno', 'sqlite', ['.env']));
  });

  it('rule 11: setu check --strict stays clean and setu sync does not touch the module or the script', async () => {
    const h = await project('node');
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    expect(await h.run(['sync']), h.err.text()).toBe(0);
    expect(h.out.lines.filter((line) => !line.startsWith('unchanged '))).toEqual([]);
    expect(await h.run(['check', '--strict']), h.err.text()).toBe(0);
  });

  it('a script of that name that says something else is a refusal before anything is written (control: the same command is kept)', async () => {
    const h = await project('node');
    const manifest = JSON.parse(h.read('package.json')) as { scripts: Record<string, string> };
    manifest.scripts[ADD_USER_SCRIPT_NAME] = 'echo someone-elses-script';
    h.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
    const before = h.read('package.json');
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(h.err.lines).toEqual([
      'package.json already has a user:add script that says something else, so nothing ' +
        'was written. Compare it with what this command writes, then run this again.',
    ]);
    expect(h.read('package.json')).toBe(before);
    expect(h.writesSince(writesBefore)).toBe(0);
    expect(h.has(ADD_USER_PATH)).toBe(false);

    // The control: the wanted command is kept, and the run writes.
    const kept = await project('node');
    const withScript = JSON.parse(kept.read('package.json')) as { scripts: Record<string, string> };
    withScript.scripts[ADD_USER_SCRIPT_NAME] = userAddScriptCommand('node', 'postgresql', ['.env']);
    kept.write('package.json', `${JSON.stringify(withScript, null, 2)}\n`);
    expect(await kept.run(['add', 'auth', '--sign-in']), kept.err.text()).toBe(0);
    expect(JSON.parse(kept.read('package.json')).scripts[ADD_USER_SCRIPT_NAME]).toBe(
      userAddScriptCommand('node', 'postgresql', ['.env']),
    );
  });

  it('on Deno an entry of that name that says something else refuses; an unreadable manifest is named', async () => {
    const h = await project('deno');
    const manifest = JSON.parse(h.read('deno.json')) as { tasks: Record<string, string> };
    manifest.tasks[ADD_USER_SCRIPT_NAME] = 'deno eval "1"';
    h.write('deno.json', `${JSON.stringify(manifest, null, 2)}\n`);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in']), `err: ${h.err.text()}`).toBe(1);
    expect(h.err.lines).toEqual([
      'deno.json already has a user:add task that says something else, so nothing was ' +
        'written. Compare it with what this command writes, then run this again.',
    ]);
    expect(h.writesSince(writesBefore)).toBe(0);

    const unreadable = await project('node');
    unreadable.write('package.json', '{ not json');
    expect(await unreadable.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(unreadable.err.lines[0]).toContain('Cannot read package.json');
  });

  it('the entry is read from deno.jsonc when deno.json is absent, and a manifest whose commands are not an object refuses', async () => {
    // A Deno project that keeps its manifest as deno.jsonc: the check reads it,
    // jsonc included, and the differing task refuses.
    const h = await project('deno');
    h.write('deno.jsonc', h.read('deno.json'));
    h.rm('deno.json');
    const manifest = JSON.parse(h.read('deno.jsonc')) as { tasks: Record<string, string> };
    manifest.tasks[ADD_USER_SCRIPT_NAME] = 'deno eval "1"';
    h.write('deno.jsonc', `${JSON.stringify(manifest, null, 2)}\n`);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(1);
    expect(h.err.lines).toEqual([
      'deno.jsonc already has a user:add task that says something else, so nothing was ' +
        'written. Compare it with what this command writes, then run this again.',
    ]);
    expect(h.writesSince(writesBefore)).toBe(0);

    // A command map the command cannot edit is named instead of replaced.
    const broken = await project('node');
    const brokenManifest = JSON.parse(broken.read('package.json')) as Record<string, unknown>;
    brokenManifest['scripts'] = 'not-a-map';
    broken.write('package.json', `${JSON.stringify(brokenManifest, null, 2)}\n`);
    expect(await broken.run(['add', 'auth', '--sign-in'])).toBe(1);
    expect(broken.err.lines).toEqual([
      'package.json has a scripts section this command cannot edit, so nothing was written.',
    ]);
  });

  it('the dry run lists the module and the manifest and refuses the same way, writing nothing', async () => {
    const h = await project('node');
    const planned = h.read('package.json');
    expect(await h.run(['add', 'auth', '--sign-in', '--dry-run']), h.err.text()).toBe(0);
    expect(h.out.text()).toContain(ADD_USER_PATH);
    expect(h.out.text()).toContain(ADD_USER_SCRIPT_NAME);
    expect(h.has(ADD_USER_PATH)).toBe(false);
    expect(h.read('package.json')).toBe(planned);

    const manifest = JSON.parse(h.read('package.json')) as { scripts: Record<string, string> };
    manifest.scripts[ADD_USER_SCRIPT_NAME] = 'echo someone-elses-script';
    h.write('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
    const writesBefore = h.fs.projectWrites.length;
    expect(await h.run(['add', 'auth', '--sign-in', '--dry-run'])).toBe(1);
    expect(h.err.lines[0]).toContain('says something else');
    expect(h.writesSince(writesBefore)).toBe(0);
  });

  it('on Deno the command asks for what the dialect needs: ffi for a file, net for a server', async () => {
    const sqlite = await project('bun');
    expect(await sqlite.run(['add', 'auth', '--sign-in']), sqlite.err.text()).toBe(0);
    expect(sqlite.read('package.json')).toContain(`bun ${ADD_USER_PATH}`);
    expect(userAddScriptCommand('deno', 'sqlite', ['.env'])).toContain('--allow-ffi');
    expect(userAddScriptCommand('deno', 'postgresql', ['.env'])).toContain('--allow-net');
  });

  it('the module the command writes is the module the tests render, with the project dialect', async () => {
    const h = await project('node');
    expect(await h.run(['add', 'auth', '--sign-in']), h.err.text()).toBe(0);
    expect(h.read(ADD_USER_PATH)).toBe(addUserModuleFile('node').contents);
    expect(h.read('src/modules/account/email.ts')).toBe(accountEmailFile().contents);
    // The users table is laid out by the project's formatter as it is written.
    expect(
      sameButFormatted(h.read('src/database/user-table.ts'), userTableFile('postgresql').contents),
    ).toBe(true);
    expect(h.read('src/database/client.ts')).toBe(
      databaseClientFile('postgresql', 'node').contents,
    );
  });
});
