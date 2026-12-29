/** What a run says about dotenv lines and files that were there before it. */
import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

async function project(runtime = 'node') {
  const fs = createFakeFs();
  const out = createRecorder();
  const err = createRecorder();
  const run = async (argv: readonly string[], cwd = '/work/shop'): Promise<readonly string[]> => {
    (out.lines as string[]).length = 0;
    const code = await runCli(argv, {
      fs,
      cwd,
      log: out.sink,
      error: err.sink,
      now: () => 0,
      secret: () => 's'.repeat(64),
      portAvailable: () => Promise.resolve(true),
    });
    expect(code, err.text()).toBe(0);
    return [...out.lines];
  };
  await run(['new', 'shop', '--template', 'rest', '--runtime', runtime, '--yes'], '/work');
  return {
    run,
    read: (path: string) => fs.read(`/work/shop/${path}`),
    remove: (path: string) => fs.rm(`/work/shop/${path}`),
    write: (path: string, text: string) => fs.writeFile(`/work/shop/${path}`, encode(text)),
  };
}

const withoutValue = (name: string, file = '.env'): string =>
  `  ${name} has no value in ${file}: its line is empty or commented out, and was left as it is. Set it there unless the app gets the value elsewhere.`;

describe('a variable the dotenv file names without a value', () => {
  it.each([
    ['empty', 'REDIS_URL=\n'],
    ['empty quotes', 'REDIS_URL=""\n'],
    ['commented out', '# REDIS_URL=redis://cache:6379\n'],
    ['exported and empty', 'export REDIS_URL=\n'],
  ])('is reported and left as it is when it is %s', async (_label, line) => {
    const shop = await project();
    const before = `${shop.read('.env')}${line}`;
    await shop.write('.env', before);
    const lines = await shop.run(['add', 'messaging', '--broker', 'redis']);
    expect(lines).toContain(withoutValue('REDIS_URL'));
    expect(shop.read('.env')).toBe(before);
  });

  it.each([
    ['set', 'REDIS_URL=redis://cache:6379\n'],
    ['set after a commented line', '# REDIS_URL=\nREDIS_URL=redis://cache:6379\n'],
    ['absent', ''],
  ])('is not reported when it is %s', async (_label, line) => {
    const shop = await project();
    await shop.write('.env', `${shop.read('.env')}${line}`);
    const lines = await shop.run(['add', 'messaging', '--broker', 'redis']);
    expect(lines.join('\n')).not.toContain('has no value in');
    expect(shop.read('.env')).toMatch(/^REDIS_URL=redis:/m);
  });

  it('is reported in a dry run too, and an empty example is not', async () => {
    const shop = await project();
    await shop.write('.env', `${shop.read('.env')}REDIS_URL=\n`);
    const lines = await shop.run(['add', 'messaging', '--broker', 'redis', '--dry-run']);
    expect(lines.filter((line) => line.includes('has no value in'))).toEqual([
      withoutValue('REDIS_URL'),
    ]);
    await shop.write('.env', shop.read('.env').replace('REDIS_URL=', 'REDIS_URL=redis://a:1'));
    await shop.write('.env.example', `${shop.read('.env.example')}REDIS_URL=\n`);
    const again = await shop.run(['add', 'messaging', '--broker', 'redis']);
    expect(again.join('\n')).not.toContain('has no value in');
  });

  it('is not reported for an emulator address, which is unset for the real service', async () => {
    const shop = await project();
    await shop.write('.env', `${shop.read('.env')}PUBSUB_EMULATOR_HOST=\n`);
    const lines = await shop.run(['add', 'messaging', '--broker', 'pubsub']);
    expect(lines.join('\n')).toContain('PUBSUB_EMULATOR_HOST names the local emulator');
    expect(lines.join('\n')).not.toContain('has no value in');
  });

  it('is reported for the other variables a run writes', async () => {
    const database = await project();
    await database.write('.env', `${database.read('.env')}DATABASE_URL=\n`);
    expect(await database.run(['add', 'database', '--type', 'drizzle'])).toContain(
      withoutValue('DATABASE_URL'),
    );
    const vectors = await project();
    await vectors.write('.env', `${vectors.read('.env')}# QDRANT_URL=\n`);
    expect(await vectors.run(['add', 'vector-store', '--adapter', 'qdrant'])).toContain(
      withoutValue('QDRANT_URL'),
    );
    const mail = await project();
    await mail.write('.env', `${mail.read('.env')}SENDGRID_API_KEY=\n`);
    expect(await mail.run(['add', 'mail', '--provider', 'sendgrid'])).toContain(
      withoutValue('SENDGRID_API_KEY'),
    );
  });

  it('is not reported for mail settings the written call has a fallback for', async () => {
    const shop = await project();
    await shop.write('.env', `${shop.read('.env')}SMTP_HOST=\nSMTP_PORT=\nMAIL_FROM=\n`);
    const lines = await shop.run(['add', 'mail', '--provider', 'smtp']);
    expect(lines.join('\n')).not.toContain('has no value in');
  });
});

describe('the hint for a dotenv file Git may already track', () => {
  const hint =
    'If Git already tracks .env, run `git rm --cached .env`: an ignore rule does not untrack a file.';

  it.each([
    ['already lists the file', '.env\n', 0],
    ['does not list it', 'node_modules/\n', 1],
  ])('is printed once when .gitignore %s', async (_label, ignore, added) => {
    const shop = await project();
    await shop.write('.gitignore', ignore);
    const lines = await shop.run(['add', 'session']);
    expect(lines.filter((line) => line === hint)).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('Added .env to .gitignore'))).toHaveLength(added);
  });

  it('is printed once when one run adds two packages that use the file', async () => {
    const shop = await project();
    const lines = await shop.run(['add', 'session', 'auth']);
    expect(shop.read('.env')).toMatch(/^SESSION_SECRET=/m);
    expect(shop.read('.env')).toMatch(/^JWT_SECRET=/m);
    expect(lines.filter((line) => line === hint)).toHaveLength(1);
  });

  it('is not printed for a file that an earlier package of the same run created', async () => {
    const shop = await project();
    await shop.remove('.env');
    const lines = await shop.run(['add', 'session', 'auth']);
    expect(shop.read('.env')).toMatch(/^JWT_SECRET=/m);
    expect(lines).not.toContain(hint);
  });

  it('is printed when the same run first declares the file for the application', async () => {
    const shop = await project('deno');
    const config = shop.read('setu.config.ts');
    const bare = config
      .split('\n')
      .filter((line) => !line.includes('ConfigPlugin'))
      .join('\n');
    expect(bare).not.toContain('envFilePath');
    await shop.write('setu.config.ts', bare);
    const lines = await shop.run(['add', 'config', 'session', 'auth']);
    expect(shop.read('.env')).toMatch(/^JWT_SECRET=/m);
    expect(lines.filter((line) => line === hint)).toHaveLength(1);
  });

  it('is not printed when the same run declares the file and creates it', async () => {
    const shop = await project('deno');
    const bare = shop
      .read('setu.config.ts')
      .split('\n')
      .filter((line) => !line.includes('ConfigPlugin'))
      .join('\n');
    await shop.write('setu.config.ts', bare);
    await shop.remove('.env');
    const lines = await shop.run(['add', 'config', 'mail', 'session', '--provider', 'smtp']);
    expect(shop.read('.env')).toMatch(/^SESSION_SECRET=/m);
    expect(lines).not.toContain(hint);
  });

  it('is not printed in a dry run', async () => {
    const shop = await project();
    const lines = await shop.run(['add', 'session', '--dry-run']);
    expect(lines).not.toContain(hint);
  });
});
