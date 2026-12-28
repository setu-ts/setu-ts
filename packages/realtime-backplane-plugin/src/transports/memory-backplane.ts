/**
 * In-process backplane transport.
 *
 * @module
 * @since 0.2.0
 */

import type {
  IRealtimeBackplane,
  IRealtimeHandlerErrorReporter,
  RealtimeFrame,
  RealtimeFrameHandler,
} from '@setu-ts/common';
import { dispatchRealtimeFrame } from '@setu-ts/common';
import { checks } from '../options.ts';
import { realtimeObserverOf } from '../diagnostics/realtime-observations.ts';
import { createTransportHandlerReporter } from './handler-errors.ts';
import { isRealtimeFrame } from './messaging-backplane.ts';

/**
 * A process-wide bus. Named buses stay isolated from one another, so
 * concurrent tests (and two independent applications hosted in one process) do
 * not bleed into each other.
 */
const BUSES = new Map<string, Set<MemoryBackplane>>();

/**
 * A real single-process backplane.
 *
 * This is the default transport, and deliberately not a no-op: an application
 * that registers the plugin without configuring a transport gets working
 * fan-out between backplanes in the same process. What it does not do is
 * cross a process boundary — for that, configure `'messaging'` or `'redis'`.
 *
 * @example
 * ```typescript
 * const a = new MemoryBackplane('node-a');
 * const b = new MemoryBackplane('node-b');
 * await a.connect();
 * await b.connect();
 * await b.subscribe((frame) => console.log(frame.name));
 * await a.publish({ kind: 'ws-room', origin: a.origin, name: 'lobby', data: 'hi' });
 * ```
 * @since 0.2.0
 */
export class MemoryBackplane implements IRealtimeBackplane {
  readonly origin: string;
  readonly #bus: string;
  readonly #handlers = new Set<RealtimeFrameHandler>();
  #connected = false;
  /**
   * The most recent 100 subscriber throws and rejections, oldest first.
   * Retained with or without an application reporter, so directly constructed
   * transports still expose consumer failures while fan-out continues.
   */
  readonly #handlerErrors: Error[] = [];
  readonly #handlerReporter: IRealtimeHandlerErrorReporter;

  /**
   * @param origin - This instance's identity
   * @param bus - The process-wide bus name to join
   * @param reporter - Optional subscriber failure and recovery sink; history is always retained
   * @throws {TypeError} When `origin` or `bus` is blank or no text
   */
  constructor(origin: string, bus = 'default', reporter?: IRealtimeHandlerErrorReporter) {
    this.origin = checks.required.text('origin', origin);
    this.#bus = checks.required.text('bus', bus);
    this.#handlerReporter = createTransportHandlerReporter(this.#handlerErrors, reporter);
  }

  /** The most recent 100 errors thrown by subscribers during delivery, oldest first. */
  get handlerErrors(): readonly Error[] {
    return this.#handlerErrors;
  }

  /**
   * M70c: a real single-process bus has no backend to be unreachable, so it is
   * always reachable. There is no external dependency whose outage could make
   * this transport `down` (M47).
   *
   * @returns `true`
   * @since 0.2.0
   */
  isHealthy(): Promise<boolean> {
    return Promise.resolve(true);
  }

  connect(): Promise<void> {
    if (this.#connected) {
      return Promise.resolve();
    }
    this.#connected = true;
    let members = BUSES.get(this.#bus);
    if (members === undefined) {
      members = new Set<MemoryBackplane>();
      BUSES.set(this.#bus, members);
    }
    members.add(this);
    return Promise.resolve();
  }

  publish(frame: RealtimeFrame): Promise<void> {
    // M98l: counted as `backplane-publish` when observed. Only the settlement
    // is recorded; the frame is never read.
    const observer = realtimeObserverOf(this);
    return observer === undefined
      ? this.#publish(frame)
      : observer.observePublish(() => this.#publish(frame));
  }

  /** The publication itself: delivered to every other member of the bus. */
  #publish(frame: RealtimeFrame): Promise<void> {
    const members = BUSES.get(this.#bus);
    if (members === undefined) {
      return Promise.resolve();
    }
    for (const member of members) {
      // A local broadcast has already reached local members directly, so the
      // publisher never redelivers to itself.
      if (member === this) {
        continue;
      }
      member.#deliver(frame);
    }
    return Promise.resolve();
  }

  subscribe(handler: RealtimeFrameHandler): Promise<() => void> {
    this.#handlers.add(handler);
    return Promise.resolve(() => {
      this.#handlers.delete(handler);
    });
  }

  close(): Promise<void> {
    this.#handlers.clear();
    this.#connected = false;
    const members = BUSES.get(this.#bus);
    if (members !== undefined) {
      members.delete(this);
      if (members.size === 0) {
        // Reclaimed so an unbounded key space of test bus names cannot leak.
        BUSES.delete(this.#bus);
      }
    }
    return Promise.resolve();
  }

  /**
   * Hands a frame to this instance's handlers, dropping any that carries this
   * instance's own origin or is not a well-formed frame (no `origin`, say), as
   * the Redis, messaging and Durable Object transports do.
   *
   * @param frame - The arriving frame
   */
  #deliver(frame: RealtimeFrame): void {
    if (!isRealtimeFrame(frame) || frame.origin === this.origin) {
      return;
    }
    const delivered = dispatchRealtimeFrame(this.#handlers, frame, this.#handlerReporter);
    // M98l: counted only after the own-origin filter admitted the frame.
    realtimeObserverOf(this)?.observe('backplane-receive', delivered);
  }
}
