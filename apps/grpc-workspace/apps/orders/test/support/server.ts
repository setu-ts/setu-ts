import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { createApp } from '../../setu.config.ts';

/**
 * Stops the tests when DATABASE_URL is not the test database `.env.test` names, or when
 * `setu add database` configured them and the file names none. PostgreSQL addresses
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
    // `setu add database` writes this script when it gives the tests a database.
    if (!existsSync(fileURLToPath(new URL('./migrate.ts', import.meta.url).href))) return;
    // An unset DATABASE_URL is no protection: the application may have a default of its own.
    throw new Error(
      '.env.test names no test database, and these tests write records. ' +
        'Set DATABASE_URL in .env.test to a database they may change.',
    );
  }
  if (expected.includes('${')) {
    // ConfigPlugin fills references in from the environment, so the application can open
    // another database than the one this file seems to name.
    throw new Error(
      'DATABASE_URL in .env.test refers to another variable. Write the address in full, with %24 for a literal $.',
    );
  }
  const target = URL.parse(expected);
  if (target !== null && /^postgres(?:ql)?:\/?$/.test(target.protocol + target.pathname)) {
    throw new Error('Add the database name to DATABASE_URL in .env.test.');
  }
  if (process.env.DATABASE_URL === expected) return;
  const literal = expected.includes('$')
    ? ' Write each $ in the address as %24: some runtimes expand $NAME.'
    : '';
  throw new Error(
    'DATABASE_URL is not the test database .env.test names. Unset it in this shell, ' +
      'and run the tests through scripts that load .env.test after .env.' +
      literal,
  );
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No TCP port');
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

/** Boots the real application on a free loopback port. */
export async function startTestServer(): Promise<{
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}> {
  assertTestDatabase();
  for (let attempt = 0; ; attempt++) {
    const port = await freePort();
    const app = await createApp();
    try {
      await app.start({ port, hostname: '127.0.0.1' });
      return {
        baseUrl: `http://127.0.0.1:${port}`,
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
        attempt >= 2 ||
        !(error instanceof Error) ||
        !(
          ('code' in error && error.code === 'EADDRINUSE') ||
          /EADDRINUSE|address already in use/i.test(error.message)
        )
      )
        throw error;
    }
  }
}
