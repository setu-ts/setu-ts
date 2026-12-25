import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/args.ts';
import { runNewCommand } from '../../src/commands/new.ts';
import { resolveNewChoices } from '../../src/commands/new-interactive.ts';
import type { PromptChoice, Prompter } from '../../src/prompt.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';

/** Every flag that can rule an answer out, with values that differ in what they rule out. */
const VALUES: Readonly<Record<string, readonly (string | true)[]>> = {
  runtime: ['node', 'deno', 'bun', 'cloudflare-workers'],
  template: ['rest', 'microservice', 'full-stack'],
  style: ['functional', 'class-based'],
  broker: ['memory', 'redis', 'rabbitmq'],
  queue: ['memory', 'redis', 'rabbitmq', 'sqs'],
  'redis-client': ['ioredis', 'node-redis'],
  logger: ['pino', 'console'],
  devtool: [true],
  'devtool-port': ['4920'],
  workspace: [true],
  'broker-url': ['redis://127.0.0.1:6379'],
};
const FLAGS = Object.entries(VALUES).flatMap(([flag, values]) =>
  values.map((value) => ({ flag, argv: value === true ? [`--${flag}`] : [`--${flag}`, value] })),
);
const SINGLES = [[], ...FLAGS.map(({ argv }) => argv)];
const PAIRS = FLAGS.flatMap((a) =>
  FLAGS.filter((b) => a.flag < b.flag).map((b) => [...a.argv, ...b.argv]),
);

/** Answers with `path`, then with each question's default; reports the menus it was shown. */
async function run(flags: readonly string[], path: readonly string[] = [], name = 'shop') {
  const menus: { question: string; values: string[]; answer: string }[] = [];
  const err = createRecorder();
  const out = createRecorder();
  const ask: Prompter = {
    select: (question: string, choices: readonly PromptChoice[]) => {
      const answer = path[menus.length] ?? choices[0]!.value;
      menus.push({ question, values: choices.map(({ value }) => value), answer });
      return Promise.resolve({ kind: 'answer', value: answer });
    },
  };
  const code = await runNewCommand(parseArgs([name, ...flags, '--dry-run']), {
    fs: createFakeFs(),
    cwd: '/work',
    log: out.sink,
    error: err.sink,
    ask,
    secret: () => 'a'.repeat(64),
    warnAboutAncestorManifest: () => {},
  });
  return { code, menus, err, out };
}

describe('the answers `setu new` offers', () => {
  it('end in a project for every pair of flags, taking every default', async () => {
    const dead: string[] = [];
    let asked = 0;
    for (const flags of PAIRS) {
      const { code, menus, err } = await run(flags);
      if (menus.length > 0) asked++;
      // Refused before the first question, or not at all.
      if (code !== 0 && menus.length > 0) dead.push(`${flags.join(' ')}: ${err.text()}`);
    }
    expect(dead).toEqual([]);
    expect(asked).toBeGreaterThan(100);
  }, 60_000);

  it('end in a project for every answer to every question, beside each single flag', async () => {
    const dead: string[] = [];
    let walked = 0;
    for (const flags of SINGLES) {
      const pending: string[][] = [[]];
      while (pending.length > 0) {
        const path = pending.pop()!;
        const { code, menus, err } = await run(flags, path);
        walked++;
        if (code !== 0 && menus.length > 0)
          dead.push(`${flags.join(' ')} [${menus.map((menu) => menu.answer)}]: ${err.text()}`);
        menus.slice(path.length).forEach((menu, index) => {
          const before = menus.slice(0, path.length + index).map(({ answer }) => answer);
          for (const value of menu.values.slice(1)) pending.push([...before, value]);
        });
      }
    }
    expect(dead).toEqual([]);
    expect(walked).toBeGreaterThan(500);
  }, 120_000);

  it.each([
    [['--broker', 'redis'], 'Template?', ['microservice', 'full-stack']],
    [['--style', 'class-based'], 'Template?', ['rest', 'microservice']],
    [['--broker', 'redis'], 'Runtime?', ['node', 'deno', 'bun']],
    [['--redis-client', 'node-redis', '--template', 'microservice'], 'Message broker?', undefined],
  ])('for %j, %s offers only what the command accepts', async (flags, question, expected) => {
    const { menus } = await run(flags);
    const menu = menus.find((candidate) => candidate.question === question);
    if (expected !== undefined) expect(menu?.values).toEqual(expected);
    // The queue can still be the one on Redis, so every broker stays open.
    else expect(menu!.values.length).toBeGreaterThan(3);
  });

  it('applies a sole remaining answer without asking, and names it', async () => {
    const flags = ['--redis-client', 'node-redis', '--template', 'microservice'];
    const { code, menus, out } = await run(flags, ['node', 'functional', 'nats']);
    expect(code).toBe(0);
    expect(menus.map(({ question }) => question)).not.toContain('Job queue?');
    expect(out.lines).toContain('Job queue? redis');
    const styled = await run(['--style', 'class-based', '--broker', 'redis']);
    expect(styled.menus.map(({ question }) => question)).not.toContain('Template?');
    expect(styled.out.lines).toContain('Template? microservice');
  });

  it('leaves out a runtime the project name does not fit', async () => {
    const { code, menus } = await run([], [], 'a'.repeat(100));
    expect(code).toBe(0);
    expect(menus[0]!.values).toEqual(['node', 'deno', 'bun']);
  });

  it('says why when no answer is accepted', async () => {
    const errors: string[] = [];
    const result = await resolveNewChoices(
      parseArgs(['shop']),
      { select: () => Promise.reject(new Error('must not ask')) },
      () => {},
      () => 'refused for a reason',
      (message) => errors.push(message),
    );
    expect(result).toEqual({ kind: 'refused' });
    expect(errors).toEqual(['refused for a reason']);
  });
});
