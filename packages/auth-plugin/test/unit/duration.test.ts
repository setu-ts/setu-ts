/**
 * Tests for duration parsing utility.
 */

import { describe, expect, it, vi } from 'vitest';
import { parseDuration } from '../../src/utils/duration.ts';

describe('parseDuration', () => {
  describe('seconds suffix', () => {
    it('parses "30s" to 30000ms', () => {
      expect(parseDuration('30s')).toBe(30000);
    });

    it('parses "1s" to 1000ms', () => {
      expect(parseDuration('1s')).toBe(1000);
    });
  });

  describe('minutes suffix', () => {
    it('parses "5m" to 300000ms', () => {
      expect(parseDuration('5m')).toBe(300000);
    });

    it('parses "1m" to 60000ms', () => {
      expect(parseDuration('1m')).toBe(60000);
    });
  });

  describe('hours suffix', () => {
    it('parses "1h" to 3600000ms', () => {
      expect(parseDuration('1h')).toBe(3600000);
    });

    it('parses "2h" to 7200000ms', () => {
      expect(parseDuration('2h')).toBe(7200000);
    });
  });

  describe('days suffix', () => {
    it('parses "7d" to 604800000ms', () => {
      expect(parseDuration('7d')).toBe(604800000);
    });

    it('parses "1d" to 86400000ms', () => {
      expect(parseDuration('1d')).toBe(86400000);
    });
  });

  describe('bare integer seconds', () => {
    it('parses "60" to 60000ms', () => {
      expect(parseDuration('60')).toBe(60000);
    });

    it('parses "3600" to 3600000ms', () => {
      expect(parseDuration('3600')).toBe(3600000);
    });
  });

  describe('decimal values', () => {
    it('parses "1.5h" to 5400000ms', () => {
      expect(parseDuration('1.5h')).toBe(5400000);
    });

    it('parses "30.5s" to 30500ms', () => {
      expect(parseDuration('30.5s')).toBe(30500);
    });
  });

  describe('whitespace handling', () => {
    it('trims leading and trailing whitespace', () => {
      expect(parseDuration('  1h  ')).toBe(3600000);
    });
  });

  describe('error cases', () => {
    it('throws on empty string', () => {
      expect(() => parseDuration('')).toThrow('Duration cannot be empty');
    });

    it.each(['0', '0s', '0.0h', 0, -5, Number.NaN, Infinity, `${'9'.repeat(400)}d`])(
      'refuses %s: not a finite time above zero',
      (value) => {
        expect(() => parseDuration(value)).toThrow('finite time above zero');
      },
    );

    it.each([undefined, null, {}, ['1h'], '-5', '1h30m'])(
      'refuses %j with a TypeError',
      (value) => {
        expect(() => parseDuration(value as string)).toThrow(TypeError);
      },
    );

    it('throws on invalid format', () => {
      expect(() => parseDuration('abc')).toThrow('Invalid duration format');
    });

    it('throws on invalid unit', () => {
      expect(() => parseDuration('1x')).toThrow('Invalid duration format');
    });

    it('names the kind of a value that is no text, and reads a refused promise', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const late = new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error('late')), 5);
        });
        expect(() => parseDuration(late as unknown as string)).toThrow(
          'A duration must be text such as "30s", "5m", "1h" or "7d"; received a promise',
        );
        // Nothing here handles the promise: only the refused place may.
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        expect(unhandled).not.toHaveBeenCalled();
        await late.catch(() => undefined);
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });
  });
});
