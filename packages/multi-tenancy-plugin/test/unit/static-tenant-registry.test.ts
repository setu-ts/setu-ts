/**
 * The static tenant registry (M127 §3.2) — what a `tenants` array becomes.
 */
import { describe, expect, it } from 'vitest';
import type { ITenant } from '@setu-ts/common';
import { StaticTenantRegistry } from '../../src/registry/static-tenant-registry.ts';
import { freezeTenant } from '../../src/registry/tenant-check.ts';

describe('StaticTenantRegistry', () => {
  it('a hit returns a frozen copy whose top-level metadata is frozen too', async () => {
    const metadata = { plan: 'gold', nested: { seats: 3 } };
    const source: ITenant = { id: 'acme', name: 'Acme', metadata };
    const registry = new StaticTenantRegistry([source, 'globex']);

    const hit = await registry.lookup('acme');
    expect(hit.present).toBe(true);
    const tenant = hit.present ? hit.value : undefined;
    expect(tenant).toEqual({ id: 'acme', name: 'Acme', metadata });
    expect(tenant).not.toBe(source);
    expect(Object.isFrozen(tenant)).toBe(true);
    expect(Object.isFrozen(tenant?.metadata)).toBe(true);
    expect(tenant?.metadata).not.toBe(metadata);
    // Deeper objects stay the application's (documented).
    expect(Object.isFrozen(metadata.nested)).toBe(false);

    // Mutating the source after construction does not reach the registry.
    (source as { name: string }).name = 'Changed';
    const again = await registry.lookup('acme');
    expect(again.present && again.value.name).toBe('Acme');

    const plain = await registry.lookup('globex');
    expect(plain.present && plain.value).toEqual({ id: 'globex' });
    expect(Object.isFrozen(plain.present && plain.value)).toBe(true);
  });

  it('a miss is none()', async () => {
    const registry = new StaticTenantRegistry(['acme']);
    expect((await registry.lookup('initech')).present).toBe(false);
    expect((await registry.lookup('ACME')).present).toBe(false);
  });

  it.each(['__proto__', 'constructor', 'hasOwnProperty', 'toString'])(
    'the prototype-named id %s is a miss unless listed',
    async (id) => {
      expect((await new StaticTenantRegistry(['acme']).lookup(id)).present).toBe(false);
      const listed = await new StaticTenantRegistry([id]).lookup(id);
      expect(listed.present && listed.value.id).toBe(id);
    },
  );

  it.each<[string, readonly unknown[], RegExp]>([
    ['an empty list', [], /`tenants` option is an empty list/],
    ['an empty id', [''], /entry 0 has an empty id/],
    ['a whitespace id', ['  '], /entry 0 has leading or trailing whitespace/],
    ['an untrimmed id', ['ok', ' acme'], /entry 1 has leading or trailing whitespace/],
    ['an over-long id', ['x'.repeat(257)], /entry 0 is longer than 256/],
    ['a non-string id', [42], /entry 0 has a non-string id/],
    ['a non-string object id', [{ id: 7 }], /entry 0 has a non-string id/],
    ['a null entry', [null], /entry 0 has a non-string id/],
    ['a duplicate id', ['acme', { id: 'acme' }], /lists the id at entry 1 more than once/],
  ])('refuses %s, naming the option', (_label, entries, message) => {
    expect(() => new StaticTenantRegistry(entries as readonly (string | ITenant)[])).toThrow(
      message,
    );
    expect(() => new StaticTenantRegistry(entries as readonly (string | ITenant)[])).toThrow(
      /MultiTenancyPlugin: the `tenants` option/,
    );
  });

  it('accepts a 256-character id (the bound is inclusive)', async () => {
    const id = 'a'.repeat(256);
    expect((await new StaticTenantRegistry([id]).lookup(id)).present).toBe(true);
  });

  it('freezeTenant omits absent name and metadata', () => {
    expect(Object.keys(freezeTenant({ id: 'x' }))).toEqual(['id']);
  });

  it('freezeTenant keeps metadata only when it is a plain object, and name only when a string (C2)', () => {
    const odd = { id: 'x', name: 7, metadata: null } as unknown as ITenant;
    expect(freezeTenant(odd)).toEqual({ id: 'x' });
    const stringy = { id: 'x', metadata: 'abc' } as unknown as ITenant;
    expect(freezeTenant(stringy)).toEqual({ id: 'x' });
    const listy = { id: 'x', metadata: ['a'] } as unknown as ITenant;
    expect(freezeTenant(listy)).toEqual({ id: 'x' });
  });

  it('freezeTenant refuses a tenant without a non-empty string id', () => {
    expect(() => freezeTenant({ id: '' })).toThrow(TypeError);
  });

  it('A2: an id getter is read once — validated, keyed and stored as the same value', async () => {
    let reads = 0;
    const entry = {
      get id() {
        reads++;
        return reads === 1 ? 'acme' : 'globex';
      },
    };
    const registry = new StaticTenantRegistry([entry]);
    expect(reads).toBe(1);
    const hit = await registry.lookup('acme');
    expect(hit.present && hit.value).toEqual({ id: 'acme' });
    expect((await registry.lookup('globex')).present).toBe(false);
  });

  it('A2: an entry whose getter turns empty is refused by name, not with a bare TypeError', () => {
    let reads = 0;
    const entry = {
      get id() {
        reads++;
        return reads === 1 ? '' : 'acme';
      },
    };
    expect(() => new StaticTenantRegistry([entry])).toThrow(/entry 0 has an empty id/);
  });

  it('a listed tenant with extra keys is stored without them', async () => {
    const registry = new StaticTenantRegistry([
      { id: 'acme', apiKey: 'sk-secret' } as unknown as ITenant,
    ]);
    const hit = await registry.lookup('acme');
    expect(hit.present && hit.value).toEqual({ id: 'acme' });
  });

  it('ids returns the listed ids in entry order as a fresh array', () => {
    const registry = new StaticTenantRegistry([{ id: 'acme', name: 'Acme' }, 'globex']);
    const first = registry.ids();
    expect(first).toEqual(['acme', 'globex']);
    const second = registry.ids();
    expect(second).toEqual(['acme', 'globex']);
    expect(second).not.toBe(first);
    (first as string[]).push('initech');
    expect(registry.ids()).toEqual(['acme', 'globex']);
  });
});
