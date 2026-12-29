/**
 * Caller-chosen field names in adapter refusals render bounded and single-line.
 *
 * Every site here renders the query's field name through
 * `renderDiagnosticName`, so a long or control-carrying name cannot stretch a
 * log line or start a new one.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type { NormalizedQuery } from '@setu-ts/common';
import { jsonPathString } from '../../src/query/json-path.ts';
import { resolveCosmosTarget } from '../../src/adapters/cosmos/cosmos-mapping.ts';
import { fieldExpression } from '../../src/adapters/cosmos/cosmos-query.ts';
import {
  columnAddress,
  resolveBigtableTarget,
} from '../../src/adapters/bigtable/bigtable-mapping.ts';
import {
  createDynamoExpressionBuilder,
  translateDynamoFilter,
} from '../../src/adapters/dynamo/dynamo-expression.ts';
import { resolveDynamoAccessPath } from '../../src/adapters/dynamo/dynamo-access-path.ts';
import { resolveDynamoTarget } from '../../src/adapters/dynamo/dynamo-mapping.ts';

/** A field name long enough to stretch a log line, carrying a quote and a newline. */
const LONG_BAD = `${'a'.repeat(1298)}"\n`;

/** Resolves the sort-keyed DynamoDB entity the orderBy site resolves against. */
function dynamoTarget() {
  return resolveDynamoTarget('Order', {
    Order: { table: 'orders', partitionKey: 'tenantId', sortKey: 'createdAt' },
  });
}

/** Builds the normalised query shape the access-path resolver takes. */
function dynamoQuery(orderBy: Readonly<Record<string, 'asc' | 'desc'>>): NormalizedQuery {
  return { where: { tenantId: 'tenant-1' }, orderBy, limit: -1, offset: 0, select: [] };
}

/** One refusal per site that renders a query's field name. */
const sites: ReadonlyArray<{
  readonly name: string;
  readonly refuse: (field: string) => () => unknown;
}> = [
  {
    name: 'json path segment',
    refuse: (field) => () => jsonPathString(['profile', field]),
  },
  {
    name: 'cosmos accessor segment',
    refuse: (field) => () =>
      fieldExpression(['order', field], resolveCosmosTarget('Order', undefined)),
  },
  {
    name: 'bigtable column address',
    refuse: (field) => () => columnAddress(resolveBigtableTarget('User', undefined), field),
  },
  {
    name: 'dynamo date encoding',
    refuse: (field) => () =>
      translateDynamoFilter(
        { type: 'comparison', field, operator: 'gte', value: new Date(0) },
        createDynamoExpressionBuilder(),
        {},
      ),
  },
  {
    name: 'dynamo orderBy',
    refuse: (field) => () =>
      resolveDynamoAccessPath('Order', dynamoTarget(), dynamoQuery({ [field]: 'asc' })),
  },
];

/** Captures a synchronous refusal, answering `undefined` when none is thrown. */
function refusalOf(action: () => unknown): unknown {
  try {
    action();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** Concatenates an error's whole `cause` chain into one string. */
function chainText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === undefined ? text : `${text} ${chainText(cause)}`;
}

describe('field names in adapter refusals', () => {
  it.each(sites)(
    '$name: a 1,300-character name with a quote and a newline stays under 1,000 characters and on one line',
    (site) => {
      const caught = refusalOf(site.refuse(LONG_BAD));
      expect(caught, site.name).toBeInstanceOf(Error);
      const text = chainText(caught);
      expect(text.length, `${site.name}: whole cause chain under 1,000 characters`).toBeLessThan(
        1000,
      );
      expect(text, `${site.name}: no line break anywhere in the chain`).not.toContain('\n');
    },
  );

  it.each(sites)('$name: a short bad name is still shown', (site) => {
    const text = chainText(refusalOf(site.refuse('bad"name')));
    expect(text, site.name).toContain('"bad\\"name"');
  });

  it('dynamo orderBy names at most the first three rejected fields, then …', () => {
    const text = chainText(
      refusalOf(() =>
        resolveDynamoAccessPath(
          'Order',
          dynamoTarget(),
          dynamoQuery({ a: 'asc', b: 'desc', c: 'asc', d: 'asc' }),
        ),
      ),
    );
    expect(text).toContain('"a", "b", "c", …');
    expect(text).not.toContain('"d"');
  });
});
