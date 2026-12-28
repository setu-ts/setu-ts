/**
 * `setu check` warns while a workspace member's configuration leaves the modules
 * the CLI writes for it unused, and prints the lines `setu adopt` prints.
 */
import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli.ts';
import { createFakeFs, type FakeFs } from '../fixtures/fake-fs.ts';

const encoder = new TextEncoder();

interface Harness {
  readonly fs: FakeFs;
  readonly out: string[];
  run(cwd: string, ...argv: readonly string[]): Promise<number>;
  edit(path: string, change: (text: string) => string): Promise<void>;
}

function harness(): Harness {
  const fs = createFakeFs();
  const out: string[] = [];
  return {
    fs,
    out,
    run: (cwd, ...argv) => {
      out.length = 0;
      return runCli(argv, {
        fs,
        cwd,
        now: () => 0,
        log: (line) => void out.push(line),
        error: (line) => void out.push(line),
      });
    },
    edit: async (path, change) => {
      const before = fs.read(path);
      const after = change(before);
      expect(after, path).not.toBe(before);
      await fs.writeFile(path, encoder.encode(after));
    },
  };
}

const CONFIG = '/work/shop/apps/shop/setu.config.ts';
const MEMBER = '/work/shop/apps/shop';

async function adopted(template: string, ...flags: readonly string[]): Promise<Harness> {
  const h = harness();
  expect(await h.run('/work', 'new', 'shop', '--template', template, ...flags)).toBe(0);
  expect(await h.run('/work/shop', 'adopt'), h.out.join('\n')).toBe(0);
  return h;
}

/** The indented lines under a header, without their indentation. */
function printed(out: readonly string[], header: RegExp, indent: string): readonly string[] {
  const text = out.join('\n').split('\n');
  const start = text.findIndex((line) => header.test(line));
  expect(start, text.join('\n')).toBeGreaterThan(-1);
  const rest = text.slice(start + 1);
  const first = rest.findIndex((line) => line.startsWith(indent));
  const lines: string[] = [];
  for (const line of rest.slice(first)) {
    if (!line.startsWith(indent)) break;
    lines.push(line.slice(indent.length));
  }
  return lines;
}

describe('an adopted member', () => {
  it('is told to replace its empty service map, by adopt and then by check', async () => {
    const h = await adopted('microservice');
    const fromAdopt = printed(h.out, /^Add to apps\/shop\/setu\.config\.ts;/, '  ');
    expect(fromAdopt).toEqual([
      "import { discoveryOptions } from './src/discovery/services.ts';",
      "import { runtimeOptions, messagingOptions, queueOptions, transportPlugins } from './src/transport/index.ts';",
      'RuntimePlugin({ ...runtimeOptions(), <its existing options> }),',
      'MessagingPlugin(messagingOptions()),',
      'QueuePlugin({ processors: [...QUEUE_PROCESSORS], ...queueOptions() }),',
      '...transportPlugins(),  // in the plugins array',
      "// replace the empty static map: ServiceDiscoveryPlugin({ provider: 'static', services: {} })",
      'ServiceDiscoveryPlugin(discoveryOptions()),',
    ]);

    expect(await h.run(MEMBER, 'check')).toBe(0);
    expect(h.out.join('\n')).toContain('setu.W009');
    expect(printed(h.out, /setu\.W009|src\/transport\/index\.ts, so/, '    ')).toEqual(fromAdopt);
    expect(await h.run(MEMBER, 'check', '--strict')).toBe(1);
    expect(await h.run('/work/shop', 'check')).toBe(0);
    expect(h.out.join('\n')).toContain('setu.W009');
  });

  it('is quiet once the lines are in', async () => {
    const h = await adopted('microservice');
    await h.edit(CONFIG, (text) =>
      text
        .replace(
          "ServiceDiscoveryPlugin({ provider: 'static', services: {} })",
          () => 'ServiceDiscoveryPlugin(discoveryOptions())',
        )
        .replace(
          'import {',
          () => "import { discoveryOptions } from './src/discovery/services.ts';\nimport {",
        ),
    );
    expect(await h.run(MEMBER, 'check')).toBe(0);
    expect(h.out.join('\n')).toContain('imports nothing from src/transport/index.ts');
    expect(h.out.join('\n')).not.toContain('service map');

    await h.edit(CONFIG, (text) =>
      text.replace(
        'import {',
        () => "import { transportPlugins } from './src/transport/index.ts';\nimport {",
      ),
    );
    expect(await h.run(MEMBER, 'check'), h.out.join('\n')).toBe(0);
    expect(h.out.join('\n')).not.toContain('setu.W009');
  });

  it('keeps warning about the service map alone, but not about a map of its own', async () => {
    const h = await adopted('microservice');
    await h.edit(CONFIG, (text) =>
      text.replace(
        'import {',
        () => "import { transportPlugins } from './src/transport/index.ts';\nimport {",
      ),
    );
    await h.run(MEMBER, 'check');
    expect(h.out.join('\n')).toContain('still registers an empty static service map');
    await h.edit(CONFIG, (text) =>
      text.replace('services: {}', () => "services: { billing: [{ host: 'b', port: 1 }] }"),
    );
    await h.run(MEMBER, 'check');
    expect(h.out.join('\n')).not.toContain('setu.W009');
  });

  it('offers the full-stack member the option its starter takes', async () => {
    const h = await adopted('full-stack', '--runtime', 'node');
    expect(await h.run(MEMBER, 'check')).toBe(0);
    const lines = printed(h.out, /setu\.W009|src\/transport\/index\.ts, so/, '    ');
    expect(lines).toContain('serviceDiscovery: discoveryOptions(),');
    expect(lines.join('\n')).not.toContain('ServiceDiscoveryPlugin');
  });

  it.each([
    ['an empty map', '{}', true],
    ['a map of its own', "{ billing: [{ host: 'b', port: 1 }] }", false],
  ])('is told to replace %s it registers, or nothing', async (_, services, replaced) => {
    const h = await adopted('full-stack', '--runtime', 'node');
    await h.edit(
      CONFIG,
      (text) =>
        "import { ServiceDiscoveryPlugin as Discovery } from '@setu-ts/service-discovery-plugin';\n" +
        `${text}\nexport const own = Discovery({ provider: 'static', services: ${services} });\n`,
    );
    expect(await h.run(MEMBER, 'check')).toBe(0);
    const lines = printed(h.out, /setu\.W009|src\/transport\/index\.ts, so/, '    ');
    const at = lines.indexOf('serviceDiscovery: discoveryOptions(),');
    expect(at >= 0).toBe(replaced);
    if (replaced)
      expect(lines[at - 1]).toContain('in place of your own ServiceDiscoveryPlugin call');
    expect(lines.join('\n')).not.toContain('Discovery(discoveryOptions())');
  });

  it.each([
    [
      'the option is there too',
      (text: string) =>
        text.replace(
          /\n( +)return \{\n/,
          (line) => `${line}serviceDiscovery: { provider: 'consul' },\n`,
        ),
      /^\/\/ remove your own ServiceDiscoveryPlugin call.* add serviceDiscovery: discoveryOptions\(\), from \.\/src\/discovery\/services\.ts$/,
      false,
    ],
    [
      'the text reader cannot follow the config',
      (text: string) => `${text}\nexport const label = (n: string) => \`web \${n}\`;\n`,
      /^\/\/ in place of your own ServiceDiscoveryPlugin call/,
      true,
    ],
  ])('always says what to do about its empty map: %s', async (_, change, advice, option) => {
    const h = await adopted('full-stack', '--runtime', 'node');
    await h.edit(CONFIG, (text) =>
      change(
        "import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';\n" +
          `${text}\nexport const own = ServiceDiscoveryPlugin({ provider: 'static', services: {} });\n`,
      ),
    );
    expect(await h.run(MEMBER, 'check')).toBe(0);
    const lines = printed(h.out, /setu\.W009|src\/transport\/index\.ts, so/, '    ');
    expect(lines.filter((line) => advice.test(line))).toHaveLength(1);
    expect(lines.includes('serviceDiscovery: discoveryOptions(),')).toBe(option);
    expect(lines.some((line) => line.includes('import { discoveryOptions }'))).toBe(option);
  });

  it('is not told to move a broker of its own', async () => {
    const h = await adopted('microservice', '--broker', 'redis');
    // The workspace moves to another broker than the one the member registers.
    await h.edit('/work/shop/setu.workspace.json', (text) =>
      text.replace(/"broker": "redis"/, () => '"broker": "memory"'),
    );
    await h.run(MEMBER, 'check');
    const lines = printed(h.out, /setu\.W009|src\/transport\/index\.ts, so/, '    ').join('\n');
    expect(lines).toContain('// messaging: keep its own options; the broker is redis-streams');
    expect(lines).not.toContain('MessagingPlugin(messagingOptions())');
  });

  it('is not judged when its configuration delegates, or cannot be classified', async () => {
    const h = await adopted('microservice');
    for (const config of [
      "export { createApp } from './src/app.ts';\n",
      'export function createApp() {}\n',
      'export const createApp = (\n',
      `${h.fs.read(CONFIG)}\nexport const load = (name: string) => import(name);\n`,
    ]) {
      await h.fs.writeFile(CONFIG, encoder.encode(config));
      await h.run(MEMBER, 'check');
      expect(h.out.join('\n'), config).not.toContain('setu.W009');
    }
  });
});

describe('a generated member and a standalone project', () => {
  it.each(['minimal', 'rest', 'microservice', 'class-based', 'full-stack'])(
    'draws no warning from %s',
    async (template) => {
      const h = harness();
      const chosen = template === 'minimal' ? [] : ['--template', template];
      expect(await h.run('/work', 'new', 'solo', ...chosen)).toBe(0);
      await h.run('/work/solo', 'check');
      expect(h.out.join('\n')).not.toContain('setu.W009');

      expect(await h.run('/work', 'new', 'acme', '--workspace')).toBe(0);
      expect(await h.run('/work/acme', 'g', 'app', 'one', ...chosen)).toBe(0);
      expect(await h.run('/work/acme', 'check'), h.out.join('\n')).toBe(0);
      expect(h.out.join('\n')).not.toContain('setu.W009');
    },
  );
});
