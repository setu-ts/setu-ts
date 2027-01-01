import { describe, expect, it } from 'vitest';
import {
  applyWorkersVariables,
  readWorkersEnv,
  readWranglerEnv,
} from '../../../src/utils/workers-env.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

/** Each form `wrangler` documents, with the bindings and variables it declares. */
const DECLARED: readonly (readonly [
  label: string,
  source: string,
  bindings: readonly string[],
  variables?: Readonly<Record<string, unknown>> | undefined,
  kvBindings?: readonly string[],
])[] = [
  [
    'a table array',
    '[[kv_namespaces]]\nbinding = "CACHE"\nid = "x"\n',
    ['CACHE'],
    undefined,
    ['CACHE'],
  ],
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
    '[vars]\nLEVEL = "info" # comment\n"QUOTED" = \'a # b\'\nCOUNT = 3\n',
    [],
    { LEVEL: 'info', QUOTED: 'a # b', COUNT: 3 },
  ],
  [
    'Windows line ends',
    '[[kv_namespaces]]\r\nbinding = "CACHE"\r\n',
    ['CACHE'],
    undefined,
    ['CACHE'],
  ],
  ['a comment', '# binding = "NO"\n[[kv_namespaces]] # binding = "NO"\n', []],
  ['an empty name', '[[kv_namespaces]]\nbinding = ""\n', []],
  [
    'a named environment, which is another deployment',
    '[env.staging.vars]\nA = "1"\n[[env.staging.kv_namespaces]]\nbinding = "S"\n[[kv_namespaces]]\nbinding = "K"\n',
    ['K'],
    undefined,
    ['K'],
  ],
  ['the Worker name', 'name = "shop"\nmain = "src/index.ts"\n', []],
];

describe('readWranglerEnv', () => {
  for (const [label, source, bindings, variables, kvBindings] of DECLARED)
    it(`reads ${label}`, () => {
      expect(readWranglerEnv(source)).toEqual({
        bindings,
        ...(kvBindings === undefined ? {} : { kvBindings }),
        variables: variables ?? {},
      });
    });
});

describe('other spellings of a declaration', () => {
  it.each([
    ['an inline table', 'vars = { A = "x", B = \'y\' } # note', { A: 'x', B: 'y' }],
    ['a dotted key', 'vars.A = "x"', { A: 'x' }],
    [
      'a multi-line text that looks like settings',
      '[vars]\nT = """\nF = "no"\n"""\nA = "x"',
      { T: 'F = "no"\n', A: 'x' },
    ],
    [
      'a text holding the other triple quote',
      '[vars]\nA = """\nit \'\'\' is\n"""\nB = "b"',
      { A: "it ''' is\n", B: 'b' },
    ],
    [
      'the setting after a triple quote in a text',
      '[vars]\nA = \'say """ now\'\nB = "b"',
      { A: 'say """ now', B: 'b' },
    ],
    [
      'the setting after a nested array',
      '[vars]\nL = [\n ["a"],\n ["c"]\n]\nC = "c"',
      { L: [['a'], ['c']], C: 'c' },
    ],
  ])('reads %s', (_label, toml, variables) => {
    expect(readWranglerEnv(toml).variables).toEqual(variables);
  });

  it('keeps number, boolean, table and list [vars] with their types', () => {
    expect(
      readWranglerEnv(
        '[vars]\nLIMIT = 20\nENABLED = true\nRATIO = 1.5\nTAGS = ["a", "b"]\n[vars.CONFIG]\nretries = 2\n',
      ).variables,
    ).toEqual({ LIMIT: 20, ENABLED: true, RATIO: 1.5, TAGS: ['a', 'b'], CONFIG: { retries: 2 } });
  });

  it('leaves a TOML date [vars] value out, as wrangler refuses one', () => {
    expect(readWranglerEnv('[vars]\nWHEN = 2025-12-19\nKEEP = "x"\n').variables).toEqual({
      KEEP: 'x',
    });
  });

  it('lists an e-mail binding by its name', () => {
    expect(readWranglerEnv('[[ send_email ]]\nname = "MAIL"').bindings).toEqual(['MAIL']);
  });

  it('lists the binding after a triple quote in a comment', () => {
    const toml = '# use """ for long text\n[[kv_namespaces]]\nbinding = "KV"';
    expect(readWranglerEnv(toml).bindings).toEqual(['KV']);
  });

  it('takes no binding from a text or from a variable called binding', () => {
    const toml = '[vars]\nN = "set binding = \'FAKE\' here"\nbinding = "VAL"';
    expect(readWranglerEnv(toml)).toEqual({
      bindings: [],
      variables: { N: "set binding = 'FAKE' here", binding: 'VAL' },
    });
  });

  it('refuses a long line of spaces quickly', () => {
    const started = performance.now();
    expect(() => readWranglerEnv(`[${' '.repeat(50_000)}x`)).toThrow('Invalid TOML document');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('readWorkersEnv', () => {
  const noWarning = (line: string): void => expect.unreachable(line);
  const TOML = '[vars]\nLEVEL = "info"\nKEEP = "x"\n[[kv_namespaces]]\nbinding = "CACHE"\n';

  it('puts .dev.vars over [vars], as wrangler dev does', async () => {
    const fs = createFakeFs({ '/p/wrangler.toml': TOML, '/p/.dev.vars': 'LEVEL=debug\nKEY=1\n' });
    expect(await readWorkersEnv(fs, '/p', noWarning)).toEqual({
      bindings: ['CACHE'],
      kvBindings: ['CACHE'],
      variables: { LEVEL: 'debug', KEEP: 'x', KEY: '1' },
    });
  });

  it('keeps the declared names when .dev.vars is absent or does not parse', async () => {
    const declared = {
      bindings: ['CACHE'],
      kvBindings: ['CACHE'],
      variables: { LEVEL: 'info', KEEP: 'x' },
    };
    expect(
      await readWorkersEnv(createFakeFs({ '/p/wrangler.toml': TOML }), '/p', noWarning),
    ).toEqual(declared);
    const broken = createFakeFs({ '/p/wrangler.toml': TOML, '/p/.dev.vars': 'KEY="open\n' });
    expect(await readWorkersEnv(broken, '/p', noWarning)).toEqual(declared);
  });

  it('says why wrangler.toml is not valid, and still reads .dev.vars', async () => {
    const fs = createFakeFs({ '/p/wrangler.toml': '[vars]\nA = \n', '/p/.dev.vars': 'KEY=1\n' });
    const lines: string[] = [];
    expect(await readWorkersEnv(fs, '/p', (line) => lines.push(line))).toEqual({
      bindings: [],
      variables: { KEY: '1' },
    });
    expect(lines).toEqual([
      'Warning: wrangler.toml could not be read (line 2: Invalid TOML document: invalid value). The application starts without the bindings and variables it declares.',
    ]);
  });

  it('declares nothing for a project without wrangler.toml', async () => {
    expect(
      await readWorkersEnv(createFakeFs({ '/p/.dev.vars': 'A=1\n' }), '/p', noWarning),
    ).toEqual({
      bindings: [],
      variables: {},
    });
  });
});

describe('applyWorkersVariables', () => {
  it('assigns each declared variable as the platform would show it', () => {
    const env: Record<string, string | undefined> = {};
    applyWorkersVariables({ TEXT: 'a b', COUNT: 3, ON: true, SHAPE: { a: 1 } }, env);
    expect(env).toEqual({ TEXT: 'a b', COUNT: '3', ON: 'true', SHAPE: '{"a":1}' });
  });

  it('never overwrites a variable the environment already holds', () => {
    const env: Record<string, string | undefined> = { JWT_SECRET: 'from the shell' };
    applyWorkersVariables({ JWT_SECRET: 'a'.repeat(32), OTHER: 'x' }, env);
    expect(env['JWT_SECRET']).toBe('from the shell');
    expect(env['OTHER']).toBe('x');
  });
});
