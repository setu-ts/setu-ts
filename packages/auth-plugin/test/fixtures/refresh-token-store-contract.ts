/**
 * What every RefreshTokenStore must do, run over each shipped implementation.
 */
import { expect, it } from 'vitest';
import type { RefreshTokenRecord, RefreshTokenStore } from '../../src/index.ts';
import type { createFakeRuntime } from './fake-runtime.ts';

const HOUR = 3_600_000;

/** A record as RefreshTokenService writes one: the id starts with its family. */
export function familyRecord(
  now: number,
  familyId: string,
  part: string,
  overrides: Partial<RefreshTokenRecord> = {},
): RefreshTokenRecord {
  return {
    jti: `${familyId}.${part}`,
    principalId: 'u1',
    principal: { id: 'u1', roles: [], permissions: ['posts:read'], claims: { tid: 'acme' } },
    expiresAt: now + HOUR,
    familyExpiresAt: now + 24 * HOUR,
    revoked: false,
    familyId,
    accessTokenJti: `access-${part}`,
    accessTokenExpiresAt: now + HOUR / 4,
    ...overrides,
  };
}

/** Registers the contract's cases; call it inside a `describe`. */
export function refreshTokenStoreContract(
  store: () => RefreshTokenStore,
  runtime: ReturnType<typeof createFakeRuntime>,
): void {
  const setup = () => {
    const family = runtime.uuid();
    const record = (part: string, overrides?: Partial<RefreshTokenRecord>) =>
      familyRecord(runtime.now(), family, part, overrides);
    return { family, record, store: store() };
  };
  const ids = (records: readonly RefreshTokenRecord[]) => records.map(({ jti }) => jti).sort();

  it('reads back exactly what was saved', async () => {
    const { record, store } = setup();
    const saved = record('1', { stamp: 'digest' });
    await store.save(saved);
    expect(await store.get(saved.jti)).toEqual(saved);
  });

  it('answers nothing for an unknown family', async () => {
    const { record, store } = setup();
    const unknown = record('1').jti;
    expect(await store.get(unknown)).toBeNull();
    await store.revoke(unknown);
    expect(await store.rotate(unknown, record('2'))).toEqual({ record: null, rotated: false });
    expect(await store.revokeFamily(unknown)).toEqual([]);
    expect(await store.get(record('2').jti)).toBeNull();
  });

  it('rotates once: a consumed token reads revoked and its successor live', async () => {
    const { record, store } = setup();
    const first = record('1');
    await store.save(first);
    const rotation = await store.rotate(first.jti, record('2'));
    expect(rotation).toMatchObject({ rotated: true, record: { jti: first.jti } });
    expect(rotation.record?.accessTokenJti).toBe('access-1');
    expect(await store.get(first.jti)).toMatchObject({ jti: first.jti, revoked: true });
    expect(await store.get(record('2').jti)).toMatchObject({ revoked: false });
    expect(await store.rotate(first.jti, record('3'))).toMatchObject({
      rotated: false,
      record: { jti: first.jti, revoked: true },
    });
  });

  it('gives two racing rotations one winner', async () => {
    const { record, store } = setup();
    await store.save(record('1'));
    const outcomes = await Promise.all(
      ['2', '3', '4', '5'].map((part) => store.rotate(record('1').jti, record(part))),
    );
    expect(outcomes.filter(({ rotated }) => rotated)).toHaveLength(1);
  });

  it('still recognises a consumed token after many more rotations', async () => {
    const { record, store } = setup();
    await store.save(record('0'));
    for (let i = 1; i <= 20; i++) {
      expect((await store.rotate(record(`${i - 1}`).jti, record(`${i}`))).rotated).toBe(true);
    }
    expect(await store.get(record('3').jti)).toMatchObject({ jti: record('3').jti, revoked: true });
  });

  it('revokes the family from any member and returns the current and previous records', async () => {
    for (const presented of ['0', '2', '3']) {
      const { record, store } = setup();
      await store.save(record('0'));
      for (let i = 1; i <= 3; i++) await store.rotate(record(`${i - 1}`).jti, record(`${i}`));
      const revoked = await store.revokeFamily(record(presented).jti);
      expect(ids(revoked)).toEqual(expect.arrayContaining([record('2').jti, record('3').jti]));
      expect(revoked.every((entry) => entry.revoked)).toBe(true);
      // A caller whose own revocation failed can ask again.
      expect(ids(await store.revokeFamily(record(presented).jti))).toEqual(ids(revoked));
      expect(await store.get(record('3').jti)).toMatchObject({ revoked: true });
    }
  });

  it('stores nothing for a rotation after the family was revoked', async () => {
    const { record, store } = setup();
    await store.save(record('1'));
    await store.revokeFamily(record('1').jti);
    expect(await store.rotate(record('1').jti, record('2'))).toMatchObject({
      rotated: false,
      record: { jti: record('1').jti, revoked: true },
    });
    // A store may answer an id it never held as a consumed one of the family.
    expect((await store.get(record('2').jti))?.revoked ?? true).toBe(true);
    // The family's own records show whether a successor was written, revoked or not.
    expect(ids(await store.revokeFamily(record('1').jti))).toEqual([record('1').jti]);
  });

  it('never un-revokes a family by saving its record again', async () => {
    const { record, store } = setup();
    await store.save(record('1'));
    await store.revokeFamily(record('1').jti);
    await store.save(record('1'));
    expect(await store.get(record('1').jti)).toMatchObject({ revoked: true });
    expect((await store.rotate(record('1').jti, record('2'))).rotated).toBe(false);
  });

  it('refuses a token revoked on its own, and ignores a consumed one', async () => {
    const { record, store } = setup();
    await store.save(record('1'));
    await store.rotate(record('1').jti, record('2'));
    await store.revoke(record('1').jti);
    expect(await store.get(record('2').jti)).toMatchObject({ revoked: false });
    await store.revoke(record('2').jti);
    expect(await store.get(record('2').jti)).toMatchObject({ revoked: true });
    expect((await store.rotate(record('2').jti, record('3'))).rotated).toBe(false);
  });

  it('keeps families apart', async () => {
    const one = setup();
    const two = setup();
    await one.store.save(one.record('1'));
    await one.store.save(two.record('1'));
    await one.store.revokeFamily(one.record('1').jti);
    expect(await one.store.get(two.record('1').jti)).toMatchObject({ revoked: false });
  });

  it('answers nothing for an expired current token', async () => {
    const started = runtime.now();
    for (const call of ['get', 'rotate', 'revokeFamily'] as const) {
      const { record, store } = setup();
      // The access token outlives the refresh token, so the family itself still exists.
      const saved = record('1', { expiresAt: started + 1_000 });
      await store.save(saved);
      const successor = record('2');
      runtime.setNow(started + 1_000);
      try {
        if (call === 'get') expect(await store.get(saved.jti)).toBeNull();
        if (call === 'rotate') {
          const refused = await store.rotate(saved.jti, successor);
          expect(refused).toEqual({ record: null, rotated: false });
        }
        if (call === 'revokeFamily') expect(await store.revokeFamily(saved.jti)).toEqual([]);
      } finally {
        runtime.setNow(started);
      }
    }
  });
}
