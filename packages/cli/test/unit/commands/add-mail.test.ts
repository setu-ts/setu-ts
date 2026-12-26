/**
 * Tests for the mail registration `setu add mail` writes: the sender every
 * provider carries, the calls it recognises as its own on a re-run, and the
 * edit that keeps a project's tests off the provider.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';

import { createFakeFs, createRecorder } from '../../fixtures/fake-fs.ts';
import { runCli } from '../../../src/cli.ts';

const SENDER = "defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' }";

/** Source on one line without the trailing commas a formatter adds. */
const flat = (text: string): string => text.replace(/\s+/g, ' ').replace(/, ?([})\]])/g, ' $1');

async function project(template = 'rest', runtime = 'node') {
  const fs = createFakeFs();
  const out = createRecorder();
  const err = createRecorder();
  const run = (argv: readonly string[], cwd = '/work/shop') => {
    (out.lines as string[]).length = 0;
    return runCli(argv, {
      fs,
      cwd,
      log: out.sink,
      error: err.sink,
      now: () => 0,
      secret: () => 's'.repeat(64),
      portAvailable: () => Promise.resolve(true),
    });
  };
  expect(
    await run(['new', 'shop', '--template', template, '--runtime', runtime, '--yes'], '/work'),
    err.text(),
  ).toBe(0);
  const read = (path: string) => fs.read(`/work/shop/${path}`);
  return {
    fs,
    out,
    err,
    read,
    add: async (...argv: string[]) => {
      expect(await run(['add', 'mail', ...argv]), err.text()).toBe(0);
      return { config: flat(read('setu.config.ts')), text: out.text() };
    },
    /** Puts a mail registration the developer wrote into the plugin list. */
    register: (call: string) =>
      fs.writeFile(
        '/work/shop/setu.config.ts',
        new TextEncoder().encode(
          `import { MailPlugin } from '@setu-ts/mail-plugin';\n${read('setu.config.ts').replace(
            '...(devtool?.plugins ?? []),',
            `${call},\n      ...(devtool?.plugins ?? []),`,
          )}`,
        ),
      ),
  };
}

describe('the sender of the mail registration', () => {
  // SendGrid alone is printed: an empty API key stops the app at startup.
  it.each([
    ['log', [], `MailPlugin({ provider: 'log', ${SENDER} })`],
    [
      'smtp',
      ['--provider', 'smtp'],
      `MailPlugin({ provider: 'smtp', options: { host: process.env.SMTP_HOST || '127.0.0.1', port: Number(process.env.SMTP_PORT || '1025') }, ${SENDER} })`,
    ],
    ['ses', ['--provider', 'ses'], `MailPlugin({ provider: 'ses', options: {}, ${SENDER} })`],
    [
      'sendgrid',
      ['--provider', 'sendgrid'],
      `MailPlugin({ provider: 'sendgrid', options: { apiKey: process.env.SENDGRID_API_KEY || '' }, ${SENDER} })`,
    ],
  ] as const)('%s reads MAIL_FROM, with a local value', async (provider, argv, call) => {
    const p = await project();
    const { config, text } = await p.add(...argv);
    if (provider === 'sendgrid') expect(text).toContain(call);
    else expect(config).toContain(flat(call));
    expect(p.read('.env')).toContain('\nMAIL_FROM=no-reply@example.com\n');
    expect(p.read('.env.example')).toContain('\nMAIL_FROM=\n');
    expect(text).toContain('set your own address before production');
  });

  it('writes the sender into the full-stack arm, and names the var on Workers', async () => {
    const fullStack = await project('full-stack');
    expect((await fullStack.add()).config).toContain(flat(`mail: { provider: 'log', ${SENDER} }`));

    const workers = await project('rest', 'cloudflare-workers');
    const { config, text } = await workers.add();
    expect(config).toContain(flat(`MailPlugin({ provider: 'log', ${SENDER} })`));
    expect(text).toContain('until you set MAIL_FROM under [vars] in wrangler.toml');
    expect(workers.fs.has('/work/shop/.dev.vars')).toBe(false);
  });
});

describe('a later provider choice', () => {
  it.each([
    ['the call this command writes', undefined],
    ['the bare call of an earlier release', 'MailPlugin()'],
  ])('replaces %s', async (_label, call) => {
    const p = await project();
    if (call === undefined) await p.add();
    else await p.register(call);
    const { config } = await p.add('--provider', 'smtp');
    expect(config).toContain("provider: 'smtp'");
    expect(config).not.toContain("provider: 'log'");
    expect(config.split('MailPlugin(')).toHaveLength(2);
  });

  it('replaces the full-stack arm this command writes, and no other', async () => {
    const p = await project('full-stack');
    await p.add();
    expect((await p.add('--provider', 'ses')).config).toContain(
      flat(`mail: { provider: 'ses', options: {}, ${SENDER} }`),
    );
    const before = p.read('setu.config.ts');
    await p.add('--provider', 'smtp');
    expect(p.read('setu.config.ts')).toBe(before);
  });

  it('writes nothing and asks for nothing when the same command runs again', async () => {
    for (const template of ['rest', 'full-stack']) {
      const p = await project(template);
      await p.add();
      const before = p.read('setu.config.ts');
      const { text } = await p.add();
      expect(p.read('setu.config.ts')).toBe(before);
      expect(text).toContain('@setu-ts/mail-plugin is already installed');
      expect(text).not.toContain('MAIL_FROM');
      expect(text).not.toContain('MailPlugin(');
    }
  });
});

describe('a mail registration the developer wrote', () => {
  // The options, and whether the CLI can see that they name no sender.
  it.each([
    ["{ provider: 'log' }", true],
    ["{ provider: 'log', defaults: {} }", true],
    ["{ provider: 'log', logging: { recipients: false }, }", true],
    ["{ provider: 'log', defaults: { from: 'shop@example.com' } }", false],
    ["{ provider: 'log', defaults }", false],
    ['{ ...mailOptions }', false],
    ['mailOptions', false],
  ])('%s is kept; missing sender reported: %s', async (options, reported) => {
    const p = await project();
    await p.register(`MailPlugin(${options})`);
    const before = p.read('setu.config.ts');
    const { text } = await p.add();
    expect(p.read('setu.config.ts')).toBe(before);
    expect(text.includes('has no sender')).toBe(reported);
    expect(p.read('.env').includes('MAIL_FROM')).toBe(reported);
    if (reported) expect(text).toContain(SENDER);
  });
});

describe('keeping tests off the provider', () => {
  const OVERRIDE =
    "createTestApp({ app: await createApp(), without: ['mail-plugin'], overrides: [MailPlugin({ defaults: { from: 'no-reply@example.com' } })] })";

  for (const template of ['rest', 'full-stack']) {
    it(`prints the SES credentials and the test edit on ${template}`, async () => {
      const p = await project(template);
      const { text } = await p.add('--provider', 'ses');
      expect(p.fs.has('/work/shop/test/support/app.ts')).toBe(true);
      expect(text).toContain('SES needs AWS credentials and a region');
      expect(text).toContain(OVERRIDE);
    });
  }

  it('prints neither when the SES call was not written', async () => {
    const workers = await project('rest', 'cloudflare-workers');
    const printed = (await workers.add('--provider', 'ses')).text;
    expect(printed).toContain("MailPlugin({ provider: 'ses'");
    expect(printed).not.toContain('createTestApp');

    const p = await project();
    await p.register("MailPlugin({ provider: 'log', defaults: { from: 'shop@example.com' } })");
    expect((await p.add('--provider', 'ses')).text).not.toContain('SES needs AWS credentials');
  });

  it('prints no edit on a full-stack project that has no test support file', async () => {
    const p = await project('full-stack');
    await p.fs.rm('/work/shop/test/support/app.ts');
    expect((await p.add('--provider', 'ses')).text).not.toContain('createTestApp');
  });
});
