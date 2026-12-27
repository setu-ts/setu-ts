import { active, everyMinute, row } from '../fixtures/recurring.ts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryQueue } from '../../src/adapters/memory-queue.ts';

describe('MemoryQueue', () => {
  let queue: MemoryQueue;

  beforeEach(() => {
    queue = new MemoryQueue();
  });

  describe('lifecycle', () => {
    it('isReady() is false before connect', () => {
      expect(queue.isReady()).toBe(false);
    });

    it('isReady() is true after connect', async () => {
      await queue.connect();
      expect(queue.isReady()).toBe(true);
    });

    it('isReady() is false after disconnect', async () => {
      await queue.connect();
      await queue.disconnect();
      expect(queue.isReady()).toBe(false);
    });

    it('throws when enqueueing while not connected', async () => {
      await expect(
        queue.enqueue({
          id: '1',
          name: 'test',
          data: { foo: 'bar' },
          attempts: 0,
          maxAttempts: 3,
          availableAtMs: Date.now(),
        }),
      ).rejects.toThrow('MemoryQueue is not connected');
    });
  });

  describe('enqueue and reserve', () => {
    beforeEach(async () => {
      await queue.connect();
    });

    it('enqueue adds a job', async () => {
      const job = {
        id: '1',
        name: 'test',
        data: { foo: 'bar' },
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      };

      await queue.enqueue(job);
      const reserved = await queue.reserve('test', 1, Date.now());

      expect(reserved.length).toBe(1);
      expect(reserved[0].id).toBe('1');
      expect(reserved[0].data).toEqual({ foo: 'bar' });
    });

    it('reserve CLAIMS jobs (second reserve returns nothing)', async () => {
      const job = {
        id: '1',
        name: 'test',
        data: { foo: 'bar' },
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      };

      await queue.enqueue(job);

      const reserved1 = await queue.reserve('test', 1, Date.now());
      expect(reserved1.length).toBe(1);

      const reserved2 = await queue.reserve('test', 1, Date.now());
      expect(reserved2.length).toBe(0);
    });

    it('reserve honors limit', async () => {
      await queue.enqueue({
        id: '1',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      });
      await queue.enqueue({
        id: '2',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      });

      const reserved = await queue.reserve('test', 1, Date.now());
      expect(reserved.length).toBe(1);
    });

    it('reserve honors availableAtMs (delayed jobs)', async () => {
      const now = Date.now();
      await queue.enqueue({
        id: '1',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: now + 1000,
      });

      const reserved = await queue.reserve('test', 1, now);
      expect(reserved.length).toBe(0);

      const reservedLater = await queue.reserve('test', 1, now + 1000);
      expect(reservedLater.length).toBe(1);
    });
  });

  describe('ack', () => {
    beforeEach(async () => {
      await queue.connect();
    });

    it('throws when acking while not connected', async () => {
      const notConnectedQueue = new MemoryQueue();
      await expect(notConnectedQueue.ack('test', '1')).rejects.toThrow(
        'MemoryQueue is not connected',
      );
    });

    it('ack removes job from processing', async () => {
      const job = {
        id: '1',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      };

      await queue.enqueue(job);
      const reserved = await queue.reserve('test', 1, Date.now());
      expect(reserved.length).toBe(1);

      await queue.ack('test', '1');

      // Job should be removed from processing
      const reserved2 = await queue.reserve('test', 1, Date.now());
      expect(reserved2.length).toBe(0);
    });
  });

  describe('requeue', () => {
    beforeEach(async () => {
      await queue.connect();
    });

    it('requeue returns early when job not found in processing', async () => {
      // Try to requeue a job that was never reserved
      await queue.requeue('test', 'nonexistent', Date.now() + 5000, 1);
      // Should not throw
    });

    it('requeue moves job back to ready with new availableAtMs', async () => {
      const job = {
        id: '1',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      };

      await queue.enqueue(job);
      await queue.reserve('test', 1, Date.now());

      const now = Date.now();
      await queue.requeue('test', '1', now + 5000, 1);

      // Should not be available yet
      const reserved1 = await queue.reserve('test', 1, now);
      expect(reserved1.length).toBe(0);

      // Should be available after delay
      const reserved2 = await queue.reserve('test', 1, now + 5000);
      expect(reserved2.length).toBe(1);
      expect(reserved2[0].attempts).toBe(1);
    });
  });

  describe('deadLetter', () => {
    beforeEach(async () => {
      await queue.connect();
    });

    it('deadLetter returns early when job not found in processing', async () => {
      // Try to deadLetter a job that was never reserved
      await queue.deadLetter('test', 'nonexistent', Date.now());
      // Should not throw
    });

    it('deadLetter moves job from processing to dead', async () => {
      const job = {
        id: '1',
        name: 'test',
        data: {},
        attempts: 0,
        maxAttempts: 3,
        availableAtMs: Date.now(),
      };

      await queue.enqueue(job);
      await queue.reserve('test', 1, Date.now());

      await queue.deadLetter('test', '1', Date.now());

      // Should not be reservable
      const reserved = await queue.reserve('test', 1, Date.now());
      expect(reserved.length).toBe(0);
    });
  });

  describe('recurring', () => {
    beforeEach(async () => {
      await queue.connect();
    });

    it('storeRecurring stores a recurring job', async () => {
      await queue.storeRecurring('r1', everyMinute, row('r1').raw!, 0);
      const { due } = await queue.fetchRecurringDue(60_000);

      expect(due.length).toBe(1);
      expect(due[0].id).toBe('r1');
    });

    it('fireRecurring updates nextRunAtMs', async () => {
      await queue.storeRecurring('r1', everyMinute, row('r1').raw!, 0);
      const {
        due: [scheduled],
      } = await queue.fetchRecurringDue(60_000);
      await expect(
        queue.fireRecurring(
          scheduled,
          {
            nextRunAtMs: 120_000,
            job: {
              id: 'added',
              name: 'test',
              data: {},
              attempts: 0,
              maxAttempts: 3,
              availableAtMs: 60_000,
            },
          },
          active,
        ),
      ).resolves.toBe(true);

      const { due } = await queue.fetchRecurringDue(60_000);
      expect(due.length).toBe(0); // Should be in the future

      const { due: dueLater } = await queue.fetchRecurringDue(120_000);
      expect(dueLater.length).toBe(1);
    });

    it('fireRecurring returns early when recurring job not found', async () => {
      // Try to advance a recurring job that doesn't exist
      await expect(queue.fireRecurring(row('nonexistent'), null, active)).resolves.toBe(false);
      // Should not throw
    });

    it('fetchRecurringDue returns empty array when no jobs due', async () => {
      await queue.storeRecurring('r1', everyMinute, row('r1').raw!, 0);
      const { due } = await queue.fetchRecurringDue(0);
      expect(due.length).toBe(0);
    });

    it('throws when storeRecurring while not connected', async () => {
      const notConnectedQueue = new MemoryQueue();
      await expect(
        notConnectedQueue.storeRecurring('r1', everyMinute, row('r1').raw!, 0),
      ).rejects.toThrow('MemoryQueue is not connected');
    });

    it('throws when fetchRecurringDue while not connected', async () => {
      const notConnectedQueue = new MemoryQueue();
      await expect(notConnectedQueue.fetchRecurringDue(Date.now())).rejects.toThrow(
        'MemoryQueue is not connected',
      );
    });

    it('throws when fireRecurring while not connected', async () => {
      const notConnectedQueue = new MemoryQueue();
      await expect(notConnectedQueue.fireRecurring(row('r1'), null, active)).rejects.toThrow(
        'MemoryQueue is not connected',
      );
    });
  });

  describe('storage primitives reject while not connected', () => {
    it('throws when reserving while not connected', async () => {
      const notConnectedQueue = new MemoryQueue();
      await expect(notConnectedQueue.reserve('test', 1, 0)).rejects.toThrow(
        'MemoryQueue is not connected',
      );
    });

    it('throws when requeueing while not connected', async () => {
      const notConnectedQueue = new MemoryQueue();
      await expect(notConnectedQueue.requeue('test', 'job-1', 0, 2)).rejects.toThrow(
        'MemoryQueue is not connected',
      );
    });

    it('throws when dead-lettering while not connected', async () => {
      const notConnectedQueue = new MemoryQueue();
      await expect(notConnectedQueue.deadLetter('test', 'job-1', 0)).rejects.toThrow(
        'MemoryQueue is not connected',
      );
    });

    it('throws when reading dead letters while not connected', () => {
      const notConnectedQueue = new MemoryQueue();
      expect(() => notConnectedQueue.getDeadLetters('test')).toThrow(
        'MemoryQueue is not connected',
      );
    });

    it('reads of an unknown name answer empty and store nothing', async () => {
      const queue = new MemoryQueue({ now: () => 0 });
      await queue.connect();
      const stored = vi.spyOn(Map.prototype, 'set');
      try {
        expect(queue.getDeadLetters('unknown')).toEqual([]);
        expect(await queue.depths('unknown')).toMatchObject({ dead: 0, processing: 0 });
        expect(await queue.getJobRecord('unknown', 'id')).toBeNull();
        expect(stored).not.toHaveBeenCalled();
      } finally {
        stored.mockRestore();
      }
    });

    it('throws again after disconnect', async () => {
      const queue = new MemoryQueue();
      await queue.connect();
      await queue.disconnect();
      await expect(queue.reserve('test', 1, 0)).rejects.toThrow('MemoryQueue is not connected');
    });
  });
});
