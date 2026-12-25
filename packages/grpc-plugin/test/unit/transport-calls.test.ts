import { describe, expect, it } from 'vitest';
import { TransportCalls } from '../../src/client/transport-calls.ts';

const refused = (): Error =>
  Object.assign(new Error('refused'), {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { syscall: 'connect' }),
  });

describe('TransportCalls', () => {
  it('knows whether the attempt called the transport', async () => {
    const calls = new TransportCalls();
    expect(calls.reached).toBe(false);
    await calls.watch(() => Promise.resolve(1));
    expect(calls.reached).toBe(true);
  });

  it('answers true when every call failed to connect', async () => {
    const calls = new TransportCalls();
    const errors = [refused(), refused()];
    for (const error of errors) {
      await expect(calls.watch(() => Promise.reject(error))).rejects.toBe(error);
    }
    expect(calls.reached).toBe(true);
    expect(errors.map((error) => calls.neverConnected(error))).toEqual([true, true]);
  });

  it("answers false for an error that is not one of the calls'", async () => {
    const calls = new TransportCalls();
    const error = refused();
    await expect(calls.watch(() => Promise.reject(error))).rejects.toBe(error);
    expect(calls.neverConnected(new Error('mine', { cause: error }))).toBe(false);
    expect(calls.neverConnected(refused())).toBe(false);
  });

  it('answers false once another call got a connection, whatever became of it', async () => {
    for (const other of [
      () => Promise.resolve('reply'),
      () => Promise.reject(Object.assign(new Error('read ECONNRESET'), { syscall: 'read' })),
    ]) {
      const calls = new TransportCalls();
      const error = refused();
      await calls.watch(other).catch(() => {});
      await calls.watch(() => Promise.reject(error)).catch(() => {});
      expect(calls.neverConnected(error)).toBe(false);
    }
  });

  it('answers false when a running call was aborted with the refusal of another', async () => {
    const calls = new TransportCalls();
    const attempt = new AbortController();
    const running = calls.watch(
      () =>
        new Promise((_, reject) => {
          attempt.signal.addEventListener('abort', () => reject(attempt.signal.reason));
        }),
      attempt.signal,
    );
    const error = refused();
    await calls.watch(() => Promise.reject(error), attempt.signal).catch(() => {});
    attempt.abort(error);
    await expect(running).rejects.toBe(error);
    expect(calls.neverConnected(error)).toBe(false);
  });

  it('answers false while another call is still running', async () => {
    const calls = new TransportCalls();
    let finish = (_error: Error): void => {};
    const running = calls.watch(() => new Promise((_, reject) => (finish = reject)));
    const error = refused();
    await calls.watch(() => Promise.reject(error)).catch(() => {});
    expect(calls.reached).toBe(true);
    expect(calls.neverConnected(error)).toBe(false);
    finish(refused());
    await running.catch(() => {});
    expect(calls.neverConnected(error)).toBe(true);
  });
});
