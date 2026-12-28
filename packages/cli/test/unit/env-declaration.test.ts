import { parseConfigAst } from '../../src/diagnostics/config-ast.ts';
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

const KERNEL_IMPORT = "import { createApplication } from '@setu-ts/kernel';";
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
    UNREADABLE,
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
  [
    'an empty options object',
    `${KERNEL_IMPORT}\ncreateApplication({});\n${CONFIG_ONLY_IMPORT}\nConfigPlugin({});`,
    ABSENT,
  ],
  [
    'no options at all',
    `${KERNEL_IMPORT}\ncreateApplication({});\n${CONFIG_ONLY_IMPORT}\nConfigPlugin();`,
    ABSENT,
  ],
  [
    'the value undefined',
    `${KERNEL_IMPORT}\ncreateApplication({});\n${CONFIG_ONLY_IMPORT}\nConfigPlugin({ envFilePath: undefined });`,
    ABSENT,
  ],
  [
    'a commented-out declaration',
    `${KERNEL_IMPORT}\ncreateApplication({});\n${CONFIG_ONLY_IMPORT}\n// envFilePath: '.env.local'\nConfigPlugin({});`,
    ABSENT,
  ],
  [
    'the name inside an unrelated string',
    `${KERNEL_IMPORT}\ncreateApplication({});\n${CONFIG_ONLY_IMPORT}\nconst note = "envFilePath: 'x.env'";\nConfigPlugin({});`,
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
  [
    'loadConfig without its options',
    `${KERNEL_IMPORT}\ncreateApplication({});\n${CONFIG_IMPORT}\nloadConfig(runtime);`,
    ABSENT,
  ],
  [
    'a local application with no loading options',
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
    'a top-level path with a shadowing parameter',
    `${CONFIG_ONLY_IMPORT}\nconst envFilePath = 'a.env';\nfunction f(envFilePath) {\n  return envFilePath;\n}\n` +
      `ConfigPlugin({ envFilePath });`,
    { kind: 'paths', paths: ['a.env'] },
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
    `${KERNEL_IMPORT}\nimport { audit } from './src/audit.ts';\ncreateApplication({ plugins: [audit()] });`,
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
    `${KERNEL_IMPORT}\nimport { transportPlugins } from './src/transport/index.ts';\ncreateApplication({ plugins: [a(), ...transportPlugins()] });`,
    ABSENT,
  ],
  [
    'the list of plugins the CLI generates',
    `${KERNEL_IMPORT}\nimport { GENERATED_PLUGINS } from './src/plugins/index.ts';\ncreateApplication({ plugins: [a(), ...GENERATED_PLUGINS] });`,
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
    `${KERNEL_IMPORT}\nconst base = [X()];\ncreateApplication({ plugins: [...base, ...(flag ? [Y()] : [])] });`,
    ABSENT,
  ],
  [
    'two loops that bind the same name',
    `${KERNEL_IMPORT}\nimport { GENERATED_PLUGINS } from './src/plugins/index.ts';\nconst app = createApplication({});\nfor (const generated of MIDDLEWARE) app.middleware.add(generated);\nfor (const generated of GENERATED_PLUGINS) app.register(generated);`,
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
    `${KERNEL_IMPORT}\nawait import('${specifier}');\ncreateApplication({ plugins: [] });`,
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

const KERNEL = KERNEL_IMPORT + '\n';
const CONFIG = CONFIG_IMPORT + '\n';
const NAMESPACE = NAMESPACE_IMPORT + '\n';
const IMPORTED_FACTORY = "import { createRealApp } from './src/real.ts';\n";
const IMPORTED_LIST = "import { list } from './plugins.ts';\n";
const IMPORTED_HELPER = "import { setup } from './plugins.ts';\n";
const GENERATED_LIST = "import { GENERATED_PLUGINS } from './src/plugins/index.ts';\n";
const TRANSPORT_LIST =
  "import { runtimeOptions, transportPlugins } from './src/transport/index.ts';\n";
const SOURCES_IMPORT = "import { DEVTOOL_SOURCES } from './src/devtool/diagnostics.ts';\n";
const BUILD_APP = 'createApplication({ plugins: [] })',
  PATH_PLUGIN = "ConfigPlugin({ envFilePath: 'local.env' })";
const app = (body: string, params = '') => `export function createApp(${params}) { ${body} }\n`;
const dev = (before: string, after = '') =>
  KERNEL +
  CONFIG +
  "import { more } from './more.ts';\n" +
  app(
    `${before} return createApplication({ plugins: [ConfigPlugin({}), ...(devtool?.plugins ?? [])] });`,
    'devtool',
  ) +
  after;
const inst = (options: string, pre = '', params = '') =>
  KERNEL +
  CONFIG +
  "import { shared } from './c.ts';\n" +
  `export async function createApp(${params}) { ${pre} return createApplication({ plugins: [ConfigPlugin(${options})] }); }\n`;
const alias = (line: string, call: string) =>
  KERNEL +
  NAMESPACE +
  line +
  "\nimport { options } from './options.ts';\n" +
  app(`const app = ${BUILD_APP}; app.register(${call}); return app;`);
const COMPOSITION_CASES: readonly [string, 'absent' | 'unreadable' | 'local.env', string][] = [
  // Application composition
  ['own app, nothing hidden', 'absent', KERNEL + app(`return ${BUILD_APP};`)],
  [
    'own app through members only',
    'absent',
    KERNEL +
      "import { registerRoutes } from './r.ts';\n" +
      app(
        `const app = ${BUILD_APP}; app.middleware.add(m); registerRoutes(app.router, app.services); return app;`,
      ),
  ],
  [
    'app assigned, tested and compared',
    'absent',
    KERNEL +
      'let app;\n' +
      app(`if (!app) app = ${BUILD_APP}; if (app !== undefined) return app; return app;`),
  ],
  [
    'app passed to an imported function',
    'unreadable',
    KERNEL + IMPORTED_HELPER + app(`const app = ${BUILD_APP}; setup(app); return app;`),
  ],
  [
    'app passed on, ConfigPlugin without a path',
    'unreadable',
    KERNEL +
      CONFIG +
      IMPORTED_HELPER +
      app(
        'const app = createApplication({ plugins: [ConfigPlugin({})] }); setup(app); return app;',
      ),
  ],
  [
    'app passed on, path written',
    'local.env',
    KERNEL +
      CONFIG +
      IMPORTED_HELPER +
      app(`const app = createApplication({ plugins: [${PATH_PLUGIN}] }); setup(app); return app;`),
  ],
  [
    'app passed on inside an object',
    'unreadable',
    KERNEL + IMPORTED_HELPER + app(`const app = ${BUILD_APP}; setup({ app }); return app;`),
  ],
  [
    'app passed on under another name',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      app(`const app = ${BUILD_APP}; const same = app; setup(same); return app;`),
  ],
  [
    'app passed on through a wrapper',
    'unreadable',
    KERNEL + IMPORTED_HELPER + app(`const app = ${BUILD_APP}; setup(app!); return app;`),
  ],
  [
    'app passed on by await',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `export async function createApp() { const app = ${BUILD_APP}; await setup(app); return app; }\n`,
  ],
  [
    'app given to a constructor',
    'unreadable',
    KERNEL +
      "import { Shop } from './shop.ts';\n" +
      app(`const app = ${BUILD_APP}; new Shop(app); return app;`),
  ],
  [
    'app given to a method of an import',
    'unreadable',
    KERNEL +
      "import * as shop from './shop.ts';\n" +
      app(`const app = ${BUILD_APP}; shop.setup(app); return app;`),
  ],
  [
    'new app passed on directly',
    'unreadable',
    KERNEL + IMPORTED_HELPER + app(`return setup(${BUILD_APP});`),
  ],
  [
    'register taken off the app',
    'unreadable',
    KERNEL +
      IMPORTED_LIST +
      app(`const app = ${BUILD_APP}; list.forEach(app.register, app); return app;`),
  ],
  [
    'register destructured',
    'unreadable',
    KERNEL +
      IMPORTED_LIST +
      app(
        `const app = ${BUILD_APP}; const { register } = app; list.forEach(register); return app;`,
      ),
  ],
  [
    'app passed to a local function that registers a visible plugin',
    'absent',
    KERNEL +
      CONFIG +
      `function own(target) { target.register(ConfigPlugin({})); }\n` +
      app(`const app = ${BUILD_APP}; own(app); return app;`),
  ],
  [
    'app passed to a local function that passes it on',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `function own(target) { setup(target); }\n` +
      app(`const app = ${BUILD_APP}; own(app); return app;`),
  ],
  [
    'plugins of an imported list, for..of',
    'unreadable',
    KERNEL +
      IMPORTED_LIST +
      app(`const app = ${BUILD_APP}; for (const p of list) app.register(p); return app;`),
  ],
  [
    'plugins of an imported list, for..of a member',
    'unreadable',
    KERNEL +
      IMPORTED_LIST +
      app(`const app = ${BUILD_APP}; for (const p of list) app.register(p.plugin); return app;`),
  ],
  [
    'plugins of an imported list, by index',
    'unreadable',
    KERNEL + IMPORTED_LIST + app(`const app = ${BUILD_APP}; app.register(list[0]); return app;`),
  ],
  [
    'plugins of an imported list, spread',
    'unreadable',
    KERNEL + IMPORTED_LIST + app(`const app = ${BUILD_APP}; app.register(...list); return app;`),
  ],
  [
    'plugins of an imported list, forEach',
    'unreadable',
    KERNEL +
      IMPORTED_LIST +
      app(`const app = ${BUILD_APP}; list.forEach((p) => app.register(p)); return app;`),
  ],
  [
    'one imported plugin',
    'absent',
    KERNEL +
      "import { shop } from './shop.ts';\n" +
      app(`const app = ${BUILD_APP}; app.register(shop); return app;`),
  ],
  [
    'one imported plugin factory',
    'absent',
    KERNEL +
      "import { ShopPlugin } from './shop.ts';\n" +
      app(`const app = ${BUILD_APP}; app.register(ShopPlugin()); return app;`),
  ],
  [
    'renamed createApplication, imported options',
    'unreadable',
    "import { createApplication as make } from '@setu-ts/kernel';\nimport { options } from './o.ts';\n" +
      app('return make(options);'),
  ],
  [
    'renamed createApplication, own options',
    'absent',
    "import { createApplication as make } from '@setu-ts/kernel';\n" +
      app('return make({ plugins: [] });'),
  ],
  [
    'namespace createApplication, imported options',
    'unreadable',
    "import * as k from '@setu-ts/kernel';\nimport { options } from './o.ts';\n" +
      app('return k.createApplication(options);'),
  ],
  [
    'namespace createApplication, own options',
    'absent',
    "import * as k from '@setu-ts/kernel';\n" + app('return k.createApplication({ plugins: [] });'),
  ],
  [
    'createApplication from another module',
    'unreadable',
    "import { createApplication } from './kernel.ts';\n" +
      app('return createApplication({ plugins: [] });'),
  ],
  ['no application built here', 'unreadable', 'export const answer = 42;\n'],
  [
    'a class of another module',
    'unreadable',
    "import { App } from './app.ts';\n" + app('return new App();'),
  ],
  [
    'a starter builds it',
    'absent',
    "import { createRestApp } from '@setu-ts/rest-starter';\n" + app('return createRestApp({});'),
  ],
  [
    'a renamed starter builds it',
    'absent',
    "import { createRestApp as make } from '@setu-ts/rest-starter';\n" + app('return make({});'),
  ],
  // Application forwarding
  [
    're-exported createApp beside a path',
    'unreadable',
    CONFIG + `export { createApp } from './app.ts';\nexport const helper = () => ${PATH_PLUGIN};\n`,
  ],
  [
    'imported then exported createApp beside a path',
    'unreadable',
    CONFIG +
      `import { createApp } from './app.ts';\nexport { createApp };\nexport const helper = () => ${PATH_PLUGIN};\n`,
  ],
  [
    'createApp returns an import, beside a path',
    'unreadable',
    CONFIG +
      IMPORTED_FACTORY +
      app('return createRealApp();') +
      `export const helper = () => ${PATH_PLUGIN};\n`,
  ],
  [
    'imported plugin list beside a path',
    'local.env',
    KERNEL +
      CONFIG +
      IMPORTED_LIST +
      app(`return createApplication({ plugins: [${PATH_PLUGIN}, ...list] });`),
  ],
  [
    'assigned, returned by a small function',
    'unreadable',
    IMPORTED_FACTORY +
      'let app;\nconst current = () => app!;\n' +
      app('app = createRealApp(); return current();'),
  ],
  [
    'assigned, own app beside it',
    'unreadable',
    KERNEL +
      IMPORTED_FACTORY +
      `const spare = ${BUILD_APP};\nlet app;\nconst current = () => app!;\n` +
      app('app = createRealApp(); return current();'),
  ],
  [
    'return (app ??= imported())',
    'unreadable',
    IMPORTED_FACTORY + 'let app;\n' + app('return (app ??= createRealApp());'),
  ],
  [
    'return (app ||= imported()), own app beside it',
    'unreadable',
    KERNEL +
      IMPORTED_FACTORY +
      `const spare = ${BUILD_APP};\nlet app;\n` +
      app('return (app ||= createRealApp());'),
  ],
  [
    'return (app = imported())',
    'unreadable',
    IMPORTED_FACTORY + 'let app;\n' + app('return (app = createRealApp());'),
  ],
  [
    'assigned by another function',
    'unreadable',
    KERNEL +
      IMPORTED_FACTORY +
      `const spare = ${BUILD_APP};\nlet app;\nfunction prepare() { app = createRealApp(); }\n` +
      app('prepare(); return app;'),
  ],
  [
    'Object.assign(imported(), {})',
    'unreadable',
    IMPORTED_FACTORY + app('return Object.assign(createRealApp(), {});'),
  ],
  [
    'own app, small function',
    'absent',
    KERNEL +
      'let app;\nconst current = () => app!;\n' +
      app(`app = ${BUILD_APP}; return current();`),
  ],
  ['own app, ??=', 'absent', KERNEL + 'let app;\n' + app(`return (app ??= ${BUILD_APP});`)],
  [
    'own app, another function hides the name',
    'absent',
    KERNEL +
      "import { x } from './x.ts';\nlet app;\nfunction other() { let app; app = x(); }\n" +
      app(`app = ${BUILD_APP}; return app;`),
  ],
  // Generated configuration values
  ['devtool plugins, spread', 'absent', dev('')],
  ['devtool plugins, pushed to', 'unreadable', dev('(devtool?.plugins ?? []).push(...more);')],
  ['devtool plugins, passed on', 'unreadable', dev('extend(devtool?.plugins ?? []);')],
  [
    'devtool plugins, in an object passed on',
    'unreadable',
    dev('fill({ list: devtool.plugins });'),
  ],
  ['createApp under another name', 'unreadable', dev('', 'const make = createApp; make(more);\n')],
  ['createApp.call', 'unreadable', dev('', 'createApp.call(null, more);\n')],
  ['createApp, asserted', 'unreadable', dev('', '(createApp as unknown)(more);\n')],
  ['createApp as a callback', 'unreadable', dev('', '[more].map(createApp);\n')],
  [
    'generated list, spread',
    'absent',
    KERNEL +
      CONFIG +
      GENERATED_LIST +
      app('return createApplication({ plugins: [ConfigPlugin({}), ...GENERATED_PLUGINS] });'),
  ],
  [
    'generated list, Object.assign',
    'unreadable',
    KERNEL +
      CONFIG +
      GENERATED_LIST +
      app(
        'Object.assign(GENERATED_PLUGINS, more); return createApplication({ plugins: [ConfigPlugin({}), ...GENERATED_PLUGINS] });',
      ),
  ],
  [
    'generated list, push',
    'unreadable',
    KERNEL +
      CONFIG +
      GENERATED_LIST +
      app(
        'GENERATED_PLUGINS.push(more); return createApplication({ plugins: [ConfigPlugin({}), ...GENERATED_PLUGINS] });',
      ),
  ],
  [
    'generated list, alias',
    'unreadable',
    KERNEL +
      CONFIG +
      GENERATED_LIST +
      app(
        'const all = GENERATED_PLUGINS; all.push(more); return createApplication({ plugins: [ConfigPlugin({}), ...GENERATED_PLUGINS] });',
      ),
  ],
  [
    'generated list, imported twice',
    'unreadable',
    KERNEL +
      CONFIG +
      "import { GENERATED_PLUGINS, GENERATED_PLUGINS as again } from './src/plugins/index.ts';\n" +
      app(
        'again.push(more); return createApplication({ plugins: [ConfigPlugin({}), ...GENERATED_PLUGINS] });',
      ),
  ],
  [
    'generated list, second import statement',
    'unreadable',
    KERNEL +
      CONFIG +
      GENERATED_LIST +
      "import { GENERATED_PLUGINS as again } from './src/plugins/index.ts';\n" +
      app(
        'again.push(more); return createApplication({ plugins: [ConfigPlugin({}), ...GENERATED_PLUGINS] });',
      ),
  ],
  [
    'generated list, namespace too',
    'unreadable',
    KERNEL +
      CONFIG +
      GENERATED_LIST +
      "import * as own from './src/plugins/index.ts';\n" +
      app(
        'own.GENERATED_PLUGINS.push(more); return createApplication({ plugins: [ConfigPlugin({}), ...GENERATED_PLUGINS] });',
      ),
  ],
  [
    'generated list changed, path written',
    'local.env',
    KERNEL +
      CONFIG +
      GENERATED_LIST +
      app(
        `GENERATED_PLUGINS.push(more); return createApplication({ plugins: [${PATH_PLUGIN}, ...GENERATED_PLUGINS] });`,
      ),
  ],
  [
    'transport list, called',
    'absent',
    KERNEL +
      CONFIG +
      TRANSPORT_LIST +
      app('return createApplication({ plugins: [ConfigPlugin({}), ...transportPlugins()] });'),
  ],
  [
    'devtool sources, chosen',
    'absent',
    KERNEL +
      CONFIG +
      SOURCES_IMPORT +
      app(
        'const sources = devtool === undefined ? {} : DEVTOOL_SOURCES; return createApplication({ plugins: [ConfigPlugin({ ...sources.config })] });',
        'devtool',
      ),
  ],
  [
    'devtool sources, second import',
    'unreadable',
    KERNEL +
      CONFIG +
      "import { DEVTOOL_SOURCES, DEVTOOL_SOURCES as again } from './src/devtool/diagnostics.ts';\n" +
      app(
        "const sources = devtool === undefined ? {} : DEVTOOL_SOURCES; again.config = more; return createApplication({ plugins: [ConfigPlugin({ ...sources.config, envFilePath: 'local.env' })] });",
        'devtool',
      ),
  ],
  [
    'devtool sources, chosen twice',
    'unreadable',
    KERNEL +
      CONFIG +
      SOURCES_IMPORT +
      app(
        "const sources = devtool === undefined ? {} : DEVTOOL_SOURCES; const other = devtool ? DEVTOOL_SOURCES : {}; other.config = more; return createApplication({ plugins: [ConfigPlugin({ ...sources.config, envFilePath: 'local.env' })] });",
        'devtool',
      ),
  ],
  // Instance options
  ['instance: undefined', 'local.env', inst("{ instance: undefined, envFilePath: 'local.env' }")],
  [
    'instance: a declared undefined',
    'unreadable',
    inst("{ instance: undefined, envFilePath: 'local.env' }", '', 'undefined = shared'),
  ],
  [
    'instance cleared by a spread',
    'local.env',
    inst("{ instance: shared, ...{ instance: undefined }, envFilePath: 'local.env' }"),
  ],
  [
    'instance set again after the clearing spread',
    'unreadable',
    inst("{ ...{ instance: undefined }, instance: shared, envFilePath: 'local.env' }"),
  ],
  [
    'instance always loaded',
    'local.env',
    inst('{ instance: pre }', "const pre = await loadConfig(rt, { envFilePath: 'local.env' });"),
  ],
  [
    'instance sometimes loaded',
    'unreadable',
    inst(
      '{ instance: pre }',
      "const pre = cond ? await loadConfig(rt, { envFilePath: 'local.env' }) : undefined;",
      'cond',
    ),
  ],
  [
    'instance sometimes loaded, same path beside it',
    'local.env',
    inst(
      "{ instance: pre, envFilePath: 'local.env' }",
      "const pre = cond ? await loadConfig(rt, { envFilePath: 'local.env' }) : undefined;",
      'cond',
    ),
  ],
  [
    'instance sometimes loaded, by &&',
    'unreadable',
    inst(
      '{ instance: pre }',
      "const pre = cond && (await loadConfig(rt, { envFilePath: 'local.env' }));",
      'cond',
    ),
  ],
  [
    'instance held in a let',
    'unreadable',
    inst(
      '{ instance: pre }',
      "let pre; if (cond) pre = await loadConfig(rt, { envFilePath: 'local.env' });",
      'cond',
    ),
  ],
  // TypeScript import aliases
  [
    'import CP = cfg.ConfigPlugin, imported options',
    'unreadable',
    alias('import CP = cfg.ConfigPlugin;', 'CP(options)'),
  ],
  [
    'import C = cfg, imported options',
    'unreadable',
    alias('import C = cfg;', 'C.ConfigPlugin(options)'),
  ],
  [
    'export import CP = cfg.ConfigPlugin',
    'unreadable',
    alias('export import CP = cfg.ConfigPlugin;', 'CP(options)'),
  ],
  [
    'import x = require(config-plugin)',
    'unreadable',
    KERNEL +
      "import cfg = require('@setu-ts/config-plugin');\nimport { options } from './options.ts';\n" +
      app(`const app = ${BUILD_APP}; app.register(cfg.ConfigPlugin(options)); return app;`),
  ],
  [
    'alias of another namespace',
    'local.env',
    KERNEL +
      NAMESPACE +
      "import * as o from './o.ts';\nimport T = o.Thing;\n" +
      app(
        "return createApplication({ plugins: [cfg.ConfigPlugin({ envFilePath: 'local.env' })] });",
      ),
  ],
  // Applications returned by helpers and promises
  [
    'helper builds, caller passes on',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `function base() { return ${BUILD_APP}; }\n` +
      app('const app = base(); setup(app); return app;'),
  ],
  [
    'helper builds, caller passes the call on',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `function base() { return ${BUILD_APP}; }\n` +
      app('return setup(base());'),
  ],
  [
    'arrow helper builds, caller passes on',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `const base = () => ${BUILD_APP};\n` +
      app('const app = base(); setup(app); return app;'),
  ],
  [
    'async helper builds, caller passes on',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `async function base() { return ${BUILD_APP}; }\nexport async function createApp() { const app = await base(); setup(app); return app; }\n`,
  ],
  [
    'helper returns a held app',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `let held;\nfunction base() { held = ${BUILD_APP}; return held; }\n` +
      app('setup(base()); return held;'),
  ],
  [
    'two helpers deep',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `const inner = () => ${BUILD_APP};\nfunction base() { return inner(); }\n` +
      app('const app = base(); setup(app); return app;'),
  ],
  [
    'helper gives its parameter back',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `function same(a) { return a; }\n` +
      app(`const app = ${BUILD_APP}; setup(same(app)); return app;`),
  ],
  [
    'helper builds, nothing passed on',
    'absent',
    KERNEL +
      `function base() { return ${BUILD_APP}; }\n` +
      app('const app = base(); app.middleware.add(m); return app;'),
  ],
  [
    'arrow helper builds, nothing passed on',
    'absent',
    KERNEL + `const base = () => ${BUILD_APP};\n` + app('return base();'),
  ],
  [
    'helper registers from an unseen list',
    'unreadable',
    KERNEL +
      IMPORTED_LIST +
      `function base() { return ${BUILD_APP}; }\n` +
      app('const app = base(); app.register(...list); return app;'),
  ],
  [
    'then with an imported function',
    'unreadable',
    FULL_STACK_IMPORT +
      IMPORTED_HELPER +
      app('return createFullStackAppFromConfig({}).then(setup);'),
  ],
  [
    'then with a local callback that passes it on',
    'unreadable',
    FULL_STACK_IMPORT +
      IMPORTED_HELPER +
      app('return createFullStackAppFromConfig({}).then((app) => { setup(app); return app; });'),
  ],
  [
    'then on a promise held in a constant',
    'unreadable',
    FULL_STACK_IMPORT +
      IMPORTED_HELPER +
      app('const p = createFullStackAppFromConfig({}); return p.then((app) => setup(app));'),
  ],
  [
    'Promise.resolve',
    'unreadable',
    KERNEL + IMPORTED_HELPER + app(`return Promise.resolve(${BUILD_APP}).then(setup);`),
  ],
  [
    'method call form',
    'unreadable',
    KERNEL +
      IMPORTED_LIST +
      app(`const app = ${BUILD_APP}; app.register.call(app, ...list); return app;`),
  ],
  [
    'application used as the call receiver',
    'unreadable',
    KERNEL + IMPORTED_HELPER + app(`const app = ${BUILD_APP}; setup.call(app); return app;`),
  ],
  [
    'closure passes it on',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      app(`const app = ${BUILD_APP}; const go = () => setup(app); go(); return app;`),
  ],
  [
    'application supplied in a tagged template',
    'unreadable',
    KERNEL +
      "import { tag } from './t.ts';\n" +
      app(`const app = ${BUILD_APP}; tag\`\${app}\`; return app;`),
  ],
  [
    'exported holder',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `export const holder = { app: ${BUILD_APP} };\nsetup(holder);\n` +
      app('return holder.app;'),
  ],
  [
    'module sets a property of an import',
    'unreadable',
    KERNEL +
      "import { holder } from './h.ts';\n" +
      app(`holder.app = ${BUILD_APP}; return holder.app;`),
  ],
  [
    'app in a default parameter',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `export function createApp(app = ${BUILD_APP}) { setup(app); return app; }\n`,
  ],
  [
    'class field holds it',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `class Shop { app = ${BUILD_APP}; go() { setup(this.app); } }\n` +
      app('const s = new Shop(); s.go(); return s.app;'),
  ],
  [
    'rest parameter',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      'function own(...apps) { setup(apps); }\n' +
      app(`const app = ${BUILD_APP}; own(app); return app;`),
  ],
  [
    'arguments object',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      'function own(a) { setup(arguments); }\n' +
      app(`const app = ${BUILD_APP}; own(app); return app;`),
  ],
  [
    'yielded',
    'unreadable',
    KERNEL +
      IMPORTED_HELPER +
      `function* gen() { yield ${BUILD_APP}; }\n` +
      app('const [app] = gen(); setup(app); return app;'),
  ],
  [
    'register argument is a chosen plugin',
    'unreadable',
    KERNEL +
      "import { list } from './p.ts';\n" +
      app(`const app = ${BUILD_APP}; app.register(cond ? list[0] : list[1]); return app;`),
  ],
  [
    'optional register of a list element',
    'unreadable',
    KERNEL + IMPORTED_LIST + app(`const app = ${BUILD_APP}; app?.register?.(list[0]); return app;`),
  ],
  [
    'registered loop over Object.values',
    'unreadable',
    KERNEL +
      "import * as all from './p.ts';\n" +
      app(
        `const app = ${BUILD_APP}; for (const p of Object.values(all)) app.register(p); return app;`,
      ),
  ],
  [
    'a for loop registers an imported list element',
    'unreadable',
    KERNEL +
      IMPORTED_LIST +
      app(
        `const app = ${BUILD_APP}; for (let i = 0; i < list.length; i++) { const p = list[i]; app.register(p); } return app;`,
      ),
  ],
  // Scoped names
  [
    'inner const of the same name is the one read',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      "import { q } from './q.ts';\n" +
      app('const o = q; return createApplication({ plugins: [ConfigPlugin(o)] });'),
  ],
  [
    'inner parameter of the same name is the one read',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      app('return createApplication({ plugins: [ConfigPlugin(o)] });', 'o'),
  ],
  [
    'var in a block of the same function',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      app('if (x) { var o = other; } return createApplication({ plugins: [ConfigPlugin(o)] });'),
  ],
  [
    'destructured name hides it',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      app('const { a: { o } } = other; return createApplication({ plugins: [ConfigPlugin(o)] });'),
  ],
  [
    'catch parameter hides it',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      app('try { x(); } catch (o) { return createApplication({ plugins: [ConfigPlugin(o)] }); }'),
  ],
  [
    'named function expression hides it',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      'export const createApp = function o() { return createApplication({ plugins: [ConfigPlugin(o)] }); };\n',
  ],
  [
    'class of the same name hides it',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      app('class o {} return createApplication({ plugins: [ConfigPlugin(o)] });'),
  ],
  [
    'loop name hides it',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      app('for (const o of list) return createApplication({ plugins: [ConfigPlugin(o)] });'),
  ],
  [
    'enum hides it',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      app('enum o { a } return createApplication({ plugins: [ConfigPlugin(o)] });'),
  ],
  [
    'outer value changed by an assignment inside',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      app("o.envFilePath = 'x.env'; return createApplication({ plugins: [ConfigPlugin(o)] });"),
  ],
  [
    'outer value changed through a destructured target',
    'unreadable',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      app('[o.envFilePath] = other; return createApplication({ plugins: [ConfigPlugin(o)] });'),
  ],
  [
    'same name used elsewhere in its own scope',
    'local.env',
    KERNEL +
      CONFIG +
      "const o = { envFilePath: 'local.env' };\n" +
      'function f(o) { o.x = 1; }\n' +
      app('return createApplication({ plugins: [ConfigPlugin(o)] });'),
  ],
  [
    'shadowed factory',
    'unreadable',
    KERNEL +
      CONFIG +
      app(`return createApplication({ plugins: [${PATH_PLUGIN}] });`, 'ConfigPlugin'),
  ],
  [
    'shadowed application builder',
    'unreadable',
    KERNEL + app(`return ${BUILD_APP};`, 'createApplication'),
  ],
];

const COMPOSITION_READINGS: readonly ReadingRow[] = COMPOSITION_CASES.map(
  ([title, expected, source]) => [
    title,
    source,
    expected === 'absent'
      ? ABSENT
      : expected === 'unreadable'
        ? UNREADABLE
        : { kind: 'paths', paths: [expected] },
  ],
);

const PATH_A: EnvFileDeclaration = { kind: 'paths', paths: ['a.env'] };
const CONFIG_PATH = "{ envFilePath: 'a.env' }";
const IMPORTED_OPTIONS = "import { plugins, opts, list } from './plugins.ts';\n";
const APPLICATION_IMPORTS = `${KERNEL_IMPORT}\n${CONFIG_IMPORT}\n${REST_IMPORT}\nimport { MailPlugin } from '@setu-ts/mail-plugin';\n`;
const applicationWithConfig = (options = ''): string =>
  `createApplication({ plugins: [ConfigPlugin(${options})] })`;

const APPLICATION_PATH_READINGS: readonly ReadingRow[] = (
  [
    [
      'a different exported builder names the file',
      IMPORTED_OPTIONS +
        `export const createStagingApp = () => ${applicationWithConfig(CONFIG_PATH)};\nexport const createApp = () => createApplication({ plugins });\n`,
      UNREADABLE,
    ],
    [
      'the exported builder has imported options',
      IMPORTED_OPTIONS +
        `export const other = () => ${applicationWithConfig(CONFIG_PATH)};\nexport const createApp = () => createApplication(opts);\n`,
      UNREADABLE,
    ],
    [
      'only another builder names a path when a loop registers an imported list',
      IMPORTED_OPTIONS +
        `const other = () => ${applicationWithConfig(CONFIG_PATH)};\n` +
        app(`const app = createApplication(); for (const p of list) app.register(p); return app;`),
      UNREADABLE,
    ],
    [
      'an unused plugin call names the file',
      IMPORTED_OPTIONS +
        `const x = ConfigPlugin(${CONFIG_PATH});\n` +
        app(`return createApplication({ plugins: list });`),
      UNREADABLE,
    ],
    [
      'the exported entry preloads a path without using the result',
      IMPORTED_OPTIONS +
        app(
          `const c = await loadConfig({} as never, ${CONFIG_PATH}); return createApplication({ plugins: list });`,
        ),
      PATH_A,
    ],
    [
      'the exported builder receives the path',
      app(`return ${applicationWithConfig(CONFIG_PATH)};`),
      PATH_A,
    ],
    [
      'a local loading plugin beside an imported spread',
      IMPORTED_OPTIONS +
        app(`return createApplication({ plugins: [...list, ConfigPlugin(${CONFIG_PATH})] });`),
      PATH_A,
    ],
    [
      'the loading plugin is registered on the exported application',
      IMPORTED_OPTIONS +
        app(
          `const app = createApplication({ plugins }); app.register(ConfigPlugin(${CONFIG_PATH})); return app;`,
        ),
      PATH_A,
    ],
    [
      'a loading plugin held by a constant',
      app(
        `const config = ConfigPlugin(${CONFIG_PATH}); return createApplication({ plugins: [config] });`,
      ),
      PATH_A,
    ],
    [
      'the plugin list held by a constant',
      `const all = [ConfigPlugin(${CONFIG_PATH})];\n` +
        app(`return createApplication({ plugins: all });`),
      PATH_A,
    ],
    [
      'a helper returns the plugin list',
      `const all = () => [ConfigPlugin(${CONFIG_PATH})];\n` +
        app(`return createApplication({ plugins: all() });`),
      PATH_A,
    ],
    [
      'a preloaded instance reaches the application',
      app(
        `const pre = await loadConfig({} as never, ${CONFIG_PATH}); return createApplication({ plugins: [ConfigPlugin({ instance: pre })] });`,
      ),
      PATH_A,
    ],
    [
      'the exported starter receives the path',
      app(`return createRestApp({ config: ${CONFIG_PATH} });`),
      PATH_A,
    ],
    [
      'a fluent registration returns the application with a path',
      app(`const app = ${applicationWithConfig(CONFIG_PATH)}; return app.register(MailPlugin());`),
      PATH_A,
    ],
    [
      'a fluent registration returns the application without a path',
      app(`const app = ${applicationWithConfig()}; return app.register(MailPlugin());`),
      ABSENT,
    ],
    [
      'a cached application initially holds null and names a path',
      `let cached: unknown = null;\n` +
        app(`if (!cached) cached = ${applicationWithConfig(CONFIG_PATH)}; return cached;`),
      PATH_A,
    ],
    [
      'a cached application initially holds null and names no path',
      `let cached: unknown = null;\n` +
        app(`if (!cached) cached = ${applicationWithConfig()}; return cached;`),
      ABSENT,
    ],
    [
      'a cached application initially holds undefined',
      `let cached: unknown = undefined;\n` +
        app(`cached ??= ${applicationWithConfig(CONFIG_PATH)}; return cached;`),
      PATH_A,
    ],
    [
      'a bare return precedes the builder',
      app(`if (process.env.X) return; return ${applicationWithConfig(CONFIG_PATH)};`),
      PATH_A,
    ],
    [
      'a class constructor accepts a literal argument',
      `class L { constructor(readonly name: string) {} register() {} }\n` +
        app(`const app = ${applicationWithConfig()}; app.register(new L('audit')); return app;`),
      ABSENT,
    ],
    [
      'a class has a private property',
      `class L { #n = 1; name = 'l'; register() { this.#n++; } }\n` +
        app(`const app = ${applicationWithConfig()}; app.register(new L()); return app;`),
      ABSENT,
    ],
    [
      'a constant holds the class expression',
      `const L = class { name = 'l'; register() {} };\n` +
        app(`const app = ${applicationWithConfig()}; app.register(new L()); return app;`),
      ABSENT,
    ],
    [
      'a class extends an imported base',
      IMPORTED_OPTIONS +
        `class L extends opts.Base {}\n` +
        app(`const app = ${applicationWithConfig()}; app.register(new L()); return app;`),
      UNREADABLE,
    ],
    [
      'a constructor returns an imported instance',
      IMPORTED_OPTIONS +
        `class L { constructor() { return list[0]; } }\n` +
        app(`const app = ${applicationWithConfig()}; app.register(new L()); return app;`),
      UNREADABLE,
    ],
    [
      'the cached application can hold an imported value',
      IMPORTED_OPTIONS +
        `let cached: unknown = null;\n` +
        app(
          `cached = opts; if (!cached) cached = ${applicationWithConfig(CONFIG_PATH)}; return cached;`,
        ),
      UNREADABLE,
    ],
    [
      'an entry returns an array member',
      app(`const apps = [${applicationWithConfig(CONFIG_PATH)}]; return apps[0];`),
      UNREADABLE,
    ],
    [
      'an entry exports an object method reference',
      `const factory = { build: () => ${applicationWithConfig(CONFIG_PATH)} };\nexport const createApp = factory.build;\n`,
      UNREADABLE,
    ],
    [
      'an entry calls a static method',
      `class F { static make() { return ${applicationWithConfig(CONFIG_PATH)}; } }\n` +
        app(`return F.make();`),
      UNREADABLE,
    ],
    [
      'the global promise resolves the application',
      app(`return Promise.resolve(${applicationWithConfig(CONFIG_PATH)});`),
      PATH_A,
    ],
    [
      'an inline function returns the application',
      app(`return (() => ${applicationWithConfig(CONFIG_PATH)})();`),
      PATH_A,
    ],
    [
      'a promise continuation returns the application',
      app(`return createRestApp({ config: ${CONFIG_PATH} }).then((app) => app);`),
      UNREADABLE,
    ],
    [
      'module setup registers the path on the exported application',
      IMPORTED_OPTIONS +
        `const application = createApplication(opts);
        application.register(ConfigPlugin(${CONFIG_PATH}));
        export const createApp = () => application;`,
      PATH_A,
    ],
    [
      'a module constant awaits a preload used by another export',
      IMPORTED_OPTIONS +
        `const config = await loadConfig({} as never, ${CONFIG_PATH});
        export const useConfig = () => config;` +
        app('return createApplication(opts);'),
      PATH_A,
    ],
    [
      'a module variable awaits a preload',
      IMPORTED_OPTIONS +
        `let config = await loadConfig({} as never, ${CONFIG_PATH});` +
        app('return createApplication(opts);'),
      PATH_A,
    ],
    [
      'a module constant preloads a path without await',
      IMPORTED_OPTIONS +
        `export const config = loadConfig({} as never, ${CONFIG_PATH});` +
        app('return createApplication(opts);'),
      PATH_A,
    ],
    [
      'the entry calls a helper that adds a loading plugin to the list',
      IMPORTED_OPTIONS +
        `const all = [...list];
        function fillList() { all.push(ConfigPlugin(${CONFIG_PATH})); }` +
        app('fillList(); return createApplication({ plugins: all });'),
      PATH_A,
    ],
    [
      'a referenced class names the path and refers to itself',
      IMPORTED_OPTIONS +
        `class Logging { register() { Logging; ConfigPlugin(${CONFIG_PATH}); } }` +
        app('return createApplication({ plugins: [...list, new Logging()] });'),
      PATH_A,
    ],
    [
      'referenced functions call each other and one names the path',
      IMPORTED_OPTIONS +
        `function first() { return second(); }
        function second() { if (condition) first(); ConfigPlugin(${CONFIG_PATH}); }` +
        app('first(); return createApplication(opts);'),
      PATH_A,
    ],
    [
      'a type reference alone does not reach a loading call',
      IMPORTED_OPTIONS +
        `const preload = () => ConfigPlugin(${CONFIG_PATH});` +
        app('let config: typeof preload; return createApplication(opts);'),
      UNREADABLE,
    ],
    [
      'module setup in a conditional block names the path',
      IMPORTED_OPTIONS +
        `if (condition) { ConfigPlugin(${CONFIG_PATH}); }` +
        app('return createApplication(opts);'),
      PATH_A,
    ],
    [
      'a shadowed Promise can replace the application',
      app(
        `const Promise = { resolve() { return null; } }; return Promise.resolve(${applicationWithConfig(CONFIG_PATH)});`,
      ),
      UNREADABLE,
    ],
  ] satisfies readonly ReadingRow[]
).map(([title, source, expected]) => [
  title,
  APPLICATION_IMPORTS +
    source.replace('export function createApp(', 'export async function createApp('),
  expected,
]);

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
  [
    'conditional spreads both clear an earlier instance',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ instance: shared, ...(flag ? { instance: undefined } : { instance: undefined }), envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'a conditional spread may leave an earlier instance in place',
    `${CONFIG_ONLY_IMPORT}\nConfigPlugin({ instance: shared, ...(flag && { instance: undefined }), envFilePath: '.env.local' });`,
    UNREADABLE,
  ],
  [
    'both alternatives of an instance spread set an instance',
    `${CONFIG_IMPORT}\nloadConfig(rt, { envFilePath: '.env.local' });\nConfigPlugin({ ...(flag ? { instance: {} } : { instance: new Config() }) });`,
    PATHS_LOCAL,
  ],
  [
    'undefined as the options',
    `${KERNEL_IMPORT}\ncreateApplication({});\n${CONFIG_ONLY_IMPORT}\nConfigPlugin(undefined);`,
    ABSENT,
  ],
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
    'a returning arrow stored in an object',
    `import { createApplication } from '@setu-ts/kernel';\nconst factory = { make: () => createApplication({}) };\nexport function createApp() { return factory.make(); }`,
    UNREADABLE,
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
  [
    'an unknown computed option could be the plugin list',
    `${KERNEL_IMPORT}\ncreateApplication({ [optionsKey]: importedList });`,
    UNREADABLE,
  ],
  [
    'a namespace member name is separate from the import alias root',
    `${NAMESPACE_IMPORT}\nimport * as other from './other.ts'; import Alias = other.cfg; cfg.ConfigPlugin({ envFilePath: '.env.local' });`,
    PATHS_LOCAL,
  ],
  [
    'a forwarded default application beside a written path',
    `${CONFIG_ONLY_IMPORT}\nexport { build as default } from './app.ts'; ConfigPlugin({ envFilePath: '.env.local' });`,
    UNREADABLE,
  ],
  [
    'a local application beside an unrelated default re-export',
    `${KERNEL_IMPORT}\nexport { helper as default } from './helper.ts'; export function createApp() { return createApplication({}); }`,
    ABSENT,
  ],
  [
    'a loop binding reused for a local and imported list',
    `${KERNEL_IMPORT}\nimport { list } from './plugins.ts'; const app = createApplication({}); for (var plugin of list) app.register(plugin); for (var plugin of []) app.register(plugin);`,
    UNREADABLE,
  ],
  [
    'a single plugin factory call held in a constant',
    `${KERNEL_IMPORT}\nimport { Plugin } from './plugin.ts'; const plugin = Plugin(); const app = createApplication({}); app.register(plugin);`,
    ABSENT,
  ],
  [
    'a locally written plugin object',
    `${KERNEL_IMPORT}\nconst app = createApplication({}); app.register({ name: 'example', register() {} });`,
    ABSENT,
  ],
  [
    'a parameter scoped to another factory',
    `${KERNEL_IMPORT}\nfunction build() { return createApplication({ plugins: [...(devtool?.plugins ?? [])] }); } export function createApp(devtool) { return build(); }`,
    UNREADABLE,
  ],
  [
    'a versioned kernel import still builds locally',
    `import { createApplication as make } from 'npm:@setu-ts/kernel@^1.0.0'; export function createApp() { return make({}); }`,
    ABSENT,
  ],
  [
    'another package returns the application beside a written path',
    `${CONFIG_ONLY_IMPORT}\nimport { build } from '@setu-ts/project'; export function createApp() { ConfigPlugin({ envFilePath: '.env.local' }); return build(); }`,
    UNREADABLE,
  ],
  [
    'a forwarded application namespace beside a written path',
    `${CONFIG_ONLY_IMPORT}\nexport * as createApp from './app.ts'; ConfigPlugin({ envFilePath: '.env.local' });`,
    UNREADABLE,
  ],
  [
    'a shadowing generated list belongs to its own function',
    KERNEL +
      GENERATED_LIST +
      `function other(GENERATED_PLUGINS) { use(GENERATED_PLUGINS); } ${app('return createApplication({ plugins: [...GENERATED_PLUGINS] });')}`,
    ABSENT,
  ],
  [
    'a shadowing devtool belongs to its own function',
    dev('', 'function other(devtool) { use(devtool.plugins); }'),
    ABSENT,
  ],
  [
    'a second path to the same generated list module',
    KERNEL +
      GENERATED_LIST +
      "import * as other from './src/plugins/index.js';\n" +
      app('return createApplication({ plugins: [...GENERATED_PLUGINS] });'),
    UNREADABLE,
  ],
  [
    'a shadowing sources binding cannot supply the trusted spread',
    KERNEL +
      CONFIG +
      SOURCES_IMPORT +
      `function earlier(devtool) { const sources = devtool === undefined ? {} : DEVTOOL_SOURCES; return { ...sources.config }; }
      ${app("const sources = devtool === undefined ? {} : DEVTOOL_SOURCES; return createApplication({ plugins: [ConfigPlugin({ ...sources.config, envFilePath: 'local.env' })] });", 'devtool, DEVTOOL_SOURCES')}`,
    UNREADABLE,
  ],
  [
    'an application returned by a callback',
    KERNEL + IMPORTED_LIST + app(`return list.map(() => ${BUILD_APP});`),
    UNREADABLE,
  ],
  [
    'an application returned by a method',
    KERNEL + app(`const holder = { build() { return ${BUILD_APP}; } }; return holder.build();`),
    UNREADABLE,
  ],
  [
    'an application returned by a generator',
    KERNEL + `function* build() { return ${BUILD_APP}; }\n` + app('return build();'),
    UNREADABLE,
  ],
  [
    'an application returned by a function in a let',
    KERNEL + `let build = () => ${BUILD_APP};\n` + app('return build();'),
    UNREADABLE,
  ],
  [
    'an application helper used as a callback',
    KERNEL +
      IMPORTED_LIST +
      `function base() { return ${BUILD_APP}; }\n` +
      app('return list.map(base);'),
    UNREADABLE,
  ],
  [
    'arguments belongs to a function without the application',
    KERNEL +
      IMPORTED_HELPER +
      'function log() { setup(arguments); }\n' +
      app(`const app = ${BUILD_APP}; log(); return app;`),
    ABSENT,
  ],
  [
    'a nested arrow reads arguments from the application receiver',
    KERNEL +
      IMPORTED_HELPER +
      'function use(target) { const log = () => setup(arguments); log(); }\n' +
      app(`const app = ${BUILD_APP}; use(app); return app;`),
    UNREADABLE,
  ],
  [
    'a nested regular function owns its arguments',
    KERNEL +
      IMPORTED_HELPER +
      'function use(target) { function log() { setup(arguments); } log(); target.router; }\n' +
      app(`const app = ${BUILD_APP}; use(app); return app;`),
    ABSENT,
  ],
  [
    'a returning helper may be exported',
    KERNEL +
      `function base() { return ${BUILD_APP}; }\nexport { base as helper };\n` +
      app('return base();'),
    ABSENT,
  ],
  [
    'an application returned by a default arrow',
    KERNEL + `export default () => ${BUILD_APP};`,
    ABSENT,
  ],
  [
    'an application returned by an anonymous default function',
    KERNEL + `export default function() { return ${BUILD_APP}; }`,
    ABSENT,
  ],
  [
    'a reassigned function declaration with an application result',
    KERNEL + `function build() { return ${BUILD_APP}; } build = other;\n` + app('return build();'),
    UNREADABLE,
  ],
  [
    'a wrapped direct call of a constant function',
    KERNEL +
      `const base = (function build() { if (flag) return build(); return ${BUILD_APP}; }) as Maker;\n` +
      app('return (base!)();'),
    ABSENT,
  ],
  [
    'the inner name of a constant function used as a value',
    KERNEL +
      IMPORTED_HELPER +
      `const base = function build() { setup(build); return ${BUILD_APP}; };\n` +
      app('return base();'),
    UNREADABLE,
  ],
  [
    'a constant receiver returns its application parameter',
    KERNEL +
      IMPORTED_HELPER +
      'const same = (target) => target;\n' +
      app(`const app = ${BUILD_APP}; setup(same(app)); return app;`),
    UNREADABLE,
  ],
  [
    'a constant receiver uses only a member of the application',
    KERNEL +
      'const use = (target) => target.router;\n' +
      app(`const app = ${BUILD_APP}; use(app); return app;`),
    ABSENT,
  ],
  [
    'a promise catch read by name',
    FULL_STACK_IMPORT +
      app(
        'const pending = createFullStackAppFromConfig({}); const handle = pending.catch; return pending;',
      ),
    UNREADABLE,
  ],
  [
    'a promise finally read by a computed name',
    FULL_STACK_IMPORT + app("return createFullStackAppFromConfig({})['finally'](finish);"),
    UNREADABLE,
  ],
  [
    'arguments in a method key belongs to the enclosing receiver',
    KERNEL +
      IMPORTED_HELPER +
      'function use(target) { return { [setup(arguments)]() {} }; }\n' +
      app(`const app = ${BUILD_APP}; use(app); return app;`),
    UNREADABLE,
  ],
  [
    'a method name does not read the helper value',
    KERNEL +
      `function base() { return ${BUILD_APP}; } class Other { base() {} }\n` +
      app('return base();'),
    ABSENT,
  ],
  [
    'a written path still applies when a helper result is passed on',
    KERNEL +
      CONFIG +
      IMPORTED_HELPER +
      `function base() { return createApplication({ plugins: [${PATH_PLUGIN}] }); }\n` +
      app('const app = base(); setup(app); return app;'),
    { kind: 'paths', paths: ['local.env'] },
  ],
  [
    'a wrapped local call with two application arguments',
    KERNEL +
      'function use(first, second) { first.router; second.services; }\n' +
      app(`const app = ${BUILD_APP}; (use!)(app, app); return app;`),
    ABSENT,
  ],
  [
    'a named constant function passes the application to itself',
    KERNEL +
      'const same = function recur(target) { if (flag) return recur(target); return target; };\n' +
      app(`const app = ${BUILD_APP}; return same(app);`),
    ABSENT,
  ],
  ...COMPOSITION_READINGS,
];

describe('reading envFilePath from the tree', () => {
  it.each([...READINGS, ...RARE_READINGS, ...APPLICATION_PATH_READINGS])(
    '%s',
    async (_title, source, expected) => {
      expect(await envFileDeclaration(source)).toEqual(expected);
    },
  );

  it.each([
    [
      'alias assigned in a condition',
      app(`let alias; if (alias = flag ? ${BUILD_APP} : undefined) setup(alias);`),
    ],
    [
      'alias assigned with &&=',
      app(`let alias = placeholder; alias &&= ${BUILD_APP}; setup(alias);`),
    ],
    [
      'register used as a computed value',
      app(`const app = ${BUILD_APP}; const register = app[\`register\`]; return app;`),
    ],
    [
      'a member of an imported list under another name',
      app(`const app = ${BUILD_APP}; const plugin = list[0]; app.register(plugin); return app;`),
    ],
    [
      'app provided to a destructured parameter',
      `function own({ router }) {} ${app(`const app = ${BUILD_APP}; own(app); return app;`)}`,
    ],
    [
      'app provided after a spread',
      `function own(first, app) {} ${app(`const app = ${BUILD_APP}; own(...list, app); return app;`)}`,
    ],
    ['app put in a list', app(`const app = ${BUILD_APP}; return [app];`)],
    [
      'application property replaced',
      app(`const app = ${BUILD_APP}; app.router = replacement; return app;`),
    ],
    [
      'application alias exported as an object property',
      app(`const app = ${BUILD_APP}; return { app };`),
    ],
    [
      'new application passed to a local function',
      `function own(app) {} ${app(`return own(${BUILD_APP});`)}`,
    ],
  ])('cannot establish absence with %s', async (_title, source) => {
    expect(await envFileDeclaration(KERNEL + IMPORTED_HELPER + IMPORTED_LIST + source)).toEqual(
      UNREADABLE,
    );
  });

  it.each([
    [
      'known plugin list',
      app(
        `const app = ${BUILD_APP}; for (const plugin of [visible]) app.register(plugin); return app;`,
      ),
    ],
    [
      'constant member',
      app(`const app = ${BUILD_APP}; setup(app[\`router\`], app[0]); return app;`),
    ],
    [
      'local shadowing',
      app(`const app = ${BUILD_APP}; function other(app) { setup(app); } return app;`),
    ],
    ['a register chain', app(`return ${BUILD_APP}.register(visible).register(visible);`)],
    [
      'a local parameter forwarded to a local function',
      `function own(target) { next(target); } function next(target) { target.register(visible); } ${app(`const app = ${BUILD_APP}; own(app); return app;`)}`,
    ],
  ])('establishes absence with %s', async (_title, source) => {
    expect(
      await envFileDeclaration(
        KERNEL + IMPORTED_HELPER + "import { visible } from './visible.ts';\n" + source,
      ),
    ).toEqual(ABSENT);
  });

  it.each([
    ['a local object instance', 'const pre = {};', 'absent', PATHS_LOCAL],
    ['a constructed instance', 'const pre = new Local();', 'different', PATHS_LOCAL],
    [
      'an instance after await and a type assertion',
      'const pre = await (loadConfig(rt, { envFilePath: ".env.local" })!);',
      'absent',
      PATHS_LOCAL,
    ],
    [
      'a possibly unset instance without the fallback',
      'const pre = cond ? {} : undefined;',
      'absent',
      UNREADABLE,
    ],
    [
      'a possibly unset instance with another fallback',
      'const pre = cond ? {} : undefined;',
      'different',
      UNREADABLE,
    ],
    [
      'a possibly unset instance with the same fallback',
      'const pre = cond ? {} : undefined;',
      'same',
      PATHS_LOCAL,
    ],
    [
      'an undefined literal in another scope',
      'function unrelated(undefined) {} const pre = undefined;',
      'same',
      PATHS_LOCAL,
    ],
  ] as const)('reads %s', async (_title, declaration, fallback, expected) => {
    const path =
      fallback === 'absent'
        ? ''
        : fallback === 'same'
          ? ', envFilePath: ".env.local"'
          : ', envFilePath: "different.env"';
    const source = `${CONFIG_IMPORT}\nloadConfig(rt, { envFilePath: ".env.local" });\n${declaration}\nConfigPlugin({ instance: pre${path} });`;
    expect(await envFileDeclaration(source)).toEqual(expected);
  });

  it('follows application names through many assignments and functions', async () => {
    const aliases = 13_900;
    const functions = Array.from(
      { length: aliases },
      (_, i) =>
        `let app${i + 1}; function assign${i}() { app${i + 1} ??= app${i}; } assign${i}();\n`,
    );
    const source = KERNEL + IMPORTED_HELPER + `const app0 = ${BUILD_APP};\n` + functions.join('');
    expect(await envFileDeclaration(source + `app${aliases}.router;`)).toEqual(ABSENT);
    expect(await envFileDeclaration(source + `setup(app${aliases});`)).toEqual(UNREADABLE);
  }, 15_000);

  it('follows application results through a long chain of helpers', async () => {
    const count = 21_000;
    const helpers = Array.from(
      { length: count },
      (_, i) => `function helper${i + 1}() { return helper${i}(); }\n`,
    );
    const source =
      KERNEL + IMPORTED_HELPER + `function helper0() { return ${BUILD_APP}; }\n` + helpers.join('');
    expect(await envFileDeclaration(source + app(`return helper${count}();`))).toEqual(ABSENT);
    expect(
      await envFileDeclaration(
        source + app(`const app = helper${count}(); setup(app); return app;`),
      ),
    ).toEqual(UNREADABLE);
  }, 15_000);

  it.each(['builders', 'registrations'] as const)(
    'follows the path with thousands of %s',
    async (shape) => {
      const limit = 1024 * 1024;
      const count = 4_000;
      const loading = `ConfigPlugin(${CONFIG_PATH})`;
      const body =
        shape === 'builders'
          ? `const options = { plugins: [...list, ${loading}] };
` +
            Array.from(
              { length: count },
              (_, index) =>
                `if (choice === ${index}) return createApplication(options);
`,
            ).join('') +
            'return createApplication(options);'
          : `const app = createApplication({ plugins: list }); app.register(${loading});
` +
            'app.register(MailPlugin());\n'.repeat(count) +
            'return app;';
      const source = APPLICATION_IMPORTS + IMPORTED_OPTIONS + app(body);
      const padded = source.padEnd(limit - 5, ' ') + '/* */';
      expect(await envFileDeclaration(padded)).toEqual(PATH_A);
      const unrelated = source.replace(loading, 'MailPlugin()') + `const unused = ${loading};`;
      expect(await envFileDeclaration(unrelated.padEnd(limit - 5, ' ') + '/* */')).toEqual(
        UNREADABLE,
      );
    },
    15_000,
  );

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

describe('the walk ends on deep and repeated shapes', () => {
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
  ])('refuses %s read again by many calls', async (what, declared, call) => {
    const source = (calls: number): string =>
      `${KERNEL_IMPORT}\ncreateApplication({});\n${CONFIG_ONLY_IMPORT}\nimport { createRestApp } from '@setu-ts/rest-starter';\n` +
      declared.replace('MANY', 'x, '.repeat(3_000)).replace('LIST', "'a.env', ".repeat(3_000)) +
      call.repeat(calls);
    expect((await envFileDeclaration(source(1))).kind).toBe(
      what === 'a list of paths' ? 'paths' : 'absent',
    );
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
      `${KERNEL_IMPORT}\nconst app = createApplication({});\nconst list = [${'1, '.repeat(3_000)}];\n` +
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
        `${KERNEL_IMPORT}\ncreateApplication({});\nexport function createApp() { let a; ${'a=1;'.repeat(100_000)}${'return a;'.repeat(50_000)} }`,
      'unreadable',
    ],
    [
      'many names from one long specifier',
      () =>
        `${KERNEL_IMPORT}\ncreateApplication({});\nimport { ${Array.from({ length: 90_000 }, (_, index) => `n${index}`).join()} } from 'npm:@${'a'.repeat(900_000)}';`,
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

  it('prints the key when the application is passed to an imported helper', async () => {
    const source =
      KERNEL + IMPORTED_HELPER + app(`const app = ${BUILD_APP}; setup(app); return app;`);
    const { code, out, fs } = await credentialsInit(projectWith(source));
    expect(code).toBe(0);
    expect(out.filter((line) => /^[A-Za-z0-9_-]{43}$/.test(line))).toHaveLength(1);
    expect(fs.has('/app/.env')).toBe(false);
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

describe('the exported application result', () => {
  const imports = `${KERNEL}
import { ConfigPlugin } from '@setu-ts/config-plugin';
import { createApp as shared, SharedApp, list } from './shared.ts';
`;
  const local = 'createApplication({ plugins: [ConfigPlugin()] })';
  const named = "createApplication({ plugins: [ConfigPlugin({ envFilePath: 'a.env' })] })";
  const either = (value: string, other = local): string =>
    `export async function createApp() { if (process.env.X) return ${value}; return ${other}; }`;
  const rows = [
    ['an imported call', either('shared()'), UNREADABLE],
    [
      'a helper returning a mixed argument',
      `function decorate(x){ return x; }
     export function createApp(){ const app = process.env.X ? shared() : ${local}; return decorate(app); }`,
      UNREADABLE,
    ],
    [
      'a register call on a local object',
      'const remote = { register(){ return shared(); } };' + either('remote.register()', named),
      UNREADABLE,
    ],
    [
      'a method on a local object',
      'const remote = { build(){ return shared(); } };' + either('remote.build()'),
      UNREADABLE,
    ],
    ['a constructor', either('new SharedApp()'), UNREADABLE],
    ['a promise factory', either('Promise.resolve(shared())'), UNREADABLE],
    [
      'a helper returning an imported result',
      'const id = x => x;' + either('id(shared())'),
      UNREADABLE,
    ],
    ['an imported call beside a named path', either('shared()', named), UNREADABLE],
    ['a constructor beside a named path', either('new SharedApp()', named), UNREADABLE],
    [
      'a dynamic import beside a named path',
      either("(await import('./shared.ts')).createApp()", named),
      UNREADABLE,
    ],
    [
      'a builder chosen from a table',
      `const b = { local: () => ${named}, shared }; export function createApp(){ return b[process.env.K](); }`,
      UNREADABLE,
    ],
    ['a sequence', either('(0, shared())'), UNREADABLE],
    ['an object', either('{ value: shared() }'), UNREADABLE],
    ['an array', either('[shared()]'), UNREADABLE],
    ['a tagged template', either('shared`value`'), UNREADABLE],
    ['an inline function call', either('(() => shared())()'), UNREADABLE],
    ['an unknown callee', either('build()'), UNREADABLE],
    [
      'an entry point parameter',
      `export function createApp(builder) { if (process.env.X) return builder; return ${named}; }`,
      UNREADABLE,
    ],
    [
      'a merged namespace',
      `const path = 'a.env'; namespace N { export const path = 'b.env'; }
     namespace N { export const app = () => createApplication({ plugins: [ConfigPlugin({ envFilePath: path })] }); }
     export function createApp() { return N.app(); }`,
      UNREADABLE,
    ],
    [
      'an enum member that shadows an outer name',
      `const path = 'a.env'; enum E { path = 'b.env', setup = ConfigPlugin({ envFilePath: path }) as never }
     export function createApp() { return createApplication({}); }`,
      UNREADABLE,
    ],
    [
      'a reassigned loop binding',
      `export function createApp(){ const app = ${local}; for (let p of [1]) { p = list[0]; app.register(p); } return app; }`,
      UNREADABLE,
    ],
    [
      'a returned name reused as a loop target',
      `export function createApp() { let app = ${named}; for (app of list) return app; return app; }`,
      UNREADABLE,
    ],
    [
      'an entry parameter passed a local value only by recursion',
      `export function createApp(value) { if (process.env.X) return value; return createApp(${named}); }`,
      UNREADABLE,
    ],
    [
      'a helper returning a local app',
      `function decorate(x) { return x; } export function createApp() { return decorate(${local}); }`,
      ABSENT,
    ],
  ] as const;
  it('keeps an unknown result out of the delegation warning', async () => {
    const undecided = imports + either('new SharedApp()');
    const forwarded = imports + either('shared()');
    expect(await envFileDeclaration(undecided)).toEqual(UNREADABLE);
    expect((await parseConfigAst(undecided)).delegatedCreateApp).toBeUndefined();
    expect((await parseConfigAst(forwarded)).delegatedCreateApp?.reason).toContain('shared()');
  });
  it.each(rows)('reads %s', async (_name, source, expected) => {
    expect(await envFileDeclaration(imports + source)).toEqual(expected);
  });
});

describe('registrations that are visible in the same file', () => {
  const imports = `${KERNEL}
import { ConfigPlugin } from '@setu-ts/config-plugin';
import { LoggerPlugin } from '@setu-ts/logger-plugin';
import { plugin, ExternalPlugin } from './shared.ts';
`;
  const build = (options: string): string =>
    `createApplication({ plugins: [ConfigPlugin(${options})] })`;
  const register = (prefix: string, argument: string, options = ''): string =>
    imports + prefix + app(`const app = ${build(options)}; app.register(${argument}); return app;`);
  const rows = [
    [
      'a function returning an object',
      "function audit() { return { name: 'audit', register() {} }; }",
      'audit()',
      ABSENT,
    ],
    [
      'an arrow returning an object',
      "const audit = () => ({ name: 'audit', register() {} });",
      'audit()',
      ABSENT,
    ],
    [
      'a local class with constant members',
      "class LocalPlugin { name = 'audit'; register() {} }",
      'new LocalPlugin()',
      ABSENT,
    ],
    ['a factory returning an import', 'function audit() { return plugin; }', 'audit()', UNREADABLE],
    [
      'a factory that can return an import',
      "const audit = () => flag ? { name: 'audit' } : plugin;",
      'audit()',
      UNREADABLE,
    ],
    [
      'a factory returning its parameter',
      'function audit(value) { return value; }',
      "audit({ name: 'audit' })",
      UNREADABLE,
    ],
    [
      'a factory returning an object with an imported spread',
      'const audit = () => ({ ...plugin });',
      'audit()',
      UNREADABLE,
    ],
    [
      'a factory returning an object with an unknown key',
      'const audit = () => ({ [key]: 1 });',
      'audit()',
      UNREADABLE,
    ],
    [
      'a local class with a superclass',
      "class LocalPlugin extends ExternalPlugin { name = 'audit'; }",
      'new LocalPlugin()',
      UNREADABLE,
    ],
    [
      'a local class given an imported constructor argument',
      "class LocalPlugin { name = 'audit'; register() {} }",
      'new LocalPlugin(plugin)',
      UNREADABLE,
    ],
    [
      'a constructor that returns an import',
      'class LocalPlugin { constructor() { return plugin; } }',
      'new LocalPlugin()',
      UNREADABLE,
    ],
    [
      'a class with an unknown member name',
      'class LocalPlugin { [key]() {} }',
      'new LocalPlugin()',
      UNREADABLE,
    ],
    [
      'a class reassigned to an import',
      'class LocalPlugin {} LocalPlugin = ExternalPlugin;',
      'new LocalPlugin()',
      UNREADABLE,
    ],
    [
      'a class used outside construction',
      'class LocalPlugin {} plugin(LocalPlugin);',
      'new LocalPlugin()',
      UNREADABLE,
    ],
    [
      'a factory result first stored in a variable',
      "const audit = () => ({ name: 'audit' }); const held = audit();",
      'held',
      UNREADABLE,
    ],
  ] as const;
  it.each(rows)('reads %s without a named path', async (_title, prefix, argument, expected) => {
    expect(await envFileDeclaration(register(prefix, argument))).toEqual(expected);
  });
  it.each(rows)('keeps the named path beside %s', async (_title, prefix, argument) => {
    expect(
      await envFileDeclaration(register(prefix, argument, "{ envFilePath: 'a.env' }")),
    ).toEqual({ kind: 'paths', paths: ['a.env'] });
  });

  it('reads a builder passed directly to a helper that returns its parameter', async () => {
    const decorate = 'function decorate(value) { return value; }';
    expect(
      await envFileDeclaration(imports + decorate + app(`return decorate(${build('')});`)),
    ).toEqual(ABSENT);
    const named = build("{ envFilePath: 'a.env' }");
    expect(
      await envFileDeclaration(imports + decorate + app(`return decorate(${named});`)),
    ).toEqual({ kind: 'paths', paths: ['a.env'] });
  });

  it.each([
    [
      'a filtered list',
      'return createApplication({ plugins: [ConfigPlugin(OPTIONS), flag && LoggerPlugin()].filter(Boolean) });',
    ],
    [
      'a list changed with push',
      'const plugins = [ConfigPlugin(OPTIONS)]; plugins.push(LoggerPlugin()); return createApplication({ plugins });',
    ],
  ])('leaves %s unknown unless a path is written', async (_title, source) => {
    expect(await envFileDeclaration(imports + app(source.replace('OPTIONS', '')))).toEqual(
      UNREADABLE,
    );
    expect(
      await envFileDeclaration(
        imports + app(source.replace('OPTIONS', "{ envFilePath: 'a.env' }")),
      ),
    ).toEqual({ kind: 'paths', paths: ['a.env'] });
  });
});
