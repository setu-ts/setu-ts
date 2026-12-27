/**
 * Reading a configuration's `envFilePath` from the parsed syntax tree: what
 * each accepted and refused form reads as, what every generated project and
 * example application reads as, and the two ends the walk must reach without
 * recursing.
 *
 * @module
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { parseArgs } from '../../src/args.ts';
import { runCli } from '../../src/cli.ts';
import { runCredentialsCommand } from '../../src/commands/credentials.ts';
import type { ICredentialsCommandDependencies } from '../../src/commands/credentials.ts';
import { TARGET_RUNTIMES } from '../../src/constants.ts';
import {
  configuredEnvFilePath,
  envFileDeclaration,
  type EnvFileDeclaration,
} from '../../src/diagnostics/env-declaration.ts';
import { FULL_STACK_TEMPLATE } from '../../src/templates/full-stack.ts';
import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';
import type { FakeFs } from '../fixtures/fake-fs.ts';
import {
  BASELINE_HOSTS,
  BASELINE_NAME,
  BASELINE_PAIRS,
} from '../fixtures/capture-template-baseline.ts';

const SHARED_IMPORT =
  "import { createApplication } from '@setu-ts/kernel';\nimport { shared } from './src/plugins.ts';";
const PATHS_LOCAL: EnvFileDeclaration = { kind: 'paths', paths: ['.env.local'] };
const PATHS_ENV: EnvFileDeclaration = { kind: 'paths', paths: ['.env'] };
const ABSENT: EnvFileDeclaration = { kind: 'absent' };
const UNREADABLE: EnvFileDeclaration = { kind: 'unreadable' };

const CONFIG_IMPORT = "import { ConfigPlugin, loadConfig } from '@setu-ts/config-plugin';";
const CONFIG_ONLY_IMPORT = "import { ConfigPlugin } from '@setu-ts/config-plugin';";
const NAMESPACE_IMPORT = "import * as cfg from '@setu-ts/config-plugin';";
const RENAMED_IMPORT = "import { ConfigPlugin as CP } from '@setu-ts/config-plugin';";
const REST_IMPORT = "import { createRestApp, buildRestPlugins } from '@setu-ts/rest-starter';";
const MICROSERVICE_IMPORT =
  "import { createMicroserviceApp, buildMicroservicePlugins } from '@setu-ts/microservice-starter';";
const FULL_STACK_IMPORT =
  'import { createFullStackApp, buildFullStackPlugins, createFullStackAppFromConfig } from' +
  " '@setu-ts/full-stack-starter';";

/** One row of the reading table: a title, a whole configuration file, the answer. */
type ReadingRow = readonly [title: string, source: string, expected: EnvFileDeclaration];

const READINGS: readonly ReadingRow[] = [
  // paths
  [
    'a plain path',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'double quotes and a quoted key',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ "envFilePath": ".env.local" });`,
    PATHS_LOCAL,
  ],
  [
    'a list of two, in order',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: ['.env.local', 'config/app.env'] });`,
    { kind: 'paths', paths: ['.env.local', 'config/app.env'] },
  ],
  [
    'a list with as const',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: ['.env.local'] as const });`,
    PATHS_LOCAL,
  ],
  [
    'a string with satisfies',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local' satisfies string });`,
    PATHS_LOCAL,
  ],
  [
    'parentheses around the value',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: ('.env.local') });`,
    PATHS_LOCAL,
  ],
  [
    'a template literal without substitutions',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: \`.env.local\` });`,
    PATHS_LOCAL,
  ],
  [
    'a starter config arm',
    `${CONFIG_ONLY_IMPORT}\n${REST_IMPORT}\ncreateRestApp({ config: { envFilePath: '.env.local' } });`,
    PATHS_LOCAL,
  ],
  [
    'buildRestPlugins config arm',
    `${CONFIG_ONLY_IMPORT}\n${REST_IMPORT}\nbuildRestPlugins({ config: { envFilePath: '.env.local' } });`,
    PATHS_LOCAL,
  ],
  [
    'createMicroserviceApp config arm',
    `${CONFIG_ONLY_IMPORT}\n${MICROSERVICE_IMPORT}\ncreateMicroserviceApp({ config: { envFilePath: '.env.local' } });`,
    PATHS_LOCAL,
  ],
  [
    'buildMicroservicePlugins config arm',
    `${CONFIG_ONLY_IMPORT}\n${MICROSERVICE_IMPORT}\nbuildMicroservicePlugins({ config: { envFilePath: '.env.local' } });`,
    PATHS_LOCAL,
  ],
  [
    'createFullStackApp config arm',
    `${CONFIG_ONLY_IMPORT}\n${FULL_STACK_IMPORT}\ncreateFullStackApp({ config: { envFilePath: '.env.local' } });`,
    PATHS_LOCAL,
  ],
  [
    'buildFullStackPlugins config arm',
    `${CONFIG_ONLY_IMPORT}\n${FULL_STACK_IMPORT}\nbuildFullStackPlugins({ config: { envFilePath: '.env.local' } });`,
    PATHS_LOCAL,
  ],
  [
    'createFullStackAppFromConfig second argument',
    `${CONFIG_ONLY_IMPORT}\n${FULL_STACK_IMPORT}\n` +
      `createFullStackAppFromConfig((built) => ({ port: 3000 }), { config: { envFilePath: '.env.local' } });`,
    PATHS_LOCAL,
  ],
  [
    'loadConfig second argument',
    `${CONFIG_IMPORT}\nloadConfig(runtime, { envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'loadConfig beside an instance-only ConfigPlugin',
    `${CONFIG_IMPORT}\nloadConfig(runtime, { envFilePath: '.env.local' });\nConfigPlugin({ instance: config });`,
    PATHS_LOCAL,
  ],
  [
    'shorthand of a const above',
    `${CONFIG_ONLY_IMPORT}\nconst envFilePath = '.env.local';\nConfigPlugin({ envFilePath });`,
    PATHS_LOCAL,
  ],
  [
    'shorthand of a const inside a function body',
    `${CONFIG_ONLY_IMPORT}\nfunction make() {\n  const envFilePath = '.env.local';\n  return ConfigPlugin({ envFilePath });\n}`,
    PATHS_LOCAL,
  ],
  [
    'a typed const',
    `${CONFIG_ONLY_IMPORT}\nconst envFilePath: string = '.env.local';\nConfigPlugin({ envFilePath });`,
    PATHS_LOCAL,
  ],
  [
    'a const under another name',
    `${CONFIG_ONLY_IMPORT}\nconst dotenvFile = '.env.local';\nConfigPlugin({ envFilePath: dotenvFile });`,
    PATHS_LOCAL,
  ],
  [
    'an options const',
    `${CONFIG_ONLY_IMPORT}\nconst options = { envFilePath: '.env.local' };\nConfigPlugin(options);`,
    PATHS_LOCAL,
  ],
  [
    'a spread before the property that cannot set it',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ ...(dev ? { port: 3000 } : {}), envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'a computed constant key',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ ['envFilePath']: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'written twice, the last wins',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: 'first.env', envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'another object with the name first',
    `${CONFIG_ONLY_IMPORT}\nconst other = { envFilePath: 'elsewhere.env' };\nConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'an interface member first',
    `${CONFIG_ONLY_IMPORT}\ninterface Options {\n  envFilePath?: string;\n}\nConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  ['a renamed import', `${RENAMED_IMPORT}\nCP({ envFilePath: '.env.local' });`, PATHS_LOCAL],
  [
    'a namespace import',
    `${NAMESPACE_IMPORT}\ncfg.ConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'a spread after the property that cannot set it',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local', ...(dev ? { a: 1 } : {}) });`,
    PATHS_LOCAL,
  ],
  [
    'an and-spread after the property that cannot set it',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local', ...(dev && { a: 1 }) });`,
    PATHS_LOCAL,
  ],
  [
    'a starter with such a spread after config',
    `${CONFIG_ONLY_IMPORT}\n${REST_IMPORT}\n` +
      `createRestApp({ config: { envFilePath: '.env.local' }, ...(dev ? { a: 1 } : {}) });`,
    PATHS_LOCAL,
  ],
  [
    'two calls with the same path',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local' });\nConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'a call written across lines',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({\n  envFilePath: '.env.local',\n  envFileOptional: true,\n});`,
    PATHS_LOCAL,
  ],
  // absent
  ['an empty options object', `${CONFIG_ONLY_IMPORT}\nConfigPlugin({});`, ABSENT],
  ['no options at all', `${CONFIG_ONLY_IMPORT}\nConfigPlugin();`, ABSENT],
  [
    'the value undefined',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: undefined });`,
    ABSENT,
  ],
  [
    'a commented-out declaration',
    `${CONFIG_ONLY_IMPORT}\n// envFilePath: '.env.local'\nConfigPlugin({});`,
    ABSENT,
  ],
  [
    'the name inside an unrelated string',
    `${CONFIG_ONLY_IMPORT}\nconst note = "envFilePath: 'x.env'";\nConfigPlugin({});`,
    ABSENT,
  ],
  [
    'a starter without config',
    `${CONFIG_ONLY_IMPORT}\n${REST_IMPORT}\ncreateRestApp({ port: 3000 });`,
    ABSENT,
  ],
  ['a starter without any argument', `${REST_IMPORT}\ncreateRestApp();`, ABSENT],
  [
    'a starter whose second factory argument is missing',
    `${FULL_STACK_IMPORT}\ncreateFullStackAppFromConfig((built) => ({ port: 3000 }));`,
    ABSENT,
  ],
  ['loadConfig without its options', `${CONFIG_IMPORT}\nloadConfig(runtime);`, ABSENT],
  [
    'no recognised call and no use of the name',
    "import { createApplication } from '@setu-ts/kernel';\nexport const app = createApplication({});",
    ABSENT,
  ],
  ['an empty file', '', ABSENT],
  // unreadable
  [
    'a computed string',
    `${CONFIG_ONLY_IMPORT}\nconst name = 'local';\nConfigPlugin({ envFilePath: '.env.' + name });`,
    UNREADABLE,
  ],
  [
    'a list built by a call',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: ['.env.local'].concat(more) });`,
    UNREADABLE,
  ],
  [
    'a value behind or',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local' || x });`,
    UNREADABLE,
  ],
  [
    'a condition',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: dev ? '.env.local' : '.env' });`,
    UNREADABLE,
  ],
  [
    'an environment fallback',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: process.env.ENV_FILE ?? '.env' });`,
    UNREADABLE,
  ],
  [
    'a list with a spread',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: ['.env.local', ...more] });`,
    UNREADABLE,
  ],
  [
    'a template literal with a substitution',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: \`.env.\${name}\` });`,
    UNREADABLE,
  ],
  ['an empty list', `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: [] });`, UNREADABLE],
  ['a spread before the options', `${CONFIG_ONLY_IMPORT}\nConfigPlugin(...args);`, UNREADABLE],
  [
    'shorthand of a parameter',
    `${CONFIG_ONLY_IMPORT}\nfunction load(envFilePath) {\n  return ConfigPlugin({ envFilePath });\n}`,
    UNREADABLE,
  ],
  [
    'shorthand of an import',
    "import { envFilePath } from './paths.ts';\n" +
      `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath });`,
    UNREADABLE,
  ],
  [
    'options imported',
    "import { options } from './options.ts';\n" + `${CONFIG_ONLY_IMPORT}\nConfigPlugin(options);`,
    UNREADABLE,
  ],
  [
    'options assigned later',
    `${CONFIG_ONLY_IMPORT}\nconst options = { envFilePath: '.env.local' };\n` +
      `options.envFilePath = 'other.env';\nConfigPlugin(options);`,
    UNREADABLE,
  ],
  [
    'a const list that is pushed to',
    `${CONFIG_ONLY_IMPORT}\nconst list = ['.env.local'];\nlist.push('other.env');\n` +
      `ConfigPlugin({ envFilePath: list });`,
    UNREADABLE,
  ],
  [
    'a spread after the property of an unknown name',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local', ...extra });`,
    UNREADABLE,
  ],
  ['a spread only', `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ ...base });`, UNREADABLE],
  [
    'a spread whose branch holds the name',
    `${CONFIG_ONLY_IMPORT}\n` +
      `ConfigPlugin({ envFilePath: '.env.local', ...(dev ? { envFilePath: 'other.env' } : {}) });`,
    UNREADABLE,
  ],
  [
    'a getter with the name',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ get envFilePath() {\n  return '.env';\n} });`,
    UNREADABLE,
  ],
  [
    'two calls with different paths',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local' });\n` +
      `ConfigPlugin({ envFilePath: '.env' });`,
    UNREADABLE,
  ],
  [
    'one call with a path and one without',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local' });\nConfigPlugin({});`,
    UNREADABLE,
  ],
  [
    'an instance option alone',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ instance: config });`,
    UNREADABLE,
  ],
  [
    'the factory bound to another name',
    `${CONFIG_ONLY_IMPORT}\nconst C = ConfigPlugin;`,
    UNREADABLE,
  ],
  [
    'a call the reader does not recognise',
    `makeConfig({ envFilePath: '.env.local' });`,
    UNREADABLE,
  ],
  [
    'the factory imported from another module',
    `import { ConfigPlugin } from './config.ts';\nConfigPlugin({ envFilePath: '.env.local' });`,
    UNREADABLE,
  ],
  [
    'a name declared twice',
    `${CONFIG_ONLY_IMPORT}\nconst envFilePath = 'a.env';\nfunction f(envFilePath) {\n  return envFilePath;\n}\n` +
      `ConfigPlugin({ envFilePath });`,
    UNREADABLE,
  ],
  [
    'a let binding',
    `${CONFIG_ONLY_IMPORT}\nlet envFilePath = '.env.local';\nConfigPlugin({ envFilePath });`,
    UNREADABLE,
  ],
  [
    'a cycle of two consts',
    `${CONFIG_ONLY_IMPORT}\nconst a = b;\nconst b = a;\nConfigPlugin({ envFilePath: a });`,
    UNREADABLE,
  ],
  [
    'a parent-relative path',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '../.env' });`,
    UNREADABLE,
  ],
  [
    'an absolute path',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '/etc/env' });`,
    UNREADABLE,
  ],
  ['a null value', `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: null });`, UNREADABLE],
  ['a syntax error', `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: });`, UNREADABLE],
  [
    'the parameter of a class method that hides a const',
    `${CONFIG_ONLY_IMPORT}\nconst f = '.env';\nclass X { m(f: string) { return ConfigPlugin({ envFilePath: f }); } }`,
    UNREADABLE,
  ],
  [
    'the parameter of an object method that hides a const',
    `${CONFIG_ONLY_IMPORT}\nconst f = '.env';\nconst x = { m(f: string) { return ConfigPlugin({ envFilePath: f }); } };`,
    UNREADABLE,
  ],
  [
    'a parameter property that hides a const',
    `${CONFIG_ONLY_IMPORT}\nconst f = '.env';\nclass X { constructor(private f: string) { ConfigPlugin({ envFilePath: f }); } }`,
    UNREADABLE,
  ],
  [
    'a parameter that hides the factory',
    `${CONFIG_ONLY_IMPORT}\nfunction g(ConfigPlugin: any) { return ConfigPlugin({ envFilePath: '.env' }); }`,
    UNREADABLE,
  ],
  [
    'a parameter that hides the namespace',
    `${NAMESPACE_IMPORT}\nfunction g(cfg: any) { return cfg.ConfigPlugin({ envFilePath: '.env' }); }`,
    UNREADABLE,
  ],
  [
    'options changed through a second name',
    `${CONFIG_ONLY_IMPORT}\nconst a = { envFilePath: '.env' };\nconst b = a;\nb.envFilePath = '.env.local';\nConfigPlugin(b);`,
    UNREADABLE,
  ],
  [
    'a conditional object changed before it is spread',
    `${CONFIG_ONLY_IMPORT}\nconst e: any = x ? {} : {};\ne.envFilePath = '.env.local';\nConfigPlugin({ envFilePath: '.env', ...e });`,
    UNREADABLE,
  ],
  [
    'a call that may set instance beside another call',
    `${CONFIG_IMPORT}\nConfigPlugin({ envFilePath: '.env', [key]: 1 });\nloadConfig(runtime, { envFilePath: '.env.local' });`,
    UNREADABLE,
  ],
  [
    "a call of the project's own inside a starter's options",
    `${REST_IMPORT}\ncreateRestApp({ plugins: [makeConfig({ envFilePath: '.env' })] });`,
    UNREADABLE,
  ],
  [
    'a factory bound with type arguments',
    `${CONFIG_ONLY_IMPORT}\nconst C = ConfigPlugin<Values>;\nC(options);`,
    UNREADABLE,
  ],
  [
    'a factory bound inside a namespace block',
    `${CONFIG_ONLY_IMPORT}\nnamespace M { export const C = ConfigPlugin; }\nM.C(options);`,
    UNREADABLE,
  ],
  [
    'a computed member of the namespace import',
    `${NAMESPACE_IMPORT}\ncfg[key](options);`,
    UNREADABLE,
  ],
  ['a template key in another call', `makeConfig({ [\`envFilePath\`]: '.env' });`, UNREADABLE],
  [
    'type arguments on the call',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin<Values>({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'a string used twice, through two names',
    `${CONFIG_ONLY_IMPORT}\nconst a = '.env.local';\nconst b = a;\nlog(a, b);\nConfigPlugin({ envFilePath: b });`,
    PATHS_LOCAL,
  ],
  ['createApp from another file', `export { createApp } from './src/app.ts';`, UNREADABLE],
  ['everything exported from another file', `export * from './src/app.ts';`, UNREADABLE],
  [
    'a plugin list from another file',
    `import { plugins } from './src/plugins.ts';\ncreateApplication({ plugins });`,
    UNREADABLE,
  ],
  [
    'a plugin list built by another file',
    `import { makePlugins } from './src/plugins.ts';\ncreateApplication({ plugins: [a(), ...makePlugins()] });`,
    UNREADABLE,
  ],
  [
    'the package loaded by import()',
    `const { ConfigPlugin } = await import('@setu-ts/config-plugin');\nConfigPlugin(options);`,
    UNREADABLE,
  ],
  [
    'the package loaded by require',
    `import cfg = require('@setu-ts/config-plugin');\ncfg.ConfigPlugin(options);`,
    UNREADABLE,
  ],
  [
    'options that set their prototype',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ __proto__: options });`,
    UNREADABLE,
  ],
  [
    'an instance beside another path',
    `${CONFIG_IMPORT}\nloadConfig(runtime, { envFilePath: '.env.local' });\nConfigPlugin({ instance, envFilePath: '.env' });`,
    UNREADABLE,
  ],
  [
    "one of the project's own plugins imported",
    `import { audit } from './src/audit.ts';\ncreateApplication({ plugins: [audit()] });`,
    ABSENT,
  ],
  [
    'options shared by both calls',
    `${CONFIG_IMPORT}\nconst options = { envFilePath: '.env.local' };\nconst instance = await loadConfig(runtime, options);\nConfigPlugin({ ...options, instance });`,
    PATHS_LOCAL,
  ],
  [
    'a member and a key named like the import',
    `${CONFIG_IMPORT}\nhelpers.loadConfig({ loadConfig: 1 });\nConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'an inline npm specifier',
    `import { ConfigPlugin } from 'npm:@setu-ts/config-plugin@^0.14.0';\nConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    "the CLI's own plugin list of a workspace member",
    "import { transportPlugins } from './src/transport/index.ts';\ncreateApplication({ plugins: [a(), ...transportPlugins()] });",
    ABSENT,
  ],
  [
    'the list of plugins the CLI generates',
    "import { GENERATED_PLUGINS } from './src/plugins/index.ts';\ncreateApplication({ plugins: [a(), ...GENERATED_PLUGINS] });",
    ABSENT,
  ],
  [
    'a plugin list held in a name and spread from another file',
    `${SHARED_IMPORT}\nconst plugins = [...shared, X()];\ncreateApplication({ plugins });`,
    UNREADABLE,
  ],
  [
    'a plugin list another file returns',
    `${SHARED_IMPORT}\nconst plugins = shared();\ncreateApplication({ plugins });`,
    UNREADABLE,
  ],
  [
    'a plugin list joined with another',
    `${SHARED_IMPORT}\ncreateApplication({ plugins: [X()].concat(shared) });`,
    UNREADABLE,
  ],
  [
    'a plugin list copied from another',
    `${SHARED_IMPORT}\ncreateApplication({ plugins: Array.from(shared) });`,
    UNREADABLE,
  ],
  [
    'a plugin list spread on a condition',
    `${SHARED_IMPORT}\ncreateApplication({ plugins: [X(), ...(flag ? shared : [])] });`,
    UNREADABLE,
  ],
  [
    'a plugin list chosen by a condition',
    `${SHARED_IMPORT}\ncreateApplication({ plugins: flag ? shared : [] });`,
    UNREADABLE,
  ],
  [
    'a plugin list with a fallback',
    `${SHARED_IMPORT}\ncreateApplication({ plugins: shared ?? [] });`,
    UNREADABLE,
  ],
  [
    'a plugin list from a getter',
    `${SHARED_IMPORT}\ncreateApplication({ get plugins() { return shared; } });`,
    UNREADABLE,
  ],
  [
    'application options from another file',
    `${SHARED_IMPORT}\ncreateApplication(shared);`,
    UNREADABLE,
  ],
  [
    'application options spread from another file',
    `${SHARED_IMPORT}\ncreateApplication({ ...shared, name: 'x' });`,
    UNREADABLE,
  ],
  [
    'plugins registered in a loop',
    `${SHARED_IMPORT}\nfor (const plugin of shared) app.register(plugin);`,
    UNREADABLE,
  ],
  [
    'no path beside plugins from another file',
    `${SHARED_IMPORT}\nimport { ConfigPlugin } from '@setu-ts/config-plugin';\ncreateApplication({ plugins: [ConfigPlugin(), ...shared] });`,
    UNREADABLE,
  ],
  [
    'createApp imported and exported',
    `import { createApp } from './src/app.ts';\nexport { createApp };`,
    UNREADABLE,
  ],
  [
    'createApp named after an import',
    `import { build } from './src/app.ts';\nexport const createApp = build;`,
    UNREADABLE,
  ],
  [
    'createApp returning what another file builds',
    `import { build } from './src/app.ts';\nexport async function createApp() { return await build(); }`,
    UNREADABLE,
  ],
  ['createApp from a workspace library', `export { createApp } from '@shop/app';`, UNREADABLE],
  [
    'a factory another file passes on',
    `import { ConfigPlugin } from './src/deps.ts';\nConfigPlugin(options);`,
    UNREADABLE,
  ],
  [
    'a package loaded by a template literal',
    `const { ConfigPlugin } = await import(\`@setu-ts/config-plugin\`);\nConfigPlugin(options);`,
    UNREADABLE,
  ],
  [
    'a project file loaded by import()',
    `const { plugins } = await import('./src/plugins.ts');\napp.register(plugins[0]);`,
    UNREADABLE,
  ],
  [
    'a list named like the generated one',
    `import { GENERATED_PLUGINS } from './src/mine.ts';\ncreateApplication({ plugins: GENERATED_PLUGINS });`,
    UNREADABLE,
  ],
  [
    'a path beside an instance that may be undefined',
    `import { ConfigPlugin, loadConfig } from '@setu-ts/config-plugin';\nconst instance = remote ? await loadConfig(runtime) : undefined;\nConfigPlugin({ instance, envFilePath: '.env.local' });`,
    UNREADABLE,
  ],
  [
    'a plugin list written here behind a condition',
    `const base = [X()];\ncreateApplication({ plugins: [...base, ...(flag ? [Y()] : [])] });`,
    ABSENT,
  ],
  [
    'two loops that bind the same name',
    `import { GENERATED_PLUGINS } from './src/plugins/index.ts';\nfor (const generated of MIDDLEWARE) app.middleware.add(generated);\nfor (const generated of GENERATED_PLUGINS) app.register(generated);`,
    ABSENT,
  ],
  [
    'a path after a spread',
    `${CONFIG_IMPORT}\nconst base = { envFilePath: '.env' };\nConfigPlugin({ ...base, envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'a path from one plain spread',
    `${CONFIG_IMPORT}\nconst base = { envFilePath: '.env.local' };\nConfigPlugin({ ...base });`,
    PATHS_LOCAL,
  ],
  [
    'a path from a spread that may not happen',
    `${CONFIG_IMPORT}\nconst base = { envFilePath: '.env.local' };\nConfigPlugin({ ...(flag && base) });`,
    UNREADABLE,
  ],
  [
    'a list changed through a copy made inside a callback option',
    `${REST_IMPORT}\nconst base = { envFilePath: ['.env'] };\ncreateRestApp({ config: { ...base }, onReady: () => { const own = { ...base }; own.envFilePath.unshift('.env.local'); } });`,
    UNREADABLE,
  ],
  [
    'plugins of another parameter',
    `export function createApp(_env, extra) {\n  return createApplication({ plugins: [...(extra?.plugins ?? [])] });\n}`,
    UNREADABLE,
  ],
  [
    'plugins of an imported devtool',
    `import { devtool } from './src/devtool.ts';\nexport function createApp() {\n  return createApplication({ plugins: [...devtool.plugins] });\n}`,
    UNREADABLE,
  ],
  [
    'development sources from another file',
    `${CONFIG_ONLY_IMPORT}\nimport { DEVTOOL_SOURCES } from './src/other.ts';\nconst sources = devtool === undefined ? {} : DEVTOOL_SOURCES;\nConfigPlugin({ envFilePath: '.env.local', ...sources.config });`,
    UNREADABLE,
  ],
  [
    'another object called sources',
    `${CONFIG_ONLY_IMPORT}\nimport { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';\nconst sources = { config: load() };\nConfigPlugin({ envFilePath: '.env.local', ...sources.config });`,
    UNREADABLE,
  ],
  ...['@shop/app', '~/app.ts', '@/app.ts', '#app', '@setu-ts/config-plugin'].map(
    (specifier): ReadingRow => [
      `an application loaded from ${specifier}`,
      `export async function createApp() {\n  const { build } = await import('${specifier}');\n  return build();\n}`,
      UNREADABLE,
    ],
  ),
  ...[
    'devtool ??= shared;',
    'devtool.plugins = shared;',
    'fill(devtool);',
    'const { plugins } = devtool;',
  ].map((line): ReadingRow => [
    `a devtool parameter after ${line}`,
    `export function createApp(_env, devtool) {\n  ${line}\n  return createApplication({ plugins: [...(devtool?.plugins ?? [])] });\n}`,
    UNREADABLE,
  ]),
  [
    'a createApp the file calls itself',
    `${SHARED_IMPORT}\nfunction createApp(devtool) {\n  return createApplication({ plugins: [...devtool.plugins] });\n}\nexport default createApp(shared);`,
    UNREADABLE,
  ],
  ...[
    "sources.config = { envFilePath: '.env.other' };",
    "sources.config.envFilePath = '.env.other';",
    'const own = sources.config;',
    "Object.assign(DEVTOOL_SOURCES.config, { envFilePath: '.env.other' });",
    "Object.assign(sources.config ?? {}, { envFilePath: '.env.other' });",
    'fill(sources);',
  ].map((line): ReadingRow => [
    `development sources after ${line}`,
    `${CONFIG_ONLY_IMPORT}\nimport { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';\nconst sources = devtool === undefined ? {} : DEVTOOL_SOURCES;\n${line}\nConfigPlugin({ envFilePath: '.env.local', ...sources.config });`,
    UNREADABLE,
  ]),
  [
    'development sources only read',
    `${CONFIG_ONLY_IMPORT}\nimport { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';\nconst sources = devtool === undefined ? {} : DEVTOOL_SOURCES;\nConfigPlugin({ envFilePath: '.env.local', ...sources.config });`,
    PATHS_LOCAL,
  ],
  ...['node:fs', 'bun:sqlite', '@setu-ts/logger-plugin'].map((specifier): ReadingRow => [
    `an import() of ${specifier}`,
    `await import('${specifier}');\ncreateApplication({ plugins: [] });`,
    ABSENT,
  ]),
  [
    'a chain of thousands of calls',
    `export function createApp() {\n  return createApplication()${'.register(X())'.repeat(3000)};\n}`,
    UNREADABLE,
  ],
  [
    'spreads that lead back to each other',
    `const a = { ...b };\nconst b = { ...a };\ncreateApplication({ ...a });`,
    UNREADABLE,
  ],
];

/** Shapes that are less common. */
const RARE_READINGS: readonly ReadingRow[] = [
  [
    'spreads of null, false and undefined add nothing',
    `${CONFIG_ONLY_IMPORT}\nconst none = undefined;\nConfigPlugin({ envFilePath: '.env.local', ...null, ...false, ...undefined, ...none });`,
    PATHS_LOCAL,
  ],
  [
    'a spread of true is not followed',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local', ...true });`,
    UNREADABLE,
  ],
  [
    'both branches of a spread lack the option',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local', ...(x ? { ...{ a: 1 } } : {}) });`,
    PATHS_LOCAL,
  ],
  [
    'a branch of a spread holds the option in a nested spread',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local', ...(x ? { ...{ envFilePath: '.env' } } : {}) });`,
    UNREADABLE,
  ],
  [
    'a branch of a spread copies an unknown object',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local', ...(x ? { ...load() } : {}) });`,
    UNREADABLE,
  ],
  [
    'a branch of a spread sets instance',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local', ...(x ? { instance } : {}) });`,
    UNREADABLE,
  ],
  ['undefined as the options', `${CONFIG_ONLY_IMPORT}\nConfigPlugin(undefined);`, ABSENT],
  [
    'undefined as the options of a starter',
    `import { createRestApp } from '@setu-ts/rest-starter';\ncreateRestApp(undefined);`,
    ABSENT,
  ],
  [
    'undefined as the config of a starter',
    `import { createRestApp } from '@setu-ts/rest-starter';\ncreateRestApp({ config: undefined });`,
    ABSENT,
  ],
  [
    'a computed config of a starter',
    `import { createRestApp } from '@setu-ts/rest-starter';\ncreateRestApp({ config: load() });`,
    UNREADABLE,
  ],
  [
    'an unknown object copied into the options of a starter',
    `import { createRestApp } from '@setu-ts/rest-starter';\ncreateRestApp({ ...load() });`,
    UNREADABLE,
  ],
  [
    'a list with a constant template',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: [\`.env.local\`] });`,
    PATHS_LOCAL,
  ],
  [
    'a list with a computed template',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: [\`.env.\${stage}\`] });`,
    UNREADABLE,
  ],
  [
    'a computed template',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: \`.env.\${stage}\` });`,
    UNREADABLE,
  ],
  [
    'a list with a number',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: [1] });`,
    UNREADABLE,
  ],
  [
    'a list with a call',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: [load()] });`,
    UNREADABLE,
  ],
  [
    'a list with an unknown name',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: [name] });`,
    UNREADABLE,
  ],
  [
    'a constant template as the key',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ [\`envFilePath\`]: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'a computed template as a key',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local', [\`\${key}\`]: 1 });`,
    UNREADABLE,
  ],
  [
    'a call of the namespace itself',
    `import * as cfg from '@setu-ts/config-plugin';\ncfg();`,
    UNREADABLE,
  ],
  [
    'a namespace given to another function',
    `import * as cfg from '@setu-ts/config-plugin';\nuse(cfg);\ncfg.ConfigPlugin({ envFilePath: '.env.local' });`,
    UNREADABLE,
  ],
  [
    'another export of the package beside the factory',
    `import { ConfigPlugin, defineConfigSection } from '@setu-ts/config-plugin';\nConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  ['an import() of a computed name', `await import(name);`, UNREADABLE],
  [
    'a catch clause that hides the factory',
    `${CONFIG_ONLY_IMPORT}\ntry { run(); } catch (ConfigPlugin) { ConfigPlugin({ envFilePath: '.env.local' }); }`,
    UNREADABLE,
  ],
  [
    'a loop that takes plugins out of an imported list',
    `import { createApplication } from '@setu-ts/kernel';\nimport { all } from './all.ts';\nconst app = createApplication({});\nfor (const { plugin } of all) app.register(plugin);`,
    UNREADABLE,
  ],
  [
    'two calls, one of which names no path',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local' });\nConfigPlugin({});`,
    UNREADABLE,
  ],
  [
    'two calls that name the same path',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local' });\nConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'a plugin list that spreads optional values written here',
    `import { createApplication } from '@setu-ts/kernel';\nconst y = undefined;\ncreateApplication({ plugins: [...((x && [a]) || []), ...((x ? [a] : null) ?? []), ...(y ?? [])] });`,
    ABSENT,
  ],
  [
    'an imported list spread behind &&',
    `import { createApplication } from '@setu-ts/kernel';\nimport { all } from './all.ts';\ncreateApplication({ plugins: [...(x && all)] });`,
    UNREADABLE,
  ],
  [
    'an imported list spread behind ??',
    `import { createApplication } from '@setu-ts/kernel';\nimport { all } from './all.ts';\ncreateApplication({ plugins: [...(all ?? [])] });`,
    UNREADABLE,
  ],
  [
    'a plugin held in a let',
    `import { createApplication } from '@setu-ts/kernel';\nconst app = createApplication({});\nlet plugin = make();\napp.register(plugin);`,
    UNREADABLE,
  ],
  [
    'a function of createApp that hides an import',
    `import { createApplication } from '@setu-ts/kernel';\nimport { build } from './real.ts';\nexport function createApp() { const build = () => createApplication({}); return build(); }`,
    ABSENT,
  ],
  [
    'a function of createApp that returns an import',
    `import { createApplication } from '@setu-ts/kernel';\nimport { real } from './real.ts';\nexport function createApp() { const build = () => real(); return build(); }`,
    UNREADABLE,
  ],
  [
    'a method of an object written here',
    `import { createApplication } from '@setu-ts/kernel';\nconst factory = { make: () => createApplication({}) };\nexport function createApp() { return factory.make(); }`,
    ABSENT,
  ],
  [
    'createApp exported in a list with another name',
    `import { createApplication } from '@setu-ts/kernel';\nimport { real } from './real.ts';\nconst other = 1;\nconst createApp = () => real();\nexport { other, createApp };`,
    UNREADABLE,
  ],
  [
    'createApp exported under a quoted name',
    `import { createApplication } from '@setu-ts/kernel';\nimport { real } from './real.ts';\nconst build = () => real();\nexport { build as 'createApp' };`,
    UNREADABLE,
  ],
  [
    'one application returned in two places',
    `import { createApplication } from '@setu-ts/kernel';\nexport function createApp() { const app = createApplication({}); if (x) return app; return app; }`,
    ABSENT,
  ],
  [
    'an application taken out of what an import returned',
    `import { real } from './real.ts';\nexport function createApp() { const [app] = real(); return app; }`,
    UNREADABLE,
  ],
];

describe('reading envFilePath from the tree', () => {
  it.each([...READINGS, ...RARE_READINGS])('%s', async (_title, source, expected) => {
    expect(await envFileDeclaration(source)).toEqual(expected);
  });

  it('reads the single configured path, or none', async () => {
    expect(
      await configuredEnvFilePath(
        `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local' });`,
      ),
    ).toBe('.env.local');
    expect(
      await configuredEnvFilePath(
        `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '../.env' });`,
      ),
    ).toBeUndefined();
    expect(
      await configuredEnvFilePath(
        `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: ['a.env', 'b.env'] });`,
      ),
    ).toBeUndefined();
    expect(await configuredEnvFilePath(`${CONFIG_ONLY_IMPORT}\nConfigPlugin({});`)).toBeUndefined();
    expect(await configuredEnvFilePath('export const plugins = [];')).toBeUndefined();
  });

  it('reads a declaration inside nested template substitutions', async () => {
    for (const quote of ["'", '"']) {
      const call = `ConfigPlugin({ envFilePath: ${quote}local.env${quote} })`;
      for (const source of [
        `const text = \`raw envFilePath: "wrong.env" \${${call}}\`;`,
        `const text = \`raw envFilePath: "wrong.env" \${\`nested \${${call}}\`}\`;`,
      ])
        expect(await envFileDeclaration(`${CONFIG_ONLY_IMPORT}\n${source}`)).toEqual({
          kind: 'paths',
          paths: ['local.env'],
        });
    }
  });

  it('reads past a quote inside a regex literal or a substitution', async () => {
    const call = "ConfigPlugin({ envFilePath: 'local.env' })";
    for (const prefix of [
      "const quote = /'/;",
      "const text = `${/'/.source}`;",
      "const text = `${'`'}`;",
      'const slash = /"/u.test(value);',
    ])
      expect(await envFileDeclaration(`${CONFIG_ONLY_IMPORT}\n${prefix}\n${call}`)).toEqual({
        kind: 'paths',
        paths: ['local.env'],
      });
  });

  it('refuses a file that does not parse', async () => {
    // The substitution opens and never closes: there is no tree to read.
    expect(
      await envFileDeclaration(
        `${CONFIG_ONLY_IMPORT}\nconst text = \`\${42; ConfigPlugin({ envFilePath: 'local.env' })`,
      ),
    ).toEqual(UNREADABLE);
  });
});

/** The answer every generated template project must read as, by pair. */
const TEMPLATE_DECLARATIONS: Readonly<Record<string, EnvFileDeclaration>> = {
  'rest/node': PATHS_ENV,
  'rest/deno': PATHS_ENV,
  'rest/bun': PATHS_ENV,
  // Wrangler owns `.dev.vars`: the Workers config registers ConfigPlugin bare.
  'rest/cloudflare-workers': ABSENT,
  'microservice/node': PATHS_ENV,
  'microservice/deno': PATHS_ENV,
  'microservice/bun': PATHS_ENV,
  'microservice/cloudflare-workers': ABSENT,
  'class-based/node': PATHS_ENV,
  'class-based/deno': PATHS_ENV,
  'class-based/bun': PATHS_ENV,
  'class-based/cloudflare-workers': ABSENT,
  'minimal/node': ABSENT,
  'minimal/deno': ABSENT,
  'minimal/bun': ABSENT,
  'minimal/cloudflare-workers': ABSENT,
  'full-stack/node': PATHS_ENV,
  'full-stack/deno': PATHS_ENV,
  'full-stack/bun': PATHS_ENV,
  'full-stack/cloudflare-workers': ABSENT,
};

/** The answer every example application must read as, by app directory. */
const APP_DECLARATIONS: Readonly<Record<string, EnvFileDeclaration>> = {
  accounts: ABSENT,
  'accounts-decorators': ABSENT,
  'ai-chat': PATHS_ENV,
  'background-jobs': ABSENT,
  'background-jobs-decorators': ABSENT,
  cloudflare: ABSENT,
  'compiled-binary': ABSENT,
  cqrs: ABSENT,
  'cqrs-decorators': ABSENT,
  database: ABSENT,
  'data-retention': PATHS_ENV,
  'di-decorators': ABSENT,
  'durable-agent': PATHS_ENV,
  'full-stack': PATHS_ENV,
  'graphql-demo': ABSENT,
  grpc: ABSENT,
  'mcp-tools': PATHS_ENV,
  'mcp-tools-decorators': PATHS_ENV,
  minimal: ABSENT,
  'multi-tenant': ABSENT,
  'plugin-development': ABSENT,
  realtime: ABSENT,
  'realtime-clients': ABSENT,
  'realtime-clients-decorators': ABSENT,
  'rest-api': ABSENT,
  'rest-api-decorators': ABSENT,
  'semantic-search': PATHS_ENV,
  'static-site': ABSENT,
  teams: PATHS_ENV,
  'teams-class-based': PATHS_ENV,
  webhooks: PATHS_ENV,
  'webhooks-decorators': PATHS_ENV,
  'worker-pool': ABSENT,
};

/** The baseline's pairs, and the project without a template on every runtime. */
const HOST_PAIRS = [
  ...BASELINE_PAIRS.filter(([host]) => host !== 'minimal'),
  ...TARGET_RUNTIMES.map((runtime) => ['minimal', runtime] as const),
];

/** The template pairs the table answers, plus the full-stack's. */
const TEMPLATE_PAIRS: readonly string[] = [
  ...HOST_PAIRS.map(([host, runtime]) => `${host}/${runtime}`),
  ...TARGET_RUNTIMES.map((runtime) => `full-stack/${runtime}`),
];

describe('generated projects keep being read', () => {
  it('pins exactly the template pairs the table answers', () => {
    expect([...TEMPLATE_PAIRS].sort()).toEqual(Object.keys(TEMPLATE_DECLARATIONS).sort());
  });

  it('pins exactly the example apps that carry a configuration', async () => {
    const entries = await readdir(new URL('../../../../apps/', import.meta.url), {
      withFileTypes: true,
    });
    const configured = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((app) =>
        existsSync(new URL(`../../../../apps/${app}/setu.config.ts`, import.meta.url)),
      )
      .sort();
    expect(configured).toEqual(Object.keys(APP_DECLARATIONS).sort());
  });

  for (const [hostName, runtime] of HOST_PAIRS) {
    it(`reads what the ${hostName} template loads on ${runtime}`, async () => {
      const files = projectFiles(
        BASELINE_NAME,
        runtime,
        resolveHost(BASELINE_HOSTS[hostName], runtime),
      );
      const config = files.find((file) => file.path === 'setu.config.ts');
      if (config === undefined)
        throw new Error(`the ${hostName} template renders no setu.config.ts`);
      expect(await envFileDeclaration(config.contents)).toEqual(
        TEMPLATE_DECLARATIONS[`${hostName}/${runtime}`],
      );
    });
  }

  for (const runtime of TARGET_RUNTIMES) {
    it(`reads what the full-stack template loads on ${runtime}`, async () => {
      const files = projectFiles('proxy-shop', runtime, resolveHost(FULL_STACK_TEMPLATE, runtime));
      const config = files.find((file) => file.path === 'setu.config.ts');
      if (config === undefined)
        throw new Error('the full-stack template renders no setu.config.ts');
      expect(await envFileDeclaration(config.contents)).toEqual(
        TEMPLATE_DECLARATIONS[`full-stack/${runtime}`],
      );
    });
  }

  it.each([
    ['no template', [], ABSENT],
    ['rest', ['--template', 'rest'], PATHS_ENV],
    ['rest, a dotenv file', ['--template', 'rest', '--dotenv', '.env.local'], PATHS_LOCAL],
    ['microservice', ['--template', 'microservice'], PATHS_ENV],
  ])('reads a project written with --devtool: %s', async (_title, flags, expected) => {
    for (const runtime of ['node', 'deno']) {
      const fs = createFakeFs({});
      const out: string[] = [];
      const log = (line: string): void => void out.push(line);
      const code = await runCli(['new', 'shop', '--runtime', runtime, '--devtool', ...flags], {
        fs,
        cwd: '/work',
        now: () => 0,
        log,
        error: log,
      });
      expect(code, out.join('\n')).toBe(0);
      const config = fs.read('/work/shop/setu.config.ts');
      // Only a project with a ConfigPlugin has a source list for the devtool to extend.
      expect(config.includes('DEVTOOL_SOURCES'), runtime).toBe(expected !== ABSENT);
      expect(await envFileDeclaration(config), runtime).toEqual(expected);
    }
  });

  for (const [app, expected] of Object.entries(APP_DECLARATIONS)) {
    it(`reads what apps/${app} loads`, async () => {
      const source = await readFile(
        new URL(`../../../../apps/${app}/setu.config.ts`, import.meta.url),
        'utf8',
      );
      expect(await envFileDeclaration(source)).toEqual(expected);
    });
  }
});

describe('the walk ends on hostile shapes', () => {
  it('answers a file nested 20,000 levels deep', async () => {
    const source = `const value = ${'({ a: '.repeat(20_000)}1${'})'.repeat(20_000)};`;
    // The parser refuses the depth, and the reader reports that as unreadable.
    expect(await envFileDeclaration(source)).toEqual(UNREADABLE);
  });

  it('reads a call inside nesting the parser accepts', async () => {
    const source =
      `${CONFIG_ONLY_IMPORT}\nconst value = ${'('.repeat(200)}` +
      `ConfigPlugin({ envFilePath: '.env.local' })${')'.repeat(200)};`;
    expect(await envFileDeclaration(source)).toEqual(PATHS_LOCAL);
  });

  it('answers a file with 5,000 constants that refer to each other', async () => {
    const lines: string[] = [CONFIG_ONLY_IMPORT, "const c0 = '.env.local';"];
    for (let index = 1; index < 5_000; index++) lines.push(`const c${index} = c${index - 1};`);
    lines.push(`ConfigPlugin({ envFilePath: c${4_999} });`);
    // The chain is longer than the follow bound, so the reader refuses.
    expect(await envFileDeclaration(lines.join('\n'))).toEqual(UNREADABLE);
  });

  it('answers a chain in which each constant spreads the one before it twice', async () => {
    const lines = [CONFIG_ONLY_IMPORT, 'const c0 = { x: 1 };'];
    for (let index = 1; index < 60; index++)
      lines.push(
        `const c${index} = { ...c${index - 1}, ...c${index - 1} };`,
        `ConfigPlugin({ envFilePath: '.env.local', ...c${index} });`,
      );
    // The first name is followed no further than the chain limit.
    expect(await envFileDeclaration(lines.join('\n'))).toEqual(UNREADABLE);
    const inside = '{ ...c0, ...c0 }';
    let nested = inside;
    for (let index = 1; index < 14; index++) nested = `{ ...${nested}, ...${nested} }`;
    const source = [CONFIG_ONLY_IMPORT, 'const c0 = { x: 1 };', `ConfigPlugin(${nested});`];
    expect(await envFileDeclaration(source.join('\n'))).toEqual(UNREADABLE);
  });

  it('refuses a large object spread many times without reading it each time', async () => {
    const members = Array.from({ length: 5000 }, (_, index) => `k${index}: 1`).join(',');
    const source = `${CONFIG_ONLY_IMPORT}\nconst big = {${members}};\nConfigPlugin({${'...big,'.repeat(5000)}});`;
    expect(await envFileDeclaration(source)).toEqual(UNREADABLE);
  });

  // Each call reads its options, and the list they name, again.
  it.each([
    ['options', 'const w = { MANY };', 'ConfigPlugin(w);'],
    ['a list of paths', 'const w = { envFilePath: [LIST] };', 'ConfigPlugin(w);'],
    ['the options of a starter', 'const w = { MANY };', 'createRestApp(w);'],
    [
      'the config of a starter',
      'const c = { MANY }; const w = { config: c };',
      'createRestApp(w);',
    ],
  ])('refuses %s read again by many calls', async (_what, declared, call) => {
    const source = (calls: number): string =>
      `${CONFIG_ONLY_IMPORT}\nimport { createRestApp } from '@setu-ts/rest-starter';\n` +
      declared.replace('MANY', 'x, '.repeat(3_000)).replace('LIST', "'a.env', ".repeat(3_000)) +
      call.repeat(calls);
    expect((await envFileDeclaration(source(1))).kind).not.toBe('unreadable');
    expect(await envFileDeclaration(source(4))).toEqual(UNREADABLE);
  });

  it('reads a path of 1,024 characters and refuses a longer one', async () => {
    for (const value of ['envFilePath: P', 'envFilePath: [P]']) {
      const source = (length: number): string =>
        `${CONFIG_ONLY_IMPORT}\nconst P = '${'a'.repeat(length)}';\nConfigPlugin({ ${value} });`;
      expect((await envFileDeclaration(source(1_024))).kind).toBe('paths');
      expect(await envFileDeclaration(source(1_025))).toEqual(UNREADABLE);
    }
  });

  it('reads a value inside 64 type wrappers and refuses one inside more', async () => {
    const source = (count: number): string =>
      `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: '.env.local'${'!'.repeat(count)} });`;
    expect(await envFileDeclaration(source(64))).toEqual(PATHS_LOCAL);
    expect(await envFileDeclaration(source(65))).toEqual(UNREADABLE);
  });

  it('refuses a long list scanned again by many register() calls', async () => {
    const source = (calls: number): string =>
      `const list = [${'1, '.repeat(3_000)}];\n` +
      `for (const plugin of list) { ${'app.register(plugin);'.repeat(calls)} }`;
    expect(await envFileDeclaration(source(1))).toEqual({ kind: 'absent' });
    expect(await envFileDeclaration(source(4))).toEqual(UNREADABLE);
  });

  it.each([
    ['an alias', 'const build = z;'],
    ['a function that returns itself or', 'var build = () => build, build = z;'],
  ])('sees %s an import that createApp hides under a name of its own', async (_what, top) => {
    const source = `import { z } from './real.ts';\n${top}\nexport function createApp() { const z = 1; return build(); }`;
    expect(await envFileDeclaration(source)).toEqual(UNREADABLE);
  });

  // Each takes far longer than a test may when the value is read again for every use.
  it.each([
    [
      'a returned name with many values',
      () =>
        `export function createApp() { let a; ${'a=1;'.repeat(100_000)}${'return a;'.repeat(50_000)} }`,
      'absent',
    ],
    [
      'many names from one long specifier',
      () =>
        `import { ${Array.from({ length: 90_000 }, (_, index) => `n${index}`).join()} } from 'npm:@${'a'.repeat(900_000)}';`,
      'absent',
    ],
    [
      'the development sources read from a large object',
      () =>
        `${CONFIG_ONLY_IMPORT}\nconst sources = c ? { ${'x,'.repeat(700_000)} } : DEVTOOL_SOURCES;\n` +
        `ConfigPlugin({ ${'...sources.config,'.repeat(4_900)} });`,
      'unreadable',
    ],
  ])('answers %s in one pass', async (_what, source, kind) => {
    expect((await envFileDeclaration(source())).kind).toBe(kind);
  });

  it('answers a chain in which each constant names the one before it twice', async () => {
    const lines = [CONFIG_ONLY_IMPORT, 'const c0 = { x: 1 };'];
    for (let index = 1; index < 60; index++)
      lines.push(`const c${index} = x ? c${index - 1} : c${index - 1};`);
    lines.push("ConfigPlugin({ envFilePath: '.env.local', ...c59 });");
    expect(await envFileDeclaration(lines.join('\n'))).toEqual(UNREADABLE);
  });
});

/** Seeds a Node project whose configuration is the given text. */
function projectWith(config: string): Readonly<Record<string, string>> {
  return { '/app/package.json': '{}', '/app/setu.config.ts': config };
}

/** Runs `setu credentials init` on the project and collects its output. */
async function credentialsInit(
  files: Readonly<Record<string, string>>,
): Promise<{ code: number; out: readonly string[]; fs: FakeFs }> {
  const fs = createFakeFs(files);
  const out: string[] = [];
  const deps: ICredentialsCommandDependencies = {
    fs,
    cwd: '/app',
    log: (line) => out.push(line),
    error: () => {},
  };
  const code = await runCredentialsCommand(parseArgs(['init']), deps);
  return { code, out, fs };
}

describe('credentials init against the reader', () => {
  // The old text scanner read `'.env.' + name` as the path `.env.` and would
  // have written the key into a file the application does not load.
  it('prints the key and writes no dotenv file for a computed path', async () => {
    const { code, out, fs } = await credentialsInit(
      projectWith(
        [
          CONFIG_ONLY_IMPORT,
          `const name = 'local';`,
          `export const config = ConfigPlugin({ envFilePath: '.env.' + name });`,
          '',
        ].join('\n'),
      ),
    );
    expect(code).toBe(0);
    expect(
      out.some((line) => /^[A-Za-z0-9_-]{43}$/.test(line)),
      out.join('\n'),
    ).toBe(true);
    expect(fs.has('/app/.env')).toBe(false);
    expect(fs.has('/app/.env.local')).toBe(false);
    expect(fs.has('/app/.env.')).toBe(false);
  });

  it('writes the key into the file a followed const names', async () => {
    const { code, out, fs } = await credentialsInit(
      projectWith(
        [
          CONFIG_ONLY_IMPORT,
          `const envFilePath = '.env.local';`,
          `export const config = ConfigPlugin({ envFilePath });`,
          '',
        ].join('\n'),
      ),
    );
    expect(code, out.join('\n')).toBe(0);
    expect(out.join('\n')).toContain('Wrote SETU_CREDENTIALS_KEY to .env.local');
    const line = fs
      .read('/app/.env.local')
      .split('\n')
      .find((entry) => entry.startsWith('SETU_CREDENTIALS_KEY='));
    expect(line).toMatch(/^SETU_CREDENTIALS_KEY=[A-Za-z0-9_-]{43}$/);
    expect(fs.has('/app/.env')).toBe(false);
  });
});
