import { generateSecret } from '../../../src/templates/secret.ts';
import { expect, it } from 'vitest';
import * as ts from 'typescript';
import { runNewCommand } from '../../../src/commands/new.ts';
import { runAddCommand } from '../../../src/commands/add.ts';
import { parseArgs } from '../../../src/args.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';
import { siteUrl } from '../../../src/utils/repository-links.ts';

const LAST_IMPORT = "import { GENERATED_PLUGINS } from './src/plugins/index.ts';";
const CONFIG_PATH = '/app/shop/setu.config.ts';
const REDIS_ARM = `        queue: {
          processors: [...QUEUE_PROCESSORS],
          adapter: 'redis',
          url: config.get<string>('REDIS_URL') || 'redis://127.0.0.1:6379',
        },`;

async function scaffold(runtime: 'node' | 'deno' = 'node') {
  const fs = createFakeFs();
  const out: string[] = [];
  const deps = {
    warnAboutAncestorManifest: () => {},
    secret: generateSecret,
    fs,
    cwd: '/app',
    log: (line: string) => out.push(line),
    error: (line: string) => out.push(line),
  };
  expect(
    await runNewCommand(
      parseArgs(['shop', '--template', 'full-stack', '--runtime', runtime]),
      deps,
    ),
  ).toBe(0);
  const base = fs.read(CONFIG_PATH);
  return {
    fs,
    base,
    out,
    add: (args: readonly string[]) =>
      runAddCommand(parseArgs([...args, '--dir', '/app/shop']), deps),
  };
}

it('V12-3 inserts worker-pool above the full-stack loop, preserving starter arm guidance', async () => {
  const h = await scaffold();
  expect(await h.add(['worker-pool'])).toBe(0);
  const config = h.fs.read(CONFIG_PATH);
  expect(config).toContain("import { WorkerPoolPlugin } from '@setu-ts/worker-pool-plugin';");
  expect(config).toContain(
    '  app.register(WorkerPoolPlugin());\n  for (const generated of GENERATED_PLUGINS) app.register(generated);',
  );
  expect(await h.add(['worker-pool'])).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toBe(config);
  expect(await h.add(['storage'])).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).not.toContain('StoragePlugin(');
});

it('V12-26 defaults full-stack view to the capability without examples or CSS', async () => {
  const h = await scaffold();
  expect(await h.add(['view'])).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toContain('app.register(ViewPlugin());');
  expect(h.fs.has('/app/shop/src/views/home.tsx')).toBe(false);
  const manifest = JSON.parse(h.fs.read('/app/shop/package.json')) as {
    dependencies: Record<string, string>;
  };
  expect(manifest.dependencies['hono']).toBeDefined();
});

function expected(base: string, imports: readonly string[], arms: readonly string[]): string {
  expect(base).toContain(LAST_IMPORT);
  expect(base).toContain('      return {\n');
  return base
    .replace(LAST_IMPORT, [LAST_IMPORT, ...imports].join('\n'))
    .replace('      return {\n', `      return {\n${arms.join('\n')}\n`);
}

function assertConfig(actual: string, wanted: string): void {
  expect(actual).toBe(wanted);
  const compiled = ts.transpileModule(actual, {
    fileName: 'setu.config.ts',
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  });
  expect(compiled.diagnostics).toEqual([]);
}

for (const [name, declaration, arm] of [
  [
    'events',
    "import { EVENT_HANDLERS } from './src/events/index.ts';",
    '        events: { handlers: EVENT_HANDLERS },',
  ],
  [
    'cqrs',
    "import { COMMAND_HANDLERS, QUERY_HANDLERS } from './src/cqrs/index.ts';",
    '        cqrs: { commandHandlers: COMMAND_HANDLERS, queryHandlers: QUERY_HANDLERS },',
  ],
  [
    'queue',
    "import { QUEUE_PROCESSORS } from './src/jobs/index.ts';",
    '        queue: { processors: [...QUEUE_PROCESSORS] },',
  ],
] as const) {
  it(`pins the entire generated config and syntax after add ${name}`, async () => {
    const h = await scaffold();
    expect(await h.add([name])).toBe(0);
    assertConfig(h.fs.read(CONFIG_PATH), expected(h.base, [declaration], [arm]));
  });
}

for (const [label, order] of [
  ['queue then redis', [[], ['--queue', 'redis']]],
  ['redis then queue', [['--queue', 'redis'], []]],
] as const) {
  it(`pins the entire generated config and syntax for ${label}`, async () => {
    const h = await scaffold();
    for (const flags of order) expect(await h.add(['queue', ...flags])).toBe(0);
    assertConfig(
      h.fs.read(CONFIG_PATH),
      expected(h.base, ["import { QUEUE_PROCESSORS } from './src/jobs/index.ts';"], [REDIS_ARM]),
    );
  });
}

for (const semicolon of [';', '']) {
  it(`inserts after a multi-line last import with ${semicolon === '' ? 'no' : 'a'} semicolon`, async () => {
    const h = await scaffold();
    const multiline = `import {\n  GENERATED_PLUGINS,\n  GENERATED_PLUGINS as other,\n} from './src/plugins/index.ts'${semicolon}`;
    await h.fs.writeFile(
      CONFIG_PATH,
      new TextEncoder().encode(h.base.replace(LAST_IMPORT, multiline)),
    );
    expect(await h.add(['events'])).toBe(0);
    // Expected output is authored independently of the editor. The import is not in
    // the project's own format, so the file keeps the layout it was given.
    const wanted = h.base
      .replace(LAST_IMPORT, `${multiline}\nimport { EVENT_HANDLERS } from './src/events/index.ts';`)
      .replace(
        '      return {\n',
        '      return {\n        events: { handlers: EVENT_HANDLERS },\n',
      );
    assertConfig(h.fs.read(CONFIG_PATH), wanted);
  });
}

it('pins cumulative imports and arms after events, cqrs, queue and redis', async () => {
  const h = await scaffold();
  for (const args of [['events'], ['cqrs'], ['queue'], ['queue', '--queue', 'redis']])
    expect(await h.add(args)).toBe(0);
  assertConfig(
    h.fs.read(CONFIG_PATH),
    expected(
      h.base,
      [
        "import { EVENT_HANDLERS } from './src/events/index.ts';",
        "import { COMMAND_HANDLERS, QUERY_HANDLERS } from './src/cqrs/index.ts';",
        "import { QUEUE_PROCESSORS } from './src/jobs/index.ts';",
      ],
      [
        REDIS_ARM,
        '        cqrs: { commandHandlers: COMMAND_HANDLERS, queryHandlers: QUERY_HANDLERS },',
        '        events: { handlers: EVENT_HANDLERS },',
      ],
    ),
  );
});

it('inserts after a last side-effect import and preserves its end-of-line comment', async () => {
  const h = await scaffold();
  const tail = `import './setup.js'; // application setup`;
  const source = h.base.replace(LAST_IMPORT, `${LAST_IMPORT}\n${tail}`);
  await h.fs.writeFile(CONFIG_PATH, new TextEncoder().encode(source));
  expect(await h.add(['events'])).toBe(0);
  const wanted = source
    .replace(tail, `${tail}\nimport { EVENT_HANDLERS } from './src/events/index.ts';`)
    .replace('      return {\n', '      return {\n        events: { handlers: EVENT_HANDLERS },\n');
  assertConfig(h.fs.read(CONFIG_PATH), wanted);
});

it('writes the complete registrations as full-stack arms', async () => {
  for (const [name, argv, literal, arm] of [
    [
      'mail smtp',
      ['mail', '--provider', 'smtp'],
      "{ provider: 'smtp', options: { host: process.env.SMTP_HOST || '127.0.0.1', port: Number(process.env.SMTP_PORT || '1025') }, defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } }",
      'mail',
    ],
    [
      'mail ses',
      ['mail', '--provider', 'ses'],
      "{ provider: 'ses', options: {}, defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' } }",
      'mail',
    ],
    ['database', ['database'], "{ type: 'memory' }", 'database'],
    ['auth', ['auth'], '{ jwt: {}, rbac: { roles: {} } }', 'auth'],
  ] as const) {
    const h = await scaffold();
    expect(await h.add(argv), h.out.join('\n')).toBe(0);
    const config = h.fs.read(CONFIG_PATH);
    // Whitespace and the trailing commas a wrapped literal carries removed.
    const flat = config.replace(/\s+/g, ' ').replace(/,(\s*})/g, '$1');
    expect(flat.split(`${arm}: ${literal.replace(/\s+/g, ' ')},`).length - 1, name).toBe(1);
    expect(h.out.join('\n'), name).toContain(`wired ${arm} in setu.config.ts`);
    // The auth row keeps its X89-3 recipe, whose signIn line reads "Its arm:";
    // the other rows carry no arm guidance at all.
    if (name !== 'auth') expect(h.out.join('\n'), name).not.toContain('Its arm:');
  }
});

it('renders the SMTP mail arm across the lines the project formats at', async () => {
  const h = await scaffold();
  expect(await h.add(['mail', '--provider', 'smtp']), h.out.join('\n')).toBe(0);
  // The smtp options are far wider than the line the project formats at: the
  // arm breaks the way `deno fmt` breaks it — one property per line at the
  // arm's own indent — not as one over-wide line.
  expect(h.fs.read(CONFIG_PATH)).toContain(
    [
      '        mail: {',
      "          provider: 'smtp',",
      '          options: {',
      "            host: process.env.SMTP_HOST || '127.0.0.1',",
      "            port: Number(process.env.SMTP_PORT || '1025'),",
      '          },',
      "          defaults: { from: process.env.MAIL_FROM || 'no-reply@example.com' },",
      '        },',
    ].join('\n'),
  );
});

it('writes the websocket connection bounds as the realtime arm', async () => {
  const h = await scaffold();
  expect(await h.add(['websocket']), h.out.join('\n')).toBe(0);
  // Whitespace and the trailing commas a wrapped literal carries removed.
  const flat = h.fs
    .read(CONFIG_PATH)
    .replace(/\s+/g, ' ')
    .replace(/,(\s*})/g, '$1');
  expect(flat).toContain(
    'realtime: { websocket: { maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 } },',
  );
  expect(h.out.join('\n')).toContain('wired realtime.websocket in setu.config.ts');
  expect(h.out.join('\n')).toContain(
    '  The idle timeout closes a connection that is gone; a connected browser answers the check by itself.',
  );
});

// On Deno, where the CLI runs no formatter after the edit, so the layout is the CLI's own.
it('breaks the long websocket arm at the column the parent key leaves, the way deno fmt does', async () => {
  const h = await scaffold('deno');
  expect(await h.add(['websocket']), h.out.join('\n')).toBe(0);
  // The one-line form overflows the 100-column budget at the column `realtime: `
  // leaves for the value, so the literal breaks one object per line, the way
  // `deno fmt` breaks it.
  expect(h.fs.read(CONFIG_PATH)).toContain(
    '        realtime: {\n' +
      '          websocket: { maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 },\n' +
      '        },',
  );
});

it('breaks the Redis backplane arm one object per line the way deno fmt does', async () => {
  const h = await scaffold('deno');
  expect(await h.add(['realtime-backplane', '--backplane', 'redis']), h.out.join('\n')).toBe(0);
  // The Redis arm's literal overflows the budget at the column `realtime: `
  // leaves, so each object breaks onto its own lines, as `deno fmt` breaks it.
  expect(h.fs.read(CONFIG_PATH)).toContain(
    '        realtime: {\n' +
      '          backplane: {\n' +
      "            transport: 'redis',\n" +
      "            url: config.get<string>('REDIS_URL') || 'redis://127.0.0.1:6379',\n" +
      "            topic: 'app.shop.realtime',\n" +
      '          },\n' +
      '        },',
  );
});

it('breaks the Redis backplane arm one object per line on Node too', async () => {
  const h = await scaffold();
  expect(await h.add(['realtime-backplane', '--backplane', 'redis']), h.out.join('\n')).toBe(0);
  // The Node runtime formats the edit after the write; the arm breaks one object
  // per line, the same layout the Deno runtime keeps as the CLI writes it.
  expect(h.fs.read(CONFIG_PATH)).toContain(
    '        realtime: {\n' +
      '          backplane: {\n' +
      "            transport: 'redis',\n" +
      "            url: config.get<string>('REDIS_URL') || 'redis://127.0.0.1:6379',\n" +
      "            topic: 'app.shop.realtime',\n" +
      '          },\n' +
      '        },',
  );
});

it('merges the websocket bounds inside an existing realtime arm', async () => {
  const h = await scaffold();
  expect(await h.add(['sse']), h.out.join('\n')).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toContain('realtime: { sse: {} },');
  expect(await h.add(['websocket']), h.out.join('\n')).toBe(0);
  const flat = h.fs
    .read(CONFIG_PATH)
    .replace(/\s+/g, ' ')
    .replace(/,(\s*})/g, '$1');
  expect(flat).toContain(
    'realtime: { sse: {}, websocket: { maxConnections: 1_000, heartbeatMs: 30_000, idleTimeoutMs: 75_000 } },',
  );
  expect(h.out.join('\n')).toContain('wired realtime.websocket in setu.config.ts');
});

it('writes the messaging backplane as the realtime arm on full-stack', async () => {
  const h = await scaffold();
  // The backplane's messaging transport runs on the project's broker, so the
  // broker plugin is installed first.
  expect(await h.add(['messaging']), h.out.join('\n')).toBe(0);
  expect(await h.add(['realtime-backplane', '--backplane', 'messaging']), h.out.join('\n')).toBe(0);
  const flat = h.fs
    .read(CONFIG_PATH)
    .replace(/\s+/g, ' ')
    .replace(/,(\s*})/g, '$1');
  expect(flat).toContain(
    "realtime: { backplane: { transport: 'messaging', topic: 'app.shop.realtime' } },",
  );
  expect(h.out.join('\n')).toContain('wired realtime.backplane in setu.config.ts');
});

it('writes the messaging backplane on a fresh full-stack project with no broker installed first', async () => {
  const h = await scaffold();
  // The full-stack starter registers MessagingPlugin on every project — the
  // microservice tier's always-on set — so the backplane's messaging transport
  // has a broker from the first run, without `add messaging` beforehand.
  expect(await h.add(['realtime-backplane', '--backplane', 'messaging']), h.out.join('\n')).toBe(0);
  const flat = h.fs
    .read(CONFIG_PATH)
    .replace(/\s+/g, ' ')
    .replace(/,(\s*})/g, '$1');
  expect(flat).toContain(
    "realtime: { backplane: { transport: 'messaging', topic: 'app.shop.realtime' } },",
  );
  expect(h.out.join('\n')).toContain('wired realtime.backplane in setu.config.ts');
});

it('writes the transport arms a Redis flag selects on full-stack', async () => {
  for (const [plugin, flag, arm, option] of [
    ['cache', '--store', 'cache', "store: 'redis'"],
    [
      'scheduler',
      '--lock',
      'scheduler',
      "distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'shop:'",
    ],
    ['realtime-backplane', '--backplane', 'realtime.backplane', "transport: 'redis'"],
  ] as const) {
    const h = await scaffold();
    expect(await h.add([plugin, flag, 'redis']), h.out.join('\n')).toBe(0);
    const config = h.fs.read(CONFIG_PATH).replace(/\s+/g, ' ');
    // §3.21: the arm is written with the transport's options, not only REDIS_URL.
    expect(config, plugin).toContain(option);
    expect(config, plugin).toMatch(new RegExp(`${arm.split('.')[0]}: \\{`));
    expect(h.out.join('\n'), plugin).toContain(`wired ${arm} in setu.config.ts`);
    expect(h.fs.read('/app/shop/.env'), plugin).toContain('REDIS_URL=');
  }
});

it('reports a preserved transport option it cannot merge', async () => {
  const h = await scaffold();
  // A hand-written cache arm holding another store: the merge refuses, and the
  // option is printed exactly as it would be set (the messaging block's words).
  const source = h.base.replace(
    '      return {\n',
    "      return {\n        cache: { store: 'memory' },\n",
  );
  await h.fs.writeFile(CONFIG_PATH, new TextEncoder().encode(source));
  expect(await h.add(['cache', '--store', 'redis']), h.out.join('\n')).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toBe(source);
  const out = h.out.join('\n').replace(/\s+/g, ' ');
  expect(out).toContain('The existing cache option was preserved; to use this transport, set:');
  expect(out).toContain("cache: { store: 'redis', options: { url: config.get<string>('REDIS_URL')");
});

it('describes a preserved dotted transport child inside its existing parent arm', async () => {
  const h = await scaffold();
  const source = h.base.replace(
    '      return {\n',
    "      return {\n        realtime: { backplane: { transport: 'memory' } },\n",
  );
  await h.fs.writeFile(CONFIG_PATH, new TextEncoder().encode(source));
  expect(await h.add(['realtime-backplane', '--backplane', 'redis']), h.out.join('\n')).toBe(0);
  const out = h.out.join('\n');
  expect(out).toContain('Inside its existing realtime arm, replace backplane:');
  expect(out).toContain('backplane: {');
  expect(out).not.toContain('realtime.backplane:');
});

it('prints the transport option when the starter shape cannot be edited', async () => {
  const h = await scaffold();
  // A template substitution makes the callback unclassifiable: no arm edit lands.
  const source = h.base.replace('return {', 'const note = `${config}`; return {');
  await h.fs.writeFile(CONFIG_PATH, new TextEncoder().encode(source));
  expect(await h.add(['cache', '--store', 'redis']), h.out.join('\n')).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toBe(source);
  // The starter's transport literal renders wrapped; the line is compared flat.
  expect(h.out.join('\n').replace(/\s+/g, ' ')).toContain(
    "In setu.config.ts: cache: { store: 'redis', options: { url: config.get<string>('REDIS_URL')",
  );
});

it('adds the backplane inside an existing realtime arm', async () => {
  const h = await scaffold();
  expect(await h.add(['sse']), h.out.join('\n')).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toContain('realtime: { sse: {} },');
  expect(await h.add(['realtime-backplane', '--backplane', 'redis']), h.out.join('\n')).toBe(0);
  // §3.15: the child merges inside the existing `realtime` object.
  expect(
    h.fs
      .read(CONFIG_PATH)
      .replace(/\s+/g, ' ')
      .replace(/,(\s*})/g, '$1'),
  ).toContain('realtime: { sse: {}, backplane: { transport:');
  expect(h.out.join('\n')).toContain('wired realtime.backplane in setu.config.ts');
});

it('leaves the backplane arm it wrote as it is on a second run', async () => {
  const h = await scaffold();
  expect(await h.add(['realtime-backplane', '--backplane', 'redis']), h.out.join('\n')).toBe(0);
  const written = h.fs.read(CONFIG_PATH);
  h.out.length = 0;
  expect(await h.add(['realtime-backplane', '--backplane', 'redis']), h.out.join('\n')).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toBe(written);
  // The dotted arm is read inside its parent, so the second run reports the
  // options it already holds instead of printing the arm as absent.
  const out = h.out.join('\n');
  expect(out).not.toContain('In setu.config.ts: realtime.backplane:');
  expect(out).toContain('setu.config.ts already sets these realtime.backplane options.');
});

it('reports the backplane inside a non-literal realtime parent', async () => {
  const h = await scaffold();
  // A `realtime` that is not an object literal: the child cannot be merged into
  // it, and a dotted `realtime.backplane:` line would name a parent the config
  // does not have as an object. The note points at the child inside the existing
  // parent instead, the way the gated-arm branch does.
  const source = h.base.replace('      return {\n', '      return {\n        realtime: shared,\n');
  await h.fs.writeFile(CONFIG_PATH, new TextEncoder().encode(source));
  h.out.length = 0;
  expect(await h.add(['realtime-backplane', '--backplane', 'redis']), h.out.join('\n')).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toBe(source);
  const out = h.out.join('\n');
  expect(out).not.toContain('realtime.backplane:');
  expect(out).toContain('Inside its existing realtime arm, add: backplane:');
});

it('prints the whole nested arm when the parent arm is unset', async () => {
  const h = await scaffold();
  // A `realtime` arm set to nothing: the child cannot be merged into it and the
  // arm is not "set", so the note gives the whole nested literal to add rather
  // than a dotted line for a parent that is not an object.
  const source = h.base.replace(
    '      return {\n',
    '      return {\n        realtime: undefined,\n',
  );
  await h.fs.writeFile(CONFIG_PATH, new TextEncoder().encode(source));
  h.out.length = 0;
  expect(await h.add(['realtime-backplane', '--backplane', 'redis']), h.out.join('\n')).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toBe(source);
  const out = h.out.join('\n');
  expect(out).not.toContain('realtime.backplane:');
  expect(out).toContain('In setu.config.ts: realtime: { backplane:');
});

it('keeps the ready-made sign-in line and the by-hand recipe after writing the auth arm', async () => {
  const h = await scaffold();
  expect(await h.add(['auth']), h.out.join('\n')).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toContain('auth: { jwt: {}, rbac: { roles: {} } },');
  const out = h.out.join('\n');
  expect(out).toContain(
    'For a ready-made password sign-in, run setu add auth --sign-in, after removing any auth',
  );
  expect(out).toContain(`  ${siteUrl('docs/auth-sign-in/#in-the-full-stack-template')}`);
  expect(out).toContain(
    '  Its arm: auth: { signIn: { providers: [] }, local: { verify: (email, password, request) => <your credential check> } }',
  );
});

it('leaves an existing mail, database or auth arm as it is', async () => {
  for (const [argv, arm, existing] of [
    [['database'], 'database', "database: { type: 'prisma', options: { prismaClient } },"],
    [['auth'], 'auth', 'auth: { signIn: { providers: [] } },'],
  ] as const) {
    const h = await scaffold();
    const source = h.base.replace('      return {\n', `      return {\n        ${existing}\n`);
    await h.fs.writeFile(CONFIG_PATH, new TextEncoder().encode(source));
    expect(await h.add(argv), h.out.join('\n')).toBe(0);
    expect(h.fs.read(CONFIG_PATH)).toBe(source);
    expect(h.out.join('\n')).toContain(`already sets its ${arm} arm; it was left as it is.`);
  }
  const h = await scaffold();
  expect(await h.add(['mail', '--provider', 'smtp']), h.out.join('\n')).toBe(0);
  const written = h.fs.read(CONFIG_PATH);
  h.out.length = 0;
  expect(await h.add(['mail', '--provider', 'smtp']), h.out.join('\n')).toBe(0);
  expect(h.fs.read(CONFIG_PATH)).toBe(written);
  expect(h.out.join('\n')).toContain('already sets its mail arm; it was left as it is.');
});
