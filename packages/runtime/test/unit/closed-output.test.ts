/** A server keeps running when the reader of its output leaves. */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { ignoreClosedOutput } from '../../src/adapters/node/closed-output.ts';
import type { OutputStream } from '../../src/adapters/node/closed-output.ts';
import { buildNodeHost } from '../../src/adapters/node/node-runtime.ts';

const fault = (code: string): Error => Object.assign(new Error(code), { code });

describe('ignoreClosedOutput', () => {
  it('ignores a closed pipe, and is added once per stream', () => {
    const stream = new EventEmitter();
    ignoreClosedOutput(stream as OutputStream);
    ignoreClosedOutput(stream as OutputStream);
    expect(stream.listenerCount('error')).toBe(1);
    expect(() => stream.emit('error', fault('EPIPE'))).not.toThrow();
  });

  it('leaves any other output error as it was', () => {
    const stream = new EventEmitter();
    ignoreClosedOutput(stream as OutputStream);
    expect(() => stream.emit('error', fault('EIO'))).toThrow('EIO');
    expect(() => stream.emit('error', null)).toThrow();
  });

  it("leaves it to the application's own listener", () => {
    const stream = new EventEmitter();
    ignoreClosedOutput(stream as OutputStream);
    const seen: unknown[] = [];
    stream.on('error', (error) => seen.push(error));
    stream.emit('error', fault('EIO'));
    expect(seen).toHaveLength(1);
  });

  it('leaves it to a one-shot listener added before', () => {
    const stream = new EventEmitter();
    const seen: unknown[] = [];
    stream.once('error', (error) => seen.push(error));
    ignoreClosedOutput(stream as OutputStream);
    expect(() => stream.emit('error', fault('EIO'))).not.toThrow();
    expect(seen).toHaveLength(1);
    expect(() => stream.emit('error', fault('EIO'))).toThrow('EIO');
  });

  it('is installed on both output streams of the process', () => {
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    buildNodeHost({
      fs: {} as never,
      hostname: () => 'host',
      proc: {
        version: 'v24',
        env: {},
        exit: (() => {}) as never,
        on: () => {},
        stdout: stdout as OutputStream,
        stderr: stderr as OutputStream,
      },
    });
    expect([stdout.listenerCount('error'), stderr.listenerCount('error')]).toEqual([1, 1]);
  });

  // The control shows that Node itself ends the process here.
  for (const [name, guarded, survives] of [
    ['a guarded process goes on', true, true],
    ['an unguarded one ends', false, false],
  ] as const) {
    it(`with a real closed pipe, ${name}`, async () => {
      const module = new URL('../../src/adapters/node/closed-output.ts', import.meta.url).href;
      const guard = guarded
        ? `const { ignoreClosedOutput } = await import(${JSON.stringify(module)});
           ignoreClosedOutput(process.stdout);`
        : '';
      const child = spawn(process.execPath, [
        '--input-type=module',
        '-e',
        `${guard}
         let lines = 0;
         const timer = setInterval(() => {
           console.log('line');
           if (++lines === 20) { clearInterval(timer); process.exitCode = 7; }
         }, 10);`,
      ]);
      child.stderr.resume();
      child.stdout.once('data', () => child.stdout.destroy());
      const code = await new Promise((resolve) => child.once('exit', resolve));
      expect(code === 7).toBe(survives);
    });
  }
});
