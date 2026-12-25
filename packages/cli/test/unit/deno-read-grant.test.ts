/** The read permission a Deno start task needs before ConfigPlugin can see a dotenv file. */
import { describe, expect, it } from 'vitest';
import { startTaskReads, withReadGrant } from '../../src/utils/deno-read-grant.ts';

const manifest = (tasks: Readonly<Record<string, unknown>>) => JSON.stringify({ tasks }, null, 2);
const RUN = 'deno run --allow-net --allow-env';

describe('startTaskReads', () => {
  it.each([
    [`${RUN} main.ts`, false],
    [`${RUN} --allow-read main.ts`, true],
    [`${RUN} -R main.ts`, true],
    ['deno run -A main.ts', true],
    ['deno run --allow-all main.ts', true],
    [`${RUN} --allow-read=.env,build main.ts`, true],
    [`${RUN} --allow-read=./.env main.ts`, true],
    [`${RUN} --allow-read=. main.ts`, true],
    [`${RUN} --allow-read=build main.ts`, false],
    [`${RUN} --env-file main.ts`, true],
    [`${RUN} --env-file=.env main.ts`, true],
    [`${RUN} --env-file=.env.local main.ts`, false],
    [`${RUN} --allow-reading main.ts`, false],
  ])('answers for %s', (start, expected) => {
    expect(startTaskReads(manifest({ start }), '.env')).toBe(expected);
  });

  it('compares the env-file flag with the dotenv file the project declares', () => {
    const source = manifest({ start: `${RUN} --env-file main.ts` });
    expect(startTaskReads(source, './.env')).toBe(true);
    expect(startTaskReads(source, 'config/app.env')).toBe(false);
  });

  it('says nothing about a project without a start task', () => {
    expect(startTaskReads(manifest({ dev: `${RUN} main.dev.ts` }), '.env')).toBe(true);
    expect(startTaskReads('{}', '.env')).toBe(true);
  });
});

describe('withReadGrant', () => {
  it('adds the flag to every start task the CLI wrote, and to nothing else', () => {
    const tasks = {
      start: `NODE_ENV=production ${RUN} main.ts`,
      'start:dev': 'deno run --watch --allow-net --allow-env main.ts',
      'start:debug': 'deno run --inspect=127.0.0.1:9230 --allow-net --allow-env main.ts',
      dev: `${RUN} main.dev.ts`,
      other: `${RUN} main.ts`,
    };
    const { contents, byHand } = withReadGrant(manifest(tasks), '.env');
    expect(byHand).toEqual([]);
    expect(JSON.parse(contents)).toEqual({
      tasks: {
        start: `NODE_ENV=production ${RUN} --allow-read main.ts`,
        'start:dev': 'deno run --watch --allow-net --allow-env --allow-read main.ts',
        'start:debug':
          'deno run --inspect=127.0.0.1:9230 --allow-net --allow-env --allow-read main.ts',
        dev: `${RUN} --allow-read main.dev.ts`,
        other: `${RUN} main.ts`,
      },
    });
  });

  it('names a task changed by hand and leaves it, in task order', () => {
    const source = manifest({
      dev: 'deno run --allow-net main.dev.ts',
      start: `${RUN} --unstable-kv main.ts`,
      'start:dev': `deno run --watch ${RUN.slice(9)} main.ts`,
    });
    const { contents, byHand } = withReadGrant(source, '.env');
    expect(byHand).toEqual(['start', 'dev']);
    expect(contents).toContain('deno run --watch --allow-net --allow-env --allow-read main.ts');
    expect(contents).toContain('--unstable-kv main.ts');
  });

  it('keeps comments and leaves tasks that already read the file byte for byte', () => {
    const source = `{\n  // tasks\n  "tasks": { "start": "deno run -A main.ts" },\n}\n`;
    expect(withReadGrant(source, '.env')).toEqual({ contents: source, byHand: [] });
  });
});
