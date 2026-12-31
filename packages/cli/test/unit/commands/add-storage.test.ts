import { describe, expect, it } from 'vitest';
import { STORAGE_ENV } from '../../../src/commands/add.ts';
import { cliProject } from '../../fixtures/cli-project.ts';

/** What `--provider` writes or prints, and the clients it installs. */
const CLOUD: readonly (readonly [provider: string, clients: readonly string[], call: string])[] = [
  [
    's3',
    ['@aws-sdk/client-s3', '@aws-sdk/s3-request-presigner'],
    "StoragePlugin({ provider: 's3', options: { bucket: process.env.STORAGE_BUCKET || '', region: process.env.STORAGE_REGION || '' } })",
  ],
  [
    'b2',
    ['@aws-sdk/client-s3', '@aws-sdk/s3-request-presigner'],
    "StoragePlugin({ provider: 'b2', options: { bucket: process.env.STORAGE_BUCKET || '', region: process.env.STORAGE_REGION || '' } })",
  ],
  [
    'gcs',
    ['@google-cloud/storage'],
    "StoragePlugin({ provider: 'gcs', options: { bucket: process.env.STORAGE_BUCKET || '' } })",
  ],
  [
    'azure',
    ['@azure/storage-blob'],
    "StoragePlugin({ provider: 'azure', options: { containerName: process.env.STORAGE_CONTAINER || '', connectionString: process.env.AZURE_STORAGE_CONNECTION_STRING || '' } })",
  ],
];

describe('setu add storage', () => {
  it.each(CLOUD)('prints the %s call and installs its clients', async (provider, clients, call) => {
    const project = await cliProject();
    const before = project.read('setu.config.ts');
    expect(await project.run('add', 'storage', '--provider', provider), project.output()).toBe(0);
    // The call needs a bucket only the developer has, so it is not written.
    expect(project.read('setu.config.ts')).toBe(before);
    expect(project.output()).toContain(call);
    const { dependencies } = JSON.parse(project.read('package.json')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(dependencies)).toEqual(expect.arrayContaining([...clients]));
  });

  it('writes the variables of a cloud provider to the dotenv example', async () => {
    const project = await cliProject('--template', 'full-stack');
    expect(await project.run('add', 'storage', '--provider', 's3'), project.output()).toBe(0);
    for (const { name } of STORAGE_ENV['s3']!)
      expect(project.read('.env.example')).toMatch(new RegExp(`^${name}=`, 'm'));
  });

  it('keeps files in memory by default, and says they are lost', async () => {
    const project = await cliProject();
    expect(await project.run('add', 'storage', '--provider', 'memory'), project.output()).toBe(0);
    expect(project.read('setu.config.ts')).toContain("StoragePlugin({ provider: 'memory' })");
    expect(project.output()).toContain('loses every file when the app restarts');
  });

  it('writes a local folder that Git and the image leave out', async () => {
    const project = await cliProject();
    expect(await project.run('add', 'storage', '--provider', 'local'), project.output()).toBe(0);
    expect(project.read('setu.config.ts')).toContain(
      "StoragePlugin({ provider: 'local', options: { rootDir: './uploads' } })",
    );
    expect(project.read('.gitignore')).toMatch(/^\/uploads\/$/m);
    expect(project.read('.dockerignore')).toMatch(/^\/uploads\/$/m);
  });

  it('gives the Deno start tasks the folder', async () => {
    const project = await cliProject('--runtime', 'deno');
    expect(await project.run('add', 'storage', '--provider', 'local'), project.output()).toBe(0);
    const { tasks } = JSON.parse(project.read('deno.json')) as { tasks: Record<string, string> };
    for (const task of ['start', 'start:dev', 'start:debug'])
      expect(tasks[task]).toContain('--allow-read --allow-write=./uploads main.ts');
  });

  it('names a Deno start task it cannot edit', async () => {
    const project = await cliProject('--runtime', 'deno');
    await project.fs.writeFile(
      '/work/shop/deno.json',
      new TextEncoder().encode(
        project
          .read('deno.json')
          .replace(/"start": "[^"]*"/, '"start": "deno run --allow-net x.ts"'),
      ),
    );
    expect(await project.run('add', 'storage', '--provider', 'local'), project.output()).toBe(0);
    expect(project.output()).toContain(
      'Add --allow-read=./uploads and --allow-write=./uploads to the start task in deno.json',
    );
  });

  it('refuses a provider it does not know', async () => {
    const project = await cliProject();
    expect(await project.run('add', 'storage', '--provider', 'ftp')).toBe(2);
    expect(project.output()).toContain('azure');
  });

  it('leaves the ignore files alone when the project keeps its files elsewhere', async () => {
    const project = await cliProject();
    await project.run('add', 'storage', '--provider', 'local');
    const config = project.read('setu.config.ts').replace('./uploads', './data');
    const other = await cliProject();
    await other.fs.writeFile('/work/shop/setu.config.ts', new TextEncoder().encode(config));
    const ignored = other.read('.gitignore');
    expect(await other.run('add', 'storage', '--provider', 'local'), other.output()).toBe(0);
    expect(other.read('.gitignore')).toBe(ignored);
    expect(other.output()).not.toContain('Files are kept in ./uploads');
  });

  it("keeps a workspace member's uploads out of its image, and says what a container needs", async () => {
    const project = await cliProject('--workspace');
    expect(await project.run('generate', 'app', 'orders'), project.output()).toBe(0);
    const code = await project.run('add', 'storage', '--provider', 'local', '--dir', 'apps/orders');
    expect(code, project.output()).toBe(0);
    expect(project.read('.dockerignore')).toContain('apps/orders/uploads/');
    expect(project.output()).toContain('In a container, mount a volume');
  });
});
