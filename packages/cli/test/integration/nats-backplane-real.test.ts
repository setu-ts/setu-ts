/**
 * REAL: the realtime backplane `setu add` writes beside a NATS broker delivers
 * between two replicas.
 *
 * NATS refuses a publish outside its stream's subjects, so a backplane whose
 * topic falls outside the generated set starts, reports ready, and delivers
 * nothing. Only a real server shows that. The options are the ones the CLI
 * writes, moved from the `app` scope to one of this run's own, because two
 * streams on one server cannot share subjects.
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { CAPABILITIES, type IRealtimeBackplane } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.ts';
import { createFakeFs } from '../fixtures/fake-fs.ts';

const url = process.env['NATS_URL'];

/** The stream subjects and the topic one `setu add` writes into the configuration. */
async function generatedNatsOptions(): Promise<{ subjects: string[]; topic: string }> {
  const fs = createFakeFs();
  const errors: string[] = [];
  const run = (...args: string[]): Promise<number> =>
    runCli(args, {
      fs,
      cwd: '/work',
      now: () => 0,
      log: () => {},
      error: (line) => errors.push(line),
    });
  expect(await run('new', 'svc', '--template', 'rest', '--runtime', 'node'), errors.join()).toBe(0);
  const add = ['add', 'messaging', 'realtime-backplane', '--dir', '/work/svc'];
  expect(await run(...add, '--broker', 'nats', '--backplane', 'messaging'), errors.join()).toBe(0);
  const config = fs.read('/work/svc/setu.config.ts');
  const subjects = /streamSubjects: \[([^\]]+)\]/.exec(config)?.[1];
  const topic = /transport: 'messaging',\s*topic: '([^']+)'/.exec(config)?.[1];
  if (subjects === undefined || topic === undefined) throw new Error(config);
  return { subjects: [...subjects.matchAll(/'([^']+)'/g)].map((match) => match[1]!), topic };
}

describe('REAL: the generated NATS backplane', { skip: url === undefined }, () => {
  it('delivers a frame from one replica to the other', { timeout: 60_000 }, async () => {
    const { subjects, topic } = await generatedNatsOptions();
    const id = crypto.randomUUID().replaceAll('-', '');
    const scoped = (subject: string): string => subject.replace(/(^|\.)app\./, `$1t${id}.`);
    const streamName = `BACKPLANE_${id}`;
    const boot = async () => {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          MessagingPlugin({
            broker: 'nats',
            url: url!,
            streamName,
            // The reply inbox is not scoped, and this test sends no request.
            streamSubjects: subjects.filter((subject) => subject !== 'rr.inbox.>').map(scoped),
          }),
          RealtimeBackplanePlugin({ transport: 'messaging', topic: scoped(topic) }),
        ],
      });
      await app.start();
      return app;
    };
    const apps: Awaited<ReturnType<typeof boot>>[] = [];
    try {
      apps.push(await boot());
      apps.push(await boot());
      const [sender, receiver] = apps.map((app) =>
        app.services.get<IRealtimeBackplane>(CAPABILITIES.REALTIME_BACKPLANE),
      );
      const delivered = Promise.withResolvers<string>();
      await receiver!.subscribe((frame) => delivered.resolve(frame.data));
      await sender!.publish({
        kind: 'sse-channel',
        origin: sender!.origin,
        name: 'news',
        data: 'hello',
      });
      expect(await delivered.promise).toBe('hello');
    } finally {
      for (const app of apps) await app.stop();
      const resolver = createRequire(
        new URL('../../../messaging-plugin/package.json', import.meta.url),
      );
      const transport = (await import(
        pathToFileURL(resolver.resolve('@nats-io/transport-node')).href
      )) as {
        connect(options: { servers: string }): Promise<{ close(): Promise<void> }>;
      };
      const jetstream = (await import(
        pathToFileURL(resolver.resolve('@nats-io/jetstream')).href
      )) as {
        jetstreamManager(connection: Awaited<ReturnType<typeof transport.connect>>): Promise<{
          streams: { delete(name: string): Promise<boolean> };
        }>;
      };
      const connection = await transport.connect({ servers: url! });
      try {
        await (
          await jetstream.jetstreamManager(connection)
        ).streams
          .delete(streamName)
          .catch(() => false);
      } finally {
        await connection.close();
      }
    }
  });
});
