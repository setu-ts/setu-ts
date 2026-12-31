import { describe, expect, it } from 'vitest';

import { isEditedFile, missingGeneratedLines, withEditMark } from '../../src/utils/edited-file.ts';
import { createWorkspace } from '../fixtures/workspace-run.ts';

const DOCKERFILE = '/w/ws/docker/Dockerfile';
const IGNORE = '/w/ws/.dockerignore';

describe('an edited workspace Dockerfile or .dockerignore', () => {
  it('stays as it is, and the command prints the generated lines it lacks', async () => {
    const { fs, run, edit } = await createWorkspace();
    const dockerfile = await edit(DOCKERFILE, (text) => `${text}RUN apk add --no-cache tini\n`);
    const ignore = await edit(IGNORE, (text) => `${text}**/*.pem\n`);

    const added = await run([
      'generate',
      'app',
      'billing',
      '--template',
      'rest',
      '--dotenv',
      'local.vars',
    ]);

    expect(added.code).toBe(0);
    expect(fs.read(DOCKERFILE)).toBe(dockerfile);
    expect(fs.read(IGNORE)).toBe(ignore);
    expect(added.out).toContain(`kept ${DOCKERFILE}`);
    // The new member's own env file is what the edited file must now leave out.
    expect(added.out).toContain(
      `You edited ${IGNORE}, so it was left as it is. Add these lines if you need them:\n  apps/billing/local.vars`,
    );
    // The edited Dockerfile lacks nothing, so there is nothing to say about it.
    expect(added.out).not.toContain(`You edited ${DOCKERFILE}`);
  });

  it('must list a custom dotenv file before a command writes a secret there', async () => {
    const { fs, run, edit } = await createWorkspace();
    await edit('/w/ws/apps/orders/setu.config.ts', (text) =>
      text.replace("envFilePath: '.env'", "envFilePath: 'local.vars'"),
    );
    await edit(IGNORE, (text) => `${text}**/*.pem\n`);
    for (const [args, line] of [
      [['add', 'database', '--type', 'drizzle', '--dir', 'apps/orders'], 'apps/orders/local.vars'],
      [
        ['generate', 'app', 'portal', '--template', 'full-stack', '--dotenv', 'local.vars'],
        'apps/portal/local.vars',
      ],
    ] as const) {
      const writes = fs.projectWrites.length;
      const refused = await run(args);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain(`Add ${line} as the last line`);
      expect(fs.projectWrites.length).toBe(writes);
      await edit(IGNORE, (text) => `${text}${line}\n`);
      const done = await run(args);
      expect(done.code, done.err).toBe(0);
    }
  });

  it.each([
    ['auth', []],
    ['database', ['--type', 'drizzle']],
    ['mail', ['--provider', 'smtp']],
  ])('lists the custom dotenv file setu add %s writes to', async (name, flags) => {
    const { fs, run, edit } = await createWorkspace();
    await edit('/w/ws/apps/orders/setu.config.ts', (text) =>
      text.replace("envFilePath: '.env'", "envFilePath: 'local.vars'"),
    );
    const add = ['add', name, ...flags, '--dir', 'apps/orders'];
    const added = await run(add);
    expect(added.code, added.err).toBe(0);
    expect(fs.has('/w/ws/apps/orders/local.vars')).toBe(true);
    expect(fs.read(IGNORE)).toContain('\napps/orders/local.vars\n');
    expect(fs.read('/w/ws/apps/orders/.gitignore').split('\n')).toContain('local.vars');
    const manifest = fs.read('/w/ws/setu.workspace.json');
    expect(JSON.parse(manifest).members[0].envFilePaths).toEqual(['local.vars']);
    await run(['sync']);
    expect(fs.read(IGNORE)).toContain('\napps/orders/local.vars\n');
    expect(fs.read('/w/ws/setu.workspace.json')).toBe(manifest);
    // An edited file has to list it first, whichever package writes there.
    const other = await createWorkspace();
    await other.edit('/w/ws/apps/orders/setu.config.ts', (text) =>
      text.replace("envFilePath: '.env'", "envFilePath: 'local.vars'"),
    );
    await other.edit(IGNORE, (text) => `${text}**/*.pem\n`);
    const writes = other.fs.projectWrites.length;
    const refused = await other.run(add);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('Add apps/orders/local.vars as the last line');
    expect(other.fs.projectWrites.length).toBe(writes);
  });

  it('is regenerated while nobody edited it, also after a checkout with Windows line ends', async () => {
    const { fs, run, edit } = await createWorkspace();
    await edit(IGNORE, (text) => text.replaceAll('\n', '\r\n'));
    await run(['generate', 'app', 'billing', '--template', 'rest', '--dotenv', 'local.vars']);
    expect(fs.read(IGNORE)).toContain('\r\napps/billing/local.vars\r\n');
  });

  it('comes back from setu sync once it is deleted, and a dry run says what is kept', async () => {
    const { fs, run, edit } = await createWorkspace();
    const original = fs.read(DOCKERFILE);
    await edit(DOCKERFILE, () => 'FROM scratch\n');
    const dry = await run(['sync', '--dry-run']);
    expect(dry.out).toContain(`would keep ${DOCKERFILE}`);
    expect(dry.out).toContain('  FROM node:24-alpine AS build');
    const kept = await run(['sync']);
    expect(kept.out).toContain(`kept ${DOCKERFILE}`);
    expect(fs.read(DOCKERFILE)).toBe('FROM scratch\n');
    await fs.rm(DOCKERFILE);
    await run(['sync']);
    expect(fs.read(DOCKERFILE)).toBe(original);
  });
});

describe('the checksum line', () => {
  it('matches the text it was written over and nothing else', () => {
    const text = withEditMark('FROM a\n');
    expect(isEditedFile(text)).toBe(false);
    expect(isEditedFile(text.replace('FROM a', 'FROM b'))).toBe(true);
    // Without the line there is no proof the file is generated, so it is the developer's.
    expect(isEditedFile('FROM a\n')).toBe(true);
    expect(isEditedFile('')).toBe(true);
  });

  it('lists missing lines without comments and blank lines', () => {
    expect(missingGeneratedLines('  a\n', '# note\n\na\nb\n')).toEqual(['b']);
  });
});

describe('feature modules named like a build folder', () => {
  it('are neither ignored by Git nor left out of the image', async () => {
    const { fs, run } = await createWorkspace();
    await run(['new', 'solo', '--template', 'rest'], '/w');
    for (const path of ['/w/solo/.gitignore', '/w/solo/.dockerignore', '/w/ws/.gitignore', IGNORE])
      for (const line of fs.read(path).split('\n')) {
        // A Git rule without a slash before its end matches at every depth.
        if (path.endsWith('.gitignore'))
          expect(['coverage/', 'dist/', 'build/'], path).not.toContain(line);
        expect(line, path).not.toMatch(/^\*\*\/(?:coverage|dist|build)/);
      }
    expect(fs.read(IGNORE)).toContain('\napps/*/dist\n');
    expect(fs.read('/w/solo/.dockerignore')).toContain('\ndist\n');
  });
});
