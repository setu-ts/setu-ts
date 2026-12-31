/** `setu add audit --storage` writes where the audit trail goes. */
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const FILE_CALL = "AuditPlugin({ storage: 'file', options: { path: 'audit.log' } })";

/** A scaffolded project and a runner inside it. */
async function project(...options: readonly string[]) {
  const fs = createFakeFs();
  const out: string[] = [];
  const err: string[] = [];
  const run = (argv: readonly string[], cwd = '/work/svc') => {
    out.length = 0;
    err.length = 0;
    return runCli(argv, {
      fs,
      cwd,
      now: () => 0,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    });
  };
  expect(await run(['new', 'svc', '--yes', ...options], '/work'), err.join('\n')).toBe(0);
  return {
    out,
    err,
    run,
    read: (path: string) => fs.read(`/work/svc/${path}`),
    write: (path: string, text: string) =>
      fs.writeFile(`/work/svc/${path}`, new TextEncoder().encode(text)),
  };
}

describe('setu add audit', () => {
  it('writes the log storage by default and says what it is not', async () => {
    const h = await project('--template', 'rest', '--runtime', 'node');
    expect(await h.run(['add', 'audit']), h.err.join('\n')).toBe(0);
    expect(h.read('setu.config.ts')).toContain("AuditPlugin({ storage: 'log' }),");
    const out = h.out.join('\n');
    expect(out).toContain("to the app's log, not to a table you can query");
    expect(out).toContain("storage: 'database' or a store of your own");
    const config = h.read('setu.config.ts');
    expect(await h.run(['add', 'audit'])).toBe(0);
    expect(h.read('setu.config.ts')).toBe(config);
  });

  it('refuses the log storage without a logger, unless the batch adds one', async () => {
    const h = await project('--runtime', 'node');
    const before = h.read('package.json');
    expect(await h.run(['add', 'audit'])).toBe(1);
    expect(h.err.join('\n')).toContain('setu add logger audit');
    expect(h.read('package.json')).toBe(before);
    expect(await h.run(['add', 'logger', 'audit']), h.err.join('\n')).toBe(0);
    expect(h.read('setu.config.ts')).toContain("AuditPlugin({ storage: 'log' }),");
  });

  it('refuses the log storage where the starter turns its logger off', async () => {
    const h = await project('--template', 'full-stack', '--runtime', 'node');
    const config = h.read('setu.config.ts');
    const off = config.replace(/^( +)logger: \{[\s\S]*?\n\1\},$/m, '$1logger: false,');
    expect(off).not.toBe(config);
    await h.write('setu.config.ts', off);
    expect(await h.run(['add', 'audit'])).toBe(1);
    expect(h.err.join('\n')).toContain('needs LoggerPlugin');
    expect(h.read('setu.config.ts')).toBe(off);
  });

  it('puts the logger above the audit trail in either order', async () => {
    const h = await project('--runtime', 'node');
    expect(await h.run(['add', 'audit', 'logger']), h.err.join('\n')).toBe(0);
    const config = h.read('setu.config.ts');
    expect(config.indexOf('LoggerPlugin(')).toBeLessThan(config.indexOf('AuditPlugin('));
  });

  it('says nothing about its own file when the project keeps the trail in another', async () => {
    const h = await project('--template', 'rest', '--runtime', 'node');
    expect(await h.run(['add', 'audit', '--storage', 'file'])).toBe(0);
    await h.write('setu.config.ts', h.read('setu.config.ts').replace('audit.log', 'var/a.log'));
    const config = h.read('setu.config.ts');
    expect(await h.run(['add', 'audit', '--storage', 'file']), h.err.join('\n')).toBe(0);
    expect(h.read('setu.config.ts')).toBe(config);
    expect(h.out.join('\n')).not.toContain('Entries are kept in ./audit.log');
  });

  it('writes the memory storage and names what it loses', async () => {
    const h = await project('--runtime', 'node');
    expect(await h.run(['add', 'audit', '--storage', 'memory']), h.err.join('\n')).toBe(0);
    expect(h.read('setu.config.ts')).toContain("AuditPlugin({ storage: 'memory' }),");
    expect(h.out.join('\n')).toContain('loses the audit trail when the app restarts');
  });

  it.each(['node', 'bun', 'deno'])('keeps the file storage out of Git on %s', async (runtime) => {
    const h = await project('--runtime', runtime);
    expect(await h.run(['add', 'audit', '--storage', 'file']), h.err.join('\n')).toBe(0);
    expect(h.read('setu.config.ts')).toContain(FILE_CALL);
    expect(h.read('.gitignore')).toContain('/audit.log\n');
    expect(h.read('.dockerignore')).toContain('/audit.log\n');
    expect(h.out.join('\n')).toContain('on this machine only');
    if (runtime === 'deno')
      expect(h.read('deno.json')).toContain('--allow-read --allow-write=./audit.log ');
  });

  it('keeps a bare registration until a storage is chosen', async () => {
    const h = await project('--template', 'rest', '--runtime', 'node');
    expect(await h.run(['add', 'audit'])).toBe(0);
    await h.write(
      'setu.config.ts',
      h.read('setu.config.ts').replace("AuditPlugin({ storage: 'log' })", 'AuditPlugin()'),
    );
    expect(await h.run(['add', 'audit'])).toBe(0);
    expect(h.read('setu.config.ts')).toContain('      AuditPlugin(),\n');
    expect(await h.run(['add', 'audit', '--storage', 'file'])).toBe(0);
    expect(h.read('setu.config.ts')).toContain(FILE_CALL);
  });

  it('writes the full-stack option', async () => {
    const h = await project('--template', 'full-stack', '--runtime', 'node');
    expect(await h.run(['add', 'audit']), h.err.join('\n')).toBe(0);
    expect(h.read('setu.config.ts')).toContain("audit: { storage: 'log' },");
  });

  it('refuses the file storage on Workers and writes the log one', async () => {
    const h = await project('--template', 'rest', '--runtime', 'cloudflare-workers');
    expect(await h.run(['add', 'audit', '--storage', 'file'])).toBe(1);
    expect(h.err.join('\n')).toContain('a Worker has no disk');
    expect(await h.run(['add', 'audit']), h.err.join('\n')).toBe(0);
    expect(h.read('setu.config.ts')).toContain("AuditPlugin({ storage: 'log' }),");
  });

  it('takes no other storage, and no other package takes the option', async () => {
    const h = await project('--template', 'rest', '--runtime', 'node');
    expect(await h.run(['add', 'audit', '--storage', 'database'])).toBe(2);
    expect(h.err.join('\n')).toContain('Expected log, memory, file');
    expect(await h.run(['add', 'mail', '--storage', 'log'])).toBe(2);
    expect(h.err).toContain('--storage applies only to setu add audit.');
  });
});
