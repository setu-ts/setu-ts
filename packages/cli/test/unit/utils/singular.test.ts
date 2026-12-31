import { describe, expect, it } from 'vitest';
import { deriveNames } from '../../../src/utils/names.ts';
import { recordNames } from '../../../src/utils/singular.ts';

/** Module names with the name one record of the module gets. */
const RECORDS: Readonly<Record<string, string>> = {
  orders: 'order',
  'user-profiles': 'user-profile',
  categories: 'category',
  movies: 'movie',
  ties: 'tie',
  boxes: 'box',
  addresses: 'address',
  branches: 'branch',
  dishes: 'dish',
  heroes: 'hero',
  statuses: 'status',
  houses: 'house',
  causes: 'cause',
  people: 'person',
  children: 'child',
  caches: 'cache',
  shoes: 'shoe',
  lenses: 'lens',
  canvases: 'canvas',
  aliases: 'alias',
  // Already one record, or without a singular.
  order: 'order',
  status: 'status',
  analysis: 'analysis',
  address: 'address',
  analytics: 'analytics',
  news: 'news',
  series: 'series',
  bus: 'bus',
  alias: 'alias',
  canvas: 'canvas',
  chaos: 'chaos',
  constructor: 'constructor',
};

describe('recordNames', () => {
  it.each(Object.entries(RECORDS))('%s holds one %s', (module, record) => {
    expect(recordNames(deriveNames(module))).toEqual(deriveNames(record));
  });
});
