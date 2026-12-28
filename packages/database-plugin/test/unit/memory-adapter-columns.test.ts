/**
 * X12-5 — the default adapter refuses an unknown `select` / `orderBy` column.
 *
 * Memory used to accept both silently: a projection quietly lost the field and
 * a sort quietly returned rows in insertion order. Memory and Drizzle now
 * answer 400 for the same unknown projection or sort column.
 *
 * Only `select` and `orderBy` are checked. A `where` or `filter` on a column no
 * row carries is an ordinary "no row matches" query, and this adapter — which
 * is never given a schema — cannot tell an unknown column from one that is
 * absent everywhere.
 *
 * @module
 */
import { expectUnknownReadField } from '../fixtures/unknown-read-field.ts';
import { describe, expect, it } from 'vitest';
import type { NormalizedQuery } from '@setu-ts/common';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { unknownColumnError } from '../../src/query/query-builder.ts';

function query(partial: Partial<NormalizedQuery> = {}): NormalizedQuery {
  return {
    where: partial.where ?? {},
    orderBy: partial.orderBy ?? {},
    limit: partial.limit ?? -1,
    offset: partial.offset ?? 0,
    select: partial.select ?? [],
    ...(partial.filter === undefined ? {} : { filter: partial.filter }),
  };
}

async function seeded(): Promise<MemoryAdapter> {
  const adapter = new MemoryAdapter();
  await adapter.connect();
  const source = adapter.createDataSource('Product');
  await source.create({ id: 'p1', name: 'Bolt', qty: 3 });
  await source.create({ id: 'p2', name: 'Nut', qty: 1 });
  return adapter;
}

describe('the observed column set', () => {
  it("is the union of every row's keys, not just the first row's", () => {
    // A sparse optional column appears on some rows and not others; treating
    // the first row as authoritative would reject a real column.
    const rows = [{ id: 'a' }, { id: 'b', deletedAt: 1 }];
    expect(unknownColumnError('Product', rows, query({ select: ['deletedAt'] }))).toBeUndefined();
  });

  it('reports every observed column in the diagnostic', () => {
    const rows = [{ id: 'a' }, { id: 'b', deletedAt: 1 }];
    expect(unknownColumnError('Product', rows, query({ select: ['sku'] }))?.cause).toHaveProperty(
      'message',
      expect.stringContaining('Known columns: "deletedAt", "id".'),
    );
  });
});

describe('unknownColumnError', () => {
  it('reports nothing when the query names no select or orderBy field', () => {
    expect(
      unknownColumnError('Product', [{ id: 'p1' }], query({ where: { anything: 1 } })),
    ).toBeUndefined();
  });

  it('reports nothing when every named field is known', () => {
    expect(
      unknownColumnError('Product', [{ id: 'p1' }], query({ select: ['id'] })),
    ).toBeUndefined();
  });

  it('names the rejected field and carries a 400 status', () => {
    const error = unknownColumnError(
      'Product',
      [{ id: 'p1', name: 'Bolt' }],
      query({ select: ['sku'] }),
    );
    expectUnknownReadField(error, '"sku"');
  });

  it('lists the columns it did observe, so the typo is visible', () => {
    const error = unknownColumnError(
      'Product',
      [{ id: 'p1', name: 'Bolt' }],
      query({ orderBy: { nme: 'asc' } }),
    );
    expect(error?.cause).toHaveProperty(
      'message',
      expect.stringContaining('Known columns: "id", "name".'),
    );
  });

  it('returns rather than throws, so a Promise-returning caller can reject', () => {
    // A synchronous throw out of a method typed `Promise<...>` bypasses any
    // caller using `.catch()` — the defect class this repository has shipped
    // more than once, most recently in M52c and M52b.
    let returned: unknown = 'not-called';
    let threw = false;
    try {
      returned = unknownColumnError('Product', [{ id: 'p1' }], query({ select: ['sku'] }));
    } catch {
      threw = true;
    }
    expect(threw).toBe(false);
    expect(returned).toBeInstanceOf(Error);
  });
});

describe('MemoryAdapter column validation', () => {
  it('projects a known column', async () => {
    const adapter = await seeded();
    const rows = await adapter.createDataSource('Product').findAll(query({ select: ['name'] }));
    expect(rows).toEqual([{ name: 'Bolt' }, { name: 'Nut' }]);
  });

  it('refuses an unknown select column instead of dropping it silently', async () => {
    const adapter = await seeded();
    const error: unknown = await adapter
      .createDataSource('Product')
      .findAll(query({ select: ['id', 'sku'] }))
      .catch((error: unknown) => error);
    expectUnknownReadField(error, '"sku"');
  });

  it('orders by a known column', async () => {
    const adapter = await seeded();
    const rows = await adapter
      .createDataSource('Product')
      .findAll(query({ orderBy: { qty: 'asc' } }));
    expect(rows.map((row) => row.id)).toEqual(['p2', 'p1']);
  });

  it('refuses an unknown orderBy column instead of returning rows unordered', async () => {
    const adapter = await seeded();
    const error: unknown = await adapter
      .createDataSource('Product')
      .findAll(query({ orderBy: { sku: 'desc' } }))
      .catch((error: unknown) => error);
    expectUnknownReadField(error, '"sku"');
  });

  it('accepts a column carried by only some rows', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const source = adapter.createDataSource('Product');
    await source.create({ id: 'p1', name: 'Bolt' });
    await source.create({ id: 'p2', name: 'Nut', deletedAt: 12 });
    const rows = await source.findAll(query({ select: ['id', 'deletedAt'] }));
    expect(rows).toEqual([{ id: 'p1' }, { id: 'p2', deletedAt: 12 }]);
  });

  it('accepts any column against an empty store, where there is nothing to observe', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const rows = await adapter
      .createDataSource('Product')
      .findAll(query({ select: ['whatever'], orderBy: { alsoWhatever: 'asc' } }));
    expect(rows).toEqual([]);
  });

  it('leaves where and filter unchecked, so an unknown field still matches nothing', async () => {
    const adapter = await seeded();
    const source = adapter.createDataSource('Product');
    expect(await source.findAll(query({ where: { sku: 'X' } }))).toEqual([]);
    expect(
      await source.findAll(
        query({
          filter: { type: 'comparison', field: 'sku', operator: 'eq', value: 'X' },
        }),
      ),
    ).toEqual([]);
    expect(await source.count({ sku: 'X' })).toBe(0);
  });

  describe('inside a transaction overlay', () => {
    it('refuses an unknown select column on the overlay read path', async () => {
      const adapter = await seeded();
      const txn = await adapter.beginTransaction();
      const error: unknown = await txn
        .createDataSource('Product')
        .findAll(query({ select: ['sku'] }))
        .catch((error: unknown) => error);
      expectUnknownReadField(error, '"sku"');
      await txn.rollback();
    });

    it('refuses an unknown orderBy column on the overlay read path', async () => {
      const adapter = await seeded();
      const txn = await adapter.beginTransaction();
      const error: unknown = await txn
        .createDataSource('Product')
        .findAll(query({ orderBy: { sku: 'asc' } }))
        .catch((error: unknown) => error);
      expectUnknownReadField(error, '"sku"');
      await txn.rollback();
    });

    it('counts a column created inside the transaction as known', async () => {
      const adapter = await seeded();
      const txn = await adapter.beginTransaction();
      const source = txn.createDataSource('Product');
      await source.create({ id: 'p3', name: 'Washer', sku: 'W-1' });
      const rows = await source.findAll(query({ select: ['id', 'sku'] }));
      expect(rows).toContainEqual({ id: 'p3', sku: 'W-1' });
      await txn.rollback();
    });

    it('accepts any column against an empty overlay', async () => {
      const adapter = new MemoryAdapter();
      await adapter.connect();
      const txn = await adapter.beginTransaction();
      expect(
        await txn.createDataSource('Product').findAll(query({ select: ['whatever'] })),
      ).toEqual([]);
      await txn.rollback();
    });
  });
});

describe('findPage column validation', () => {
  function pageQuery(partial: Partial<NormalizedQuery> = {}): NormalizedQuery {
    return {
      where: partial.where ?? {},
      orderBy: partial.orderBy ?? {},
      limit: partial.limit ?? 2,
      offset: partial.offset ?? 0,
      select: partial.select ?? [],
      ...(partial.cursor === undefined ? {} : { cursor: partial.cursor }),
      ...(partial.filter === undefined ? {} : { filter: partial.filter }),
    };
  }

  async function pageSource(): Promise<{
    adapter: MemoryAdapter;
    source: ReturnType<MemoryAdapter['createDataSource']>;
  }> {
    const adapter = await seeded();
    return { adapter, source: adapter.createDataSource('Product') };
  }

  it('refuses an unknown select column instead of dropping it silently', async () => {
    const { adapter, source } = await pageSource();
    const error: unknown = await source.findPage!(pageQuery({ select: ['id', 'sku'] })).catch(
      (error: unknown) => error,
    );
    expectUnknownReadField(error, '"sku"');
    await adapter.disconnect();
  });

  it('refuses an unknown orderBy column instead of returning rows unordered', async () => {
    const { adapter, source } = await pageSource();
    const error: unknown = await source.findPage!(pageQuery({ orderBy: { sku: 'desc' } })).catch(
      (error: unknown) => error,
    );
    expectUnknownReadField(error, '"sku"');
    await adapter.disconnect();
  });

  it('refuses an unknown select column before the cursor is decoded', async () => {
    // The refusal must not depend on the cursor: even a malformed token loses
    // to the column check, which reads the rows first.
    const { adapter, source } = await pageSource();
    const error: unknown = await source.findPage!(
      pageQuery({ select: ['sku'], cursor: 'not-base64!!!' }),
    ).catch((error: unknown) => error);
    expectUnknownReadField(error, '"sku"');
    await adapter.disconnect();
  });

  it('refuses an unknown select column on a real cursor', async () => {
    const { adapter, source } = await pageSource();
    const first = await source.findPage!(pageQuery({ orderBy: { name: 'asc' }, limit: 1 }));
    expect(first.nextCursor).not.toBeNull();
    const error: unknown = await source.findPage!(
      pageQuery({
        orderBy: { name: 'asc' },
        limit: 1,
        select: ['sku'],
        cursor: first.nextCursor ?? '',
      }),
    ).catch((error: unknown) => error);
    expectUnknownReadField(error, '"sku"');
    await adapter.disconnect();
  });

  it('refuses an unknown select column inside a transaction', async () => {
    const { adapter } = await pageSource();
    const txn = await adapter.beginTransaction();
    const error: unknown = await txn.createDataSource('Product').findPage!(
      pageQuery({ select: ['sku'] }),
    ).catch((error: unknown) => error);
    expectUnknownReadField(error, '"sku"');
    await txn.rollback();
    await adapter.disconnect();
  });

  it('counts a column only the transaction added as known', async () => {
    const { adapter } = await pageSource();
    const txn = await adapter.beginTransaction();
    const source = txn.createDataSource('Product');
    await source.create({ id: 'p3', name: 'Washer', sku: 'W-1' });
    const page = await source.findPage!(pageQuery({ select: ['id', 'sku'], limit: 5 }));
    expect(page.rows).toContainEqual({ id: 'p3', sku: 'W-1' });
    await txn.rollback();
    await adapter.disconnect();
  });

  it('accepts any column against an empty store, where there is nothing to observe', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const page = await adapter.createDataSource('Product').findPage!(
      pageQuery({ select: ['whatever'], orderBy: { alsoWhatever: 'asc' } }),
    );
    expect(page.rows).toEqual([]);
    expect(page.nextCursor).toBeNull();
    await adapter.disconnect();
  });

  it('decides a nested field path by its first segment', () => {
    // A path names the column it descends into first; the rest of the path is
    // inside the stored value, which no row can prove or disprove. The check
    // runs on the select the page query carries, so the same first segment
    // decides there.
    const rows = [{ id: 'p1', settings: {} }];
    const unknownPath = unknownColumnError('Product', rows, {
      select: [['nickname', 'theme']] as unknown as string[],
      orderBy: {},
    });
    expectUnknownReadField(unknownPath, '"nickname"');
    const knownPath = unknownColumnError('Product', rows, {
      select: [['settings', 'theme']] as unknown as string[],
      orderBy: {},
    });
    expect(knownPath).toBeUndefined();
  });
});

describe('the known-column list of the diagnostic', () => {
  function rowsWith(columns: readonly string[]): Record<string, unknown>[] {
    return columns.map((name) => ({ [name]: 1 }));
  }

  function knownColumnsOf(columnCount: number): string {
    const columns = Array.from({ length: columnCount }, (_, index) => `c${index}`);
    const error = unknownColumnError('Product', rowsWith(columns), {
      select: ['absent'],
      orderBy: {},
    });
    const cause = error?.cause;
    expect(cause).toBeInstanceOf(Error);
    return String((cause as Error).message);
  }

  it('lists twenty names with no suffix', () => {
    const message = knownColumnsOf(20);
    const sorted = Array.from({ length: 20 }, (_, i) => `c${i}`).sort();
    expect(message).toContain(`Known columns: ${sorted.map((name) => `"${name}"`).join(', ')}.`);
    expect(message).not.toContain('more');
  });

  it('lists twenty names, then how many it left out', () => {
    const message = knownColumnsOf(21);
    const sorted = Array.from({ length: 21 }, (_, i) => `c${i}`)
      .sort()
      .slice(0, 20);
    expect(message).toContain(
      `Known columns: ${sorted.map((name) => `"${name}"`).join(', ')} and 1 more.`,
    );
  });

  it('stays short for ten thousand names', () => {
    expect(knownColumnsOf(10_000).length).toBeLessThan(5_000);
  });
});
