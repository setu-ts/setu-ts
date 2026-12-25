/**
 * `setu generate subscription` and `setu generate responder`: what each project
 * shape gets, when they refuse, and who owns `src/messaging/index.ts`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli.ts';
import { gatherFacts } from '../../src/agents/facts.ts';
import { createFakeFs, type FakeFs } from '../fixtures/fake-fs.ts';

const encoder = new TextEncoder();
const BARREL = '/work/app/src/messaging/index.ts';
const CONFIG = '/work/app/setu.config.ts';
const KINDS = ['subscription', 'responder'] as const;

interface Harness {
  readonly fs: FakeFs;
  readonly out: string[];
  run(cwd: string, ...argv: readonly string[]): Promise<number>;
  write(path: string, text: string): Promise<void>;
  edit(path: string, change: (text: string) => string): Promise<void>;
}

function harness(): Harness {
  const fs = createFakeFs();
  const out: string[] = [];
  const write = (path: string, text: string) => fs.writeFile(path, encoder.encode(text));
  return {
    fs,
    out,
    write,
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
      await write(path, after);
    },
  };
}

async function scaffold(...flags: readonly string[]): Promise<Harness> {
  const h = harness();
  expect(await h.run('/work', 'new', 'app', ...flags), h.out.join('\n')).toBe(0);
  return h;
}

describe('a project whose configuration already calls messageHandlers()', () => {
  for (const runtime of ['node', 'deno', 'bun', 'cloudflare-workers'])
    it(`${runtime} microservice: both kinds with one name are wired and checked clean`, async () => {
      const h = await scaffold('--template', 'microservice', '--runtime', runtime);
      expect(h.fs.read(CONFIG)).toContain('messageHandlers(),');
      for (const kind of KINDS)
        expect(await h.run('/work/app', 'g', kind, 'order-created'), h.out.join('\n')).toBe(0);
      const barrel = h.fs.read(BARREL);
      expect(barrel).toContain('await registerOrderCreatedSubscription(broker, ctx.services);');
      expect(barrel).toContain('await registerOrderCreatedResponder(broker, ctx.services);');
      const queues = KINDS.map(
        (kind) =>
          /_QUEUE = '([^']+)'/.exec(
            h.fs.read(`/work/app/src/messaging/order-created.${kind}.ts`),
          )?.[1],
      );
      expect(queues).toEqual(['app.order-created', 'app.order-created.rpc']);
      expect(await h.run('/work/app', 'check')).toBe(0);
      expect(h.out.at(-1)).toContain('0 error(s), 0 warning(s)');
    });

  it('names the queue after the workspace member, not the workspace', async () => {
    const h = harness();
    expect(await h.run('/work', 'new', 'shop', '--workspace', '--broker', 'redis')).toBe(0);
    for (const member of ['billing', 'stock']) {
      expect(
        await h.run('/work/shop', 'g', 'app', member, '--template', 'microservice'),
        h.out.join('\n'),
      ).toBe(0);
      const dir = `/work/shop/apps/${member}`;
      expect(await h.run(dir, 'g', 'subscription', 'order-created')).toBe(0);
      const source = h.fs.read(`${dir}/src/messaging/order-created.subscription.ts`);
      expect(source).toContain("ORDER_CREATED_TOPIC = 'app.order-created.v1'");
      expect(source).toContain(`ORDER_CREATED_QUEUE = '${member}.order-created'`);
    }
  });
});

describe('a project that must add the registration', () => {
  it('prints app.register() when a starter composes the application, until it is called', async () => {
    const h = await scaffold('--template', 'full-stack');
    expect(await h.run('/work/app', 'g', 'subscription', 'order-created')).toBe(0);
    const text = h.out.join('\n');
    expect(text).toContain("import { messageHandlers } from './src/messaging/index.ts';");
    expect(text).toContain('app.register(messageHandlers());');
    expect(await h.run('/work/app', 'check')).toBe(1);
    expect(h.out.join('\n')).toContain('setu.E006');

    await h.edit(CONFIG, (config) =>
      `import { messageHandlers } from './src/messaging/index.ts';\n${config}`.replace(
        /\n(\s*)return app;/,
        '\n$1app.register(messageHandlers());\n$1return app;',
      ),
    );
    expect(await h.run('/work/app', 'check'), h.out.join('\n')).toBe(0);
  });

  it('prints the plugins-array line elsewhere, and an uncalled reference does not count', async () => {
    const h = await scaffold('--template', 'microservice');
    expect(await h.run('/work/app', 'g', 'subscription', 'order-created')).toBe(0);
    await h.edit(CONFIG, (config) => config.replace('messageHandlers(),', 'messageHandlers,'));
    expect(await h.run('/work/app', 'g', 'subscription', 'order-paid')).toBe(0);
    expect(h.out.join('\n')).toContain('messageHandlers(),  // in the plugins array');
    expect(await h.run('/work/app', 'check')).toBe(1);
  });
});

describe('class-based projects', () => {
  it('writes ingress classes and no messaging barrel', async () => {
    const h = await scaffold('--template', 'microservice', '--style', 'class-based');
    for (const kind of KINDS)
      expect(await h.run('/work/app', 'g', kind, 'order-created'), h.out.join('\n')).toBe(0);
    expect(h.fs.has(BARREL)).toBe(false);
    const subscription = h.fs.read('/work/app/src/ingress/order-created-subscription.ingress.ts');
    const responder = h.fs.read('/work/app/src/ingress/order-created-responder.ingress.ts');
    expect(subscription).toContain('@Subscribe(ORDER_CREATED_TOPIC');
    expect(responder).toContain('@Respond(ORDER_CREATED_TOPIC');
    expect(await h.run('/work/app', 'check'), h.out.join('\n')).toBe(0);
  });

  it('still writes the class when src/messaging/index.ts is the project’s own', async () => {
    const h = await scaffold('--template', 'microservice', '--style', 'class-based');
    await h.write(BARREL, 'export const mine = 1;\n');
    expect(await h.run('/work/app', 'g', 'subscription', 'order-created')).toBe(0);
    expect(h.fs.read(BARREL)).toBe('export const mine = 1;\n');
  });
});

describe('refusals', () => {
  /** Runs the command and proves that it wrote nothing. */
  async function refused(h: Harness, kind: string, name = 'order-created'): Promise<string> {
    expect(await h.run('/work/app', 'g', kind, name), h.out.join('\n')).toBe(1);
    expect(h.fs.has(`/work/app/src/messaging/${name}.${kind}.ts`)).toBe(false);
    return h.out.join('\n');
  }

  it('names setu add messaging in a project without messaging, and in its help', async () => {
    const h = await scaffold('--template', 'rest');
    for (const kind of KINDS) expect(await refused(h, kind)).toContain('add messaging');
    expect(await h.run('/work/app', 'g', '--help')).toBe(0);
    for (const kind of KINDS)
      expect(h.out).toContain(`  ${kind}  (unavailable — run \`setu add messaging\`)`);
  });

  it('does not take an installed messaging-plugin for a broker on Workers', async () => {
    const h = await scaffold('--template', 'rest', '--runtime', 'cloudflare-workers');
    await h.edit('/work/app/package.json', (text) => {
      const manifest = JSON.parse(text) as { dependencies: Record<string, string> };
      manifest.dependencies['@setu-ts/messaging-plugin'] = '^0.14.0';
      return JSON.stringify(manifest);
    });
    expect(await refused(h, 'subscription')).toContain('add messaging');
  });

  it('needs messaging.rpc for a responder on Workers, and only for a responder', async () => {
    const h = await scaffold('--template', 'microservice', '--runtime', 'cloudflare-workers');
    const source = h.fs.read(CONFIG);
    const start = source.indexOf('messaging: {');
    expect(start).toBeGreaterThan(-1);
    let depth = 0;
    let end = source.indexOf('{', start);
    do {
      if (source[end] === '{') depth++;
      if (source[end] === '}') depth--;
      end++;
    } while (depth > 0);
    await h.write(
      CONFIG,
      `${source.slice(0, start)}messaging: { binding: 'MESSAGES' }${source.slice(end)}`,
    );
    expect(await refused(h, 'responder')).toContain('messaging.rpc');
    expect(await h.run('/work/app', 'g', 'subscription', 'order-created')).toBe(0);
  });

  it('refuses the queue suffix RabbitMQ reserves', async () => {
    const h = await scaffold('--template', 'microservice');
    expect(await refused(h, 'subscription', 'dead')).toContain('`.dead`');
    expect(await h.run('/work/app', 'g', 'responder', 'dead')).toBe(0);
  });

  it('refuses the plugin name the barrel already uses', async () => {
    const h = await scaffold('--template', 'microservice');
    expect(await h.run('/work/app', 'g', 'plugin', 'message-handlers')).toBe(1);
    expect(h.out.join('\n')).toContain('src/messaging/index.ts');
  });

  it('says so when only an unreadable configuration can tell', async () => {
    const h = await scaffold('--template', 'full-stack');
    await h.write(CONFIG, 'export function createApp( {');
    expect(await refused(h, 'subscription')).toContain('setu.config.ts cannot be read');
  });
});

describe('a src/messaging/index.ts the project wrote', () => {
  const OWN = 'export const topics = ["orders"];\n';

  it('is never replaced, reported or listed for the generators', async () => {
    const h = await scaffold('--template', 'full-stack');
    await h.write(BARREL, OWN);
    for (const kind of KINDS) {
      expect(await h.run('/work/app', 'g', kind, 'order-created')).toBe(1);
      expect(h.out.join('\n')).toContain("this project's own file");
    }
    await h.run('/work/app', 'check');
    expect(h.out.join('\n')).not.toContain('src/messaging');
    expect(await h.run('/work/app', 'sync'), h.out.join('\n')).toBe(0);
    expect(h.fs.read(BARREL)).toBe(OWN);
    const facts = await gatherFacts(h.fs, '/work/app');
    expect(facts.schematics).not.toContain('subscription');
    expect(facts.seams).not.toContain('src/messaging');
  });

  it('while the CLI’s own barrel is kept current by check and sync', async () => {
    const h = await scaffold('--template', 'microservice');
    expect(await h.run('/work/app', 'g', 'subscription', 'order-created')).toBe(0);
    const wired = h.fs.read(BARREL);
    await h.edit(BARREL, (text) => text.replace(/^.*registerOrderCreatedSubscription.*$\n/gm, ''));
    expect(await h.run('/work/app', 'check')).toBe(1);
    expect(h.out.join('\n')).toContain('src/messaging/index.ts');
    expect(await h.run('/work/app', 'sync')).toBe(0);
    expect(h.fs.read(BARREL)).toBe(wired);
    expect((await gatherFacts(h.fs, '/work/app')).seams).toContain('src/messaging');
  });
});

describe('a broker that creates no topic', () => {
  for (const [broker, topicOnly] of [
    ['pubsub', true],
    ['service-bus', false],
  ] as const)
    it(`${broker}: prints what the operator creates`, async () => {
      const h = await scaffold('--template', 'microservice', '--broker', broker);
      expect(await h.run('/work/app', 'g', 'subscription', 'order-created')).toBe(0);
      const subscription = h.out.join('\n');
      expect(subscription).toContain('create');
      expect(subscription).toContain('app.order-created.v1');
      expect(subscription.includes('subscription named app.order-created')).toBe(!topicOnly);
      expect(await h.run('/work/app', 'g', 'responder', 'order-created')).toBe(0);
      expect(h.out.join('\n')).toContain('rr.req.app.order-created.v1');
    });

  it('prints nothing for a broker that creates its own', async () => {
    const h = await scaffold('--template', 'microservice', '--broker', 'nats');
    expect(await h.run('/work/app', 'g', 'subscription', 'order-created')).toBe(0);
    expect(h.out.join('\n')).not.toContain('app.order-created.v1');
  });
});
