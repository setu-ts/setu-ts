import { describe, expect, it } from 'vitest';

import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { UnsupportedIsolationLevelError } from '../../src/errors.ts';

describe('MemoryAdapter transaction isolation', () => {
  it('preserves the default lost-update behaviour when isolation is omitted', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const source = adapter.createDataSource('Counter');
    await source.create({ id: 'counter', value: 100 });

    let release: (() => void) | undefined;
    const readTogether = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const decrement = async (): Promise<void> => {
      const tx = await adapter.beginTransaction();
      const txSource = tx.createDataSource('Counter');
      const current = await txSource.findById('counter');
      reads++;
      if (reads === 2) release?.();
      await readTogether;
      await txSource.update('counter', { value: Number(current?.value) - 10 });
      await tx.commit();
    };

    await Promise.all([decrement(), decrement()]);
    await expect(source.findById('counter')).resolves.toMatchObject({ value: 90 });
  });

  it('reads and writes other rows beside a stored key that has no text', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const source = adapter.createDataSource('Counter');
    await source.create({ id: { toString: 1 }, value: 1 });
    await source.create({ id: [{ toString: 1 }], value: 1 });
    await source.create({ id: 'counter', value: 1 });
    const tx = await adapter.beginTransaction();
    const inside = tx.createDataSource('Counter');
    await inside.update('counter', { value: 2 });
    await inside.create({ id: 'next', value: 2 });
    await expect(inside.count({ value: 1 })).resolves.toBe(2);
    await tx.commit();
    await expect(source.count({ value: 1 })).resolves.toBe(2);
    await expect(source.count({ value: 2 })).resolves.toBe(2);
  });

  it('serializes read-modify-write transactions when serializable is requested', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const source = adapter.createDataSource('Counter');
    await source.create({ id: 'counter', value: 100 });

    const decrement = async (): Promise<void> => {
      const tx = await adapter.beginTransaction({ isolation: 'serializable' });
      const txSource = tx.createDataSource('Counter');
      const current = await txSource.findById('counter');
      await txSource.update('counter', { value: Number(current?.value) - 10 });
      await tx.commit();
    };

    await Promise.all([decrement(), decrement()]);
    await expect(source.findById('counter')).resolves.toMatchObject({ value: 80 });
  });

  it('prevents default transactions from bypassing active or queued serializable work', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();

    const initialDefault = await adapter.beginTransaction();
    let serializable: Awaited<ReturnType<typeof adapter.beginTransaction>> | undefined;
    const waitingSerializable = adapter
      .beginTransaction({ isolation: 'serializable' })
      .then((tx) => {
        serializable = tx;
      });
    let laterDefaultStarted = false;
    const waitingDefault = adapter.beginTransaction().then((tx) => {
      laterDefaultStarted = true;
      return tx;
    });

    await Promise.resolve();
    expect(serializable).toBeUndefined();
    expect(laterDefaultStarted).toBe(false);

    await initialDefault.commit();
    await waitingSerializable;
    expect(serializable).toBeDefined();
    expect(laterDefaultStarted).toBe(false);

    await serializable?.commit();
    const laterDefault = await waitingDefault;
    expect(laterDefaultStarted).toBe(true);
    await laterDefault.commit();
  });

  it('rejects queued work and invalidates active transactions on disconnect', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();

    const active = await adapter.beginTransaction({ isolation: 'serializable' });
    await active.createDataSource('Counter').create({ id: 'stale', value: 1 });
    const queued = adapter.beginTransaction();

    await adapter.disconnect();
    await expect(queued).rejects.toThrow('disconnected before the transaction could begin');

    await adapter.connect();
    expect(() => active.commit()).toThrow('transaction is no longer active');
    await expect(adapter.createDataSource('Counter').findById('stale')).resolves.toBeNull();
  });

  it('refuses levels the memory adapter cannot honour', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();

    await expect(adapter.beginTransaction({ isolation: 'read-committed' })).rejects.toBeInstanceOf(
      UnsupportedIsolationLevelError,
    );
  });
});
