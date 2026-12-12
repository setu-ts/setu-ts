import { expect, it, vi } from 'vitest';

// More E020 findings than one call's argument list can carry: a crafted module
// of many thousand unlisted classes once overflowed the stack when they were
// spread into a single push.
const FINDING_COUNT = 200_000;

vi.mock('../../src/diagnostics/modules.ts', async (importActual) => {
  const actual = await importActual<typeof import('../../src/diagnostics/modules.ts')>();
  return {
    ...actual,
    moduleDeclarationFindings: () =>
      Promise.resolve(
        Array.from({ length: FINDING_COUNT }, (_, index) => ({
          kind: 'module-declaration-missing' as const,
          path: 'src/modules/orders/x.service.ts',
          className: `C${index}`,
          property: 'providers' as const,
          moduleFile: 'src/modules/orders/orders.module.ts',
        })),
      ),
  };
});

const { diagnoseProject } = await import('../../src/diagnostics/diagnose.ts');
const { renderGenerateFindings } = await import('../../src/diagnostics/render.ts');
const { createFakeFs } = await import('../fixtures/fake-fs.ts');

const project = (): ReturnType<typeof createFakeFs> =>
  createFakeFs({
    '/app/src/modules/orders/orders.module.ts':
      "import { Module } from '@setu-ts/decorator-plugin';\n@Module({ providers: [] })\nexport class OrdersModule {}\n",
  });

it('collects more module-declaration findings than one argument list can carry', async () => {
  const diagnosis = await diagnoseProject(
    project(),
    '/app',
    new Set(['decorator-plugin', 'di-plugin']),
  );
  expect(
    diagnosis.findings.filter((finding) => finding.kind === 'module-declaration-missing'),
  ).toHaveLength(FINDING_COUNT);
});

it('reports every one of them after a generate into that module', async () => {
  const diagnosis = await diagnoseProject(
    project(),
    '/app',
    new Set(['decorator-plugin', 'di-plugin']),
  );
  const lines: string[] = [];
  renderGenerateFindings(diagnosis, (line) => lines.push(line), { module: 'orders' });
  expect(lines.filter((line) => line.includes('is not listed in @Module'))).toHaveLength(
    FINDING_COUNT,
  );
});
