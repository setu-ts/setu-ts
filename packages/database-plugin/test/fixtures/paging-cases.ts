import type { IDataSource, NormalizedQuery, OrderDirection } from '@setu-ts/common';

export type PagingNullOrder = 'lowest' | 'highest' | 'last';
type Change = 'untouched' | 'unmatched' | 'deleted' | 'moved';

export interface PagingCase {
  readonly name: string;
  readonly orderBy: Record<string, OrderDirection>;
  readonly rows: readonly Record<string, unknown>[];
  readonly expected: readonly string[];
  readonly select?: readonly string[];
  readonly change?: Change;
  readonly keyOnly?: boolean;
  readonly documentOnly?: boolean;
}

const row = (
  id: string,
  version?: number | null,
  role?: string | null,
): Record<string, unknown> => ({
  id,
  name: 'match',
  ...(version === undefined ? {} : { version }),
  ...(role === undefined ? {} : { role }),
});

const nullOrder = (
  direction: OrderDirection,
  order: PagingNullOrder,
  values: string,
  nulls: string,
  missing = '',
): readonly string[] => {
  const earlier = order !== 'last' && (order === 'lowest') === (direction === 'asc');
  return (earlier ? missing + nulls + values : values + nulls + missing).split('');
};

/** Explicit expectations for nullable, tied and mutable walks, independent of adapter sorting. */
export function pagingCases(
  nulls: PagingNullOrder,
  missing: 'distinct' | 'equal' | 'none',
): PagingCase[] {
  const cases: PagingCase[] = [
    {
      name: 'walks the primary key in ascending order',
      rows: [row('c'), row('a'), row('b')],
      orderBy: { id: 'asc' },
      expected: ['a', 'b', 'c'],
      keyOnly: true,
    },
  ];
  for (const direction of ['asc', 'desc'] as const) {
    cases.push({
      name: `walks a nullable sort field ${direction}`,
      rows: [row('d', 2), row('b', null), row('c', 1), row('a', null)],
      orderBy: { version: direction },
      expected: nullOrder(direction, nulls, direction === 'asc' ? 'cd' : 'dc', 'ab'),
    });
    if (missing !== 'none') {
      cases.push({
        name: `walks absent and null fields ${direction}`,
        rows: [row('a', null), row('b'), row('d', 2), row('c', 1)],
        orderBy: { version: direction },
        expected:
          missing === 'distinct'
            ? nullOrder(direction, nulls, direction === 'asc' ? 'cd' : 'dc', 'a', 'b')
            : nullOrder(direction, nulls, direction === 'asc' ? 'cd' : 'dc', 'ab'),
        documentOnly: true,
      });
    }
    for (const first of [true, false]) {
      const tied = [
        row('e', 2, null),
        row('d', 1, '2026-12-26T10:00:00.002Z'),
        row('c', null, '2026-12-26T10:00:00.001Z'),
        row('b', 1, null),
        row('a', null, null),
      ];
      const expected = {
        lowest: { asc: first ? 'abecd' : 'acbde', desc: first ? 'dceba' : 'edbca' },
        highest: { asc: first ? 'cdbea' : 'dbeca', desc: first ? 'aebdc' : 'acebd' },
        last: { asc: first ? 'cdbea' : 'dbeca', desc: first ? 'dceba' : 'edbca' },
      }[nulls][direction];
      cases.push({
        name: `walks two nullable fields with time ${first ? 'first' : 'second'} ${direction}`,
        rows: tied,
        orderBy: first
          ? { role: direction, version: direction }
          : { version: direction, role: direction },
        expected: expected.split(''),
      });
    }
  }

  for (const change of ['untouched', 'unmatched', 'deleted', 'moved'] as const) {
    cases.push({
      name: `continues with the anchor ${change}`,
      rows: [row('d', 3), row('b', 2), row('c', 2), row('a', 1)],
      orderBy: { version: 'asc' },
      expected: change === 'moved' ? ['b', 'c', 'd'] : ['a', 'b', 'c', 'd'],
      change,
      select: ['id'],
    });
  }
  cases.push({
    name: 'breaks ties with the scalar primary key and keeps all selected fields',
    rows: [row('d', 2, 'x'), row('b', 1, 'x'), row('a', 1, 'x'), row('c', 2, 'x')],
    orderBy: { version: 'asc' },
    expected: ['a', 'b', 'c', 'd'],
    select: [],
  });
  return cases;
}

/** Walk with one row per page so every between-row boundary gets exercised. */
export async function walkPagingCase(
  source: IDataSource,
  scenario: PagingCase,
): Promise<{
  ids: readonly string[];
  shapes: readonly (readonly string[])[];
}> {
  for (const data of scenario.rows) await source.create(data);
  const ids: string[] = [];
  const shapes: string[][] = [];
  let cursor: string | undefined;
  let moved: unknown;
  for (let step = 0; step <= scenario.rows.length + 1; step++) {
    const query: NormalizedQuery = {
      orderBy: scenario.orderBy,
      where: scenario.change === undefined ? {} : { name: 'match' },
      select: scenario.select ?? ['id'],
      offset: 0,
      limit: 1,
      ...(cursor === undefined ? {} : { cursor }),
    };
    const next = await source.findPage!(query);
    for (const record of next.rows) {
      ids.push(String(record['id']));
      shapes.push(Object.keys(record).sort());
    }
    if (next.nextCursor === null) return { ids: ids.filter((id) => id !== moved), shapes };
    cursor = next.nextCursor;
    if (step === 0) {
      const id = ids[0];
      if (scenario.change === 'unmatched') await source.update(id, { name: 'gone' });
      if (scenario.change === 'deleted') await source.delete(id);
      if (scenario.change === 'moved') {
        await source.update(id, { version: 4 });
        moved = id;
      }
    }
  }
  throw new Error('Cursor walk did not terminate.');
}
