import { describe, expect, it } from 'vitest';
import { runCli } from '../../../src/cli.ts';
import { cliProject, type CliProject } from '../../fixtures/cli-project.ts';

const put = (project: CliProject, path: string, text: string): Promise<void> =>
  project.fs.writeFile(`/work/shop/${path}`, new TextEncoder().encode(text));

describe('setu add on a project that already has the files', () => {
  it('writes the secret a copied dotenv example leaves empty', async () => {
    const project = await cliProject();
    await put(project, '.env', '# keep\nJWT_SECRET=\nOTHER=1\n');
    expect(await project.run('add', 'auth'), project.output()).toBe(0);
    expect(project.read('.env')).toMatch(/^# keep\nJWT_SECRET=\S{32,}\nOTHER=1\n$/);
    expect(project.read('setu.config.ts')).toContain('AuthPlugin({');
  });

  it('keeps a secret that has a value', async () => {
    const project = await cliProject();
    const env = `JWT_SECRET=${'a'.repeat(40)}\n`;
    await put(project, '.env', env);
    expect(await project.run('add', 'auth'), project.output()).toBe(0);
    expect(project.read('.env')).toBe(env);
  });

  it('tells a clone about the secrets, once', async () => {
    const project = await cliProject();
    expect(await project.run('add', 'auth'), project.output()).toBe(0);
    const readme = project.read('README.md');
    expect(readme).toContain('Copy `.env.example` to `.env`');
    expect(readme).toContain('Set `JWT_SECRET` in `.env` to a random value');
    expect(readme).not.toContain('wrangler');
    await project.run('add', 'auth');
    expect(project.read('README.md')).toBe(readme);
  });

  it('lists the secrets a Worker needs before its first deploy, once', async () => {
    const project = await cliProject('--template', 'rest', '--runtime', 'cloudflare-workers');
    expect(await project.run('add', 'auth', '--signed-values'), project.output()).toBe(0);
    const command = 'npx wrangler secret put JWT_SECRET';
    expect(project.output()).toContain(`Before the first deploy, run: ${command}`);
    const readme = project.read('README.md');
    expect(readme).toContain(
      `\`\`\`bash\n${command}\nnpx wrangler secret put SIGNING_SECRET\n\`\`\`\n\n\`\`\`bash\nnpm run deploy\n`,
    );
    await project.run('add', 'auth');
    expect(project.read('README.md')).toBe(readme);
  });

  it('leaves a README without a deploy section alone', async () => {
    const project = await cliProject('--template', 'rest', '--runtime', 'cloudflare-workers');
    await put(project, 'README.md', '# Mine\n');
    expect(await project.run('add', 'auth'), project.output()).toBe(0);
    expect(project.read('README.md')).toBe('# Mine\n');
  });

  it('writes the validation option, and keeps a bare call as it is', async () => {
    const project = await cliProject('--runtime', 'node');
    expect(await project.run('add', 'validation'), project.output()).toBe(0);
    const config = project.read('setu.config.ts');
    expect(config).toMatch(/ValidationPlugin\(\{ errorFormat: '\w+' \}\)/);
    const bare = config.replace(/ValidationPlugin\(\{.*?\}\)/, 'ValidationPlugin()');
    await put(project, 'setu.config.ts', bare);
    expect(await project.run('add', 'validation'), project.output()).toBe(0);
    expect(project.read('setu.config.ts')).toBe(bare);
  });

  it('gives the API document the name of the project', async () => {
    const added = await cliProject();
    expect(await added.run('add', 'openapi'), added.output()).toBe(0);
    expect(added.read('setu.config.ts')).toContain("OpenApiPlugin({ title: 'shop' })");
    for (const template of ['rest', 'class-based', 'microservice', 'full-stack'])
      expect((await cliProject('--template', template)).read('setu.config.ts')).toContain(
        "title: 'shop'",
      );
  });

  it.each([[[]], [['health']]] as const)(
    'writes CDN assets when adding OpenAPI to Workers with %j',
    async (other) => {
      const project = await cliProject('--runtime', 'cloudflare-workers');
      expect(await project.run('add', 'openapi', ...other), project.output()).toBe(0);
      const config = project.read('setu.config.ts');
      expect(config).toContain("OpenApiPlugin({ title: 'shop', swagger: { assets: 'cdn' } })");
      const writes = project.fs.projectWrites.length;
      expect(await project.run('add', 'openapi', ...other), project.output()).toBe(0);
      expect(project.read('setu.config.ts')).toBe(config);
      expect(project.fs.projectWrites).toHaveLength(writes);
    },
  );

  it('keeps an existing Workers registration and says which option it needs', async () => {
    const project = await cliProject('--runtime', 'cloudflare-workers');
    expect(await project.run('add', 'openapi'), project.output()).toBe(0);
    const path = 'setu.config.ts';
    const source = project
      .read(path)
      .replace("title: 'shop', swagger: { assets: 'cdn' }", "title: 'My API'");
    await put(project, path, source);
    const writes = project.fs.projectWrites.length;
    expect(await project.run('add', 'openapi'), project.output()).toBe(0);
    expect(project.read(path)).toBe(source);
    expect(project.output()).toContain("set swagger.assets to 'cdn' for Workers");
    expect(project.fs.projectWrites).toHaveLength(writes);
  });

  it.each(['node', 'deno', 'bun'])('keeps the registration text on %s', async (platform) => {
    const project = await cliProject('--runtime', platform);
    expect(await project.run('add', 'openapi'), project.output()).toBe(0);
    expect(
      project
        .read('setu.config.ts')
        .split('\n')
        .find((line) => line.includes('OpenApiPlugin(')),
    ).toBe("      OpenApiPlugin({ title: 'shop' }),");
  });

  it.each(['rest', 'class-based', 'microservice', 'full-stack'])(
    'configures CDN assets in the Workers %s template',
    async (template) => {
      const project = await cliProject('--runtime', 'cloudflare-workers', '--template', template);
      expect(project.read('setu.config.ts')).toContain("swagger: { assets: 'cdn' }");
    },
  );

  it('keeps the standard registration when adding OpenAPI to a Node workspace member', async () => {
    const project = await cliProject('--runtime', 'node', '--workspace');
    expect(
      await project.run('generate', 'app', 'billing', '--template', 'rest'),
      project.output(),
    ).toBe(0);
    const path = 'apps/billing/setu.config.ts';
    const config = project.read(path);
    const source = config
      .replace(/^import \{ OpenApiPlugin \}.*\n/m, '')
      .replace(/^[ \t]*OpenApiPlugin\([\s\S]+?\),\n/m, '');
    expect(source).not.toContain('OpenApiPlugin');
    await put(project, path, source);
    const output: string[] = [];
    expect(
      await runCli(['add', 'openapi'], {
        fs: project.fs,
        cwd: '/work/shop/apps/billing',
        now: () => 0,
        log: (line) => output.push(line),
        error: (line) => output.push(line),
      }),
      output.join('\n'),
    ).toBe(0);
    expect(project.read(path)).toContain("OpenApiPlugin({ title: 'billing' })");
  });

  it('adds the missing service to an existing Compose file', async () => {
    const project = await cliProject('--template', 'rest');
    expect(await project.run('add', 'messaging', '--broker', 'redis')).toBe(0);
    const compose = project.read('docker/compose.yaml');
    expect(await project.run('add', 'mail', '--provider', 'smtp'), project.output()).toBe(0);
    const extended = project.read('docker/compose.yaml');
    expect(extended.startsWith(compose.trimEnd().split('\n').slice(0, -1).join('\n'))).toBe(true);
    expect(extended).toContain('  mailpit:');
    expect(project.output()).toContain('gains the mailpit service');
    await project.run('add', 'mail', '--provider', 'smtp');
    expect(project.read('docker/compose.yaml')).toBe(extended);
  });

  it('prints the service for a Compose file it cannot extend', async () => {
    const project = await cliProject('--template', 'rest');
    await put(project, 'docker/compose.yaml', 'services: {}\n');
    expect(await project.run('add', 'messaging', '--broker', 'redis')).toBe(0);
    expect(project.read('docker/compose.yaml')).toBe('services: {}\n');
    expect(project.output()).toContain('  redis:');
  });
});

describe('the registration of message handlers', () => {
  it('is written with the messaging plugin, and its list created', async () => {
    const project = await cliProject('--template', 'rest');
    expect(await project.run('add', 'messaging', '--broker', 'redis'), project.output()).toBe(0);
    const config = project.read('setu.config.ts');
    expect(config).toMatch(/import \{ (\w+) \} from '\.\/src\/messaging\/index\.ts';/);
    const symbol = /import \{ (\w+) \} from '\.\/src\/messaging\/index\.ts';/.exec(config)![1]!;
    expect(config.split(`${symbol}()`)).toHaveLength(2);
    expect(await project.run('g', 'subscription', 'orders'), project.output()).toBe(0);
    expect(project.read('setu.config.ts')).toBe(config);
    expect(await project.run('check'), project.output()).toBe(0);
  });

  it('is left out of a class-based project, whose decorators list the handlers', async () => {
    const project = await cliProject('--template', 'class-based');
    expect(await project.run('add', 'messaging', '--broker', 'redis'), project.output()).toBe(0);
    expect(project.read('setu.config.ts')).not.toContain('./src/messaging/');
  });

  it('is left out when the configuration has no generated plugin list', async () => {
    const project = await cliProject('--template', 'rest');
    await put(
      project,
      'setu.config.ts',
      project.read('setu.config.ts').replace('...GENERATED_PLUGINS,', ''),
    );
    expect(await project.run('add', 'messaging', '--broker', 'redis'), project.output()).toBe(0);
    expect(project.read('setu.config.ts')).not.toContain('./src/messaging/');
  });

  it('is left out when src/messaging/index.ts is the developer’s own', async () => {
    const project = await cliProject('--template', 'rest');
    await put(project, 'src/messaging/index.ts', 'export const mine = 1;\n');
    expect(await project.run('add', 'messaging', '--broker', 'redis'), project.output()).toBe(0);
    expect(project.read('src/messaging/index.ts')).toBe('export const mine = 1;\n');
    expect(project.read('setu.config.ts')).not.toContain('./src/messaging/');
  });
});

describe('the realtime backplane topic', () => {
  it('carries the name of the project on Redis and on the broker', async () => {
    for (const flags of [
      ['--backplane', 'redis'],
      ['--backplane', 'messaging'],
    ]) {
      const project = await cliProject('--template', 'rest');
      expect(await project.run('add', 'messaging', '--broker', 'nats')).toBe(0);
      const code = await project.run('add', 'realtime-backplane', ...flags);
      expect(code, project.output()).toBe(0);
      expect(project.read('setu.config.ts')).toContain("topic: 'app.shop.realtime'");
    }
  });

  it('stays absent from a working call that names none', async () => {
    const project = await cliProject('--template', 'rest');
    await project.run('add', 'realtime-backplane', '--backplane', 'redis');
    const config = project.read('setu.config.ts').replace(/,?\s*topic: 'app\.shop\.realtime'/, '');
    expect(config).not.toContain('topic');
    await put(project, 'setu.config.ts', config);
    const code = await project.run('add', 'realtime-backplane', '--backplane', 'redis');
    expect(code, project.output()).toBe(0);
    expect(project.read('setu.config.ts')).toBe(config);
    expect(project.output()).toContain("uses the plugin's default topic");
    expect(project.output()).not.toContain('app.shop.realtime');
  });
});

describe('a README with Windows line ends', () => {
  it('gains the secret of a fresh clone and keeps its line ends', async () => {
    const project = await cliProject('--template', 'rest');
    await put(project, 'README.md', project.read('README.md').replaceAll('\n', '\r\n'));
    expect(await project.run('add', 'auth'), project.output()).toBe(0);
    const readme = project.read('README.md');
    expect(readme).toContain('`JWT_SECRET`');
    expect(readme.replaceAll('\r\n', '')).not.toContain('\n');
  });
});
