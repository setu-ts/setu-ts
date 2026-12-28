import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const sourceRegister = new URL('../../../../scripts/lib/source-register.ts', import.meta.url).href;
const loggerModule = new URL('../../src/loggers/pino-logger.ts', import.meta.url).href;

/**
 * Logs once, then twice more before it exits. Two, because Pino's own destination
 * retries the lines that wait behind the one it is writing.
 */
const PROGRAM = `
const { PinoLogger } = await import(${JSON.stringify(loggerModule)});
const root = await PinoLogger.create({ redact: ['password'], bindings: { service: 'shop' } });
const logger = root.child({ part: 'stop' });
logger.info('ready', { password: 'letmein', attempt: 1 });
process.stdin.once('data', () => {
  logger.info('stopping');
  logger.info('stopped');
  process.exit(7);
});
`;

/** Runs the program; `stop` acts on it once its first line has arrived. */
async function run(stop: (child: ReturnType<typeof start>) => void) {
  const child = start();
  let output = '';
  const exited = once(child, 'close');
  const limit = setTimeout(() => child.kill('SIGKILL'), 20_000);
  child.stderr.pipe(process.stderr, { end: false });
  child.stdout.on('data', (chunk: Buffer) => {
    const first = !output.includes('\n');
    output += chunk.toString();
    if (first && output.includes('\n')) stop(child);
  });
  const [code, signal] = (await exited) as [number | null, NodeJS.Signals | null];
  clearTimeout(limit);
  return { code, signal, output };
}

function start() {
  return spawn(
    process.execPath,
    ['--import', sourceRegister, '--input-type=module', '--eval', PROGRAM],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
}

describe('the pino transport when its output closes', () => {
  it('lets the process exit after the last reader is gone', async () => {
    const { code, signal } = await run((child) => {
      child.stdout.destroy();
      child.stdout.once('close', () => child.stdin.write('stop'));
    });
    expect({ code, signal }).toEqual({ code: 7, signal: null });
  });

  it('writes one JSON line per entry, with bindings and redaction', async () => {
    const { code, output } = await run((child) => child.stdin.write('stop'));
    const lines = output.split('\n');
    expect(lines.pop()).toBe('');
    const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toEqual([
      {
        level: 30,
        time: expect.any(Number),
        service: 'shop',
        part: 'stop',
        password: '[Redacted]',
        attempt: 1,
        msg: 'ready',
      },
      { level: 30, time: expect.any(Number), service: 'shop', part: 'stop', msg: 'stopping' },
      { level: 30, time: expect.any(Number), service: 'shop', part: 'stop', msg: 'stopped' },
    ]);
    expect(code).toBe(7);
  });
});
