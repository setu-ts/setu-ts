/* eslint-disable require-await -- test fixture mirrors async ioredis signatures */
/**
 * Fake ioredis client for testing RedisStore without a real Redis server.
 *
 * Records all calls so that tests can assert exactly what commands were
 * issued. Honors the structural `IRedisClient` shape (get/set/del/exists/
 * scan/quit) that RedisStore validates against.
 *
 * @module
 */
import type { IRedisClient } from '../../src/interfaces/index.ts';

/** A single recorded call to the fake Redis client. */
export interface FakeCall {
  /** Method name (`'get'`, `'set'`, `'del'`, `'exists'`, `'scan'`, `'quit'`). */
  method: string;
  /** Arguments passed to the method. */
  args: unknown[];
}

/** Options for the fake client. */
export interface FakeIoredisOptions {
  /** Pre-populated key-value pairs (stored as JSON strings). */
  initialData?: Record<string, unknown>;
  /** Whether `connect()` should succeed (default `true`). */
  connectSucceeds?: boolean;
  /** Whether `ping()` should succeed (default `true`). `false` simulates an outage. */
  pingSucceeds?: boolean;
  /** The client's connection state, as ioredis reports it; absent on other clients. */
  status?: string;
  /** ioredis's own `keyPrefix`: put before every key but not into SCAN patterns or results. */
  keyPrefix?: string;
  /** How many keys one SCAN looks at (default: all). */
  scanPage?: number;
}

/**
 * Create a fake ioredis client that records calls and supports basic GET/
 * SET/DEL/EXISTS/SCAN operations.
 *
 * @param opts - Optional pre-populated data and behavior flags
 * @returns A fake client and helper to inspect recorded calls
 */
export function createFakeIoredis(opts?: FakeIoredisOptions): {
  client: IRedisClient;
  calls: FakeCall[];
  data: Map<string, string>;
  resetCalls(): void;
} {
  const calls: FakeCall[] = [];
  const data = new Map<string, string>();

  if (opts?.initialData) {
    for (const [key, value] of Object.entries(opts.initialData)) {
      data.set(key, JSON.stringify(value));
    }
  }

  const pingSucceeds = opts?.pingSucceeds ?? true;
  let scanned: string[] = [];
  const own = (key: string): string => `${opts?.keyPrefix ?? ''}${key}`;

  const client: IRedisClient = {
    ...(opts?.status === undefined ? {} : { status: opts.status }),
    ...(opts?.keyPrefix === undefined ? {} : { options: { keyPrefix: opts.keyPrefix } }),

    async ping(): Promise<string> {
      calls.push({ method: 'ping', args: [] });
      if (!pingSucceeds) {
        throw new Error('PING failed');
      }
      return 'PONG';
    },

    async get(key: string): Promise<string | null> {
      calls.push({ method: 'get', args: [key] });
      const val = data.get(own(key));
      return val === undefined ? null : val;
    },

    async set(
      key: string,
      value: string,
      ttlMode?: 'EX' | 'PX',
      ttlSeconds?: number,
    ): Promise<string | null> {
      calls.push({ method: 'set', args: [key, value, ttlMode, ttlSeconds] });
      data.set(own(key), value);
      return 'OK';
    },

    async del(...keys: string[]): Promise<number> {
      calls.push({ method: 'del', args: keys });
      let removed = 0;
      for (const key of keys) {
        if (data.delete(own(key))) {
          removed++;
        }
      }
      return removed;
    },

    async exists(key: string): Promise<number> {
      calls.push({ method: 'exists', args: [key] });
      return data.has(own(key)) ? 1 : 0;
    },

    async scan(cursor: string, matcher: 'MATCH', pattern: string): Promise<[string, string[]]> {
      calls.push({ method: 'scan', args: [cursor, matcher, pattern] });
      // Like Redis, a later page never misses a key because an earlier one was deleted.
      if (cursor === '0') scanned = [...data.keys()];
      const from = Number(cursor);
      const to = from + (opts?.scanPage ?? Infinity);
      const page = scanned.slice(from, to).filter((key) => data.has(key) && matches(pattern, key));
      return [to >= scanned.length ? '0' : String(to), page];
    },

    async quit(): Promise<void> {
      calls.push({ method: 'quit', args: [] });
    },

    async connect(): Promise<void> {
      calls.push({ method: 'connect', args: [] });
      if (opts?.connectSucceeds === false) {
        throw new Error('Fake Redis connection refused');
      }
    },
  };

  return {
    client,
    calls,
    data,
    resetCalls(): void {
      calls.length = 0;
    },
  };
}

/** Redis glob matching: `*`, `?`, `[…]`, and `\\` before a literal character. */
function matches(pattern: string, key: string): boolean {
  const source = pattern.replace(
    /\\(.)|\[([^\]]*)\]|([*?])|([^\\])/gs,
    (_, literal, set, wild, char) => {
      if (set !== undefined) return `[${String(set)}]`;
      if (wild !== undefined) return wild === '*' ? '[^]*' : '[^]';
      return String(literal ?? char).replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
    },
  );
  return new RegExp(`^${source}$`).test(key);
}
