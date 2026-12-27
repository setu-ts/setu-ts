/** Which requests a responder handles, on every broker whose reply inboxes are its own topics. */
import { describe, expect, it } from 'vitest';
import type { FAN_OUT_ARMS } from '../fixtures/fan-out-backends.ts';
import { fanOutPair } from '../fixtures/fan-out-backends.ts';

const OWN_INBOXES = [
  'memory',
  'redis-streams',
  'rabbitmq',
  'nats',
] as const satisfies readonly (typeof FAN_OUT_ARMS)[number][];

describe('a request without a reply inbox', () => {
  it.each(OWN_INBOXES)('is not handled on %s, and an ordinary one is', async (arm) => {
    const h = await fanOutPair(arm);
    const [broker] = h.brokers;
    try {
      const handled: unknown[] = [];
      await broker.respond('price', (message) => {
        handled.push(message);
        return 'answer';
      });
      await broker.publish('rr.req.price', {
        kind: 'rr-request',
        correlationId: 'c1',
        replyTo: 'none',
        payload: 'old',
      });
      await h.tick();
      const asked = broker.request('price', 'asked');
      // Redis reads the request at one poll and the reply at the next.
      for (let poll = 0; poll < 3; poll++) await h.tick();
      await expect(asked).resolves.toBe('answer');
      expect(handled).toEqual(['asked']);
    } finally {
      await h.close();
    }
  });
});
