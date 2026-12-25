/** The guard every broker puts around its logger. */
import process from 'node:process';
import { describe, expect, it, vi } from 'vitest';
import { guardLogger, writeLogLine } from '../../src/brokers/broker-logger.ts';
import type { BrokerLogger, GuardedLogger } from '../../src/brokers/broker-logger.ts';

const LEVELS = ['error', 'warn', 'info'] as const satisfies readonly (keyof GuardedLogger)[];

/** A logger that keeps its state in a private field, so a detached call throws. */
class RecordingLogger implements BrokerLogger {
  #lines: string[] = [];
  error(message: string): void {
    this.#lines.push(`error:${message}`);
  }
  warn(message: string): void {
    this.#lines.push(`warn:${message}`);
  }
  info(message: string): void {
    this.#lines.push(`info:${message}`);
  }
  get lines(): readonly string[] {
    return this.#lines;
  }
}

describe('guardLogger', () => {
  it('calls each method on the logger itself', () => {
    const logger = new RecordingLogger();
    const guarded = guardLogger(logger)!;
    for (const level of LEVELS) guarded[level]('x');
    expect(logger.lines).toEqual(['error:x', 'warn:x', 'info:x']);
  });

  it('sends a warning to error, and drops info, when the logger has neither', () => {
    const lines: string[] = [];
    const guarded = guardLogger({ error: (message) => lines.push(message) })!;
    guarded.warn('a warning');
    guarded.info('a recovery');
    expect(lines).toEqual(['a warning']);
  });

  it.each(LEVELS)('ignores a logger whose %s throws, or cannot be read', (level) => {
    const throwing = (): never => {
      throw new Error('sink closed');
    };
    expect(() =>
      guardLogger({ error: throwing, warn: throwing, info: throwing })![level]('x'),
    ).not.toThrow();
    const unreadable = Object.defineProperty({ error: throwing }, level, { get: throwing });
    expect(() => guardLogger(unreadable)![level]('x')).not.toThrow();
  });

  it.each(LEVELS)('ignores a logger whose %s is async and rejects', async (level) => {
    // Vitest fails the run on an unhandled rejection; the listener names it here.
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const rejecting = vi.fn(() => Promise.reject(new Error('sink closed')));
      guardLogger({ error: rejecting, warn: rejecting, info: rejecting })![level]('x');
      expect(rejecting).toHaveBeenCalledOnce();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('stays absent without a logger', () => {
    expect(guardLogger(undefined)).toBeUndefined();
  });

  it('ignores a call whose logger cannot be resolved', () => {
    expect(() =>
      writeLogLine(() => {
        throw new Error('service not registered');
      }),
    ).not.toThrow();
  });
});
