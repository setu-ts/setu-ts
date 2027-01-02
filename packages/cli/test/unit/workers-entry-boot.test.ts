import { tempDir } from '../../../../test/node-helpers.ts';
import * as nodeFs from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';

import { projectFiles, resolveHost } from '../../src/templates/project-files.ts';
import { MICROSERVICE_TEMPLATE } from '../../src/templates/microservice.ts';
import { REST_TEMPLATE } from '../../src/templates/rest.ts';

const runtime = 'cloudflare-workers';
function workersEntry(withHandlers = false): string {
  const host = resolveHost(withHandlers ? MICROSERVICE_TEMPLATE : REST_TEMPLATE, runtime);
  const files = projectFiles('proj', runtime, {
    ...host,
    workerExports: withHandlers
      ? [
          ...host.workerExports,
          {
            name: 'scheduled',
            payloadType: 'IScheduledController',
            payloadPkg: 'cloudflare-plugin',
            routes: [{ queueName: 'ticks', pkg: 'cloudflare-plugin', symbol: 'handleSchedule' }],
          },
        ]
      : host.workerExports,
  });
  const entry = files.find((file) => file.path === 'src/index.ts');
  expect(entry).toBeDefined();
  return entry!.contents;
}

interface IWorker {
  fetch(request: Request, env: Record<string, unknown>): Promise<Response>;
  queue(payload: { queue: string }, env: Record<string, unknown>): Promise<void>;
  scheduled(payload: { cron: string }, env: Record<string, unknown>): Promise<void>;
}

interface IEntryLog {
  readonly built: string[];
  readonly started: string[];
  readonly handled: string[];
}

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await nodeFs.rm(dir, { recursive: true, force: true });
});

async function loadEntry(withHandlers = false): Promise<{ worker: IWorker; log: IEntryLog }> {
  const dir = await tempDir({ prefix: 'workers-entry-' });
  dirs.push(dir);
  await nodeFs.mkdir(`${dir}/src`);
  const entry = workersEntry(withHandlers)
    .replace("from 'cloudflare:workers'", "from './platform.ts'")
    .replaceAll("from '@setu-ts/cloudflare-plugin'", "from './cloudflare.ts'")
    .replace("export { ReplyInboxObject } from './reply-inbox-object.ts';", '');
  await nodeFs.writeFile(`${dir}/src/index.ts`, entry);
  await nodeFs.writeFile(
    `${dir}/src/platform.ts`,
    'export function waitUntil(promise: Promise<unknown>) { void promise; }',
  );
  await nodeFs.writeFile(
    `${dir}/src/cloudflare.ts`,
    `export { createApplicationRunner } from '@setu-ts/cloudflare-plugin';
export function createQueueHandler(app: { handle(value: string): Promise<void> }) {
  return (payload: { queue: string }) => app.handle(payload.queue);
}
export const createMessagingHandler = createQueueHandler;
export function handleSchedule(app: { handle(value: string): Promise<void> }) {
  return (payload: { cron: string }) => app.handle(payload.cron);
}
`,
  );
  await nodeFs.writeFile(
    `${dir}/setu.config.ts`,
    `export const log = { built: [], started: [], handled: [] };
export function createApp(env: Record<string, unknown>) {
  const name = String(env.NAME);
  log.built.push(name);
  return {
    start: () => {
      log.started.push(name);
      return env.FAIL ? Promise.reject(new Error('boot failed')) : Promise.resolve();
    },
    stop: () => Promise.resolve(),
    handle(value: string) {
      log.handled.push(value);
      return Promise.resolve();
    },
    fetch: () =>
      env.REQUEST_FAIL ? Promise.reject(new Error('request failed')) : Promise.resolve(new Response(name)),
  };
}
`,
  );
  const { default: worker } = (await import(`file://${dir}/src/index.ts`)) as { default: IWorker };
  const { log } = (await import(`file://${dir}/setu.config.ts`)) as { log: IEntryLog };
  return { worker, log };
}

const request = () => new Request('http://worker.test/');

it('delegates startup to one runner shared by all Worker exports', () => {
  const entry = workersEntry(true);
  expect(entry).toContain("import { createApplicationRunner } from '@setu-ts/cloudflare-plugin';");
  expect(entry.match(/createApplicationRunner\(/g)).toHaveLength(1);
  expect(entry.match(/withApplication\(env, async \(app\) =>/g)).toHaveLength(3);
  expect(entry).not.toContain('app.start(');
});

it('answers a failed startup with 503 and logs the startup error', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { worker } = await loadEntry();
  const response = await worker.fetch(request(), { NAME: 'bad', FAIL: true });
  expect(response.status).toBe(503);
  expect(await response.text()).toBe('Service Unavailable');
  expect(log.mock.calls).toEqual([['setu: application failed to start', new Error('boot failed')]]);
});

it('answers a failed request with 500 and logs the request error', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { worker } = await loadEntry();
  const response = await worker.fetch(request(), { NAME: 'bad', REQUEST_FAIL: true });
  expect(response.status).toBe(500);
  expect(await response.text()).toBe('Internal Server Error');
  expect(log.mock.calls).toEqual([['setu: request failed', new Error('request failed')]]);
});

it('starts one application lazily for fetch, both queues, and the scheduled handler', async () => {
  const { worker, log } = await loadEntry(true);
  const env = { NAME: 'shared' };
  expect(log.started).toEqual([]);
  expect(await (await worker.fetch(request(), env)).text()).toBe('shared');
  for (const queue of ['proj-messages', 'proj-jobs']) await worker.queue({ queue }, env);
  await worker.scheduled({ cron: 'daily' }, env);
  expect(log.built).toEqual(['shared']);
  expect(log.started).toEqual(['shared']);
  expect(log.handled).toEqual(['proj-messages', 'proj-jobs', 'daily']);

  const broken = { NAME: 'bad', FAIL: true };
  for (let i = 0; i < 2; i++) {
    await expect(worker.queue({ queue: 'proj-jobs' }, broken)).rejects.toThrow('boot failed');
  }
  expect(log.built).toEqual(['shared', 'bad', 'bad']);
  expect(log.handled).toEqual(['proj-messages', 'proj-jobs', 'daily']);
});
