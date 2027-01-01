/**
 * What each vector-store option accepts.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import {
  MemoryVectorStore,
  PgVectorStore,
  QdrantVectorStore,
  VectorStorePlugin,
} from '../../src/index.ts';
import type {
  MemoryVectorStoreOptions,
  PgVectorStoreOptions,
  QdrantVectorStoreOptions,
  VectorStorePluginOptions,
} from '../../src/index.ts';
import {
  ODD_VALUE_MARKER,
  oddValues,
  refusedValues,
} from '../../../common/test/fixtures/odd-values.ts';

/** How one options member is read, and what it accepts. */
interface Checked {
  readonly kind: Parameters<typeof refusedValues>[0];
  /** An accepted value. */
  readonly control: unknown;
  readonly build: (value: unknown) => unknown;
  /** Labels of odd values accepted beyond the check's own. */
  readonly accept?: readonly string[];
  /** Labels among the check's accepted values that are refused here. */
  readonly refuseAlso?: readonly string[];
  /** The member's name in the message, when it differs. */
  readonly named?: string;
}

/** A member with no check here, and why. */
type Case = Checked | { readonly skip: string };

function make(entry: { make: () => unknown }): unknown {
  const value = entry.make();
  if (value instanceof Promise) void value.catch(() => undefined);
  return value;
}

function messageOf(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** One interface's members: each accepts its control and refuses every other odd value. */
function optionCases<T>(title: string, cases: Record<keyof Required<T>, Case>): void {
  describe(title, () => {
    for (const [member, row] of Object.entries<Case>(cases)) {
      if ('skip' in row) continue;
      const refused = [
        ...refusedValues(row.kind, row.accept),
        ...oddValues.filter(({ label }) => row.refuseAlso?.includes(label) === true),
      ];
      it(`${member} accepts a correct value`, () => {
        expect(messageOf(() => row.build(row.control))).toBeUndefined();
      });
      it.each(refused)(`${member} refuses $label`, (entry) => {
        const message = messageOf(() => row.build(make(entry)));
        expect(message).toContain(row.named ?? member);
        expect(message).not.toContain(ODD_VALUE_MARKER);
      });
    }
  });
}

const db = { execute: () => Promise.resolve([]), transaction: () => Promise.resolve() };
const client = Object.fromEntries(
  [
    'collectionExists',
    'getCollection',
    'createCollection',
    'createPayloadIndex',
    'upsert',
    'query',
    'delete',
    'count',
    'versionInfo',
  ].map((method) => [method, () => Promise.resolve({})]),
);
const collections = [{ name: 'documents', dimensions: 3 }];
const onClose = { kind: 'func', control: () => undefined, accept: ['undefined'] } as const;

optionCases<VectorStorePluginOptions>('VectorStorePluginOptions', {
  adapter: { skip: 'covered by test/integration/vector-store-plugin.test.ts' },
  collections: { skip: 'covered by test/integration/vector-store-plugin.test.ts' },
  tenancy: {
    kind: 'object',
    control: { fixed: 'shared' },
    accept: ['undefined'],
    refuseAlso: ['empty record', 'class instance'],
    build: (tenancy) =>
      VectorStorePlugin({
        adapter: new MemoryVectorStore(),
        collections,
        tenancy,
      } as VectorStorePluginOptions),
  },
});

optionCases<MemoryVectorStoreOptions>('MemoryVectorStoreOptions', {
  onClose: {
    ...onClose,
    build: (value) => new MemoryVectorStore({ onClose: value } as MemoryVectorStoreOptions),
  },
});

optionCases<PgVectorStoreOptions>('PgVectorStoreOptions', {
  db: { skip: 'covered by pgvector-store.test.ts' },
  ensure: {
    kind: 'oneOf',
    control: 'verify',
    accept: ['undefined'],
    build: (ensure) => new PgVectorStore({ db, ensure } as unknown as PgVectorStoreOptions),
  },
  onClose: {
    ...onClose,
    build: (value) => new PgVectorStore({ db, onClose: value } as unknown as PgVectorStoreOptions),
  },
  exactSearchLimit: {
    kind: 'number',
    control: 0,
    accept: ['undefined', 'zero', 'one'],
    // The range adds to the number check: below 0 and fractions are refused.
    refuseAlso: ['negative', 'fraction'],
    build: (value) =>
      new PgVectorStore({ db, exactSearchLimit: value } as unknown as PgVectorStoreOptions),
  },
});

optionCases<QdrantVectorStoreOptions>('QdrantVectorStoreOptions', {
  client: { skip: 'covered by qdrant-store.test.ts' },
  onClose: {
    ...onClose,
    build: (value) =>
      new QdrantVectorStore({ client, onClose: value } as unknown as QdrantVectorStoreOptions),
  },
});

describe('vector-store options objects', () => {
  it.each([null, 'memory', 5, []])('refuses %j', (options) => {
    expect(() => VectorStorePlugin(options as never)).toThrow("VectorStorePlugin: 'options'");
    expect(() => new MemoryVectorStore(options as never)).toThrow("MemoryVectorStore: 'options'");
  });
});
