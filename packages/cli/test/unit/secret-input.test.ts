/** The value `setu credentials set` reads: hidden in a terminal, whole from a pipe. @module */
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readSecretValue } from '../../src/secret-input.ts';
import { watchTerminal } from '../../src/terminal-watch.ts';

function streams() {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = '';
  output.on('data', (chunk) => {
    shown += String(chunk);
  });
  return { input, output, shown: () => shown };
}

describe('readSecretValue in a terminal', () => {
  it('returns the line and shows the question only', async () => {
    const s = streams();
    const watch = watchTerminal(s.input, s.output, () => {});
    const read = readSecretValue({ ...s, terminal: true, onInterrupt: () => {}, watch }, 'Value: ');
    s.input.write('hush\r');
    expect(await read).toBe('hush');
    await new Promise((resolve) => setImmediate(resolve));
    expect(s.shown()).toBe('\x1b[?2004hValue: \x1b[?2004l\n');
  });

  it('refuses a paste of several lines', async () => {
    const s = streams();
    const read = readSecretValue({ ...s, terminal: true, onInterrupt: () => {} }, 'Value: ');
    s.input.write('first\rsecond\r');
    await expect(read).rejects.toThrow('several lines');
  });

  it.each([
    ['a last line without its line break', ['first\rsecond']],
    ['a line that arrives in a later read', ['first\r', 'second\rthird\r']],
    ['an empty first line', ['\rsecond\r']],
  ])('refuses %s, and takes the whole paste before it answers', async (_name, chunks) => {
    const s = streams();
    const read = readSecretValue({ ...s, terminal: true, onInterrupt: () => {} }, 'Value: ');
    const settled = read.then(
      () => 'taken',
      () => 'refused',
    );
    for (const chunk of chunks) {
      s.input.write(chunk);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await expect(read).rejects.toThrow('several lines');
    expect(await settled).toBe('refused');
    expect(s.shown()).toBe('\x1b[?2004hValue: \x1b[?2004l\n');
    expect(s.input.readableLength).toBe(0);
  });

  it('holds a bracketed paste past the quiet period until its end marker', async () => {
    const s = streams();
    const read = readSecretValue({ ...s, terminal: true, onInterrupt: () => {} }, 'Value: ');
    s.input.write('\x1b[200~first\r');
    await new Promise((resolve) => setTimeout(resolve, 260));
    s.input.write('second\r\x1b[201~');
    await expect(read).rejects.toThrow('several lines');
    expect(s.shown()).toBe('\x1b[?2004hValue: \x1b[?2004l\n');
  });

  it('ends a paste whose end marker never comes when the input closes', async () => {
    const s = streams();
    const read = readSecretValue({ ...s, terminal: true, onInterrupt: () => {} }, 'Value: ');
    s.input.write('\x1b[200~hush\r');
    await new Promise((resolve) => setTimeout(resolve, 260));
    s.input.end();
    expect(await read).toBe('hush');
  });

  it('takes a single-line bracketed paste', async () => {
    const s = streams();
    const read = readSecretValue({ ...s, terminal: true, onInterrupt: () => {} }, 'Value: ');
    s.input.write('\x1b[200~hush\r\x1b[201~');
    expect(await read).toBe('hush');
    expect(s.shown()).toBe('\x1b[?2004hValue: \x1b[?2004l\n');
  });

  it('holds a second paste that starts as the first one ends', async () => {
    const s = streams();
    const read = readSecretValue({ ...s, terminal: true, onInterrupt: () => {} }, 'Value: ');
    s.input.write('\x1b[200~first\r\x1b[201~\x1b[200~');
    await new Promise((resolve) => setTimeout(resolve, 260));
    s.input.write('second\r\x1b[201~');
    await expect(read).rejects.toThrow('several lines');
  });

  it('takes the value when only empty lines follow it', async () => {
    const s = streams();
    const read = readSecretValue({ ...s, terminal: true, onInterrupt: () => {} }, 'Value: ');
    s.input.write('hush\r\r');
    expect(await read).toBe('hush');
  });

  it('reports Ctrl+C after the value as an interrupt, not as more lines', async () => {
    const s = streams();
    const run = new AbortController();
    const options = { ...s, terminal: true, onInterrupt: () => run.abort() };
    const read = readSecretValue(options, 'Value: ', run.signal);
    s.input.write('hush\r');
    await new Promise((resolve) => setTimeout(resolve, 20));
    s.input.write('\x03');
    expect(await read).toBeNull();
  });

  it('takes a line that ends in CR and LF as one', async () => {
    const s = streams();
    const read = readSecretValue({ ...s, terminal: true, onInterrupt: () => {} }, 'Value: ');
    s.input.write('hush\r\n');
    expect(await read).toBe('hush');
  });

  it('answers null when the run ends while the terminal is still watched', async () => {
    const s = streams();
    const run = new AbortController();
    const options = { ...s, terminal: true, onInterrupt: () => {} };
    const read = readSecretValue(options, 'Value: ', run.signal);
    s.input.write('hush\r');
    setTimeout(() => run.abort(), 20);
    expect(await read).toBeNull();
  });

  it('answers null and reports the interrupt on Ctrl+C', async () => {
    const s = streams();
    let interrupts = 0;
    const read = readSecretValue(
      { ...s, terminal: true, onInterrupt: () => interrupts++ },
      'Value: ',
    );
    s.input.write('\x03');
    expect(await read).toBeNull();
    expect(interrupts).toBe(1);
  });
});

describe('readSecretValue from a pipe', () => {
  const pipe = (chunks: readonly (string | Uint8Array)[], signal?: AbortSignal) => {
    const s = streams();
    for (const chunk of chunks) s.input.write(chunk);
    s.input.end();
    return readSecretValue(
      { ...s, terminal: false, onInterrupt: () => {} },
      'Value: ',
      signal,
    ).then((value) => [value, s.shown()]);
  };

  it.each([
    [['one\n'], 'one'],
    [['one\r\n'], 'one'],
    [['-----BEGIN\nabc\n', 'END-----\n'], '-----BEGIN\nabc\nEND-----'],
    [['two\n\n'], 'two\n'],
    [[], ''],
  ])('reads %j whole, without its last line break or a question', async (chunks, expected) => {
    expect(await pipe(chunks, new AbortController().signal)).toEqual([expected, '']);
  });

  it('refuses bytes that are not UTF-8', async () => {
    await expect(pipe([new Uint8Array([0xff, 0xfe])])).rejects.toThrow('not UTF-8');
  });

  it('reads a stream of strings, and passes on a failing one', async () => {
    const s = streams();
    s.input.setEncoding('utf8');
    s.input.end('é');
    const options = { terminal: false, onInterrupt: () => {} };
    expect(await readSecretValue({ ...s, ...options }, '')).toBe('é');
    const failing = streams();
    failing.input.destroy(new Error('gone'));
    await expect(readSecretValue({ ...failing, ...options }, '')).rejects.toThrow('gone');
  });

  it('answers null when the run is interrupted while it waits', async () => {
    const s = streams();
    const run = new AbortController();
    const read = readSecretValue({ ...s, terminal: false, onInterrupt: () => {} }, '', run.signal);
    run.abort('SIGINT');
    expect(await read).toBeNull();
  });
});
