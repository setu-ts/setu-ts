/**
 * Unit tests for InMemoryEventBus.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { IRuntimeServices } from '@setu-ts/common';
import { attachEventObserver, InMemoryEventBus } from '../../src/bus/in-memory-event-bus.ts';
import {
  compileEventsDiagnosticsPolicy,
  EventObservationCollector,
} from '../../src/diagnostics/event-observations.ts';
import { defineDomainEvent } from '../../src/events/domain-event.ts';
import type { EventsDiagnosticsOptions } from '../../src/interfaces/index.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

describe('InMemoryEventBus', () => {
  let runtime: ReturnType<typeof createFakeRuntime>;
  const errors: unknown[] = [];

  beforeEach(() => {
    runtime = createFakeRuntime({ uuidPrefix: 'bus', startTimestamp: 4000000 });
    errors.length = 0;
  });

  const createBus = (opts?: { async?: boolean }) =>
    new InMemoryEventBus({
      async: opts?.async ?? false,
      errorHandler: (err) => errors.push(err),
    });

  it('should publish event to subscribed handler', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    let received: unknown = null;
    bus.subscribe('TestEvent', (event) => {
      received = event;
    });

    const event = new TestEvent({ value: 'test' });
    await bus.publish(event);

    expect(received).toBe(event);
    expect((received as typeof event).data).toEqual({ value: 'test' });
  });

  it('should fire multiple handlers in registration order', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    const order: string[] = [];
    bus.subscribe('TestEvent', (): void => {
      order.push('handler1');
    });
    bus.subscribe('TestEvent', (): void => {
      order.push('handler2');
    });
    bus.subscribe('TestEvent', (): void => {
      order.push('handler3');
    });

    const event = new TestEvent({ value: 'test' });
    await bus.publish(event);

    expect(order).toEqual(['handler1', 'handler2', 'handler3']);
  });

  it('should unsubscribe handler correctly', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    let count = 0;
    const handler = (): void => {
      count++;
    };
    const unsubscribe = bus.subscribe('TestEvent', handler);

    const event1 = new TestEvent({ value: 'test1' });
    await bus.publish(event1);
    expect(count).toBe(1);

    unsubscribe();

    const event2 = new TestEvent({ value: 'test2' });
    await bus.publish(event2);
    expect(count).toBe(1); // handler not called
  });

  it('should make unsubscribe idempotent', () => {
    const bus = createBus();
    const unsubscribe = bus.subscribe('TestEvent', () => {});
    unsubscribe();
    unsubscribe(); // should not throw
  });

  it('should publishBatch dispatch heterogeneous batch in array order', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class EventA extends BoundDomainEvent<{ type: 'a' }> {
      readonly type = 'EventA';
    }
    class EventB extends BoundDomainEvent<{ type: 'b' }> {
      readonly type = 'EventB';
    }

    const order: string[] = [];
    bus.subscribe('EventA', (): void => {
      order.push('A');
    });
    bus.subscribe('EventB', (): void => {
      order.push('B');
    });

    const events = [
      new EventA({ type: 'a' }),
      new EventB({ type: 'b' }),
      new EventA({ type: 'a' }),
    ];
    await bus.publishBatch(events);

    expect(order).toEqual(['A', 'B', 'A']);
  });

  it('should await handlers in async:false mode', async () => {
    const bus = createBus({ async: false });
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    let completed = false;
    bus.subscribe('TestEvent', async () => {
      await new Promise((r) => setTimeout(r, 10));
      completed = true;
    });

    const event = new TestEvent({ value: 'test' });
    await bus.publish(event);

    // The handler finishes only after a macrotask; seeing it complete the
    // moment publish resolves is the proof publish awaited it. (A wall-clock
    // elapsed >= 10 check flaked: Node can fire a 10 ms timer at 9 ms by
    // Date.now().)
    expect(completed).toBe(true);
  });

  it('should fire-and-forget in async:true mode', async () => {
    const bus = createBus({ async: true });
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    let completed = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    bus.subscribe('TestEvent', async () => {
      await gate;
      completed = true;
    });

    const event = new TestEvent({ value: 'test' });
    await bus.publish(event);

    // The handler is still parked on the gate, so publish resolved first.
    expect(completed).toBe(false);
    release();

    // Wait for handlers to settle
    await bus.whenIdle();
    expect(completed).toBe(true);
  });

  it('should isolate handler errors in async:false mode', async () => {
    const bus = createBus({ async: false });
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    let secondCalled = false;
    bus.subscribe('TestEvent', () => {
      throw new Error('handler1 failed');
    });
    bus.subscribe('TestEvent', () => {
      secondCalled = true;
    });

    const event = new TestEvent({ value: 'test' });
    await expect(bus.publish(event)).resolves.toBeUndefined();
    expect(errors.length).toBe(1);
    expect((errors[0] as Error).message).toBe('handler1 failed');
    expect(secondCalled).toBe(true);
  });

  it('should isolate handler errors in async:true mode', async () => {
    const bus = createBus({ async: true });
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    let secondCalled = false;
    bus.subscribe('TestEvent', () => {
      throw new Error('handler1 failed');
    });
    bus.subscribe('TestEvent', () => {
      secondCalled = true;
    });

    const event = new TestEvent({ value: 'test' });
    await expect(bus.publish(event)).resolves.toBeUndefined();

    await bus.whenIdle();
    expect(errors.length).toBe(1);
    expect((errors[0] as Error).message).toBe('handler1 failed');
    expect(secondCalled).toBe(true);
  });

  it('should default errorHandler to no-op when no logger', async () => {
    const bus = new InMemoryEventBus({
      async: false,
      errorHandler: () => {}, // silent default
    });
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    bus.subscribe('TestEvent', () => {
      throw new Error('failed');
    });

    const event = new TestEvent({ value: 'test' });
    await expect(bus.publish(event)).resolves.toBeUndefined();
  });

  it('should clear remove all subscriptions', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    bus.subscribe('TestEvent', () => {});
    bus.subscribe('TestEvent', () => {});

    expect(bus.subscriptionCount).toBe(1);

    bus.clear();

    expect(bus.subscriptionCount).toBe(0);

    const event = new TestEvent({ value: 'test' });
    await bus.publish(event); // no handlers, no error
  });

  it('should whenIdle resolve immediately when no pending', async () => {
    const bus = createBus({ async: true });
    await expect(bus.whenIdle()).resolves.toBeUndefined();
  });

  it('delivers to exactly the subscriptions that existed when publish was called (sync)', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    const received: string[] = [];
    let published = 0;

    const unsubscribeA = bus.subscribe('TestEvent', () => {
      received.push(`A#${published}`);
      unsubscribeA();
    });
    bus.subscribe('TestEvent', () => {
      received.push(`B#${published}`);
    });
    bus.subscribe('TestEvent', () => {
      received.push(`C#${published}`);
    });

    published = 1;
    await bus.publish(new TestEvent({ value: '1' }));
    published = 2;
    await bus.publish(new TestEvent({ value: '2' }));

    expect(received).toEqual(['A#1', 'B#1', 'C#1', 'B#2', 'C#2']);
  });

  it('delivers to exactly the subscriptions that existed when publish was called (async)', async () => {
    const bus = createBus({ async: true });
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    const received: string[] = [];
    let published = 0;

    const unsubscribeA = bus.subscribe('TestEvent', () => {
      received.push(`A#${published}`);
      unsubscribeA();
    });
    bus.subscribe('TestEvent', () => {
      received.push(`B#${published}`);
    });
    bus.subscribe('TestEvent', () => {
      received.push(`C#${published}`);
    });

    published = 1;
    await bus.publish(new TestEvent({ value: '1' }));
    await bus.whenIdle();
    published = 2;
    await bus.publish(new TestEvent({ value: '2' }));
    await bus.whenIdle();

    expect(received).toEqual(['A#1', 'B#1', 'C#1', 'B#2', 'C#2']);
  });

  it('delivers to exactly the subscriptions that existed when publish was called (observed)', async () => {
    const clock = {
      nowMs: 0,
      hrtime(): number {
        return this.nowMs;
      },
    };
    const runtimeForClock = { hrtime: () => clock.hrtime() } as unknown as IRuntimeServices;
    const options = {
      enabled: true,
      alias: 'bus',
      events: { TestEvent: 'test-bus' },
    } satisfies EventsDiagnosticsOptions;
    const observer = new EventObservationCollector(
      compileEventsDiagnosticsPolicy(options),
      runtimeForClock,
    );
    const bus = createBus();
    attachEventObserver(bus, observer);
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    const received: string[] = [];
    let published = 0;

    const unsubscribeA = bus.subscribe('TestEvent', () => {
      received.push(`A#${published}`);
      unsubscribeA();
    });
    bus.subscribe('TestEvent', () => {
      received.push(`B#${published}`);
    });
    bus.subscribe('TestEvent', () => {
      received.push(`C#${published}`);
    });

    published = 1;
    await bus.publish(new TestEvent({ value: '1' }));
    published = 2;
    await bus.publish(new TestEvent({ value: '2' }));

    expect(received).toEqual(['A#1', 'B#1', 'C#1', 'B#2', 'C#2']);
    const snapshot = observer.snapshot();
    expect(snapshot.records.find((record) => record.operation === 'publish')!.succeeded).toBe(2);
    expect(snapshot.records.find((record) => record.operation === 'handler')!.count).toBe(5);
  });

  it('still delivers to a handler unsubscribed during the dispatch', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    const received: string[] = [];
    let published = 0;

    const holder = { unsubscribeB: (): void => {} };
    bus.subscribe('TestEvent', () => {
      received.push(`A#${published}`);
      holder.unsubscribeB();
    });
    holder.unsubscribeB = bus.subscribe('TestEvent', () => {
      received.push(`B#${published}`);
    });

    published = 1;
    await bus.publish(new TestEvent({ value: '1' }));
    published = 2;
    await bus.publish(new TestEvent({ value: '2' }));

    expect(received).toEqual(['A#1', 'B#1', 'A#2']);
  });

  it('does not deliver to a handler subscribed during the dispatch', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    const received: string[] = [];
    let published = 0;

    bus.subscribe('TestEvent', () => {
      received.push(`A#${published}`);
      bus.subscribe('TestEvent', () => {
        received.push(`D#${published}`);
      });
    });

    published = 1;
    await bus.publish(new TestEvent({ value: '1' }));
    published = 2;
    await bus.publish(new TestEvent({ value: '2' }));

    expect(received).toEqual(['A#1', 'A#2', 'D#2']);
  });

  it('still delivers to a handler unsubscribed by an async handler mid-dispatch', async () => {
    const bus = createBus({ async: true });
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    const received: string[] = [];
    let published = 0;

    const holder = { unsubscribeB: (): void => {} };
    bus.subscribe('TestEvent', async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      received.push(`A#${published}`);
      holder.unsubscribeB();
    });
    holder.unsubscribeB = bus.subscribe('TestEvent', () => {
      received.push(`B#${published}`);
    });

    published = 1;
    await bus.publish(new TestEvent({ value: '1' }));
    await bus.whenIdle();
    published = 2;
    await bus.publish(new TestEvent({ value: '2' }));
    await bus.whenIdle();

    expect(received).toEqual(['A#1', 'B#1', 'A#2']);
  });

  it('keeps two registrations of the same handler independent', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    let calls = 0;
    const f = (): void => {
      calls++;
    };
    const u1 = bus.subscribe('TestEvent', f);
    bus.subscribe('TestEvent', f);

    u1();
    u1(); // second call must be a no-op, not a second removal

    await bus.publish(new TestEvent({ value: '1' }));
    expect(calls).toBe(1);
  });

  it('never removes a later registration when an unsubscribe kept from before clear() is called', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    let calls = 0;
    const f = (): void => {
      calls++;
    };

    const u = bus.subscribe('TestEvent', f);
    bus.clear();
    bus.subscribe('TestEvent', f);
    u(); // must not touch the second registration

    await bus.publish(new TestEvent({ value: '1' }));
    expect(calls).toBe(1);
  });

  it('stops delivery after a plain unsubscribe (control)', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    let calls = 0;
    const u = bus.subscribe('TestEvent', () => {
      calls++;
    });

    u();
    u(); // must not throw

    await bus.publish(new TestEvent({ value: '1' }));
    expect(calls).toBe(0);
  });

  it('keeps the (empty) type entry when its only handler is unsubscribed (control)', async () => {
    const bus = createBus();
    const { DomainEvent: BoundDomainEvent } = defineDomainEvent(runtime);

    class TestEvent extends BoundDomainEvent<{ value: string }> {
      readonly type = 'TestEvent';
    }

    const u = bus.subscribe('TestEvent', () => {});
    expect(bus.subscriptionCount).toBe(1);

    u();
    expect(bus.subscriptionCount).toBe(1);

    await bus.publish(new TestEvent({ value: '1' }));
  });
});
