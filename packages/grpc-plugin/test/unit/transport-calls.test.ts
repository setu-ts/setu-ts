import { describe, expect, it } from 'vitest';
import { isConnectFailure, isRefusedStream } from '../../src/client/call-outcome.ts';
import { TransportCalls } from '../../src/client/transport-calls.ts';

const refused = (): Error =>
  Object.assign(new Error('refused'), {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { syscall: 'connect' }),
  });

const refusedStream = (): Error =>
  Object.assign(new Error('Stream closed with error code NGHTTP2_REFUSED_STREAM'), {
    code: 'ERR_HTTP2_STREAM_ERROR',
  });

const watcher = (): TransportCalls =>
  new TransportCalls((error) => isConnectFailure(error) || isRefusedStream(error));

describe('TransportCalls', () => {
  it('knows whether the attempt called the transport', async () => {
    const calls = watcher();
    expect(calls.reached).toBe(false);
    await calls.watch(() => Promise.resolve(1));
    expect(calls.reached).toBe(true);
  });

  it.each([
    ['failed to connect', [refused(), refused()]],
    ['was refused', [refusedStream(), refusedStream()]],
    ['was refused or failed to connect', [refusedStream(), refused()]],
  ])('answers true when every call %s', async (_name, errors) => {
    const calls = watcher();
    for (const error of errors) {
      await expect(calls.watch(() => Promise.reject(error))).rejects.toBe(error);
    }
    expect(calls.reached).toBe(true);
    expect(errors.map((error) => calls.unprocessed(error))).toEqual([true, true]);
  });

  it("answers false for an error that is not one of the calls'", async () => {
    const calls = watcher();
    const error = refused();
    await expect(calls.watch(() => Promise.reject(error))).rejects.toBe(error);
    expect(calls.raised(error)).toBe(true);
    for (const other of [new Error('mine', { cause: error }), refused()]) {
      expect([calls.raised(other), calls.unprocessed(other)]).toEqual([false, false]);
    }
  });

  it('answers false once a server may have processed another call', async () => {
    for (const other of [
      () => Promise.resolve('reply'),
      () => Promise.reject(Object.assign(new Error('read ECONNRESET'), { syscall: 'read' })),
    ]) {
      for (const error of [refused(), refusedStream()]) {
        const calls = watcher();
        await calls.watch(other).catch(() => {});
        await calls.watch(() => Promise.reject(error)).catch(() => {});
        expect(calls.unprocessed(error)).toBe(false);
      }
    }
  });

  it('answers false when a running call was aborted with the refusal of another', async () => {
    const calls = watcher();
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
    expect(calls.raised(error)).toBe(true);
    expect(calls.unprocessed(error)).toBe(false);
  });

  it('answers false while another call is still running', async () => {
    const calls = watcher();
    let finish = (_error: Error): void => {};
    const running = calls.watch(() => new Promise((_, reject) => (finish = reject)));
    const error = refused();
    await calls.watch(() => Promise.reject(error)).catch(() => {});
    expect(calls.reached).toBe(true);
    expect(calls.unprocessed(error)).toBe(false);
    finish(refused());
    await running.catch(() => {});
    expect(calls.unprocessed(error)).toBe(true);
  });

  it('refuses a later call once it is sealed', async () => {
    const calls = watcher();
    const error = refusedStream();
    await calls.watch(() => Promise.reject(error)).catch(() => {});
    calls.seal(error);
    let started = false;
    const late = calls.watch(() => {
      started = true;
      return Promise.resolve('reply');
    });
    await expect(late).rejects.toBe(error);
    expect(started).toBe(false);
  });
});
