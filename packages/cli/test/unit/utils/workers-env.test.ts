import { describe, expect, it } from 'vitest';
import { readWorkersEnv, readWranglerEnv } from '../../../src/utils/workers-env.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

/** Each form `wrangler` documents, with the bindings and variables it declares. */
const DECLARED: readonly (readonly [
  label: string,
  source: string,
  bindings: readonly string[],
  variables?: Readonly<Record<string, string>>,
])[] = [
  ['a table array', '[[kv_namespaces]]\nbinding = "CACHE"\nid = "x"\n', ['CACHE']],
  ['a single-quoted name', "[[d1_databases]]\nbinding = 'DB'\n", ['DB']],
  ['an inline table', 'r2_buckets = [{ binding = "FILES", bucket_name = "b" }]\n', ['FILES']],
  ['a queue producer', '[[queues.producers]]\nqueue = "jobs"\nbinding = "JOBS"\n', ['JOBS']],
  [
    'a Durable Object table',
    '[[durable_objects.bindings]]\nname = "ROOMS"\nclass_name = "Room"\n',
    ['ROOMS'],
  ],
  [
    'Durable Objects in an inline array over several lines',
    '[durable_objects]\nbindings = [\n  { name = "A", class_name = "X" },\n  { name = "B", class_name = "Y" }\n]\nname = "not one"\n',
    ['A', 'B'],
  ],
  [
    'Durable Objects under a dotted key',
    'durable_objects.bindings = [{ name = "A", class_name = "X" }]\nname = "worker"\n',
    ['A'],
  ],
  [
    'text variables',
    '[vars]\nLEVEL = "info" # comment\n"QUOTED" = \'a # b\'\nCOUNT = 3\nBAD = "\\q"\n',
    [],
    { LEVEL: 'info', QUOTED: 'a # b' },
  ],
  ['Windows line ends', '[[kv_namespaces]]\r\nbinding = "CACHE"\r\n', ['CACHE']],
  ['a comment', '# binding = "NO"\n[[kv_namespaces]] # binding = "NO"\n', []],
  ['an empty name', '[[kv_namespaces]]\nbinding = ""\n', []],
  [
    'a named environment, which is another deployment',
    '[env.staging.vars]\nA = "1"\n[[env.staging.kv_namespaces]]\nbinding = "S"\n[[kv_namespaces]]\nbinding = "K"\n',
    ['K'],
  ],
  ['the Worker name', 'name = "shop"\nmain = "src/index.ts"\n', []],
];

describe('readWranglerEnv', () => {
  for (const [label, source, bindings, variables] of DECLARED)
    it(`reads ${label}`, () => {
      expect(readWranglerEnv(source)).toEqual({ bindings, variables: variables ?? {} });
    });
});

describe('other spellings of a declaration', () => {
  it.each([
    ['an inline table', 'vars = { A = "x", B = \'y\' } # note', { A: 'x', B: 'y' }],
    ['a dotted key', 'vars.A = "x"', { A: 'x' }],
    ['the text around a multi-line value', '[vars]\nT = """\nF = "no"\n"""\nA = "x"', { A: 'x' }],
  ])('reads %s', (_label, toml, variables) => {
    expect(readWranglerEnv(toml).variables).toEqual(variables);
  });

  it('lists an e-mail binding by its name', () => {
    expect(readWranglerEnv('[[ send_email ]]\nname = "MAIL"').bindings).toEqual(['MAIL']);
  });

  it('reads a long line of spaces quickly', () => {
    const started = performance.now();
    readWranglerEnv(`[${' '.repeat(50_000)}x`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('readWorkersEnv', () => {
  const TOML = '[vars]\nLEVEL = "info"\nKEEP = "x"\n[[kv_namespaces]]\nbinding = "CACHE"\n';

  it('puts .dev.vars over [vars], as wrangler dev does', async () => {
    const fs = createFakeFs({ '/p/wrangler.toml': TOML, '/p/.dev.vars': 'LEVEL=debug\nKEY=1\n' });
    expect(await readWorkersEnv(fs, '/p')).toEqual({
      bindings: ['CACHE'],
      variables: { LEVEL: 'debug', KEEP: 'x', KEY: '1' },
    });
  });

  it('keeps the declared names when .dev.vars is absent or does not parse', async () => {
    const declared = { bindings: ['CACHE'], variables: { LEVEL: 'info', KEEP: 'x' } };
    expect(await readWorkersEnv(createFakeFs({ '/p/wrangler.toml': TOML }), '/p')).toEqual(
      declared,
    );
    const broken = createFakeFs({ '/p/wrangler.toml': TOML, '/p/.dev.vars': 'KEY="open\n' });
    expect(await readWorkersEnv(broken, '/p')).toEqual(declared);
  });

  it('declares nothing for a project without wrangler.toml', async () => {
    expect(await readWorkersEnv(createFakeFs({ '/p/.dev.vars': 'A=1\n' }), '/p')).toEqual({
      bindings: [],
      variables: {},
    });
  });
});
