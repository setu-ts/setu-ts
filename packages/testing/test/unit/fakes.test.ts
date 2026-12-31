import { DuplicateProcessorError } from '@setu-ts/common';
import type { IJob, MailSendResult } from '@setu-ts/common';
import { describe, expect, it, vi } from 'vitest';
import { fakeMailer } from '../../src/fakes/mailer.ts';
import { fakeNotifier } from '../../src/fakes/notifier.ts';
import { fakeQueue } from '../../src/fakes/queue.ts';

describe('recorded entries are copies of what each call received', () => {
  it('keeps one mail entry per send when the caller reuses and changes the message', async () => {
    const mail = fakeMailer();
    const message = { to: 'a@example.com', subject: 'Hi', text: 'one' };
    await mail.send(message);
    message.to = 'b@example.com';
    await mail.send(message);
    const data: Record<string, unknown> = { n: 1 };
    await mail.sendTemplate('welcome', { to: 'c@example.com' }, data);
    data['n'] = 2;
    expect(mail.sent.map((entry) => entry.message.to)).toEqual([
      'a@example.com',
      'b@example.com',
      'c@example.com',
    ]);
    const template = mail.sent[2];
    expect(template?.kind === 'template' ? template.data : undefined).toEqual({ n: 1 });
  });

  it('keeps each notification and its channel list as sent', async () => {
    const notifier = fakeNotifier();
    const channels = ['email'];
    const notice = { channels, to: { email: 'a@example.com' }, body: 'one' };
    await notifier.send(notice);
    channels.push('sms');
    notice.body = 'two';
    expect(notifier.sent[0]).toMatchObject({ body: 'one', channels: ['email'] });
  });

  it('settles the channels requested at call time, matching the recorded entry', async () => {
    const notifier = fakeNotifier();
    const channels = ['email'];
    const pending = notifier.sendSettled({ channels, to: { email: 'a@example.com' }, body: 'x' });
    channels[0] = 'sms';
    expect(await pending).toEqual([{ channel: 'email', ok: true }]);
    expect(notifier.sent[0]?.channels).toEqual(['email']);
  });

  it('records and delivers a payload as JSON, as the real queue stores it', async () => {
    const queue = fakeQueue();
    const payload = { orderId: 1 };
    const list = [1];
    const options = { priority: 1 };
    const mixed = { at: new Date(0), run: () => 1, nested: { n: 1 } };
    const delivered: unknown[] = [];
    queue.process('mixed', (job) => void delivered.push(job.data));
    await queue.add('object', payload, options);
    await queue.add('array', list);
    await queue.add('mixed', mixed);
    await queue.addRecurring('recurring', payload, { cron: '* * * * *' });
    payload.orderId = 2;
    list.push(2);
    mixed.nested.n = 2;
    options.priority = 5;
    const [object, array, stored, recurring] = queue.added;
    expect(object).toMatchObject({ data: { orderId: 1 }, options: { priority: 1 } });
    expect(array?.data).toEqual([1]);
    const text = { at: '1970-01-01T00:00:00.000Z', nested: { n: 1 } };
    expect(stored?.data).toEqual(text);
    await queue.runAll();
    expect(delivered).toEqual([text]);
    expect(delivered[0]).not.toBe(stored?.data);
    expect(recurring?.data).toEqual({ orderId: 1 });
  });

  it('refuses a payload JSON cannot write and records nothing', async () => {
    const queue = fakeQueue();
    for (const value of [undefined, () => 1, Symbol('x'), { toJSON: () => undefined }]) {
      await expect(queue.add('job', value)).rejects.toThrow(
        "queue-plugin: 'data' must be a value JSON can write",
      );
      await expect(
        queue.addRecurring('daily', value, { id: 'daily', cron: '0 0 * * *' }),
      ).rejects.toThrow("'data' must be a value JSON can write");
    }
    await expect(queue.add('job', 1n)).rejects.toThrow(TypeError);
    queue.assertNothingAdded();
    expect(await queue.listRecurring()).toEqual([]);
  });
});

describe('fakeMailer', () => {
  it('records direct and templated mail, and applies count and absence assertions', async () => {
    const mail = fakeMailer();
    const message = { to: 'reader@example.com', subject: 'Receipt', text: 'Paid' };
    const envelope = { to: message.to, subject: 'Welcome' };
    const data = { name: 'A & B' };
    mail.assertNothingSent();
    expect(() => mail.assertSent()).toThrow('at least once, matched 0. Recorded entries: []');

    await mail.send(message);
    await mail.sendTemplate('welcome-email', envelope, data);
    expect(mail.sent).toEqual([
      { kind: 'send', message },
      { kind: 'template', template: 'welcome-email', message: envelope, data },
    ]);

    mail.assertSent();
    mail.assertSent(undefined, 2);
    mail.assertSent((entry) => entry.kind === 'template', 1);
    mail.assertNotSent((entry) => entry.message.subject === 'Missing');
    expect(() => mail.assertSent(undefined, 1)).toThrow(/exactly 1.*Receipt.*welcome-email/);
    expect(() => mail.assertNotSent((entry) => entry.kind === 'send')).toThrow(
      /exactly 0.*Receipt.*welcome-email/,
    );
    expect(() => mail.assertNothingSent()).toThrow(/Receipt.*welcome-email/);

    mail.clear();
    expect(mail.sent).toEqual([]);
    mail.assertNothingSent();
  });

  it('resolves every send with the precise empty-refusal result', async () => {
    const mail = fakeMailer();
    // Compile-time pin: the fake reports the PRECISE result — assignable to
    // Promise<MailSendResult>, which IMailer's `| void` union would not be.
    const send: Promise<MailSendResult> = mail.send({ to: 'a@example.com', subject: 's' });
    const template: Promise<MailSendResult> = mail.sendTemplate(
      't',
      { to: 'a@example.com', subject: 's' },
      {},
    );
    expect(await send).toEqual({ rejected: [] });
    expect(await template).toEqual({ rejected: [] });
  });
});

describe('fakeNotifier', () => {
  it('records both entry points and returns one success per requested channel in order', async () => {
    const notifier = fakeNotifier();
    const notice = { channels: ['sms', 'unknown', 'sms'], to: { phone: '5550100' }, body: 'Ready' };
    const direct = { ...notice, body: 'Shipped' };
    notifier.assertNothingSent();
    expect(() => notifier.assertSent()).toThrow('at least once, matched 0. Recorded entries: []');

    await notifier.send(direct);
    expect(await notifier.sendSettled(notice)).toEqual([
      { channel: 'sms', ok: true },
      { channel: 'unknown', ok: true },
      { channel: 'sms', ok: true },
    ]);
    expect(notifier.sent).toEqual([direct, notice]);

    notifier.assertSent();
    notifier.assertSent((entry) => entry.body === 'Ready', 1);
    notifier.assertSent(undefined, 2);
    notifier.assertNotSent((entry) => entry.body === 'Missing');
    expect(() => notifier.assertSent(undefined, 1)).toThrow(/exactly 1.*Shipped.*Ready/);
    expect(() => notifier.assertNotSent((entry) => entry.body === 'Ready')).toThrow(
      /exactly 0.*Shipped.*Ready/,
    );
    expect(() => notifier.assertNothingSent()).toThrow(/Shipped.*Ready/);

    notifier.clear();
    expect(notifier.sent).toEqual([]);
    notifier.assertNothingSent();
  });
});

describe('fakeQueue', () => {
  it('records recurring registrations, replaces by id, and removes active schedules', async () => {
    const queue = fakeQueue();
    const cron = '* * * * *';
    await queue.addRecurring('initial', { private: true }, { id: 'z', cron });
    await queue.addRecurring('replacement', {}, { id: 'z', cron });
    await queue.addRecurring('first', {}, { cron });
    expect(queue.added).toHaveLength(3);
    expect(await queue.listRecurring()).toEqual([
      { id: 'first', name: 'first', cron, nextRunAt: new Date(0) },
      { id: 'z', name: 'replacement', cron, nextRunAt: new Date(0) },
    ]);
    await expect(queue.removeRecurring('z')).resolves.toBe(true);
    await expect(queue.removeRecurring('z')).resolves.toBe(false);
    expect(await queue.listRecurring()).toMatchObject([{ id: 'first' }]);
  });

  it('records job options and recurring schedules, and applies count and absence assertions', async () => {
    const queue = fakeQueue();
    const options = { delayMs: 5, priority: 8 };
    const schedule = { cron: '0 9 * * *' };
    queue.assertNothingAdded();
    expect(() => queue.assertAdded()).toThrow('at least once, matched 0. Recorded entries: []');

    const id = await queue.add('send-receipt', { order: 42 }, options);
    await queue.addRecurring('daily-report', { team: 2 }, schedule);
    expect(queue.added).toEqual([
      { kind: 'job', id, name: 'send-receipt', data: { order: 42 }, options },
      {
        kind: 'recurring',
        id: expect.any(String),
        name: 'daily-report',
        data: { team: 2 },
        options: schedule,
      },
    ]);
    queue.assertAdded();
    queue.assertAdded(undefined, 2);
    queue.assertAdded(
      (entry) => entry.kind === 'recurring' && entry.options.cron === schedule.cron,
      1,
    );
    queue.assertNotAdded((entry) => entry.name === 'missing');
    expect(() => queue.assertAdded(undefined, 1)).toThrow(/exactly 1.*send-receipt.*daily-report/);
    expect(() => queue.assertNotAdded((entry) => entry.kind === 'recurring')).toThrow(
      /exactly 0.*send-receipt.*daily-report/,
    );
    expect(() => queue.assertNothingAdded()).toThrow(/send-receipt.*daily-report/);

    queue.clear();
    expect(queue.added).toEqual([]);
    queue.assertNothingAdded();
    expect(await queue.getJob('send-receipt', id)).toBeNull();
  });

  it('awaits processors and callbacks, records each outcome, and leaves unhandled jobs waiting', async () => {
    let now = 10;
    const queue = fakeQueue(() => now);
    const events: string[] = [];
    const delivered: IJob[] = [];
    const observed: unknown[] = [];
    const failure = new TypeError('private processor message');
    const result = { sent: [true, 'yes', 1, null] };
    const progress = { stage: 'sent' };
    const headers = { traceparent: 'test-trace' };
    queue.process<{ order: number }>(
      'dispatch',
      async (job) => {
        delivered.push(job);
        events.push('processor');
        if (job.data.order === 1) throw failure;
        await job.updateProgress(progress);
        events.push('resolved');
        return result;
      },
      {
        async onProgress(job, value) {
          observed.push(job, value, await queue.getJob(job.name, job.id));
          events.push('progress');
          throw new Error('observer failure');
        },
        async onFailed(job, error) {
          observed.push(job, error, await queue.getJob(job.name, job.id));
          events.push('failed');
          throw new Error('observer failure');
        },
        async onCompleted(job, value) {
          observed.push(job, value, await queue.getJob(job.name, job.id));
          events.push('completed');
          throw new Error('observer failure');
        },
      },
    );
    const failed = await queue.add('dispatch', { order: 1 });
    const completed = await queue.add('dispatch', { order: 2 }, { headers });
    const pending = await queue.add('unhandled', {});
    await queue.addRecurring('daily', { report: true }, { cron: '0 9 * * *' });
    const recurring = queue.added[3]?.id ?? '';
    const daily = vi.fn();
    queue.process('daily', daily);
    expect(delivered).toEqual([]);
    expect(await queue.getJob('dispatch', completed)).toEqual({
      id: completed,
      name: 'dispatch',
      state: 'waiting',
      attempts: 0,
      enqueuedAt: new Date(10),
    });
    expect(await queue.getJob('wrong-name', completed)).toBeNull();
    expect(await queue.getJob('dispatch', 'unknown-id')).toBeNull();

    now = 20;
    await queue.runAll();
    await queue.runAll();
    expect(events).toEqual([
      'processor',
      'failed',
      'processor',
      'progress',
      'resolved',
      'completed',
    ]);
    expect(daily).toHaveBeenCalledTimes(1);
    expect(daily).toHaveBeenCalledWith(
      expect.objectContaining({ id: recurring, data: { report: true } }),
    );
    expect(await queue.getJob('daily', recurring)).toMatchObject({ state: 'completed' });
    expect(delivered[0]).not.toHaveProperty('headers');
    expect(delivered[1]).toMatchObject({
      id: completed,
      name: 'dispatch',
      attempts: 1,
      headers,
      signal: { aborted: false },
    });
    const failedRecord = await queue.getJob('dispatch', failed);
    expect(failedRecord).toEqual({
      id: failed,
      name: 'dispatch',
      state: 'failed',
      attempts: 1,
      failure: { name: 'TypeError' },
      enqueuedAt: new Date(10),
      finishedAt: new Date(20),
    });
    const completedRecord = await queue.getJob('dispatch', completed);
    expect(completedRecord).toEqual({
      id: completed,
      name: 'dispatch',
      state: 'completed',
      attempts: 1,
      result,
      progress,
      enqueuedAt: new Date(10),
      finishedAt: new Date(20),
    });
    expect(observed).toEqual([
      delivered[0],
      failure,
      expect.objectContaining({ state: 'active', attempts: 1 }),
      delivered[1],
      progress,
      expect.objectContaining({ state: 'active', progress }),
      delivered[1],
      result,
      completedRecord,
    ]);
    expect(observed[1]).toBe(failure);
    expect(observed[7]).toBe(result);
    await delivered[1]?.updateProgress(99);
    expect(await queue.getJob('dispatch', completed)).toBe(completedRecord);

    expect(await queue.getJob('unhandled', pending)).toMatchObject({
      state: 'waiting',
      attempts: 0,
    });
    const later = vi.fn();
    queue.process('unhandled', later);
    await queue.runAll();
    expect(later).toHaveBeenCalledTimes(1);
    expect(await queue.getJob('unhandled', pending)).toMatchObject({ state: 'completed' });

    queue.clear();
    expect(await queue.getJob('dispatch', failed)).toBeNull();
    expect(await queue.getJob('dispatch', completed)).toBeNull();
    expect(await queue.getJob('daily', recurring)).toBeNull();
    await queue.addRecurring('daily', {}, { cron: '0 9 * * *' });
    await queue.runAll();
    expect(daily).toHaveBeenCalledTimes(2);
  });

  it('does not deliver an active job twice, even across overlapping calls and a clear', async () => {
    const queue = fakeQueue();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const processor = vi.fn(async () => {
      started.resolve();
      await gate.promise;
    });
    queue.process('work', processor);
    const id = await queue.add('work', null);
    const first = queue.runAll();
    await started.promise;
    await queue.runAll();
    expect(processor).toHaveBeenCalledTimes(1);
    expect(await queue.getJob('work', id)).toMatchObject({ state: 'active' });

    queue.clear();
    const next = await queue.add('work', null);
    gate.resolve();
    await first;
    expect(await queue.getJob('work', id)).toBeNull();
    expect(await queue.getJob('work', next)).toMatchObject({ state: 'waiting' });
    await queue.runAll();
    expect(processor).toHaveBeenCalledTimes(2);
  });

  it('keeps raw resolved values in callbacks and stores only bounded JSON results', async () => {
    const cyclic = { self: {} };
    cyclic.self = cyclic;
    const unreadable = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('unreadable');
        },
      },
    );
    const invalid = [
      1n,
      new Date(0),
      { nested: undefined },
      -0,
      Infinity,
      cyclic,
      unreadable,
      'é'.repeat(33_000),
    ];
    const queue = fakeQueue();
    const completed = vi.fn();
    queue.process<number>('result', (job) => invalid[job.data], { onCompleted: completed });
    const ids = await Promise.all(invalid.map((_value, index) => queue.add('result', index)));
    const empty = await queue.add('result', invalid.length);
    await queue.runAll();
    const records = await Promise.all(ids.map((id) => queue.getJob('result', id)));
    for (const [index, record] of records.entries()) {
      expect(record).toMatchObject({
        state: 'completed',
        failure: { name: 'JobResultNotSerializableError' },
      });
      expect(record).not.toHaveProperty('result');
      expect(completed.mock.calls[index]?.[1]).toBe(invalid[index]);
    }
    expect(await queue.getJob('result', empty)).toMatchObject({ state: 'completed' });
    expect(await queue.getJob('result', empty)).not.toHaveProperty('failure');
  });

  it('sanitizes failed job records and forwards the original thrown value', async () => {
    const safe = new Error();
    safe.name = 'Service.Unavailable';
    const unsafe = new Error();
    unsafe.name = 'private value here';
    const unreadable = new Error();
    Object.defineProperty(unreadable, 'name', {
      get() {
        throw new Error('unreadable');
      },
    });
    const cases = [
      [safe, 'Service.Unavailable'],
      [unsafe, 'Error'],
      [unreadable, 'Error'],
      ['reason', 'string'],
    ] as const;
    const queue = fakeQueue();
    const failed = vi.fn();
    queue.process<number>(
      'fail',
      (job) => {
        throw cases[job.data]?.[0];
      },
      { onFailed: failed },
    );
    for (const [index, [error, name]] of cases.entries()) {
      const id = await queue.add('fail', index);
      await queue.runAll();
      expect(await queue.getJob('fail', id)).toMatchObject({ state: 'failed', failure: { name } });
      expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({ id }), error);
    }
  });

  it('accepts numeric progress and rejects invalid or oversized progress before notifying', async () => {
    const queue = fakeQueue();
    const observed: PromiseSettledResult<void>[] = [];
    const circular: { self?: object } = {};
    circular.self = circular;
    const invalid = [-1, 101, Infinity, { text: 'é'.repeat(2100) }] as const;
    const onProgress = vi.fn();
    queue.process(
      'progress',
      async (job) => {
        await job.updateProgress(42);
        observed.push(
          ...(await Promise.allSettled(invalid.map((value) => job.updateProgress(value)))),
        );
        // An untyped caller can deliver an array or a cyclic value despite the contract.
        observed.push(
          ...(await Promise.allSettled([
            Reflect.apply(job.updateProgress, job, [[]]),
            Reflect.apply(job.updateProgress, job, [circular]),
            // `toJSON` turns these into values that no job record can hold.
            Reflect.apply(job.updateProgress, job, [{ toJSON: () => 'half' }]),
            Reflect.apply(job.updateProgress, job, [{ toJSON: () => null }]),
            Reflect.apply(job.updateProgress, job, [{ toJSON: () => undefined }]),
            Reflect.apply(job.updateProgress, job, [{ toJSON: () => 101 }]),
          ])),
        );
      },
      { onProgress },
    );
    const id = await queue.add('progress', null);
    await queue.runAll();
    expect(observed).toEqual(
      Array.from({ length: 10 }, () => ({
        status: 'rejected',
        reason: expect.any(RangeError),
      })),
    );
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }), 42);
    expect(await queue.getJob('progress', id)).toMatchObject({ state: 'completed', progress: 42 });
  });
});

describe('fakeQueue processor registration', () => {
  it('refuses a second processor under one name, and the first still runs', async () => {
    const queue = fakeQueue();
    const ran: string[] = [];
    queue.process('work', () => {
      ran.push('first');
    });
    expect(() =>
      queue.process('work', () => {
        ran.push('second');
      }),
    ).toThrow(DuplicateProcessorError);
    expect(() => queue.process('work', () => {})).toThrow(/"work"/);
    await queue.add('work', {});
    await queue.runAll();
    expect(ran).toEqual(['first']);
  });

  it('keeps two different names apart, and registrations survive clear()', async () => {
    const queue = fakeQueue();
    const ran: string[] = [];
    queue.process('work', () => {
      ran.push('work');
    });
    queue.process('mail', () => {
      ran.push('mail');
    });
    queue.clear();
    await queue.add('work', {});
    await queue.add('mail', {});
    await queue.runAll();
    expect(ran.sort()).toEqual(['mail', 'work']);
  });

  it('refuses a progress value that is no number and no object with a RangeError', async () => {
    const queue = fakeQueue();
    const errors: unknown[] = [];
    queue.process('work', async (job) => {
      for (const value of [null, undefined, 'half', true]) {
        try {
          await job.updateProgress(value as never);
        } catch (error) {
          errors.push(error);
        }
      }
    });
    await queue.add('work', {});
    await queue.runAll();
    expect(errors).toHaveLength(4);
    for (const error of errors) expect(error).toBeInstanceOf(RangeError);
  });
});
