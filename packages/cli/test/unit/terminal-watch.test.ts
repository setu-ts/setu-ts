import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { UNWATCHED, watchTerminal } from '../../src/terminal-watch.ts';

function watched() {
  const input = new EventEmitter();
  const output = new EventEmitter();
  let closed = 0;
  const watch = watchTerminal(input, output, () => closed++);
  return { input, output, watch, closed: () => closed };
}

/** Every way a terminal's loss reaches the process. */
const LOSSES = [
  ['an input error', (h: ReturnType<typeof watched>) => h.input.emit('error', new Error('EIO'))],
  ['an output error', (h: ReturnType<typeof watched>) => h.output.emit('error', new Error('EIO'))],
  ['the end of the input', (h: ReturnType<typeof watched>) => h.input.emit('end')],
  ['a closed input', (h: ReturnType<typeof watched>) => h.input.emit('close')],
  [
    'a thrown raw-mode change or write',
    (h: ReturnType<typeof watched>) =>
      h.watch.touch(() => {
        throw new Error('EIO');
      }),
  ],
] as const;

describe('watchTerminal', () => {
  for (const [name, lose] of LOSSES) {
    it(`reports ${name} during a question, once however often it repeats`, async () => {
      const h = watched();
      let answer!: (value: string) => void;
      const question = h.watch.during(() => new Promise<string>((r) => (answer = r)), '');
      expect(h.closed()).toBe(0);
      lose(h);
      for (const [, again] of LOSSES) again(h);
      expect(h.closed()).toBe(1);
      answer('late');
      expect(await question).toBe('late');
    });

    it(`keeps ${name} between questions quiet until the next one, which is never asked`, async () => {
      const h = watched();
      lose(h);
      expect(h.closed()).toBe(0);
      let asked = false;
      const ask = () => {
        asked = true;
        return Promise.resolve('answer');
      };
      expect(await h.watch.during(ask, 'gone')).toBe('gone');
      expect(asked).toBe(false);
      expect(h.closed()).toBe(1);
    });
  }

  it('leaves a working terminal alone', async () => {
    const h = watched();
    let used = 0;
    h.watch.touch(() => used++);
    expect(await h.watch.during(() => Promise.resolve('typed'), '')).toBe('typed');
    expect(used).toBe(1);
    expect(h.closed()).toBe(0);
  });
});

it('watches nothing for input that is not a terminal', async () => {
  let used = 0;
  UNWATCHED.touch(() => used++);
  expect(used).toBe(1);
  expect(await UNWATCHED.during(() => Promise.resolve('typed'), '')).toBe('typed');
  expect(() =>
    UNWATCHED.touch(() => {
      throw new Error('EPIPE');
    }),
  ).toThrow('EPIPE');
});
