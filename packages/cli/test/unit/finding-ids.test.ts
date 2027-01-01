import { expect, it } from 'vitest';
import { FINDING_IDS, findingId, findingPath } from '../../src/diagnostics/ids.ts';
import { CHECK_FINDINGS } from '../fixtures/check-findings.ts';

it('assigns exactly one unique stable id to each finding kind and wiring outcome', () => {
  const ids = Object.values(FINDING_IDS).flatMap((value) =>
    typeof value === 'string' ? [value] : Object.values(value),
  );
  expect(new Set(ids).size).toBe(35);
  expect(new Set(CHECK_FINDINGS.map(findingId))).toEqual(new Set(ids));
  expect(ids).toEqual([
    'setu.E001',
    'setu.E002',
    'setu.E003',
    'setu.E004',
    'setu.E005',
    'setu.E006',
    'setu.W001',
    'setu.E007',
    'setu.E008',
    'setu.E009',
    'setu.E010',
    'setu.E011',
    'setu.W002',
    'setu.W003',
    'setu.W004',
    'setu.E012',
    'setu.E013',
    'setu.E014',
    'setu.E015',
    'setu.E016',
    'setu.E017',
    'setu.E018',
    'setu.W005',
    'setu.W006',
    'setu.W007',
    'setu.E019',
    'setu.E020',
    'setu.W008',
    'setu.E021',
    'setu.E022',
    'setu.W009',
    'setu.W010',
    'setu.W011',
    'setu.W012',
    'setu.W013',
  ]);
});

it('uses project-relative primary paths for path entries and ordering', () => {
  expect(CHECK_FINDINGS.map(findingPath)).toEqual([
    'src/controllers/bad.controller.ts',
    'src/controllers/Bad.controller.ts',
    'src/controllers/index.ts',
    'src/controllers/index.ts',
    'src/controllers/manual.controller.ts',
    'src/controllers/index.ts',
    'src/modules/orders',
    'src/modules/Bad',
    'src/modules/orders',
    'src/routes',
    '.setu-ts/check.json',
    'setu.config.ts',
    'setu.config.ts',
    'setu.config.ts',
    '.setu-ts/check.json',
    'setu.config.ts',
    'src/controllers/huge.controller.ts',
    'src/modules',
    'src/modules/index.ts',
    'src/controllers/a/orders.controller.ts',
    'app/routes/_app/products._index.tsx',
    'app/routes/broken.tsx',
    'setu.config.ts',
    'app/routes/_app/products._index.tsx',
    'setu.config.ts',
    'src/modules/orders/index.ts',
    'src/controllers/legacy.ts',
    'src/modules/orders/x.service.ts',
    'AGENTS.md',
    'src/controllers/index.ts',
    'src/modules/orders/index.ts',
    'setu.config.ts',
    'app/routes/orphan.tsx',
    'setu.config.ts',
    'src/gateways/feed.gateway.ts',
    'src/modules/orders/orders.service.ts',
  ]);
});
