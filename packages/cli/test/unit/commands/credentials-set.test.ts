/** `setu credentials set`: one value stored in the encrypted file, and every refusal. @module */
import { describe, expect, it } from 'vitest';
import { generateCredentialsKey, openCredentials, sealCredentials } from '@setu-ts/secrets-plugin';
import { parseArgs } from '../../../src/args.ts';
import { runCli } from '../../../src/cli.ts';
import { runCredentialsCommand } from '../../../src/commands/credentials.ts';
import type { ICredentialsCommandDependencies } from '../../../src/commands/credentials.ts';
import { createFakeFs, type FakeFs } from '../../fixtures/fake-fs.ts';

const FILE = '/app/config/credentials.json';
const VALUE = 'a-test-value-that-must-not-be-shown';
const randomBytes = (length: number): Uint8Array => crypto.getRandomValues(new Uint8Array(length));
const KEY = generateCredentialsKey({ randomBytes });

interface Options {
  readonly seed?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly answer?: string | null;
  readonly onAsk?: (fs: FakeFs) => void | Promise<void>;
  readonly interrupt?: AbortSignal;
  readonly noReader?: boolean;
}

async function harness(options: Options = {}) {
  const fs = createFakeFs({
    '/app/package.json': '{}',
    '/app/.env': `SETU_CREDENTIALS_KEY=${KEY}\n`,
    [FILE]: await sealCredentials(crypto.subtle, KEY, { KEPT: 'one' }, randomBytes),
    ...options.seed,
  });
  const lines: string[] = [];
  const asked: string[] = [];
  const env = options.env ?? {};
  const deps: ICredentialsCommandDependencies = {
    fs,
    cwd: '/app',
    env,
    log: (line) => lines.push(line),
    error: (line) => lines.push(line),
    ...(options.interrupt === undefined ? {} : { interrupt: options.interrupt }),
    ...(options.noReader === true
      ? {}
      : {
          readSecret: async (message: string) => {
            asked.push(message);
            await options.onAsk?.(fs);
            return options.answer === undefined ? VALUE : options.answer;
          },
        }),
  };
  return {
    fs,
    env,
    asked,
    text: () => lines.join('\n'),
    values: async (key = KEY) => ({
      ...(await openCredentials(crypto.subtle, key, fs.read(FILE))),
    }),
    run: (...argv: string[]) => runCredentialsCommand(parseArgs(['set', ...argv]), deps),
  };
}

describe('setu credentials set', () => {
  it('adds a value beside the others, and shows neither the value nor the key', async () => {
    const h = await harness();
    expect(await h.run('STRIPE_KEY')).toBe(0);
    expect(await h.values()).toEqual({ KEPT: 'one', STRIPE_KEY: VALUE });
    expect(h.asked).toEqual(['Value for STRIPE_KEY (hidden): ']);
    expect(h.text()).toContain('Added STRIPE_KEY in config/credentials.json.');
    expect(h.text()).not.toContain(VALUE);
    expect(h.text()).not.toContain(KEY);
    for (const path of h.fs.writes)
      expect(h.fs.has(path) ? h.fs.read(path) : '').not.toContain(VALUE);
    expect(h.env).toEqual({});
  });

  it('replaces a value, and stores a name an object literal would treat as its prototype', async () => {
    const h = await harness();
    expect(await h.run('KEPT')).toBe(0);
    expect(h.text()).toContain('Replaced KEPT');
    expect(await h.run('__proto__')).toBe(0);
    const opened = await openCredentials(crypto.subtle, KEY, h.fs.read(FILE));
    expect(Object.entries(opened)).toEqual([
      ['KEPT', VALUE],
      ['__proto__', VALUE],
    ]);
  });

  it('keeps a value another run stored while this one waited for its answer', async () => {
    const h = await harness({
      onAsk: async (fs) => {
        await fs.writeFile(
          FILE,
          new TextEncoder().encode(
            await sealCredentials(crypto.subtle, KEY, { OTHER: 'two' }, randomBytes),
          ),
        );
      },
    });
    expect(await h.run('MINE')).toBe(0);
    expect(await h.values()).toEqual({ OTHER: 'two', MINE: VALUE });
  });

  it('refuses when the file is removed while it waits for the answer', async () => {
    const h = await harness({ onAsk: (fs) => fs.rm(FILE) });
    expect(await h.run('MINE')).toBe(1);
    expect(h.fs.has(FILE)).toBe(false);
  });

  it.each([
    ['the name and the value', ['STRIPE_KEY', VALUE]],
    ['an assignment', [`STRIPE_KEY=${VALUE}`]],
  ])('refuses %s as arguments without repeating them', async (_label, argv) => {
    const h = await harness();
    expect(await h.run(...argv)).toBe(2);
    expect(h.text()).toContain('Give only the name');
    expect(h.text()).not.toContain(VALUE);
    expect(h.fs.writes).toEqual([]);
  });

  it('does not repeat surplus arguments through the command line either', async () => {
    const out: string[] = [];
    const code = await runCli(['credentials', 'set', 'STRIPE_KEY', VALUE, 'more'], {
      fs: createFakeFs({ '/app/package.json': '{}' }),
      cwd: '/app',
      now: () => 0,
      log: (line) => out.push(line),
      error: (line) => out.push(line),
    });
    expect(code).toBe(2);
    expect(out.join('\n')).not.toContain(VALUE);
  });

  it.each([[[]], [[' ']]])('prints the usage without a name: %j', async (argv) => {
    const h = await harness();
    expect(await h.run(...argv)).toBe(2);
    expect(h.text()).toContain('Usage: setu credentials set <NAME>');
  });

  it('takes the key from the shell first, then from the dotenv file', async () => {
    const h = await harness({
      env: { SETU_CREDENTIALS_KEY: KEY },
      seed: { '/app/.env': 'SETU_CREDENTIALS_KEY=not-the-key\n' },
    });
    expect(await h.run('A')).toBe(0);
    const empty = await harness({ env: { SETU_CREDENTIALS_KEY: '' } });
    expect(await empty.run('A')).toBe(0);
  });

  it('reads .dev.vars on Workers, and refuses when neither place holds the key', async () => {
    const workers = { '/app/wrangler.toml': 'name = "app"\n', '/app/.env': '' };
    const h = await harness({
      seed: { ...workers, '/app/.dev.vars': `SETU_CREDENTIALS_KEY=${KEY}\n` },
    });
    expect(await h.run('A')).toBe(0);
    for (const seed of [
      workers,
      { ...workers, '/app/.dev.vars': 'OTHER=1\n' },
      { '/app/.env': '' },
    ]) {
      const none = await harness({ seed });
      expect(await none.run('A')).toBe(1);
      expect(none.text()).toContain('SETU_CREDENTIALS_KEY is not set');
      expect(none.asked).toEqual([]);
    }
  });

  it('uses --file and --key-name', async () => {
    const h = await harness({
      env: { APP_KEY: KEY },
      seed: { '/app/s.json': await sealCredentials(crypto.subtle, KEY, {}, randomBytes) },
    });
    expect(await h.run('A', '--file=s.json', '--key-name=APP_KEY')).toBe(0);
    expect({ ...(await openCredentials(crypto.subtle, KEY, h.fs.read('/app/s.json'))) }).toEqual({
      A: VALUE,
    });
  });

  it('reports a wrong key and a missing file before it asks', async () => {
    const wrong = await harness({
      env: { SETU_CREDENTIALS_KEY: generateCredentialsKey({ randomBytes }) },
    });
    expect(await wrong.run('A')).toBe(1);
    expect(wrong.text()).toContain('the key does not open this file');
    const missing = await harness();
    expect(await missing.run('A', '--file=other.json')).toBe(1);
    expect(missing.text()).toContain('Create it with `setu credentials init` first');
    expect([...wrong.asked, ...missing.asked]).toEqual([]);
  });

  it.each([[null], ['']])('changes nothing for the answer %j', async (answer) => {
    const h = await harness({ answer });
    expect(await h.run('A')).toBe(1);
    expect(h.text()).toContain('nothing was changed');
    expect(h.fs.writes).toEqual([]);
  });

  it('refuses where no value can be read', async () => {
    const h = await harness({ noReader: true });
    expect(await h.run('A')).toBe(1);
    expect(h.text()).toContain('pipe the value');
  });

  it('ends as interrupted when the question is interrupted', async () => {
    const run = new AbortController();
    const h = await harness({
      interrupt: run.signal,
      answer: null,
      onAsk: () => run.abort('SIGINT'),
    });
    expect(await h.run('A')).toBe(130);
    expect(h.fs.writes).toEqual([]);
  });

  it('writes under an interrupt signal that never fires', async () => {
    const h = await harness({ interrupt: new AbortController().signal });
    expect(await h.run('A')).toBe(0);
  });

  it('lists the file on a dry run and asks nothing', async () => {
    const h = await harness();
    expect(await h.run('A', '--dry-run')).toBe(0);
    expect(h.text()).toContain('config/credentials.json');
    expect(h.asked).toEqual([]);
    expect(h.fs.writes).toEqual([]);
  });
});
