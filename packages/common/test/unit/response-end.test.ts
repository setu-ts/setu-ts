/** When a streamed answer ends, and how, for whoever measures it. */
import { describe, expect, it } from 'vitest';
import { onResponseEnd } from '../../src/index.ts';
import type { IResponse, ResponseEnd } from '../../src/index.ts';

/** A response that holds one body, as the kernel's builder does. */
function responseWith(body: ReadableStream<Uint8Array> | null) {
  const state = { body, trailers: undefined as unknown, streams: 0 };
  const response = {
    snapshot: () =>
      state.body === null
        ? { streaming: false, status: 200, headers: new Headers(), body: 'x' }
        : {
            streaming: true,
            status: 200,
            headers: new Headers(),
            body: state.body,
            ...(state.trailers === undefined ? {} : { trailers: state.trailers }),
          },
    stream: (next: ReadableStream<Uint8Array>, options?: { trailers?: unknown }) => {
      state.body = next;
      state.trailers = options?.trailers;
      state.streams++;
    },
  };
  return { response: response as unknown as IResponse, state };
}

const chunks = (...texts: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const text of texts) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

describe('onResponseEnd', () => {
  it('is false for an answer that is not streamed, and for a body someone reads', () => {
    const ends: ResponseEnd[] = [];
    expect(onResponseEnd(responseWith(null).response, (end) => ends.push(end))).toBe(false);
    const locked = chunks('a');
    locked.getReader();
    expect(onResponseEnd(responseWith(locked).response, (end) => ends.push(end))).toBe(false);
    expect(ends).toEqual([]);
  });

  it('reports a whole body once to every listener, wraps it once and keeps the trailers', async () => {
    const { response, state } = responseWith(chunks('one', 'two'));
    const trailers = (): Headers => new Headers();
    state.trailers = trailers;
    const ends: string[] = [];
    onResponseEnd(response, () => {
      throw new Error('a broken meter');
    });
    onResponseEnd(response, (end) => ends.push(`b:${end}`));
    expect(state.streams).toBe(1);
    expect(state.trailers).toBe(trailers);
    expect(ends).toEqual([]);
    expect(await new Response(state.body).text()).toBe('onetwo');
    expect(ends).toEqual(['b:sent']);
  });

  it('reports a source that fails, and passes its error on', async () => {
    const { response, state } = responseWith(
      new ReadableStream({
        pull() {
          throw new Error('source broke');
        },
      }),
    );
    const ends: ResponseEnd[] = [];
    onResponseEnd(response, (end) => ends.push(end));
    await expect(new Response(state.body).text()).rejects.toThrow('source broke');
    expect(ends).toEqual(['failed']);
  });

  it('reports a failure nobody reads, also to a listener that comes later', async () => {
    const broken = new Error('source broke');
    let fail!: (error: unknown) => void;
    const { response, state } = responseWith(
      new ReadableStream({
        start(controller) {
          fail = (error) => controller.error(error);
        },
      }),
    );
    const ends: unknown[] = [];
    onResponseEnd(response, (end, error) => ends.push(['first', end, error]));
    fail(broken);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ends).toEqual([['first', 'failed', broken]]);
    expect(onResponseEnd(response, (end, error) => ends.push(['later', end, error]))).toBe(true);
    expect(ends).toEqual([
      ['first', 'failed', broken],
      ['later', 'failed', broken],
    ]);
    await expect(new Response(state.body).text()).rejects.toThrow('source broke');
  });

  it('hands on every chunk that came before the failure', async () => {
    let part = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        part++;
        if (part < 3) controller.enqueue(new Uint8Array([part]));
        else controller.error(new Error('source broke'));
      },
    });
    const { response, state } = responseWith(source);
    onResponseEnd(response, () => undefined);
    const reader = state.body!.getReader();
    expect([...(await reader.read()).value!]).toEqual([1]);
    expect([...(await reader.read()).value!]).toEqual([2]);
    await expect(reader.read()).rejects.toThrow('source broke');
  });

  it('survives a source that sends and fails in the turn its reader leaves', async () => {
    const lost: unknown[] = [];
    const onLost = (error: unknown): void => void lost.push(error);
    process.on('unhandledRejection', onLost);
    let fail!: () => void;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        fail = () => {
          controller.enqueue(new Uint8Array([1]));
          controller.error(new Error('client left'));
        };
      },
    });
    const { response, state } = responseWith(source);
    const ends: ResponseEnd[] = [];
    onResponseEnd(response, (end) => ends.push(end));
    const reader = state.body!.getReader();
    const read = reader.read().catch(() => undefined);
    // The read has to be waiting at the source.
    await new Promise((resolve) => setTimeout(resolve, 5));
    fail();
    await reader.cancel().catch(() => undefined);
    await read;
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off('unhandledRejection', onLost);
    expect(lost).toEqual([]);
    expect(ends).toHaveLength(1);
  });

  it('reports a reader that leaves, and stops the source', async () => {
    let cancelled: unknown;
    const { response, state } = responseWith(
      new ReadableStream({
        cancel(reason) {
          cancelled = reason;
        },
      }),
    );
    const ends: ResponseEnd[] = [];
    onResponseEnd(response, (end) => ends.push(end));
    await state.body?.cancel('gone');
    expect(ends).toEqual(['cancelled']);
    expect(cancelled).toBe('gone');
  });

  it('reads nothing ahead of the client', async () => {
    let pulls = 0;
    const { response } = responseWith(
      new ReadableStream({ pull: () => void pulls++ }, { highWaterMark: 0 }),
    );
    onResponseEnd(response, () => {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(pulls).toBe(0);
  });
});
