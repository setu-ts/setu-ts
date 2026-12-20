import { expect, it, vi } from 'vitest';
import { readSilence } from '../../src/diagnostics/silence.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { CHECK_FINDINGS } from '../fixtures/check-findings.ts';
import { MAX_EXISTING_FILE_BYTES } from '../../src/utils/file-writer.ts';
import { findingId } from '../../src/diagnostics/ids.ts';

const path = '/app/.setu-ts/check.json';
it('leaves absent files alone and matches global and exact-path entries against original findings', async () => {
  expect(await readSilence(createFakeFs(), '/app', CHECK_FINDINGS)).toEqual({
    findings: CHECK_FINDINGS,
    silenced: 0,
  });
  const fs = createFakeFs({
    [path]: JSON.stringify({
      silence: [
        'setu.W001',
        { id: 'setu.E003', path: 'src/controllers/index.ts' },
        'setu.E003',
        'setu.W002',
      ],
    }),
  });
  const result = await readSilence(fs, '/app', CHECK_FINDINGS);
  // Bare setu.E003 silences both the original drift fixture and the edited-barrel fixture.
  expect(result.silenced).toBe(4);
  expect(result.findings).toEqual(
    CHECK_FINDINGS.filter(
      (f) =>
        f.kind !== 'barrel-drift' &&
        f.kind !== 'no-config' &&
        !(f.kind === 'unwired' && f.outcome === 'unclassifiable'),
    ),
  );
});

it('invalidates the entire file for every invalid shape and both unsilenceable ids', async () => {
  const values = [
    null,
    [],
    {},
    { silence: [], extra: true },
    { silence: 'setu.E003' },
    { silence: [false] },
    { silence: [null] },
    { silence: [4] },
    { silence: ['unknown'] },
    { silence: ['setu.E011'] },
    { silence: ['setu.W004'] },
    { silence: [{ id: 'setu.E003' }] },
    { silence: [{ id: 'setu.E003', path: 4 }] },
    { silence: [{ id: 'setu.E003', path: 'src/index.ts', extra: 1 }] },
    ...['', '/absolute', '../escape', './local', 'a//b', 'a\\b'].map((path) => ({
      silence: ['setu.E003', { id: 'setu.E003', path }],
    })),
  ];
  for (const value of values) {
    const result = await readSilence(
      createFakeFs({ [path]: JSON.stringify(value) }),
      '/app',
      CHECK_FINDINGS,
    );
    expect(result.silenced, JSON.stringify(value)).toBe(0);
    expect(result.findings.slice(0, -1)).toEqual(CHECK_FINDINGS);
    expect(result.findings.at(-1)).toMatchObject({
      kind: 'check-config-invalid',
      path: '.setu-ts/check.json',
    });
  }
  for (const seed of [
    { [path]: '{' },
    { [path]: ' '.repeat(MAX_EXISTING_FILE_BYTES + 1) },
    { [`${path}/child`]: '' },
  ])
    expect((await readSilence(createFakeFs(seed), '/app', [])).findings[0]?.kind).toBe(
      'check-config-invalid',
    );
});

it('reports unmatched ids and exact paths without suppressing errors elsewhere', async () => {
  const result = await readSilence(
    createFakeFs({
      [path]: JSON.stringify({ silence: ['setu.E010', { id: 'setu.E003', path: 'other.ts' }] }),
    }),
    '/app',
    [CHECK_FINDINGS[2]],
  );
  expect(result.silenced).toBe(0);
  expect(result.findings.map((f) => f.kind)).toEqual([
    'barrel-drift',
    'silence-unmatched',
    'silence-unmatched',
  ]);
});

it('applies a crafted check.json in linear time: one id, many paths, repeated entries', async () => {
  // The work is counted, not timed, since a count does not move on a busy
  // machine. findingId reads a finding's kind twice, so matching each entry
  // against every finding reads it 2 × entries × findings times (8 × 10^6 here),
  // and bucketing reads it twice per finding. Each distinct entry is applied
  // once: hiding every match again for each of the 1,499 repeats of the bare id
  // would be 3 × 10^6 Set adds, against about 4,500 when deduplicated (one per
  // match of each distinct entry, one per distinct entry, and the known ids).
  let reads = 0;
  const findings = Array.from({ length: 2_000 }, (_, i) => {
    const finding = { path: `src/f${i % 500}.ts`, specifier: `./x${i}` };
    Object.defineProperty(finding, 'kind', {
      get: () => {
        reads += 1;
        return 'unresolved-import';
      },
    });
    return finding as typeof finding & { readonly kind: 'unresolved-import' };
  });
  const id = findingId(findings[0]!);
  const silence = [
    ...Array.from({ length: 500 }, (_, i) => ({ id, path: `src/f${i}.ts` })),
    ...Array.from({ length: 1_500 }, () => id),
    { id, path: 'src/absent.ts' },
  ];
  const fs = createFakeFs({ [path]: JSON.stringify({ silence }) });
  reads = 0;
  const spy = vi.spyOn(Set.prototype, 'add');
  let adds = 0;
  const result = await readSilence(fs, '/app', findings).finally(() => {
    adds = spy.mock.calls.length;
    spy.mockRestore();
  });
  expect(reads).toBeLessThanOrEqual(10 * findings.length);
  expect(adds).toBeLessThanOrEqual(10 * findings.length);
  expect(result.silenced).toBe(2_000);
  expect(result.findings).toEqual([
    { kind: 'silence-unmatched', entry: JSON.stringify({ id, path: 'src/absent.ts' }) },
  ]);
});
