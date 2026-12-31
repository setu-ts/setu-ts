import { expect } from 'vitest';

import { runCli } from '../../src/cli.ts';
import { createFakeFs, createRecorder } from './fake-fs.ts';

/** A workspace with one member, and a way to run further commands in it. */
export async function createWorkspace(flags: readonly string[] = []) {
  const fs = createFakeFs();
  const run = async (args: readonly string[], cwd = '/w/ws') => {
    const out = createRecorder();
    const err = createRecorder();
    const code = await runCli([...args], {
      fs,
      cwd,
      now: () => 0,
      log: out.sink,
      error: err.sink,
      portAvailable: () => Promise.resolve(true),
    });
    return { code, out: out.text(), err: err.text() };
  };
  expect((await run(['new', 'ws', '--workspace', ...flags], '/w')).code).toBe(0);
  expect((await run(['generate', 'app', 'orders', '--template', 'rest'])).code).toBe(0);
  const edit = async (path: string, change: (text: string) => string): Promise<string> => {
    const text = change(fs.read(path));
    await fs.writeFile(path, new TextEncoder().encode(text));
    return text;
  };
  return { fs, run, edit };
}
