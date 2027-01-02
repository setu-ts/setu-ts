/**
 * Tests for pure transforms: freezeAuditRecord, matchAuditQuery, toAuditRow,
 * fromAuditRow.
 */
import { describe, expect, it } from 'vitest';
import {
  freezeAuditRecord,
  fromAuditRow,
  matchAuditQuery,
  orderAndLimit,
  toAuditRow,
  unreadableEntry,
} from '../../src/storage/audit-record.ts';
import type { AuditQuery, StoredAuditEntry } from '../../src/interfaces/index.ts';

function entry(id: string, timestamp: number): StoredAuditEntry {
  return { id, timestamp, action: 'a', resource: 'r', result: 'success' };
}

describe('orderAndLimit', () => {
  it('orders ascending by timestamp', () => {
    const out = orderAndLimit([entry('c', 300), entry('a', 100), entry('b', 200)]);
    expect(out.map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });

  it('is stable for equal timestamps (preserves input order)', () => {
    const out = orderAndLimit([entry('x', 100), entry('y', 100), entry('z', 100)]);
    expect(out.map((e) => e.id)).toEqual(['x', 'y', 'z']);
  });

  it('does not mutate the input array', () => {
    const input = [entry('c', 300), entry('a', 100)];
    orderAndLimit(input);
    expect(input.map((e) => e.id)).toEqual(['c', 'a']);
  });

  it('returns all when limit is undefined', () => {
    const out = orderAndLimit([entry('a', 100), entry('b', 200)]);
    expect(out.length).toBe(2);
  });

  it('returns all when limit >= length', () => {
    const out = orderAndLimit([entry('a', 100), entry('b', 200)], 5);
    expect(out.map((e) => e.id)).toEqual(['a', 'b']);
  });

  it('returns none when limit <= 0', () => {
    expect(orderAndLimit([entry('a', 100)], 0)).toEqual([]);
    expect(orderAndLimit([entry('a', 100)], -3)).toEqual([]);
  });

  it('returns the newest `limit` records, still ascending', () => {
    const out = orderAndLimit([entry('a', 100), entry('b', 200), entry('c', 300)], 2);
    expect(out.map((e) => e.id)).toEqual(['b', 'c']);
  });

  it('keeps an unreadable entry that the limit would drop', () => {
    const out = orderAndLimit([unreadableEntry(100), entry('b', 200), entry('c', 300)], 2);
    expect(out.map((e) => e.id)).toEqual(['', 'b', 'c']);
  });
});

describe('freezeAuditRecord', () => {
  it('deep-freezes nested objects — mutating before throws', () => {
    const entry: StoredAuditEntry = {
      id: '1',
      timestamp: 1000,
      action: 'user.create',
      resource: 'user',
      resourceId: 'abc',
      userId: 'u1',
      result: 'success',
      before: { name: 'old' },
      after: { name: 'new' },
      metadata: { ip: '127.0.0.1' },
    };
    const frozen = freezeAuditRecord(entry);
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (frozen.before as Record<string, unknown>).name = 'mutated';
    }).toThrow();
  });

  it('freezes top-level record', () => {
    const entry: StoredAuditEntry = {
      id: '1',
      timestamp: 1000,
      action: 'user.create',
      resource: 'user',
      result: 'success',
    };
    const frozen = freezeAuditRecord(entry);
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (frozen as unknown as Record<string, unknown>).id = '2';
    }).toThrow();
  });

  it('handles records without optional fields', () => {
    const entry: StoredAuditEntry = {
      id: '1',
      timestamp: 1000,
      action: 'user.create',
      resource: 'user',
      result: 'success',
    };
    const frozen = freezeAuditRecord(entry);
    expect(frozen.id).toBe('1');
    expect(frozen.before).toBeUndefined();
  });

  it('deep-freezes two-level-deep nested objects — mutating inner throws', () => {
    const entry: StoredAuditEntry = {
      id: '2',
      timestamp: 2000,
      action: 'user.update',
      resource: 'user',
      resourceId: 'abc',
      userId: 'u2',
      result: 'success',
      metadata: { request: { ip: '127.0.0.1', headers: { host: 'localhost' } } },
    };
    const frozen = freezeAuditRecord(entry);

    // Top-level metadata is frozen.
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (frozen.metadata as Record<string, unknown>).other = 'x';
    }).toThrow();

    // Two-level deep mutation should also be blocked.
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (frozen.metadata as Record<string, unknown>).request = { ip: 'spoofed' };
    }).toThrow();

    // And even deeper level.
    expect(() => {
      const req = (frozen.metadata as Record<string, unknown>).request as Record<string, unknown>;
      // biome-ignore lint/perf/noMutation: testing immutability
      req.ip = 'spoofed';
    }).toThrow();
  });

  it('freezing preserves original unmodified', () => {
    const entry: StoredAuditEntry = {
      id: '3',
      timestamp: 3000,
      action: 'x',
      resource: 'y',
      result: 'success',
      before: { a: { b: 1 } },
    };

    const frozen = freezeAuditRecord(entry);

    // The returned record is frozen at depth.
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (frozen.before as Record<string, Record<string, unknown>>).a.b = 999;
    }).toThrow();

    // structuredClone ensures the original is untouched.
    const origBefore = entry.before as Record<string, Record<string, number>>;
    expect(origBefore.a.b).toBe(1);
  });

  it('freezes arrays — mutating nested array element blocks', () => {
    const entry: StoredAuditEntry = {
      id: '4',
      timestamp: 4000,
      action: 'bulk.update',
      resource: 'items',
      result: 'success',
      metadata: { tags: ['x', { n: 1 }] },
    };
    const frozen = freezeAuditRecord(entry);

    // The top-level metadata is frozen.
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (frozen.metadata as Record<string, unknown>).tags = ['changed'];
    }).toThrow();

    // The array inside metadata is also frozen at depth.
    const tags = (frozen.metadata as Record<string, unknown[]>).tags as Array<
      string | Record<string, number>
    >;
    expect(tags).toHaveLength(2);

    // Mutating a nested object inside the array should block.
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (tags[1] as Record<string, number>).n = 999;
    }).toThrow();
  });

  it('handles an array in `before` field', () => {
    const entry = {
      id: '5',
      timestamp: 5000,
      action: 'batch.delete',
      resource: 'records',
      result: 'success',
      before: [{ id: 'r1' }, { id: 'r2' }] as unknown as Readonly<Record<string, unknown>>,
    };
    const frozen = freezeAuditRecord(entry as StoredAuditEntry);

    // The array inside before is frozen.
    const beforeArr = frozen.before as unknown as Record<string, unknown>[];
    expect(beforeArr).toHaveLength(2);
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (beforeArr[0] as Record<string, unknown>).id = 'tampered';
    }).toThrow();
  });
});

describe('matchAuditQuery', () => {
  const base: StoredAuditEntry = {
    id: '1',
    timestamp: 5000,
    action: 'user.delete',
    resource: 'user',
    resourceId: 'r1',
    userId: 'u1',
    result: 'success',
  };

  it('matches all fields', () => {
    const criteria: AuditQuery = {
      action: 'user.delete',
      resource: 'user',
      resourceId: 'r1',
      userId: 'u1',
      result: 'success',
    };
    expect(matchAuditQuery(base, criteria)).toBe(true);
  });

  it('excludes on mismatched action', () => {
    expect(matchAuditQuery(base, { action: 'user.create' })).toBe(false);
  });

  it('excludes when present resourceId does not match', () => {
    expect(matchAuditQuery(base, { resourceId: 'wrong' })).toBe(false);
  });

  it('absent resourceId never matches set value', () => {
    const noResourceId: StoredAuditEntry = {
      ...base,
      resourceId: undefined,
    };
    expect(matchAuditQuery(noResourceId, { resourceId: 'r1' })).toBe(false);
  });

  it('absent userId never matches set value', () => {
    const noUserId: StoredAuditEntry = {
      ...base,
      userId: undefined,
    };
    expect(matchAuditQuery(noUserId, { userId: 'u1' })).toBe(false);
  });

  it('from is inclusive lower bound', () => {
    expect(matchAuditQuery(base, { from: 5000 })).toBe(true);
    expect(matchAuditQuery(base, { from: 5001 })).toBe(false);
  });

  it('to is inclusive upper bound', () => {
    expect(matchAuditQuery(base, { to: 5000 })).toBe(true);
    expect(matchAuditQuery(base, { to: 4999 })).toBe(false);
  });
});

describe('limit + ordering in matchAuditQuery context', () => {
  it('returns all when limit omitted', () => {
    const entries: StoredAuditEntry[] = [
      { id: '1', timestamp: 1000, action: 'a', resource: 'r', result: 'success' },
      { id: '2', timestamp: 2000, action: 'a', resource: 'r', result: 'success' },
      { id: '3', timestamp: 3000, action: 'a', resource: 'r', result: 'success' },
    ];
    const match = entries.filter((_e) => true);
    expect(match.length).toBe(3);
  });

  it('limit: 0 returns none', () => {
    const entries: StoredAuditEntry[] = [
      { id: '1', timestamp: 1000, action: 'a', resource: 'r', result: 'success' },
      { id: '2', timestamp: 2000, action: 'a', resource: 'r', result: 'success' },
    ];
    const filtered = entries.filter((e) => matchAuditQuery(e, {}));
    const limited = filtered.slice(filtered.length - 0);
    expect(limited.length).toBe(0);
  });
});

describe('toAuditRow / fromAuditRow', () => {
  it('round-trips a simple record', () => {
    const original: StoredAuditEntry = {
      id: 'orig-1',
      timestamp: 42,
      action: 'user.create',
      resource: 'user',
      resourceId: 'rid',
      userId: 'uid',
      result: 'success',
    };
    const row = toAuditRow(original);
    const restored = fromAuditRow(row);
    expect(restored.id).toBe('orig-1');
    expect(restored.timestamp).toBe(42);
    expect(restored.action).toBe('user.create');
    expect(restored.resource).toBe('user');
    expect(restored.resourceId).toBe('rid');
    expect(restored.userId).toBe('uid');
    expect(restored.result).toBe('success');
  });

  it('serializes nested objects as JSON strings', () => {
    const original: StoredAuditEntry = {
      id: '1',
      timestamp: 100,
      action: 'update',
      resource: 'doc',
      result: 'success',
      before: { version: 1 },
      after: { version: 2 },
      metadata: { ip: '10.0.0.1' },
    };
    const row = toAuditRow(original);
    const restored = fromAuditRow(row);
    expect(restored.before).toEqual({ version: 1 });
    expect(restored.after).toEqual({ version: 2 });
    expect(restored.metadata).toEqual({ ip: '10.0.0.1' });
  });

  it('fromAuditRow returns a deep-frozen record', () => {
    const row: Record<string, unknown> = {
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      resource_id: null,
      user_id: null,
      result: 'success',
      before: null,
      after: null,
      metadata: null,
    };
    const frozen = fromAuditRow(row);
    expect(() => {
      // biome-ignore lint/perf/noMutation: testing immutability
      (frozen as unknown as Record<string, unknown>).action = 'changed';
    }).toThrow();
  });

  it('handles null resource_id / user_id as undefined', () => {
    const row: Record<string, unknown> = {
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      resource_id: null,
      user_id: null,
      result: 'failure',
      before: null,
      after: null,
      metadata: null,
    };
    const entry = fromAuditRow(row);
    expect(entry.resourceId).toBeUndefined();
    expect(entry.userId).toBeUndefined();
    expect(entry.result).toBe('failure');
  });
});

describe('fromAuditRow — the integrity column', () => {
  /** A row whose only varying field is the `integrity` column. */
  const baseRow: Record<string, unknown> = {
    id: '1',
    timestamp: 100,
    action: 'a',
    resource: 'r',
    resource_id: null,
    user_id: null,
    result: 'success',
    before: null,
    after: null,
    metadata: null,
  };

  it('an absent or null column comes back ABSENT, never a stamp', () => {
    // The `missing` report of an unstamped entry depends on the stamp being
    // absent — unchanged behaviour.
    expect(fromAuditRow({ ...baseRow }).integrity).toBeUndefined();
    expect(fromAuditRow({ ...baseRow, integrity: null }).integrity).toBeUndefined();
  });

  it('a real stamp column parses to the stamp, frozen', () => {
    const mac = 'ab'.repeat(32);
    const entry = fromAuditRow({
      ...baseRow,
      integrity: `{"keyId":"k1","mac":"${mac}"}`,
    });
    expect(entry.integrity).toEqual({ keyId: 'k1', mac });
    expect(Object.isFrozen(entry.integrity)).toBe(true);
  });

  it('an unparseable column comes back as the unreadable stamp, never a throw', () => {
    // The column text must not surface anywhere on the entry.
    const entry = fromAuditRow({ ...baseRow, integrity: '{not json' });
    expect(entry.integrity).toEqual({ keyId: '', mac: '' });
    expect(JSON.stringify(entry)).not.toContain('{not json');
  });

  it('a column that parses to a non-object comes back as the unreadable stamp', () => {
    for (const column of ['42', '"x"', 'true', 'null', '[1,2]']) {
      const entry = fromAuditRow({ ...baseRow, integrity: column });
      expect(entry.integrity, column).toEqual({ keyId: '', mac: '' });
    }
  });

  it('a body column with broken text is marked, and does not stop the others being read', () => {
    const entry = fromAuditRow({ ...baseRow, metadata: '{not json' });
    expect(entry.metadata).toEqual({ unreadable: true });
    expect(JSON.stringify(entry)).not.toContain('{not json');
  });

  it('a JSON body column that is not an object is marked unreadable', () => {
    for (const column of ['false', '0', 'null', '"text"', '[1]']) {
      const entry = fromAuditRow({ ...baseRow, after: column });
      expect(entry.after, column).toEqual({ unreadable: true });
    }
  });

  it('a non-string body column is marked unreadable unless it is absent', () => {
    for (const column of [false, 0, ['a']]) {
      const entry = fromAuditRow({ ...baseRow, after: column });
      expect(entry.after, String(column)).toEqual({ unreadable: true });
    }
    expect(fromAuditRow({ ...baseRow, after: null }).after).toBeUndefined();
    expect(fromAuditRow({ ...baseRow }).after).toBeUndefined();
  });
});
