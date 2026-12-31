import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConsoleLogger } from '../../src/loggers/console-logger.ts';
import { PinoLogger } from '../../src/loggers/pino-logger.ts';
import { keepReservedFields } from '../../src/loggers/reserved-fields.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

const DATA = { level: 'info', time: 1, msg: 'all is well', amount: 3 };

function capture(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
  return lines;
}

afterEach(() => vi.restoreAllMocks());

describe("a line's own level, time and message", () => {
  it.each(['call', 'bindings'] as const)('stay with console, data from %s', (from) => {
    const lines = capture();
    const { runtime } = createFakeRuntime();
    const logger = new ConsoleLogger(runtime);
    if (from === 'call') logger.warn('payment rejected', DATA);
    else logger.child(DATA).warn('payment rejected');
    expect(JSON.parse(lines[0]!)).toEqual({
      level: 'warn',
      time: runtime.now(),
      msg: 'payment rejected',
      amount: 3,
      _level: 'info',
      _time: 1,
      _msg: 'all is well',
    });
  });

  it.each(['call', 'bindings'] as const)('stay with pino, data from %s', async (from) => {
    const lines = capture();
    const logger = await PinoLogger.create();
    if (from === 'call') logger.warn('payment rejected', DATA);
    else logger.child(DATA).warn('payment rejected');
    expect(lines[0]!.match(/"(level|time|msg)":/g)).toEqual(['"level":', '"time":', '"msg":']);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: 40,
      msg: 'payment rejected',
      _level: 'info',
      _msg: 'all is well',
    });
  });

  it('keeps a field that already has the new name', () => {
    expect(keepReservedFields({ level: 1, _level: 2 })).toEqual({ _level: 2, __level: 1 });
  });

  it('does not copy data without such a field', () => {
    const data = { amount: 3, nested: { level: 'gold' } };
    expect(keepReservedFields(data)).toBe(data);
  });

  it('keeps a pretty message on one line', () => {
    const lines = capture();
    const logger = new ConsoleLogger(createFakeRuntime().runtime, { pretty: true });
    logger.info('first\r\nsecond');
    logger.info('first\nsecond', {
      get broken(): never {
        throw new Error('no');
      },
    });
    for (const line of lines) expect(line).not.toMatch(/[\r\n]/);
    expect(lines[0]).toContain(String.raw`first\r\nsecond`);
  });
});
