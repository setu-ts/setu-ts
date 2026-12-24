import { describe, expect, it } from 'vitest';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';
import { runCli } from '../../src/cli.ts';
import { PROGRAM_NAME, TARGET_RUNTIMES } from '../../src/constants.ts';
import { listSchematics } from '../../src/schematics/registry.ts';

async function helpText(argv: readonly string[]): Promise<string> {
  const out = createRecorder();
  await runCli(argv, {
    fs: createFakeFs(),
    cwd: '/work',
    now: () => 0,
    log: out.sink,
    error: () => {},
  });
  return out.text();
}

describe('help output', () => {
  it('interpolates PROGRAM_NAME', async () => {
    expect(await helpText(['--help'])).toContain(PROGRAM_NAME);
  });

  it('never spells the old setu-ts invocation', async () => {
    for (const argv of [['--help'], [], ['help'], ['generate', '--help']]) {
      expect(await helpText(argv)).not.toContain('setu-ts ');
    }
  });

  it('names both commands and their aliases', async () => {
    const text = await helpText(['--help']);
    expect(text).toContain('new, n');
    expect(text).toContain('generate, g');
    expect(text).toContain('build                          Bundle a Node service for production');
    expect(text).toContain('check                          Check CLI-owned wiring');
    expect(text).toContain(
      'sync                           Regenerate CLI-managed project and workspace files',
    );
  });

  it('describes workspace-root regeneration in sync help', async () => {
    const text = await helpText(['sync', '--help']);
    expect(text).toContain(
      'Print the file plan and the findings a sync would leave, write nothing',
    );
    expect(text).toContain('workspace');
  });

  it('documents the production build flags', async () => {
    const text = await helpText(['build', '--help']);
    expect(text).toContain('--dir');
    expect(text).toContain('--dry-run');
  });

  it('documents every runtime target', async () => {
    const text = await helpText(['--help']);
    for (const runtime of TARGET_RUNTIMES) {
      expect(text).toContain(runtime);
    }
  });

  it('documents --dry-run and --dir', async () => {
    const text = await helpText(['--help']);
    expect(text).toContain('--dry-run');
    expect(text).toContain('--dir');
  });

  it('documents class-based as the decorators-and-DI opt-in', async () => {
    const text = await helpText(['new', '--help']);
    expect(text).toContain('class-based');
    expect(text).toContain('decorators, constructor injection');
    expect(/--di\b/.test(text)).toBe(false);
  });

  it('does not offer the retired independent DI switch', async () => {
    // Word-boundary matched, not substring: `generate --help` documents
    // `--dir <path>`, which contains `--di`.
    expect(/--di\b/.test(await helpText(['generate', '--help']))).toBe(false);
    expect(/--di\b/.test(await helpText(['new', '--help']))).toBe(false);
  });

  it('lists every registered schematic, from the registry', async () => {
    const text = await helpText(['--help']);
    for (const { name } of listSchematics()) {
      expect(text).toContain(name);
    }
    expect(text).toContain('custom');
  });

  it('lists all eighteen built-in schematics plus custom in generate help', async () => {
    const text = await helpText(['generate', '--help']);
    expect(listSchematics()).toHaveLength(18);
    for (const { name } of listSchematics()) {
      expect(text).toContain(name);
    }
    expect(text).toContain('custom <schematic-name>');
  });

  it('documents --broker and --queue with the registry-derived lists', async () => {
    const { listBrokers, listQueues } = await import('../../src/workspace/transport.ts');
    const text = await helpText(['new', '--help']);
    expect(text).toContain('--broker <name>');
    expect(text).toContain('--queue <name>');
    // Rendered from the registry, not hand-written, so they cannot drift.
    expect(text).toContain(listBrokers().join(' | '));
    expect(text).toContain(listQueues().join(' | '));
  });

  it('documents --yes as the escape hatch taking every `new` and `add` default', async () => {
    // V13-178: `add` prompts for its backends too, so the top-level line names
    // both commands rather than `new` alone.
    const text = await helpText(['new', '--help']);
    expect(text).toContain('--yes, -y');
    const top = await helpText(['--help']);
    expect(top).toContain('--yes, -y');
    expect(top).toContain('Take every `new` and `add` default and ask nothing');
  });
});
