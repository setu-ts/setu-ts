import { describe, expect, it } from 'vitest';
import { withWriteGrant } from '../../../src/utils/deno-read-grant.ts';

const manifest = (tasks: Readonly<Record<string, string>>): string =>
  `${JSON.stringify({ tasks }, null, 2)}\n`;

describe('withWriteGrant', () => {
  it('gives every generated start task the folder, and the read that goes with it', () => {
    const { contents, byHand } = withWriteGrant(
      manifest({
        start: 'NODE_ENV=production deno run --allow-net --allow-env main.ts',
        'start:dev': 'deno run --watch --allow-net --allow-env --allow-read main.ts',
        test: 'deno test -A',
      }),
      './uploads',
    );
    expect(JSON.parse(contents).tasks).toEqual({
      start:
        'NODE_ENV=production deno run --allow-net --allow-env --allow-read --allow-write=./uploads main.ts',
      'start:dev':
        'deno run --watch --allow-net --allow-env --allow-read --allow-write=./uploads main.ts',
      test: 'deno test -A',
    });
    expect(byHand).toEqual([]);
  });

  it.each([
    'deno run -A main.ts',
    'deno run --allow-write main.ts',
    'deno run --allow-write=./x,./uploads/ a',
    'deno run -W=. a',
  ])('leaves %s, which already names a write permission', (start) => {
    const source = manifest({ start });
    expect(withWriteGrant(source, './uploads')).toEqual({ contents: source, byHand: [] });
  });

  it('names a task it cannot edit', () => {
    const source = manifest({ start: 'deno run --allow-net server.ts' });
    expect(withWriteGrant(source, './uploads')).toEqual({ contents: source, byHand: ['start'] });
  });

  it.each([
    ['another folder', 'deno run --allow-read --allow-write=./data main.ts'],
    ['an object', { command: 'deno run --allow-read main.ts' }],
  ])('names a task that grants or holds %s', (_label, start) => {
    const source = JSON.stringify({ tasks: { start } });
    expect(withWriteGrant(source, './uploads')).toEqual({ contents: source, byHand: ['start'] });
  });

  it('leaves an object task that may write', () => {
    const source = JSON.stringify({ tasks: { start: { command: 'deno run -A main.ts' } } });
    expect(withWriteGrant(source, './uploads')).toEqual({ contents: source, byHand: [] });
  });
});
