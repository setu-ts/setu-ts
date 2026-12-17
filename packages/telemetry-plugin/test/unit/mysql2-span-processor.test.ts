import type { Span } from '@opentelemetry/sdk-trace';
import { describe, expect, it, vi } from 'vitest';
import { mysql2SpanProcessor } from '../../src/instrumentation/mysql2-span-processor.ts';

const scope = { name: '@opentelemetry/instrumentation-mysql2' };

function span(fields: Partial<Span> = {}) {
  const updateName = vi.fn();
  const setStatus = vi.fn();
  const fake = {
    name: "SELECT\n'hunter2'",
    attributes: {},
    instrumentationScope: scope,
    status: { code: 2 },
    updateName,
    setStatus,
    ...fields,
  } as unknown as Span;
  return { fake, updateName, setStatus };
}

describe('mysql2 span processor', () => {
  it.each([
    [{}, 'SELECT'],
    [{ name: '', attributes: { 'db.query.text': '  insert ?' } }, 'INSERT'],
    [{ name: '', attributes: { 'db.query.text': 123 } }, 'mysql'],
    [{ name: '/* no leading word */' }, 'mysql'],
    [{ instrumentationScope: { name: 'other' } }, undefined],
  ] as const)('renames SQL spans with fields %j', (fields, expected) => {
    const { fake, updateName } = span(fields);
    mysql2SpanProcessor(undefined).onStart(fake, {} as never);
    if (expected === undefined) expect(updateName).not.toHaveBeenCalled();
    else expect(updateName).toHaveBeenCalledExactlyOnceWith(expected);
  });

  const syntaxError = "syntax error near 'FRM users WHERE pw = 'hunter2'' at line 1";
  it.each([
    [undefined, scope, { code: 2, message: syntaxError }, 'syntax error near ?'],
    [undefined, scope, { code: 2, message: 'syntax error near "secret"' }, 'syntax error near ?'],
    [undefined, scope, { code: 2, message: 'syntax error near `secret`' }, 'syntax error near ?'],
    [undefined, scope, { code: 2, message: 'connection closed' }, undefined],
    [undefined, scope, { code: 2 }, undefined],
    [undefined, scope, { code: 1, message: syntaxError }, undefined],
    [undefined, { name: 'other' }, { code: 2, message: syntaxError }, undefined],
    [{ maskStatement: false }, scope, { code: 2, message: syntaxError }, undefined],
  ] as const)(
    'filters status with config %j, scope %j and status %j',
    (config, instrumentationScope, status, expected) => {
      const { fake, setStatus } = span({ instrumentationScope, status });
      mysql2SpanProcessor(config).onEnding!(fake);
      if (expected === undefined) expect(setStatus).not.toHaveBeenCalled();
      else expect(setStatus).toHaveBeenCalledExactlyOnceWith({ code: 2, message: expected });
    },
  );

  it('ends without buffering and can be flushed and shut down', async () => {
    const processor = mysql2SpanProcessor(undefined);
    processor.onEnd(span().fake);
    await expect(processor.forceFlush()).resolves.toBeUndefined();
    await expect(processor.shutdown()).resolves.toBeUndefined();
  });
});
