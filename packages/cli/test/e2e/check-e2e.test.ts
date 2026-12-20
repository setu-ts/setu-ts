/** The gate and repair commands over real scaffolded project files. @module */
import * as nodeFs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createNodeRuntimeServices } from '@setu-ts/runtime';
import { tempDir } from '../../../../test/node-helpers.ts';
import { runCli } from '../../src/cli.ts';
import { detectPlugins } from '../../src/utils/plugin-detector.ts';
import { scanSeamSpecs } from '../../src/seams/registry.ts';
import { deriveNames } from '../../src/utils/names.ts';
import { createRecorder } from '../fixtures/fake-fs.ts';
import { expectRepairResolves } from './repair-pointer.ts';

const runtime = createNodeRuntimeServices();
let root = '';
beforeEach(async () => {
  root = await tempDir({ prefix: 'setu-check-' });
});
afterEach(async () => {
  await nodeFs.rm(root, { recursive: true, force: true });
});

async function run(args: readonly string[]) {
  const err = createRecorder();
  const log = createRecorder();
  const code = await runCli(args, {
    fs: runtime.fs!,
    cwd: root,
    now: () => runtime.now(),
    error: err.sink,
    log: log.sink,
  });
  return { code, err: err.text(), log: log.text() };
}

for (const template of ['rest', 'class-based', 'microservice']) {
  it(`checks and repairs every registration family present in a ${template} scaffold`, async () => {
    expect((await run(['new', 'shop', '--template', template])).code).toBe(0);
    const project = `${root}/shop`;
    const check = () => run(['check', '--dir', project]);
    const sync = () => run(['sync', '--dir', project]);
    expect(await check()).toMatchObject({ code: 0, err: '' });
    const installed = await detectPlugins(runtime.fs!, project);
    const config = await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8');
    let exercised = 0;
    for (const spec of scanSeamSpecs(installed)) {
      if (
        spec.exports.length === 0 ||
        (spec.requiresPlugin !== undefined && !installed.has(spec.requiresPlugin))
      )
        continue;
      // Only families this host actually wires are in this e2e's scope.
      if (!spec.exports.every((symbol) => config.includes(symbol))) continue;
      exercised++;
      const name = `probe-${spec.schematic}`;
      const path = `${spec.dir}/${name}${spec.suffix}`;
      const symbols = spec.importSymbols(deriveNames(name));
      const source = symbols.map((symbol) => `export const ${symbol} = {};`).join('\n');
      await nodeFs.mkdir(`${project}/${spec.dir}`, { recursive: true });
      await nodeFs.writeFile(`${project}/${path}`, source);
      const drift = await check();
      expect(drift.code, drift.err).toBe(1);
      expect(drift.err).toContain(path);
      expect((await sync()).code).toBe(0);
      expect((await check()).code).toBe(0);
      const canonical = await nodeFs.readFile(`${project}/${spec.barrel}`, 'utf8');

      const removed = canonical.replace(
        new RegExp(
          `(?:import|export)\\s+(?:type\\s+)?\\{[^}]*\\}\\s+from\\s*['"]\\./${name}${spec.suffix.replaceAll('.', '\\.')}['"];?`,
          'g',
        ),
        '',
      );
      expect(removed).not.toBe(canonical);
      await nodeFs.writeFile(`${project}/${spec.barrel}`, removed);
      const missingImport = await check();
      expect(missingImport.code, missingImport.err).toBe(1);
      expect(missingImport.err).toContain(path);
      expect((await sync()).code).toBe(0);
      expect(await nodeFs.readFile(`${project}/${spec.barrel}`, 'utf8')).toBe(canonical);

      // The real generate path produces the same barrel for the same name set.
      if (spec.schematic !== 'ingress') {
        await nodeFs.rm(`${project}/${path}`);
        const generated = await run(['generate', spec.schematic, name, '--dir', project]);
        expect(generated.code, generated.err).toBe(0);
        expect(await nodeFs.readFile(`${project}/${spec.barrel}`, 'utf8')).toBe(canonical);
      }
      await nodeFs.writeFile(`${project}/setu.config.ts`, `${config}\nvoid ${symbols[0]};\n`);
      const manual = await check();
      expect(manual.code).toBe(1);
      expect(manual.err).toContain('setu.E005');
      expect(manual.err).toContain(path);
      expect((await sync()).code).toBe(1);
      await nodeFs.writeFile(`${project}/setu.config.ts`, config);

      await nodeFs.writeFile(`${project}/${path}`, '');
      const skipped = await check();
      expect(skipped.code).toBe(1);
      expect(skipped.err).toContain('setu.E001');
      expect(skipped.err).toContain(path);
      expect((await sync()).code).toBe(1);
      expect(await nodeFs.readFile(`${project}/${path}`, 'utf8')).toBe('');
      await nodeFs.writeFile(`${project}/${path}`, source);
      expect((await sync()).code).toBe(0);
      expect((await check()).code).toBe(0);

      // Changing quotes and layout never changes the imported artifact sets.
      await nodeFs.writeFile(
        `${project}/${spec.barrel}`,
        canonical.replaceAll("'", '"').replaceAll('import {', 'import {\n'),
      );
      expect((await check()).code).toBe(0);
      await nodeFs.writeFile(`${project}/${spec.barrel}`, canonical);
    }
    expect(exercised).toBeGreaterThanOrEqual(4);

    // The first module takes the flat controllers and services with it, and
    // switches the config's registration lines.
    expect(
      (await run(['generate', 'module', 'orders', '--dir', project, '--adopt-controllers'])).code,
    ).toBe(0);
    const modularConfig = await nodeFs.readFile(`${project}/setu.config.ts`, 'utf8');
    expect(modularConfig).not.toContain('registerGeneratedRoutes');
    expect((await check()).code).toBe(0);
    const activationPath = `${project}/src/modules/index.ts`;
    const activation = await nodeFs.readFile(activationPath, 'utf8');
    await nodeFs.writeFile(activationPath, '');
    const inactive = await check();
    expect(inactive.code).toBe(1);
    expect(inactive.err).toContain('Module "orders"');
    expect((await sync()).code).toBe(0);
    expect(await nodeFs.readFile(activationPath, 'utf8')).toBe(activation);
    expect((await check()).code).toBe(0);
    const declaration = `${project}/src/modules/orders/${installed.has('decorator-plugin') ? 'orders.module.ts' : 'index.ts'}`;
    const declarationSource = await nodeFs.readFile(declaration, 'utf8');
    await nodeFs.writeFile(declaration, '');
    const missingModuleExport = await check();
    expect(missingModuleExport.code).toBe(1);
    expect(missingModuleExport.err).toContain('setu.E007');
    expect(missingModuleExport.err).toContain('src/modules/orders');
    expect((await sync()).code).toBe(1);
    expect(await nodeFs.readFile(declaration, 'utf8')).toBe('');
    await nodeFs.writeFile(declaration, declarationSource);
    expect((await sync()).code).toBe(0);
    expect((await check()).code).toBe(0);
    await nodeFs.writeFile(
      `${project}/setu.config.ts`,
      // A template literal no longer stops the check (V12-32); a global reflection
      // identifier still does.
      `${modularConfig}\nconst label = globalThis;`,
    );
    expect((await check()).code).toBe(0);
    expect((await run(['check', '--strict', '--dir', project])).code).toBe(1);
    await nodeFs.mkdir(`${project}/.setu-ts`, { recursive: true });
    await nodeFs.writeFile(
      `${project}/.setu-ts/check.json`,
      JSON.stringify({ silence: ['setu.W001'] }),
    );
    expect((await run(['check', '--strict', '--dir', project])).code).toBe(0);
    // Dozens of real check/sync/generate runs: the microservice case took 22 s of the
    // default 30 s on a green CI runner and timed out on a slower one.
  }, 120_000);
}

it('checks two workspace members and names the broken member', async () => {
  expect((await run(['new', 'workspace', '--workspace'])).code).toBe(0);
  const workspace = `${root}/workspace`;
  for (const name of ['orders', 'billing'])
    expect(
      (await run(['generate', 'app', name, '--template', 'rest', '--dir', workspace])).code,
    ).toBe(0);
  expect((await run(['check', '--dir', workspace])).code).toBe(0);
  await nodeFs.writeFile(
    `${workspace}/apps/billing/src/controllers/extra.controller.ts`,
    'export function registerExtraRoutes() {}',
  );
  const result = await run(['check', '--dir', workspace]);
  expect(result.code).toBe(1);
  expect(result.err).toContain('billing: error setu.E003:');
  expect((await run(['sync', '--dir', workspace])).code).toBe(0);
  expect((await run(['check', '--dir', workspace])).code).toBe(0);
});

it('keeps a member config that passes transport options through sync and check', async () => {
  expect((await run(['new', 'workspace', '--workspace'])).code).toBe(0);
  const workspace = `${root}/workspace`;
  // billing serves gRPC and orders calls it, so orders' CLI-owned transport
  // module renders the `GrpcPlugin` call and its `TransportOptions` parameter.
  expect(
    (
      await run([
        'generate',
        'app',
        'billing',
        '--template',
        'microservice',
        '--rpc',
        'grpc',
        '--dir',
        workspace,
      ])
    ).code,
  ).toBe(0);
  expect(
    (
      await run([
        'generate',
        'app',
        'orders',
        '--template',
        'microservice',
        '--depends-on',
        'billing',
        '--dir',
        workspace,
      ])
    ).code,
  ).toBe(0);
  const member = `${workspace}/apps/orders`;
  const config = `${member}/setu.config.ts`;
  const original = await nodeFs.readFile(config, 'utf8');
  expect(original).toContain('...transportPlugins(),');
  // The options live in the config — the file no command rewrites — passed
  // through the call, which `setu check` and `setu sync` still read.
  const edited = original.replace(
    '...transportPlugins(),',
    '...transportPlugins({ grpc: { clientInterceptors: [] } }),',
  );
  expect(edited).not.toBe(original);
  await nodeFs.writeFile(config, edited);
  // A dry run plans no change: the module depends on the manifest alone, and
  // the config is the developer's.
  const dry = await run(['sync', '--dry-run', '--dir', member]);
  expect(dry.code, dry.err).toBe(0);
  expect(
    dry.log.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('unchanged ')),
  ).toEqual([]);
  // The check still finds the module through the call, with its argument.
  const checked = await run(['check', '--dir', member]);
  expect(checked.code, checked.err).toBe(0);
  expect(checked.log).toMatch(/\b0 error\(s\)/);
  // A real sync leaves the config exactly as the developer wrote it.
  expect((await run(['sync', '--dir', member])).code).toBe(0);
  expect(await nodeFs.readFile(config, 'utf8')).toBe(edited);
});

it('refuses a workspace member reached through a symbolic link, writing nothing through it', async () => {
  expect((await run(['new', 'workspace', '--workspace'])).code).toBe(0);
  const workspace = `${root}/workspace`;
  expect(
    (await run(['generate', 'app', 'orders', '--template', 'rest', '--dir', workspace])).code,
  ).toBe(0);
  // The member's real files move outside the workspace; a link takes their place.
  const outside = `${root}/outside`;
  await nodeFs.rename(`${workspace}/apps/orders`, outside);
  await nodeFs.symlink(outside, `${workspace}/apps/orders`);
  const sentinel = `${outside}/src/controllers/index.ts`;
  await nodeFs.writeFile(sentinel, 'sentinel\n');
  for (const command of ['sync', 'check']) {
    const result = await run([command, '--dir', workspace]);
    expect(result.code, command).toBe(1);
    expect(result.err).toContain('orders: ');
    expect(result.err).toContain('is a symlinked member of the workspace');
  }
  expect(await nodeFs.readFile(sentinel, 'utf8')).toBe('sentinel\n');
});

it('fails on a setu.config.ts it cannot read, and only warns when there is none', async () => {
  expect((await run(['new', 'shop', '--template', 'rest'])).code).toBe(0);
  const project = `${root}/shop`;
  await nodeFs.rm(`${project}/setu.config.ts`);
  const missing = await run(['check', '--dir', project]);
  expect(missing.code).toBe(0);
  expect(missing.err).toContain('warning setu.W002:');
  await nodeFs.mkdir(`${project}/setu.config.ts`);
  const unreadable = await run(['check', '--dir', project]);
  expect(unreadable.code).toBe(1);
  expect(unreadable.err).toContain('error setu.E012: Cannot read setu.config.ts: not-a-file');
  expect(unreadable.err).not.toContain('setu.W002');
  // An unlisted artifact sync would otherwise add — and might double-register, since
  // the hand registrations it must leave out live in the config it cannot read.
  await nodeFs.writeFile(
    `${project}/src/controllers/extra.controller.ts`,
    'export function registerExtraRoutes() {}',
  );
  const barrelPath = `${project}/src/controllers/index.ts`;
  const barrel = await nodeFs.readFile(barrelPath, 'utf8');
  const synced = await run(['sync', '--dir', project]);
  expect(synced.code).toBe(1);
  expect(synced.err).toContain('setu sync wrote nothing: setu.config.ts cannot be read');
  expect(await nodeFs.readFile(barrelPath, 'utf8')).toBe(barrel);
});

it('reports an unreadable artifact, and sync keeps the barrel import it cannot verify', async () => {
  expect((await run(['new', 'shop', '--template', 'rest'])).code).toBe(0);
  const project = `${root}/shop`;
  expect((await run(['generate', 'controller', 'orders', '--dir', project])).code).toBe(0);
  const barrelPath = `${project}/src/controllers/index.ts`;
  const barrel = await nodeFs.readFile(barrelPath, 'utf8');
  // Over the 1 MiB read cap: the scanner cannot tell what it exports.
  const artifact = `${project}/src/controllers/orders.controller.ts`;
  await nodeFs.appendFile(artifact, `// ${'x'.repeat(1024 * 1024)}\n`);
  const checked = await run(['check', '--dir', project]);
  expect(checked.code).toBe(1);
  expect(checked.err).toContain(
    'error setu.E013: Cannot read src/controllers/orders.controller.ts: too-large',
  );
  const synced = await run(['sync', '--dir', project]);
  expect(synced.code).toBe(1);
  expect(synced.err).toContain('setu.E013');
  expect(await nodeFs.readFile(barrelPath, 'utf8')).toBe(barrel);
  // Unlisted, the same file is still reported: it is never silently passed.
  await nodeFs.writeFile(barrelPath, '');
  expect((await run(['check', '--dir', project])).err).toContain('setu.E013');
});

it('V13-18 reports E020 for a class artifact the module declaration does not list', async () => {
  expect((await run(['new', 'shop', '--template', 'class-based'])).code).toBe(0);
  const project = `${root}/shop`;
  expect(
    (await run(['generate', 'module', 'orders', '--dir', project, '--adopt-controllers'])).code,
  ).toBe(0);
  const declaration = `${project}/src/modules/orders/orders.module.ts`;
  const original = await nodeFs.readFile(declaration, 'utf8');
  // A spread is not a plain array the CLI can edit, so the service is written
  // with advice and the declaration does not list it.
  await nodeFs.writeFile(
    declaration,
    original.replace(/providers: \[[^\]]*\]/, 'providers: [...SHARED]'),
  );
  expect(
    (await run(['generate', 'service', 'x', '--module', 'orders', '--dir', project])).code,
  ).toBe(0);
  // Back to a plain array that still does not name XService: the spread is
  // undecidable, so the scanner proves nothing; the plain array decides.
  await nodeFs.writeFile(declaration, original);
  const checked = await run(['check', '--dir', project]);
  expect(checked.code).toBe(1);
  expect(checked.err).toContain('setu.E020');
  expect(checked.err).toContain(
    'src/modules/orders/x.service.ts: XService is not listed in @Module({ providers }) in src/modules/orders/orders.module.ts; add it there.',
  );
  // Listing the class in the array clears the finding — with the IMPORT the
  // array entry needs, or the fixed file would not compile. Keep every provider
  // the adoption already listed (GreetingService) and ADD XService beside them.
  await nodeFs.writeFile(
    declaration,
    original
      .replace(
        "import { Module } from '@setu-ts/decorator-plugin';",
        "import { Module } from '@setu-ts/decorator-plugin';\nimport { XService } from './x.service.ts';",
      )
      .replace(/providers: \[([^\]]*)\]/, 'providers: [$1, XService]'),
  );
  const fixed = await run(['check', '--dir', project]);
  expect(fixed.err).not.toContain('setu.E020');
  expect(fixed.code).toBe(0);
}, 120_000);

it('warns on a stale brief, never on a stamp-only difference, and honours --strict and silencing', async () => {
  expect((await run(['new', 'shop', '--template', 'rest'])).code).toBe(0);
  const project = `${root}/shop`;
  // No AGENTS.md at all: nothing to check, nothing reported.
  const fresh = await run(['check', '--dir', project]);
  expect(fresh.code).toBe(0);
  expect(fresh.err).not.toContain('setu.W008');
  expect((await run(['agents', '--dir', project])).code).toBe(0);
  expect((await run(['check', '--dir', project])).err).not.toContain('setu.W008');
  const brief = await nodeFs.readFile(`${project}/AGENTS.md`, 'utf8');
  await nodeFs.writeFile(
    `${project}/AGENTS.md`,
    brief.replace('## Commands', '## Commands (edited)'),
  );
  const stale = await run(['check', '--dir', project]);
  expect(stale.code).toBe(0);
  expect(stale.err).toContain('warning setu.W008:');
  expect((await run(['check', '--strict', '--dir', project])).code).toBe(1);
  // A version stamp alone is not staleness — not even under --strict.
  await nodeFs.writeFile(`${project}/AGENTS.md`, brief.replace('# Setu-TS ', '# Setu-TS old-'));
  const stamped = await run(['check', '--strict', '--dir', project]);
  expect(stamped.code).toBe(0);
  expect(stamped.err).not.toContain('setu.W008');
  // The warning is silencable like every other warning.
  await nodeFs.mkdir(`${project}/.setu-ts`, { recursive: true });
  await nodeFs.writeFile(
    `${project}/.setu-ts/check.json`,
    JSON.stringify({ silence: ['setu.W008'] }),
  );
  await nodeFs.writeFile(
    `${project}/AGENTS.md`,
    brief.replace('## Commands', '## Commands (edited)'),
  );
  expect((await run(['check', '--strict', '--dir', project])).code).toBe(0);
}, 120_000);

it('prints the docs and repair pointer lines for a planted finding', async () => {
  expect((await run(['new', 'shop', '--template', 'rest'])).code).toBe(0);
  const project = `${root}/shop`;
  await nodeFs.writeFile(
    `${project}/src/controllers/extra.controller.ts`,
    'export function registerExtraRoutes() {}',
  );
  const result = await run(['check', '--dir', project]);
  expect(result.code).toBe(1);
  const lines = result.err.split('\n');
  expect(lines).toContain('  Docs: https://setu-ts.dev/packages/cli/check-repairs/#setue003');
  expect(lines).toContain(
    '  Repair: node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue003',
  );
});

/**
 * Installs this tree's CLI package at `<dir>/node_modules/@setu-ts/cli` as a
 * directory link to `packages/cli` — the link a pnpm workspace install makes —
 * because these projects are scaffolded but never installed.
 */
async function linkCli(dir: string): Promise<void> {
  await nodeFs.mkdir(`${dir}/node_modules/@setu-ts`, { recursive: true });
  await nodeFs.symlink(
    fileURLToPath(new URL('../..', import.meta.url)),
    `${dir}/node_modules/@setu-ts/cli`,
    'dir',
  );
}

it('the printed repair path opens the finding section from a project and from a workspace member', async () => {
  expect((await run(['new', 'shop', '--template', 'rest'])).code).toBe(0);
  const project = `${root}/shop`;
  await linkCli(project);
  await nodeFs.writeFile(
    `${project}/src/controllers/extra.controller.ts`,
    'export function registerExtraRoutes() {}',
  );
  const standalone = await run(['check', '--dir', project]);
  expect(standalone.code).toBe(1);
  expect(await expectRepairResolves(standalone.err, project, 'setu.E003')).toBe(
    'node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue003',
  );

  expect((await run(['new', 'workspace', '--workspace'])).code).toBe(0);
  const workspace = `${root}/workspace`;
  expect(
    (await run(['generate', 'app', 'billing', '--template', 'rest', '--dir', workspace])).code,
  ).toBe(0);
  await linkCli(workspace);
  const member = `${workspace}/apps/billing`;
  await nodeFs.writeFile(
    `${member}/src/controllers/extra.controller.ts`,
    'export function registerExtraRoutes() {}',
  );
  for (const dir of [workspace, member]) {
    const result = await run(['check', '--dir', dir]);
    expect(result.code, dir).toBe(1);
    expect(await expectRepairResolves(result.err, member, 'setu.E003')).toBe(
      '../../node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue003',
    );
  }
}, 120_000);

it('a real --json run writes one parseable document with the documented shape', async () => {
  expect((await run(['new', 'shop', '--template', 'rest'])).code).toBe(0);
  const project = `${root}/shop`;
  const clean = await run(['check', '--json', '--dir', project]);
  expect(clean.code).toBe(0);
  expect(clean.err).toBe('');
  const cleanDoc = JSON.parse(clean.log) as {
    version: number;
    projects: {
      dir: string;
      errors: number;
      warnings: number;
      silenced: number;
      findings: unknown[];
    }[];
  };
  expect(cleanDoc.version).toBe(1);
  expect(cleanDoc.projects).toHaveLength(1);
  expect(cleanDoc.projects[0]).toEqual({
    dir: project,
    errors: 0,
    warnings: 0,
    silenced: 0,
    findings: [],
  });
  await nodeFs.writeFile(
    `${project}/src/controllers/extra.controller.ts`,
    'export function registerExtraRoutes() {}',
  );
  const result = await run(['check', '--json', '--dir', project]);
  expect(result.code).toBe(1);
  expect(result.err).toBe('');
  const doc = JSON.parse(result.log) as {
    version: number;
    projects: {
      dir: string;
      member?: string;
      errors: number;
      warnings: number;
      silenced: number;
      findings: {
        id: string;
        severity: string;
        path: string;
        message: string;
        lines: string[];
        docsUrl: string;
        repair: string;
      }[];
    }[];
  };
  expect(doc.version).toBe(1);
  expect(doc.projects).toHaveLength(1);
  const entry = doc.projects[0]!;
  expect(Object.keys(entry)).toEqual(['dir', 'errors', 'warnings', 'silenced', 'findings']);
  expect(entry.dir).toBe(project);
  expect(entry.errors).toBe(1);
  expect(entry.warnings).toBe(0);
  expect(entry.silenced).toBe(0);
  expect(entry.findings).toHaveLength(1);
  const finding = entry.findings[0]!;
  expect(Object.keys(finding)).toEqual([
    'id',
    'severity',
    'path',
    'message',
    'lines',
    'docsUrl',
    'repair',
  ]);
  expect(finding.id).toBe('setu.E003');
  expect(finding.severity).toBe('error');
  expect(finding.path).toBe('src/controllers/index.ts');
  expect(finding.message).toContain('src/controllers/index.ts has barrel drift');
  expect(finding.message).toContain('extra.controller.ts');
  expect(finding.docsUrl).toBe('https://setu-ts.dev/packages/cli/check-repairs/#setue003');
  expect(finding.repair).toBe('node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue003');
});

it('checks the workspace root brief only when the run targets the root', async () => {
  expect((await run(['new', 'workspace', '--workspace'])).code).toBe(0);
  const workspace = `${root}/workspace`;
  expect(
    (await run(['generate', 'app', 'orders', '--template', 'rest', '--dir', workspace])).code,
  ).toBe(0);
  expect((await run(['agents', '--dir', workspace])).code).toBe(0);
  const rootBrief = await nodeFs.readFile(`${workspace}/AGENTS.md`, 'utf8');
  await nodeFs.writeFile(
    `${workspace}/AGENTS.md`,
    rootBrief.replace('## Commands', '## Commands (edited)'),
  );
  // The member, addressed directly: its own brief is current and the root's is not checked.
  const member = await run(['check', '--dir', `${workspace}/apps/orders`]);
  expect(member.code).toBe(0);
  expect(member.err).not.toContain('setu.W008');
  // The run at the root: the root's brief is checked and reported.
  const atRoot = await run(['check', '--dir', workspace]);
  expect(atRoot.code).toBe(0);
  expect(atRoot.err).toContain('warning setu.W008:');
  expect(atRoot.err).not.toContain('orders: warning setu.W008');
}, 120_000);
