import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli.ts';
import { createFakeFs, createRecorder } from '../fixtures/fake-fs.ts';

const FILE = 'conf/local.vars';

/** A standalone project whose configuration loads a dotenv file of its own name. */
async function customProject(runtime: string) {
  const fs = createFakeFs();
  const run = async (args: readonly string[], cwd = '/w/shop') => {
    const out = createRecorder();
    const err = createRecorder();
    const code = await runCli([...args], { fs, cwd, now: () => 0, log: out.sink, error: err.sink });
    return { code, out: out.text(), err: err.text() };
  };
  await run(['new', 'shop', '--template', 'rest', '--runtime', runtime], '/w');
  const config = fs
    .read('/w/shop/setu.config.ts')
    .replace("envFilePath: '.env'", `envFilePath: '${FILE}'`);
  expect(config).toContain(FILE);
  await fs.writeFile('/w/shop/setu.config.ts', new TextEncoder().encode(config));
  return { fs, run };
}

describe('a custom dotenv file setu add writes to', () => {
  it.each(['node', 'bun', 'deno'])('is left out of Git and the image on %s', async (runtime) => {
    const { fs, run } = await customProject(runtime);
    const ignores = ['.gitignore', '.dockerignore'].filter((name) => fs.has(`/w/shop/${name}`));
    expect(ignores).toContain('.gitignore');
    const listed = (name: string) =>
      fs
        .read(`/w/shop/${name}`)
        .split('\n')
        .filter((line) => line === FILE);

    const planned = await run(['add', 'database', '--type', 'drizzle', '--dry-run']);
    expect(planned.code, planned.err).toBe(0);
    expect(planned.out).not.toContain('Added conf/local.vars');
    const added = await run(['add', 'database', '--type', 'drizzle']);
    expect(added.code, added.err).toBe(0);
    expect(added.out).toContain(`Added ${FILE} to .gitignore: it holds DATABASE_URL.`);
    for (const name of ignores) expect(listed(name), name).toHaveLength(1);

    // Still listed once, whatever writes there next.
    for (const next of [['mail', '--provider', 'smtp'], ['auth']]) {
      const more = await run(['add', ...next]);
      expect(more.code, more.err).toBe(0);
    }
    for (const name of ignores) expect(listed(name), name).toHaveLength(1);
  });

  it('is named with the nested rule that shows it to Git', async () => {
    const { fs, run } = await customProject('node');
    await fs.writeFile('/w/shop/conf/.gitignore', new TextEncoder().encode('!*.vars\n'));
    for (const flags of [['--dry-run'], []]) {
      const added = await run(['add', 'database', '--type', 'drizzle', ...flags]);
      expect(added.code, added.err).toBe(0);
      expect(added.out).toContain(
        `conf/.gitignore exposes ${FILE} to Git: change that rule, or set DATABASE_URL in the environment.`,
      );
    }
  });

  it('is not called tracked when the same command created it', async () => {
    const { fs, run } = await customProject('node');
    const hint = `git rm --cached ${FILE}`;
    const created = await run(['add', 'database', 'mail', '--yes']);
    expect(created.code, created.err).toBe(0);
    expect(fs.has(`/w/shop/${FILE}`)).toBe(true);
    expect(created.out).not.toContain(hint);

    const other = await customProject('node');
    await other.fs.writeFile(`/w/shop/${FILE}`, new TextEncoder().encode('A=1\n'));
    const kept = await other.run(['add', 'database', 'mail', '--yes']);
    expect(kept.code, kept.err).toBe(0);
    expect(kept.out.split(hint)).toHaveLength(2);
  });

  it('stops before any write when an ignore file cannot be read', async () => {
    const { fs, run } = await customProject('node');
    await fs.rm('/w/shop/.gitignore');
    await fs.mkdir('/w/shop/.gitignore', { recursive: true });
    const writes = fs.projectWrites.length;
    expect((await run(['add', 'database', '--type', 'drizzle'])).code).toBe(1);
    expect(fs.projectWrites.length).toBe(writes);
  });
});
