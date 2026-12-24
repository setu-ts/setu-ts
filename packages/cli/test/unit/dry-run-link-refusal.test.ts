/**
 * A dry run refuses a target behind a link exactly as its real run does: each
 * command that plans writes runs the writer's containment check before it
 * prints a plan, so `--dry-run` cannot promise a write the real run refuses.
 */
import { describe, expect, it } from 'vitest';
import type { IFileSystem } from '@setu-ts/common';
import { runCli } from '../../src/cli.ts';
import { VERSION } from '../../src/version.ts';
import { createFakeFs, type FakeFs } from '../fixtures/fake-fs.ts';

/** The fake filesystem with every path under `linked` resolving outside the project. */
function linkedFs(base: FakeFs, linked: string): IFileSystem {
  return {
    ...base,
    realPath: (path) =>
      path === linked || path.startsWith(`${linked}/`)
        ? Promise.resolve(`/outside${path.slice(linked.length)}`)
        : base.realPath!(path),
  };
}

async function run(fs: IFileSystem, args: readonly string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    fs,
    cwd,
    now: () => 0,
    log: (line) => out.push(line),
    error: (line) => err.push(line),
    secret: () => 's'.repeat(64),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function workspace(): Promise<FakeFs> {
  const fs = createFakeFs();
  expect((await run(fs, ['new', 'ws', '--workspace', '--runtime', 'deno'], '/w')).code).toBe(0);
  const app = await run(fs, ['g', 'app', 'orders', '--template', 'rest'], '/w/ws');
  expect(app.code, app.err).toBe(0);
  return fs;
}

describe('a dry run refuses a target behind a link, as the real run does', () => {
  it.each([
    ['workspace broker', ['workspace', 'broker', 'redis'], '/w/ws', '/w/ws/docker'],
    ['workspace ports', ['workspace', 'ports', '--reallocate'], '/w/ws', '/w/ws/apps/orders'],
    ['sync', ['sync'], '/w/ws/apps/orders', '/w/ws/apps/orders/src'],
  ] as const)('%s', async (_label, args, cwd, linked) => {
    const base = await workspace();
    const fs = linkedFs(base, linked);
    const writes = base.projectWrites.length;
    const dry = await run(fs, [...args, '--dry-run'], cwd);
    expect(dry.code, dry.out).toBe(1);
    expect(dry.err).toContain('WOULD REFUSE:');
    expect(dry.out).not.toMatch(/^would (create|update) /m);
    const real = await run(fs, args, cwd);
    expect(real.code, real.out).not.toBe(0);
    expect(base.projectWrites.length).toBe(writes);
  });

  it('sync refuses a linked transport module when the config cannot be read', async () => {
    const member = '/w/ws/apps/orders';
    const base = await workspace();
    // A directory where the config should be: unreadable, so only the transport module is planned.
    await base.rm(`${member}/setu.config.ts`);
    await base.writeFile(`${member}/setu.config.ts/child`, new Uint8Array());
    const fs = linkedFs(base, `${member}/src/transport`);
    const dry = await run(fs, ['sync', '--dry-run'], member);
    expect(dry.code, dry.out).toBe(1);
    expect(dry.err).toContain('WOULD REFUSE:');
    expect(dry.err).not.toContain('setu sync wrote');
    const real = await run(fs, ['sync'], member);
    expect(real.code, real.out).toBe(1);
    expect(real.err).toContain('Cannot sync');
    expect(real.err).not.toContain('setu sync wrote');
  });

  it('workspace ports prints no advice before its refusal', async () => {
    const base = await workspace();
    // No recorded inspector port: the plan would advise setting start:debug.
    const manifest = JSON.parse(base.read('/w/ws/setu.workspace.json')) as {
      members: { inspectPort?: number }[];
    };
    for (const member of manifest.members) delete member.inspectPort;
    await base.writeFile(
      '/w/ws/setu.workspace.json',
      new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    );
    const advised = await run(base, ['workspace', 'ports', '--reallocate', '--dry-run'], '/w/ws');
    expect(advised.code, advised.err).toBe(0);
    expect(advised.out).toContain('Set start:debug');
    const refused = await run(
      linkedFs(base, '/w/ws/docker'),
      ['workspace', 'ports', '--reallocate', '--dry-run'],
      '/w/ws',
    );
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('WOULD REFUSE:');
    expect(refused.out).toBe('');
    // The real run refuses the same plan and prints no advice for it either.
    const real = await run(
      linkedFs(base, '/w/ws/docker'),
      ['workspace', 'ports', '--reallocate'],
      '/w/ws',
    );
    expect(real.code).toBe(1);
    expect(real.out).toBe('');
  });

  it('devtool enable', async () => {
    const base = createFakeFs({
      '/work/deno.json': JSON.stringify({
        tasks: { start: 'deno run --allow-net --allow-env main.ts' },
        imports: { '@setu-ts/common': `npm:@setu-ts/common@^${VERSION}` },
      }),
      '/work/setu.config.ts': 'export const createApp = makeApplicationFactory();',
    });
    const fs = linkedFs(base, '/work/main.dev.ts');
    const dry = await run(fs, ['devtool', 'enable', '--dry-run'], '/work');
    expect(dry.code, dry.out).toBe(1);
    expect(dry.err).toContain('WOULD REFUSE:');
    const real = await run(fs, ['devtool', 'enable'], '/work');
    expect(real.code).not.toBe(0);
    expect(base.has('/work/main.dev.ts')).toBe(false);
    // Positive control: without the link the same plan is printed and exits 0.
    expect((await run(base, ['devtool', 'enable', '--dry-run'], '/work')).code).toBe(0);
  });
});
