const epoch = Date.parse('2026-12-26T10:00:00.000Z');

export function precisionDate(micros: number): Date {
  return new Date(epoch + Math.floor(micros / 1000));
}

type Row = Record<string, unknown>;
type Scope = 'root' | 'transaction';

interface IFindMany {
  readonly where?: Row;
  readonly orderBy?: readonly Row[];
  readonly take?: number;
  readonly skip?: number;
  readonly cursor?: Row;
  readonly select?: Row;
}

interface ICall {
  readonly scope: Scope;
  readonly method: 'findMany' | 'findFirst';
  readonly args: IFindMany;
}

export function precisionPrismaClient(
  initial: readonly Row[],
  options: {
    readonly dates?: readonly string[];
    readonly nullable?: readonly string[];
    readonly keys?: readonly string[];
    readonly provider?: 'postgresql' | 'mysql';
  } = {},
) {
  const dates = new Set(options.dates ?? ['at', 'other']);
  const nullable = new Set(options.nullable ?? []);
  const keys = options.keys ?? ['id'];
  const high = options.provider !== 'mysql';
  const calls: ICall[] = [];
  const domain = (field: string, value: unknown): unknown =>
    dates.has(field) && value instanceof Date ? (value.getTime() - epoch) * 1000 : value;
  const records = initial.map((record) => ({ ...record }));
  let nullProbeFailure: Error | undefined;
  let nativeReads = 0;

  function compare(a: unknown, b: unknown): number {
    if (a === b) return 0;
    if (a == null || b == null) return a == null ? (high ? 1 : -1) : high ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  }

  function match(row: Row, where: Row): boolean {
    return Object.entries(where).every(([field, expected]) => {
      if (field === 'AND' || field === 'OR' || field === 'NOT') {
        const parts = (Array.isArray(expected) ? expected : [expected]) as Row[];
        if (field === 'AND') return parts.every((part) => match(row, part));
        if (field === 'NOT') return !parts.some((part) => match(row, part));
        return parts.some((part) => Object.keys(part).length !== 0 && match(row, part));
      }
      const actual = row[field] ?? null;
      if (expected === null || expected instanceof Date || typeof expected !== 'object') {
        return actual === domain(field, expected);
      }
      if (!Object.hasOwn(row, field)) return match(row, expected as Row);
      return Object.entries(expected).every(([op, value]) => {
        if (op === 'not') return actual !== domain(field, value);
        if (actual === null) return false;
        const result = compare(actual, domain(field, value));
        switch (op) {
          case 'gt':
            return result > 0;
          case 'gte':
            return result >= 0;
          case 'lt':
            return result < 0;
          case 'lte':
            return result <= 0;
          default:
            throw new Error(`Unexpected Prisma comparison '${op}'.`);
        }
      });
    });
  }

  function project(row: Row, select: Row | undefined): Row {
    return Object.fromEntries(
      Object.keys(select ?? row).map((field) => {
        const value = row[field] ?? null;
        return [
          field,
          dates.has(field) && typeof value === 'number' ? precisionDate(value) : value,
        ];
      }),
    );
  }

  const delegate = (data: Row[], scope: Scope) => ({
    findFirst: (args: IFindMany) => {
      calls.push({ scope, method: 'findFirst', args });
      const row = data.find((row) => match(row, args.where ?? {}));
      return Promise.resolve(row === undefined ? null : project(row, args.select));
    },
    findMany: (args: IFindMany = {}) => {
      calls.push({ scope, method: 'findMany', args });
      const where = args.where ?? {};
      const fields = (args.orderBy ?? []).flatMap((entry) => Object.entries(entry));
      if (args.take === 0) {
        if (nullProbeFailure !== undefined) {
          const failure = nullProbeFailure;
          nullProbeFailure = undefined;
          return Promise.reject(failure);
        }
        const unknown = (field: string): boolean =>
          !data.some((row) => Object.hasOwn(row, field)) && !nullable.has(field);
        if (
          Object.entries(where).some(([field, value]) => value === null && !nullable.has(field)) ||
          Object.keys(args.select ?? {}).some(unknown)
        ) {
          return Promise.reject(
            Object.assign(new Error('The field is required.'), {
              name: 'PrismaClientValidationError',
            }),
          );
        }
        return Promise.resolve([]);
      }
      const sorted = [...data].sort((a, b) => {
        for (const [field, direction] of fields) {
          const cmp = compare(a[field] ?? null, b[field] ?? null);
          if (cmp !== 0) return direction === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
      let start = 0;
      if (args.cursor !== undefined) {
        nativeReads++;
        start = sorted.findIndex((row) => match(row, args.cursor!));
        if (start < 0) return Promise.resolve([]);
      }
      const matches = sorted
        .slice(start)
        .filter((row) => match(row, where))
        .slice(args.skip ?? 0);
      const unbounded = args.cursor !== undefined && fields.some(([field]) => nullable.has(field));
      return Promise.resolve(
        matches.slice(0, unbounded ? undefined : args.take).map((row) => project(row, args.select)),
      );
    },
    create: ({ data: input }: { data: Row }) => {
      const row = Object.fromEntries(
        Object.entries(input).map(([field, value]) => [field, domain(field, value)]),
      );
      data.push(row);
      return Promise.resolve(project(row, undefined));
    },
  });

  const root = {
    $connect: () => Promise.resolve(),
    $disconnect: () => Promise.resolve(),
    $queryRawUnsafe: () => Promise.resolve([]),
    $transaction: async <T>(
      fn: (client: { event: ReturnType<typeof delegate> }) => Promise<T>,
    ): Promise<T> => {
      const snapshot = records.map((row) => ({ ...row }));
      const result = await fn({ event: delegate(snapshot, 'transaction') });
      records.splice(0, records.length, ...snapshot);
      return result;
    },
    event: delegate(records, 'root'),
  };
  return {
    client: root,
    records,
    calls,
    keys,
    nativeReads: () => nativeReads,
    failNullProbe: (error: Error) => {
      nullProbeFailure = error;
    },
  };
}
