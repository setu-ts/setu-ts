/** Exercises the CLI's option merge through both add commands. @module */
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { parseConfigAst } from '../../src/diagnostics/config-ast.ts';
import { siteUrl } from '../../src/utils/repository-links.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const DIRECTORY = '/work/bookmarks';
const OPENAPI = "OpenApiPlugin({ title: 'bookmarks', errorSchema: 'rfc9457' })";
const DERIVE = "deriveSecurity: { scheme: 'bearerAuth' }";
const SCHEME =
  "securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } }";
const WIRED = 'wired bearer sign-in in OpenApiPlugin in setu.config.ts';
const MANUAL = '  To document bearer sign-in, add these OpenApiPlugin options in setu.config.ts:';
const TEST_HINT =
  '  A route you guard with requireAuth() answers 401 in its generated tests until they sign in: ' +
  siteUrl('docs/tutorial/#sign-in-inside-the-tests');

async function project(options: readonly string[] = ['--template', 'rest'], workspace = false) {
  const fs = createFakeFs();
  const dir = workspace ? `${DIRECTORY}/apps/api` : DIRECTORY;
  const run = async (argv: readonly string[], cwd = dir) => {
    const out: string[] = [];
    const errors: string[] = [];
    const code = await runCli(argv, {
      fs,
      cwd,
      now: () => 0,
      secret: () => 'x'.repeat(64),
      portAvailable: () => Promise.resolve(true),
      log: (line) => out.push(line),
      error: (line) => errors.push(line),
    });
    return { code, out, errors };
  };
  const created = await run(
    workspace
      ? ['new', 'bookmarks', '--workspace', '--yes']
      : ['new', 'bookmarks', '--yes', ...options],
    '/work',
  );
  expect(created.code, created.errors.join('\n')).toBe(0);
  if (workspace) {
    const member = await run(['g', 'app', 'api', ...options], DIRECTORY);
    expect(member.code, member.errors.join('\n')).toBe(0);
  }
  const write = (path: string, content: string) =>
    fs.writeFile(`${dir}/${path}`, new TextEncoder().encode(content));
  const config = () => fs.read(`${dir}/setu.config.ts`);
  return {
    fs,
    dir,
    run,
    write,
    config,
    replace: async (before: string, after: string) => {
      const source = config();
      expect(source).toContain(before);
      await write(
        'setu.config.ts',
        source.replace(before, () => after),
      );
    },
  };
}

function expectNoBearerGuidance(
  result: Awaited<ReturnType<Awaited<ReturnType<typeof project>>['run']>>,
): void {
  expect(result.code, result.errors.join('\n')).toBe(0);
  expect(result.out.join('\n')).not.toMatch(/bearer sign-in|bearerAuth/);
}

const shapes = [
  { name: 'functional REST', args: ['--template', 'rest'] },
  { name: 'class-based REST', args: ['--template', 'rest', '--style', 'class-based'] },
  { name: 'microservice', args: ['--template', 'microservice'] },
  { name: 'workspace member', args: ['--template', 'microservice'], workspace: true },
  { name: 'Workers REST', args: ['--template', 'rest', '--runtime', 'cloudflare-workers'] },
];

describe('add auth after OpenAPI', () => {
  it.each(shapes)(
    'wires bearer options for $name in one config write',
    async ({ args, workspace }) => {
      const h = await project(args, workspace);
      const original = h.config();
      const dry = await h.run(['add', 'auth', '--dry-run']);
      expect(dry.code, dry.errors.join('\n')).toBe(0);
      expect(dry.out).toContain(`would ${WIRED.replace('wired', 'wire')}`);
      expect(h.config()).toBe(original);
      const previous = h.fs.writes.length;
      const result = await h.run(['add', 'auth']);
      expect(result.code, result.errors.join('\n')).toBe(0);
      expect(result.out).toContain(WIRED);
      expect(
        h.fs.writes.slice(previous).filter((path) => path === `${h.dir}/setu.config.ts`),
      ).toHaveLength(1);
      const wired = h.config();
      expect(wired).toContain('AuthPlugin({ jwt: {}, rbac: { roles: {} } })');
      expect(wired).toContain(SCHEME);
      expect(wired).toContain(DERIVE);
      expect(wired).toContain("errorSchema: 'rfc9457'");
      if (args.includes('cloudflare-workers'))
        expect(wired).toContain("swagger: { assets: 'cdn' }");
      expectNoBearerGuidance(await h.run(['add', 'auth']));
      expect(h.config()).toBe(wired);
    },
  );

  it.each([
    "OpenApiPlugin({ errorSchema: 'rfc9457', /* deriveSecurity: later */ })",
    'OpenApiPlugin({ /* defaults */ })',
    "OpenApiPlugin({\n        // title: 'Bookmarks',\n      })",
    "OpenApiPlugin({\n        errorSchema: 'rfc9457',\n        // title: 'Bookmarks',\n      })",
    "OpenApiPlugin({\n        errorSchema: 'rfc9457' // no comma\n      })",
    "OpenApiPlugin({ errorSchema: 'rfc9457', title: 'Bookmarks' /* shown */ })",
  ])('keeps the comments and a config that parses for %s', async (call) => {
    const h = await project();
    await h.replace(OPENAPI, call);
    const result = await h.run(['add', 'auth']);
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(result.out).toContain(WIRED);
    const ast = await parseConfigAst(h.config());
    expect(ast.undecidable).toBeUndefined();
    expect(ast.openApiSecurity).toBe('set');
    expect(ast.tokenOnlyAuth).toBe(true);
    const comment = /\/\*.*\*\/|\/\/.*/.exec(call)![0];
    expect(h.config()).toContain(comment);
  });

  it.each([true, false])(
    'reports only the OpenAPI edit for existing auth, dry run %s',
    async (dry) => {
      const h = await project();
      await h.run(['add', 'auth']);
      const auth = "AuthPlugin({ jwt: { expiresIn: '5m' } })";
      await h.replace('AuthPlugin({ jwt: {}, rbac: { roles: {} } })', auth);
      const source = h.config();
      const start = source.indexOf('OpenApiPlugin({');
      const end = source.indexOf('}),', source.indexOf(DERIVE)) + 2;
      await h.write('setu.config.ts', source.slice(0, start) + OPENAPI + source.slice(end));
      const result = await h.run(['add', 'auth', ...(dry ? ['--dry-run'] : [])]);
      expect(result.code, result.errors.join('\n')).toBe(0);
      expect(result.out).toContain(dry ? `would ${WIRED.replace('wired', 'wire')}` : WIRED);
      expect(result.out.join('\n')).not.toMatch(/registers? AuthPlugin/);
      expect(h.config()).toContain(auth);
      expect(h.config().includes(DERIVE)).toBe(!dry);
    },
  );

  it('prints the options with the auth registration when the config imports another package', async () => {
    const h = await project();
    await h.write('setu.config.ts', "import { Pool } from 'pg';\n" + h.config());
    const original = h.config();
    const result = await h.run(['add', 'auth']);
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(result.out.join('\n')).toContain(
      'Register AuthPlugin({ jwt: {}, rbac: { roles: {} } })',
    );
    expect(result.out).toEqual(
      expect.arrayContaining([MANUAL, `    ${SCHEME},`, `    ${DERIVE},`]),
    );
    expect(h.config()).toBe(original);
  });

  it.each([
    'securitySchemes: {}',
    'security: []',
    'deriveSecurity: undefined',
    "documents: { other: { prefixes: ['/internal'], securitySchemes: {} } }",
    "documents: { other: { prefixes: ['/internal'], security: [] } }",
    "documents: { other: { prefixes: ['/internal'], deriveSecurity: false } }",
  ])('preserves explicit OpenAPI options %s', async (option) => {
    const h = await project();
    const call = `OpenApiPlugin({ errorSchema: 'rfc9457', ${option} })`;
    await h.replace(OPENAPI, call);
    expectNoBearerGuidance(await h.run(['add', 'auth']));
    expect(h.config()).toContain('AuthPlugin({ jwt: {}, rbac: { roles: {} } })');
    expect(h.config()).toContain(option);
    expect(h.config()).not.toContain(SCHEME);
  });

  it.each([
    { name: 'spread', call: 'OpenApiPlugin({ ...docsOptions })' },
    {
      name: 'two calls',
      call: "OpenApiPlugin({ title: 'First' }), OpenApiPlugin({ title: 'Second' })",
    },
    { name: 'variable argument', call: 'OpenApiPlugin(docsOptions)' },
    { name: 'unconfirmed registration', call: 'buildDocs(OpenApiPlugin())' },
    { name: 'variable document', call: 'OpenApiPlugin({ documents: docsOptions })' },
  ])('prints both options for $name and still wires auth', async ({ call }) => {
    const h = await project();
    await h.replace(OPENAPI, call);
    const result = await h.run(['add', 'auth']);
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(result.out).toEqual(
      expect.arrayContaining([MANUAL, `    ${SCHEME},`, `    ${DERIVE},`]),
    );
    expect(h.config().replace(/\s/g, '')).toContain(call.replace(/\s/g, ''));
    expect(h.config()).toContain('AuthPlugin({ jwt: {}, rbac: { roles: {} } })');
    expect(h.config()).not.toContain(DERIVE);
  });

  it('prints both options beside the printed auth registration for a retargeted map', async () => {
    const h = await project(['--template', 'rest', '--runtime', 'deno']);
    await h.write(
      'import_map.json',
      JSON.stringify({ imports: { '@setu-ts/openapi-plugin': './custom.ts' } }),
    );
    const manifest = JSON.parse(h.fs.read(`${h.dir}/deno.json`)) as Record<string, unknown>;
    manifest['importMap'] = './import_map.json';
    await h.write('deno.json', JSON.stringify(manifest));
    const original = h.config();
    const result = await h.run(['add', 'auth']);
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(result.out.join('\n')).toContain(
      'Register AuthPlugin({ jwt: {}, rbac: { roles: {} } })',
    );
    expect(result.out).toEqual(
      expect.arrayContaining([MANUAL, `    ${SCHEME},`, `    ${DERIVE},`]),
    );
    expect(h.config()).toBe(original);
  });

  it('keeps the config byte-identical when auth itself can only be printed', async () => {
    const h = await project();
    // The registration edit does not read an array holding a computed key.
    await h.replace(OPENAPI, "OpenApiPlugin({ ['title']: 'Bookmarks' })");
    const original = h.config();
    const result = await h.run(['add', 'auth']);
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(result.out.join('\n')).toContain(
      'Register AuthPlugin({ jwt: {}, rbac: { roles: {} } })',
    );
    expect(result.out).toContain(MANUAL);
    expect(h.config()).toBe(original);
  });

  it.each([
    { name: 'a project without a template', args: [] },
    { name: 'the full-stack template', args: ['--template', 'full-stack'] },
  ])('leaves OpenAPI alone in $name', async ({ args }) => {
    const h = await project(args);
    expectNoBearerGuidance(await h.run(['add', 'auth']));
    expect(h.config()).not.toContain(DERIVE);
  });
});

describe('add OpenAPI after auth', () => {
  it.each(['new', 'existing'])('wires a %s registration and the rerun is quiet', async (kind) => {
    const h = await project();
    await h.replace(`      ${OPENAPI},\n`, '');
    await h.replace("import { OpenApiPlugin } from '@setu-ts/openapi-plugin';\n", '');
    expectNoBearerGuidance(await h.run(['add', 'auth']));
    if (kind === 'existing') {
      const source = h
        .config()
        .replace('      ...GENERATED_PLUGINS,', `      ${OPENAPI},\n      ...GENERATED_PLUGINS,`);
      await h.write(
        'setu.config.ts',
        "import { OpenApiPlugin } from '@setu-ts/openapi-plugin';\n" + source,
      );
    }
    const original = h.config();
    const dry = await h.run(['add', 'openapi', '--dry-run']);
    expect(dry.code, dry.errors.join('\n')).toBe(0);
    expect(dry.out).toContain('would wire bearer sign-in in OpenApiPlugin in setu.config.ts');
    expect(h.config()).toBe(original);
    const result = await h.run(['add', 'openapi']);
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(result.out).toContain(WIRED);
    const updated = h.config();
    expect(updated).toContain(SCHEME);
    expect(updated).toContain(DERIVE);
    expectNoBearerGuidance(await h.run(['add', 'openapi']));
    expect(h.config()).toBe(updated);
  });

  it.each([
    '{}',
    '{ issuers: [] }',
    '{ jwt: {}, session: {} }',
    '{ jwt: {}, signIn: {} }',
    '{ jwt: {}, apiKey: {} }',
    '{ jwt: {}, strategies: [custom] }',
    "{ jwt: { header: 'X-Token' } }",
    "{ jwt: { scheme: 'Token' } }",
    '{ jwt: defaults }',
    '{ jwt: makeJwt() }',
    '{ jwt: { ...jwtDefaults } }',
    '{ jwt: {}, ...authDefaults }',
    '{ jwt: {}, strategies: settings }',
    '{ jwt: {}, issuers: [...issuers] }',
    '{ issuers: [issuer] }',
    '{ issuers: [resolveIssuer()] }',
    'authOptions',
  ])('leaves OpenAPI alone when auth options are %s', async (args) => {
    const h = await project();
    await h.replace(`      ${OPENAPI},\n`, '');
    expectNoBearerGuidance(await h.run(['add', 'auth']));
    await h.replace('AuthPlugin({ jwt: {}, rbac: { roles: {} } })', `AuthPlugin(${args})`);
    await h.replace(
      '      ...GENERATED_PLUGINS,',
      `      ${OPENAPI},\n      ...GENERATED_PLUGINS,`,
    );
    const original = h.config();
    expectNoBearerGuidance(await h.run(['add', 'openapi']));
    expect(h.config()).toBe(original);
  });

  it.each([
    "{ jwt: { header: 'Authorization', scheme: 'BEARER' }, strategies: [] }",
    "{ issuers: [{ name: 'external' }] }",
    '{ jwt: {}, local: { verifyAuth }, policies: [], rbac: { roles: {} } }',
  ])('recognizes a bearer-only call with %s', async (args) => {
    const h = await project();
    await h.replace(`      ${OPENAPI},\n`, '');
    expectNoBearerGuidance(await h.run(['add', 'auth']));
    await h.replace('AuthPlugin({ jwt: {}, rbac: { roles: {} } })', `AuthPlugin(${args})`);
    const result = await h.run(['add', 'openapi']);
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(result.out).toContain(WIRED);
    expect(h.config()).toContain(DERIVE);
  });
});

describe('generated test sign-in guidance', () => {
  it('prints the hint with test support on first install and repeat', async () => {
    const h = await project();
    for (const _ of [1, 2]) {
      const result = await h.run(['add', 'auth']);
      expect(result.code, result.errors.join('\n')).toBe(0);
      expect(result.out.filter((line) => line === TEST_HINT)).toEqual([TEST_HINT]);
    }
  });

  it('prints the hint with a generated module and no test support', async () => {
    const h = await project();
    const generated = await h.run(['g', 'module', 'notes']);
    expect(generated.code, generated.errors.join('\n')).toBe(0);
    await h.fs.rm(`${h.dir}/test/support/app.ts`);
    const result = await h.run(['add', 'auth']);
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(result.out).toContain(TEST_HINT);
  });

  it.each(['rest', 'full-stack'])(
    'omits the hint for %s when it would not help',
    async (template) => {
      const h = await project(['--template', template]);
      if (template === 'rest') await h.fs.rm(`${h.dir}/test/support/app.ts`);
      const result = await h.run(['add', 'auth']);
      expect(result.code, result.errors.join('\n')).toBe(0);
      expect(result.out.join('\n')).toContain('Password reset and email verification');
      expect(result.out).not.toContain(TEST_HINT);
    },
  );
});
