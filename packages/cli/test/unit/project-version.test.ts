import { describe, expect, it } from 'vitest';

import { newerCliRefusal } from '../../src/utils/project-version.ts';
import { VERSION } from '../../src/version.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import { createWorkspace } from '../fixtures/workspace-run.ts';

const manifest = (kernel: string, more: Record<string, string> = {}): string =>
  JSON.stringify({ dependencies: { '@setu-ts/kernel': kernel, ...more } });

async function refusal(files: Record<string, string>, dirs = ['/w/p']) {
  return await newerCliRefusal(createFakeFs(files), dirs, 'add');
}

describe('a CLI on another release line than the project', () => {
  it.each(['^0.1.0', '~0.1.9', '0.1', 'npm:@setu-ts/kernel@^0.1.0', 'v0.1.2'])(
    'is refused for %s, naming the project version',
    async (pin) => {
      const lines = await refusal({ '/w/p/package.json': manifest(pin) });
      expect(lines?.join('\n')).toContain(`(@setu-ts/kernel ${pin}) than this setu (${VERSION})`);
      expect(lines?.join('\n')).toContain('npx @setu-ts/cli@0.1 add');
    },
  );

  it.each([`^${VERSION}`, `~${VERSION}`, VERSION, '^999.0.0', 'workspace:*', '*', 'file:../k'])(
    'is accepted for %s',
    async (pin) => {
      expect(await refusal({ '/w/p/package.json': manifest(pin) })).toBeUndefined();
    },
  );

  it('is not decided by a range that fits either, the CLI pin or another package', async () => {
    const files = {
      '/w/p/package.json': manifest(`^0.1.0 || ^${VERSION}`, {
        '@setu-ts/cli': '^0.1.0',
        kleur: '^0.1.0',
      }),
    };
    expect(await refusal(files)).toBeUndefined();
  });

  it('names the oldest member, and the command of its runtime', async () => {
    const files = {
      '/w/a/deno.json': JSON.stringify({
        imports: { '@setu-ts/kernel': 'npm:@setu-ts/kernel@^0.2.0' },
      }),
      '/w/b/deno.json': JSON.stringify({
        imports: { '@setu-ts/kernel': 'npm:@setu-ts/kernel@^0.1.0' },
      }),
    };
    const lines = await refusal(files, ['/w/a', '/w/b']);
    expect(lines?.[1]).toContain('deno run -A --no-lock npm:@setu-ts/cli@0.1 add');
    const bun = await refusal({ '/w/p/package.json': manifest('^0.1.0'), '/w/p/bun.lock': '{}' });
    expect(bun?.[1]).toContain('bunx @setu-ts/cli@0.1');
  });

  it('is left to the command for a manifest that cannot be read', async () => {
    expect(await refusal({ '/w/p/package.json': '{', '/w/p/deno.json': '7' })).toBeUndefined();
    expect(
      await refusal({ '/w/p/package.json': JSON.stringify({ dependencies: 7 }) }),
    ).toBeUndefined();
  });

  it('uses npx when the runtime cannot be told', async () => {
    const fs = createFakeFs({ '/w/p/package.json': manifest('^0.1.0') });
    const denied = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    const lines = await newerCliRefusal(
      {
        ...fs,
        stat: (path) => (path.endsWith('wrangler.toml') ? Promise.reject(denied) : fs.stat(path)),
      },
      ['/w/p'],
      'add',
    );
    expect(lines?.[1]).toContain('npx @setu-ts/cli@0.1 add');
  });

  it('stops every command that adds packages, a dry run included, and writes nothing', async () => {
    const { fs, run, edit } = await createWorkspace(['--broker', 'redis']);
    const path = '/w/ws/apps/orders/package.json';
    const member = await edit(path, (text) => text.replaceAll(`^${VERSION}`, '^0.1.0'));
    const root = fs.read('/w/ws/setu.workspace.json');
    for (const args of [
      ['add', 'session', '--dir', 'apps/orders'],
      ['add', 'session', '--dir', 'apps/orders', '--dry-run'],
      ['generate', 'app', 'billing', '--template', 'rest'],
      ['workspace', 'broker', 'nats'],
      ['workspace', 'rpc', 'orders', 'grpc'],
    ]) {
      const refused = await run(args);
      expect([args[1], refused.code]).toEqual([args[1], 1]);
      expect(refused.err).toContain("Run the project's own version:  npx @setu-ts/cli@0.1");
    }
    expect(fs.read(path)).toBe(member);
    expect(fs.read('/w/ws/setu.workspace.json')).toBe(root);
    expect(fs.has('/w/ws/apps/billing/package.json')).toBe(false);
  });
});
