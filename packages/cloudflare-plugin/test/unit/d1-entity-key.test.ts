/**
 * `D1Adapter.entityKey` — SQLite folds ASCII case in table names and the
 * `tables` mapping reaches one table under several spellings, so every name
 * that reaches one table returns one key. Per-entity features (field
 * encryption, data-change hooks, write stamps) compare entity names through this key.
 * Asked BEFORE `connect()`, which the ready check refuses data access
 * behind — the key must not be.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { D1Adapter } from '../../src/index.ts';
import { SqliteD1 } from '../d1-fakes.ts';

describe('D1Adapter.entityKey', () => {
  it('keys Post, post and POST to one table — SQLite folds ASCII case — before connect()', () => {
    const adapter = new D1Adapter(new SqliteD1());
    // No connect() call: isReady refuses data access, the key still answers.
    expect(adapter.isReady()).toBe(false);
    expect(adapter.entityKey('Post')).toBe('post');
    expect(adapter.entityKey('post')).toBe('post');
    expect(adapter.entityKey('POST')).toBe('post');
    expect(
      new Set([adapter.entityKey('Post'), adapter.entityKey('post'), adapter.entityKey('POST')])
        .size,
    ).toBe(1);
  });

  it('keys a mapped Post and the mapped table under every case to one table', () => {
    const adapter = new D1Adapter(new SqliteD1(), { tables: { Post: { table: 'posts' } } });
    expect(adapter.entityKey('Post')).toBe('posts');
    expect(adapter.entityKey('posts')).toBe('posts');
    expect(adapter.entityKey('POSTS')).toBe('posts');
    expect(
      new Set([adapter.entityKey('Post'), adapter.entityKey('posts'), adapter.entityKey('POSTS')])
        .size,
    ).toBe(1);
  });

  it('keeps tables apart and folds ASCII only', () => {
    const adapter = new D1Adapter(new SqliteD1(), {
      tables: { Post: { table: 'posts' }, Comment: { table: 'comments' } },
    });
    expect(adapter.entityKey('Post')).not.toBe(adapter.entityKey('Comment'));
    // SQLite folds A-Z and nothing else: a non-ASCII capital stays itself.
    expect(adapter.entityKey('École')).toBe('École');
    // An unmapped entity keys to its ASCII-folded name.
    expect(adapter.entityKey('Widget')).toBe('widget');
  });

  it('keys an entity whose mapped table is not a string to itself, unchanged and without throwing', () => {
    // A JavaScript caller can hand the adapter a mapping whose `table` is
    // not a string; createDataSource refuses it, and the key must not turn
    // that refusal into a TypeError every watched write on the service
    // would trip over.
    const adapter = new D1Adapter(new SqliteD1(), {
      tables: { Bad: { table: 42 as unknown as string }, Post: { table: 'posts' } },
    });
    expect(adapter.entityKey('Bad')).toBe('Bad');
    // A mapped neighbour still keys to its folded table.
    expect(adapter.entityKey('Post')).toBe('posts');
  });
});
