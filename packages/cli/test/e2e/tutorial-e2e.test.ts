/** Follows the published tutorial in a fresh Node project. @module */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { tempDir } from '../../../../test/node-helpers.ts';
import { extractFences, type Fence } from '../../../../test/fixtures/snippets/fence-engine.ts';
import { REPO_ROOT } from '../fixtures/generated-project.ts';
import {
  npmRun,
  runIn,
  startOverlay,
  withNodeServer,
  type RegistryOverlay,
} from '../fixtures/node-project.ts';

const GUIDE = 'docs/tutorial.md';
const START = 'npm run start:dev';
const ROOT = join(REPO_ROOT, '.tmp');
const BEARER = [{ bearerAuth: [] }];
const DEVELOPMENT = ['run', 'start:dev'];

function location(fence: Fence): string {
  return `${fence.guide}:${fence.line}`;
}

async function applyFile(project: string, fence: Fence): Promise<void> {
  const [header, ...lines] = fence.code.split('\n');
  const path = /^\/\/ ((?:[\w-]+\/)*[\w.-]+\.ts)$/.exec(header ?? '')?.[1];
  if (path === undefined) throw new Error(`${location(fence)}: expected a TypeScript file path`);
  const target = join(project, path);
  if (fence.lang === 'typescript') {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${lines.join('\n')}\n`);
    return;
  }
  const [instruction, ...body] = lines;
  const rule = /^\/\/ (insert before|insert after|replace|replace in both places): (.+)$/.exec(
    instruction ?? '',
  );
  if (rule === null) throw new Error(`${location(fence)}: expected a file edit instruction`);
  const [, action, anchor] = rule;
  const source = (await readFile(target, 'utf8')).split('\n');
  const matches = source.flatMap((line, index) => (line === anchor ? [index] : []));
  const wanted = action === 'replace in both places' ? 2 : 1;
  if (matches.length !== wanted) {
    throw new Error(
      `${location(fence)}: ${path} needs ${wanted} matching line(s) for ${JSON.stringify(anchor)}; found ${matches.length}`,
    );
  }
  for (const match of matches.toReversed()) {
    source.splice(
      match + (action === 'insert after' ? 1 : 0),
      action?.startsWith('replace') ? 1 : 0,
      ...body,
    );
  }
  await writeFile(target, source.join('\n'));
}

async function pageCommands(
  cwd: string,
  fence: Fence,
  overlay: RegistryOverlay,
  port?: string,
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  const reportLine = `trap 'printf "%s:%d: command failed\\n" "${GUIDE}" "$((${fence.line - 1} + LINENO))" >&2' ERR\n`;
  const result = await runIn(
    cwd,
    'bash',
    ['-Eeo', 'pipefail', '-c', reportLine + fence.code],
    overlay,
    {
      npm_config_yes: 'true',
      PORT: port,
      ...env,
    },
  );
  expect(result.code, `${location(fence)}\n${fence.code}\n${result.output}`).toBe(0);
  return result.output;
}

interface Bookmark {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly note: string | null;
}

interface Operation {
  readonly security?: unknown;
}

async function checkDocument(origin: string): Promise<void> {
  const response = await fetch(`${origin}/openapi.json`);
  expect(response.status).toBe(200);
  const doc = (await response.json()) as {
    paths: Record<string, Record<string, Operation>>;
    components: { securitySchemes: Record<string, unknown> };
  };
  expect(doc.paths['/bookmarks']!.get!.security, 'guarded GET /bookmarks').toEqual(BEARER);
  expect(doc.paths['/bookmarks']!.post!.security).toEqual(BEARER);
  expect(doc.paths['/bookmarks/{id}']!.get!.security).toEqual(BEARER);
  expect(doc.paths['/bookmarks/{id}']!.patch!.security).toEqual(BEARER);
  expect(doc.paths['/auth/register']!.post!.security).toEqual([]);
  expect(doc.paths['/auth/login']!.post!.security).toEqual([]);
  expect(doc.components.securitySchemes.bearerAuth).toEqual({
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
  });
}

async function remainingLogins(origin: string, token?: string): Promise<number> {
  const response = await fetch(`${origin}/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ email: 'reader@example.com', password: 'example-only-password' }),
  });
  expect(response.status, await response.text()).toBe(200);
  const remaining = /;r=(\d+)/.exec(response.headers.get('ratelimit') ?? '')?.[1];
  expect(remaining, 'the login route sends its remaining budget').toBeDefined();
  return Number(remaining);
}

async function checkPersistedBookmark(origin: string, created: Bookmark): Promise<void> {
  const unauthenticated = await fetch(`${origin}/bookmarks`);
  expect(unauthenticated.status).toBe(401);
  await unauthenticated.body?.cancel();

  const login = await fetch(`${origin}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'reader@example.com', password: 'example-only-password' }),
  });
  expect(login.status).toBe(200);
  const taken = await fetch(`${origin}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'reader@example.com', password: 'example-only-password' }),
  });
  expect(taken.status, await taken.text()).toBe(409);
  const { accessToken } = (await login.json()) as { accessToken: string };
  // A signed-in caller spends the same budget: the limit counts the address, not the user.
  const anonymous = await remainingLogins(origin);
  expect(await remainingLogins(origin, accessToken)).toBe(anonymous - 1);
  const headers = { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' };
  const url = `${origin}/bookmarks/${created.id}`;
  const response = await fetch(url, { headers });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(created);
  const unchanged = await fetch(url, { method: 'PATCH', headers, body: '{}' });
  expect(unchanged.status).toBe(200);
  expect(await unchanged.json()).toEqual(created);
}

it('follows every tutorial command and file block in order', { timeout: 900_000 }, async () => {
  const markdown = await readFile(join(REPO_ROOT, GUIDE), 'utf8');
  const fences = extractFences(GUIDE, markdown);
  const commands = fences.filter((fence) => fence.lang === 'bash');
  const files = fences.filter((fence) => ['typescript', 'text'].includes(fence.lang));
  expect(commands).toHaveLength(14);
  expect(commands.flatMap(({ code }) => code.split('\\\n').join('').split('\n'))).toHaveLength(27);
  expect(files).toHaveLength(24);
  expect(fences).toHaveLength(commands.length + files.length);

  await mkdir(ROOT, { recursive: true });
  const root = await tempDir({ prefix: 'tutorial-', dir: ROOT });
  let overlay: RegistryOverlay | undefined;
  const project = join(root, 'bookmarks');
  let cwd = root;
  let created: Bookmark | undefined;

  try {
    overlay = await startOverlay();
    for (const [index, fence] of fences.entries()) {
      if (fence.lang !== 'bash') {
        await applyFile(project, fence);
        continue;
      }
      if (fences[index - 1]?.code === START) continue; // The start block ran this shell inside its server.
      if (fence.code === START) {
        const client = fences[index + 1];
        expect(client?.lang, location(fence)).toBe('bash');
        const registry = overlay;
        const { result } = await withNodeServer(
          project,
          async (origin) => {
            const output = await pageCommands(project, client!, registry, new URL(origin).port);
            if (!client!.code.includes('/auth/register')) return undefined;
            await checkDocument(origin);
            const [record, list, status] = output.trim().split('\n');
            const bookmark = JSON.parse(record!) as Bookmark;
            expect(bookmark).toMatchObject({
              title: 'Example',
              url: 'https://example.com',
              note: null,
            });
            expect(JSON.parse(list!)).toEqual({ items: [bookmark], total: 1 });
            expect(status).toBe('401');
            return bookmark;
          },
          {},
          DEVELOPMENT,
        ).catch((cause: unknown) => {
          throw new Error(`${location(fence)}: ${START} or its HTTP checks failed`, { cause });
        });
        if (result !== undefined) created = result;
        continue;
      }
      // `npm create` reuses its install in the npm cache while the version is unchanged, so the
      // machine's own cache can pair this build of one package with another build of the next.
      const scaffolding = cwd === root ? { npm_config_cache: join(root, 'npm-cache') } : {};
      await pageCommands(cwd, fence, overlay, undefined, scaffolding);
      if (fence.code === 'cd bookmarks') cwd = project;
    }

    expect(created).toBeDefined();
    await withNodeServer(
      project,
      (origin) => checkPersistedBookmark(origin, created!),
      {},
      DEVELOPMENT,
    );

    const localDatabase = await readFile(join(project, 'local.db'));
    for (const script of ['test', 'test:e2e', 'check', 'lint', 'format:check']) {
      const result = await npmRun(project, script);
      expect(result.code, `${script}\n${result.output}`).toBe(0);
    }
    // The tests use their own database, never the reader's bookmarks.
    expect(localDatabase.equals(await readFile(join(project, 'local.db')))).toBe(true);

    const config = join(project, 'setu.config.ts');
    const source = await readFile(config, 'utf8');
    const beforeBearerOptions = source
      .split('\n')
      .filter(
        (line) =>
          !['securitySchemes:', 'deriveSecurity:'].some((key) => line.trimStart().startsWith(key)),
      )
      .join('\n');
    expect(beforeBearerOptions).not.toBe(source);
    await writeFile(config, beforeBearerOptions);
    await withNodeServer(
      project,
      async (origin) => {
        await expect(checkDocument(origin)).rejects.toThrow('guarded GET /bookmarks');
      },
      {},
      DEVELOPMENT,
    );
  } finally {
    await overlay?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('reports the page line when a copied edit block has a broken anchor', async () => {
  const markdown = await readFile(join(REPO_ROOT, GUIDE), 'utf8');
  const original = "import { createServer } from 'node:net';";
  const broken = markdown.replace(
    `// insert before: ${original}`,
    '// insert before: broken anchor',
  );
  expect(broken).not.toBe(markdown);
  const fence = extractFences(GUIDE, broken).find(({ code }) => code.includes('broken anchor'))!;
  await mkdir(ROOT, { recursive: true });
  const project = await tempDir({ prefix: 'tutorial-edit-', dir: ROOT });
  try {
    const target = join(project, 'test/support/server.ts');
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, original + '\n');
    await expect(applyFile(project, fence)).rejects.toThrow(
      `${location(fence)}: test/support/server.ts needs 1 matching line(s) for "broken anchor"; found 0`,
    );
    expect(await readFile(target, 'utf8')).toBe(original + '\n');
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
