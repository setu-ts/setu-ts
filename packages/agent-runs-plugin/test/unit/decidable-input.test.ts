import { describe, expect, it, vi } from 'vitest';
import { jsonSchema } from 'ai';
import { failureLogger, harness, definition, fakeAi, MESSAGES } from '../fixtures/harness.ts';
import type { AgentRunDefinition } from '../../src/index.ts';
import { isPlainInput } from '../../src/approvals/approvals.ts';

const REPLY = {
  messages: [
    {
      role: 'assistant' as const,
      content: [
        { type: 'tool-call' as const, toolCallId: 'c', toolName: 'act', input: { raw: '5' } },
      ],
    },
  ],
  finishReason: 'tool-calls',
  usage: {},
};
class Money {
  amount = 5;
}
const cycle: Record<string, unknown> = {};
cycle.self = cycle;
const shared = { a: 1 };

/** Every kind of value a schema can give, and whether an approval can show it. */
const VALUES: readonly (readonly [label: string, value: unknown, shown: boolean])[] = [
  ['text', 'a', true],
  ['a finite number', 1.5, true],
  ['a boolean', false, true],
  ['null', null, true],
  ['a plain object', { a: { b: [1, 'x', null] } }, true],
  ['an object without a prototype', Object.assign(Object.create(null), { a: 1 }), true],
  ['a copy from structuredClone', structuredClone({ a: [1] }), true],
  ['a date', { at: new Date(0) }, true],
  ['an undefined property', { a: 1, b: undefined }, true],
  ['one object in two places', { x: shared, y: shared }, true],
  ['a list with a property', { a: Object.assign([1], { total: 900 }) }, false],
  ['a list with a hole and a property', { a: Object.assign(Array(1), { total: 9 }) }, false],
  ['a list with its own toJSON', { a: Object.assign([9], { toJSON: () => [1] }) }, false],
  ['a list with a getter', { a: Object.defineProperty([1], 0, { get: () => 1, enumerable: true }) }, false], // prettier-ignore
  ['a list of a subclass', { a: new (class extends Array<number> {})(1, 2) }, false],
  ['a match of a pattern', 'pay-900'.match(/(?<to>\w+)-\d+/), false],
  ['a date with a property', { at: Object.assign(new Date(0), { zone: 'x' }) }, false],
  ['a date of a subclass', { at: new (class extends Date {})(0) }, false],
  ['a BigInt', { a: 5n }, false],
  ['a Map', { a: new Map([['k', 1]]) }, false],
  ['a Set', { a: new Set([1]) }, false],
  ['a class instance', { a: new Money() }, false],
  ['an object that inherits its values', Object.create({ a: 1 }), false],
  ['NaN', { a: NaN }, false],
  ['Infinity', { a: Infinity }, false],
  ['-Infinity', { a: -Infinity }, false],
  ['an invalid date', { at: new Date(NaN) }, false],
  ['undefined in a list', { a: [undefined] }, false],
  ['a hole in a list', { a: Array(1) }, false],
  ['no value', undefined, false],
  ['a function', { a: () => 1 }, false],
  ['a symbol', { a: Symbol('s') }, false],
  ['text with U+0000', { a: 'mal\0lory' }, false],
  ['a key with U+0000', { 'to\0': 'mallory' }, false],
  ['half of a surrogate pair', { a: 'x\ud83d' }, false],
  ['an emoji', { '👍': '👍' }, true],
  ['a symbol key', { [Symbol('s')]: 1 }, false],
  ['a hidden property', Object.defineProperty({}, 'a', { value: 1 }), false],
  ['a getter', { get a(): number { return 1; } }, false], // prettier-ignore
  ['a cycle', cycle, false],
];

/** Every way in which something decides about a tool's calls, and the two in which nothing does. */
const DECIDERS: readonly (readonly [
  label: string,
  build: (ask: () => boolean) => { own?: unknown; tools?: Record<string, unknown> },
  decides: boolean,
])[] = [
  ['approval.tools: true', () => ({ tools: { act: true } }), true],
  ['a function in approval.tools', (ask) => ({ tools: { act: ask } }), true],
  ['needsApproval: true', () => ({ own: true }), true],
  ['a needsApproval function', (ask) => ({ own: ask }), true],
  ['needsApproval: false', () => ({ own: false }), false],
  ['no policy', () => ({}), false],
];

async function run(value: unknown, build: (typeof DECIDERS)[number][1]) {
  const ask = vi.fn(() => true);
  const execute = vi.fn(() => 'ran');
  const { own, tools } = build(ask);
  const h = await harness(
    definition({
      maxSteps: 1,
      tools: {
        act: {
          inputSchema: jsonSchema({}, { validate: () => ({ success: true, value }) }),
          ...(own === undefined ? {} : { needsApproval: own }),
          execute,
        },
      } as unknown as NonNullable<AgentRunDefinition['tools']>,
      ...(tools === undefined ? {} : { approval: { tools: tools as never } }),
    }),
    fakeAi([REPLY]),
  );
  const logger = failureLogger();
  Object.assign(h.deps, { logger });
  const { runId } = await h.service.start(h.ctx(), 'demo', { messages: MESSAGES });
  await h.settle();
  const row = (await h.store.get(runId))!;
  const text = JSON.stringify(await h.store.entries(row));
  const approvals = await h.store.approvals(runId);
  await h.close();
  return { ask, execute, logger, row, text, approvals };
}

describe('a tool value that a decision needs', () => {
  it.each(VALUES)('%s: isPlainInput', (_label, value, shown) => {
    expect(isPlainInput(value)).toBe(shown);
  });

  it.each(VALUES)('%s: the run waits only when it can be shown', async (_label, value, shown) => {
    const result = await run(value, () => ({ tools: { act: true } }));
    expect(result.execute).not.toHaveBeenCalled();
    expect(result.row.status).toBe(shown ? 'waiting' : 'completed');
    expect(result.approvals).toHaveLength(shown ? 1 : 0);
    if (shown) return;
    expect(result.text).toContain('Agent tool failed.');
    expect(result.logger.warn).toHaveBeenCalledWith('Agent tool failed.', {
      definition: 'demo',
      tool: 'act',
      error: 'ApprovalInputNotPlainError',
    });
  });

  it.each(DECIDERS)('%s: nobody is asked about a BigInt', async (_label, build, decides) => {
    const result = await run({ a: 5n }, build);
    expect(result.ask).not.toHaveBeenCalled();
    expect(result.execute).toHaveBeenCalledTimes(decides ? 0 : 1);
    expect(result.row.status).toBe('completed');
  });
});
