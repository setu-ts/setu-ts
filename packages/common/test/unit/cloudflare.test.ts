import { describe, expect, it } from 'vitest';

import { splitWorkerEnv } from '../../src/index.ts';

/**
 * One row of the value table: what lands in `vars`, what lands in `bindings`.
 *
 * The table is data on purpose — every value kind the partition distinguishes
 * is one row, so an unhandled kind fails exactly one assertion instead of
 * hiding inside a scenario.
 */
const CASES: readonly {
  readonly name: string;
  readonly value: unknown;
  readonly vars: readonly string[];
  readonly bindings: boolean;
}[] = [
  { name: 'a string', value: 'secret', vars: ['secret'], bindings: false },
  { name: 'an empty string', value: '', vars: [''], bindings: false },
  { name: 'a finite number', value: 8787, vars: ['8787'], bindings: false },
  { name: 'a zero', value: 0, vars: ['0'], bindings: false },
  { name: 'a negative number', value: -1.5, vars: ['-1.5'], bindings: false },
  { name: 'NaN', value: Number.NaN, vars: [], bindings: false },
  { name: 'Infinity', value: Number.POSITIVE_INFINITY, vars: [], bindings: false },
  { name: 'true', value: true, vars: ['true'], bindings: false },
  { name: 'false', value: false, vars: ['false'], bindings: false },
  {
    name: 'a plain object',
    value: { body: 1000 },
    vars: ['{"body":1000}'],
    bindings: true,
  },
  { name: 'an empty plain object', value: {}, vars: ['{}'], bindings: true },
  {
    name: 'a null-prototype object',
    value: Object.assign(Object.create(null), { a: 1 }),
    vars: ['{"a":1}'],
    bindings: true,
  },
  { name: 'an array', value: ['a', 1], vars: ['["a",1]'], bindings: true },
  { name: 'an empty array', value: [], vars: ['[]'], bindings: true },
  { name: 'a class instance', value: new Date(0), vars: [], bindings: true },
  { name: 'a Map', value: new Map(), vars: [], bindings: true },
  { name: 'null', value: null, vars: [], bindings: false },
  { name: 'undefined', value: undefined, vars: [], bindings: false },
  { name: 'a function', value: (): void => {}, vars: [], bindings: false },
];

describe('splitWorkerEnv', () => {
  it('separates string variables from object bindings', () => {
    const kv = { get: () => {} };
    const bucket = { head: () => {} };

    const { vars, bindings } = splitWorkerEnv({
      API_KEY: 'secret',
      REGION: 'weur',
      CACHE_KV: kv,
      UPLOADS: bucket,
    });

    expect(vars).toEqual({ API_KEY: 'secret', REGION: 'weur' });
    expect(bindings).toEqual({ CACHE_KV: kv, UPLOADS: bucket });
  });

  it.each(CASES)('places $name as expected', ({ name, value, vars, bindings }) => {
    const halves = splitWorkerEnv({ ENTRY: value });
    expect(Object.values(halves.vars), name).toEqual(vars);
    expect(Object.keys(halves.bindings).length === 1, name).toBe(bindings);
    if (bindings) expect(halves.bindings['ENTRY']).toBe(value);
  });

  it('never lets a binding reach the string half', () => {
    const { vars } = splitWorkerEnv({ CACHE_KV: { get: () => {} } });
    // The defect this function exists to prevent: a config reader iterating
    // `env` and seeing '[object Object]'.
    expect(vars).toEqual({});
    expect(Object.values(vars)).not.toContain('[object Object]');
  });

  it('keeps an empty string, which is a legitimate variable value', () => {
    expect(splitWorkerEnv({ FLAG: '' }).vars).toEqual({ FLAG: '' });
  });

  it('keeps a real binding out of vars while its plain neighbours carry JSON', () => {
    const kv = { get: () => {} };
    const { vars, bindings } = splitWorkerEnv({ CACHE_KV: kv, LIMITS: { body: 1 } });
    expect(vars).toEqual({ LIMITS: '{"body":1}' });
    expect(bindings).toEqual({ CACHE_KV: kv, LIMITS: { body: 1 } });
    expect(bindings['CACHE_KV']).toBe(kv);
  });

  it('keeps a plain object holding a function in bindings alone', () => {
    // JSON would drop the function silently, so the JSON text would round-trip
    // incomplete; the object stays reachable in bindings instead.
    const mixed = { a: 1, run: () => {} };
    const { vars, bindings } = splitWorkerEnv({ MIXED: mixed });
    expect(vars).toEqual({});
    expect(bindings['MIXED']).toBe(mixed);
  });

  it('keeps an array holding a function in bindings alone', () => {
    const steps = [1, () => {}];
    const { vars, bindings } = splitWorkerEnv({ STEPS: steps });
    expect(vars).toEqual({});
    expect(bindings['STEPS']).toBe(steps);
  });

  it('keeps a cyclic plain object in bindings alone', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic['self'] = cyclic;
    const { vars, bindings } = splitWorkerEnv({ CYCLIC: cyclic });
    expect(vars).toEqual({});
    expect(bindings['CYCLIC']).toBe(cyclic);
  });

  it('keeps a plain object holding a BigInt in bindings alone', () => {
    const { vars, bindings } = splitWorkerEnv({ BIG: { n: 1n } });
    expect(vars).toEqual({});
    expect(bindings['BIG']).toEqual({ n: 1n });
  });

  it('returns two empty halves for an empty env', () => {
    expect(splitWorkerEnv({})).toEqual({ vars: {}, bindings: {} });
  });
});
