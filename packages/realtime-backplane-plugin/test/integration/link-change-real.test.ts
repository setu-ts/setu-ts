/**
 * Link change against a real Redis: the subscriber connection is killed with
 * `CLIENT KILL TYPE pubsub`, which closes it the way an outage does. The
 * transport must report the loss, subscribe again after the connection is
 * ready and report the link back, and a frame published after that must be
 * delivered.
 *
 * Guarded on `REDIS_URL`: absent it, this suite skips. `test/apps-gate.test.ts`
 * pins the service, port mapping and env var.
 */
import { describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { RedisBackplane } from '../../src/transports/redis-backplane.ts';

const url = process.env['REDIS_URL'];

describe('real Redis link change', () => {
  it(
    'reports lost and back around CLIENT KILL TYPE pubsub and delivers afterwards',
    {
      skip: url === undefined,
      // The reconnect backoff of the built client runs to about 2 s per try;
      // the waits below each poll for up to 20 s.
      timeout: 120_000,
    },
    async () => {
      const control = new Redis(url!);
      const topic = `link-change-${crypto.randomUUID()}`;
      const backplane = new RedisBackplane(
        { transport: 'redis', url: url! },
        'link-change-origin',
        topic,
      );
      const changes: boolean[] = [];
      const delivered: string[] = [];

      /** Polls until `pred` holds, with a bound no reconnect backoff outlasts. */
      async function waitFor(label: string, pred: () => boolean): Promise<void> {
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (pred()) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`timed out waiting for ${label}`);
      }

      const publish = (data: string): Promise<unknown> =>
        control.publish(
          topic,
          JSON.stringify({ kind: 'ws-room', origin: 'other-node', name: 'room', data }),
        );

      try {
        await backplane.connect();
        backplane.onLinkChange((change) => {
          changes.push(change.connected);
        });
        await backplane.subscribe((frame) => {
          delivered.push(frame.data);
        });

        // The subscription is live: a frame from the control client arrives
        // before anything is killed.
        await publish('before');
        await waitFor('the frame published before the kill', () => delivered.includes('before'));

        const killed = await control.client('KILL', 'TYPE', 'pubsub');
        expect(Number(killed)).toBeGreaterThanOrEqual(1);

        await waitFor('the link to be reported lost', () => changes.includes(false));
        await waitFor('the link to be reported back', () => changes.includes(true));
        expect(changes[0]).toBe(false);
        expect(changes[1]).toBe(true);

        // A frame published after the link came back is delivered.
        await publish('after');
        await waitFor('the frame published after the link returned', () =>
          delivered.includes('after'),
        );
        expect(delivered).toEqual(['before', 'after']);
      } finally {
        await backplane.close().catch(() => undefined);
        control.disconnect();
      }
    },
  );
});
