/**
 * A {@linkcode MailProvider} test double that records every message it is
 * handed, in order, and can be made to fail on demand. It honours the real
 * provider contract: `send` resolves on success and rejects with the injected
 * error otherwise, and nothing is recorded when it rejects.
 *
 * @module
 */
import type { MailSendResult } from '@setu-ts/common';
import type { MailProvider, OutgoingMail } from '../../src/interfaces/index.ts';

/** What a {@linkcode RecordingMailProvider} should do, beyond recording. */
export interface RecordingMailProviderOptions {
  /** When set, every `send` rejects with this error instead of recording. */
  readonly failWith?: Error;
  /** When set, each `send` pushes this marker before recording, for ordering tests. */
  readonly timelineMarker?: string;
  /** Shared timeline the provider and listeners both write markers to. */
  readonly timeline?: string[];
}

/** Records sends, optionally fails, optionally marks a shared timeline. */
export class RecordingMailProvider implements MailProvider {
  /** Every message accepted by `send`, in order. */
  readonly sent: OutgoingMail[] = [];
  readonly #failWith: Error | undefined;
  readonly #timelineMarker: string | undefined;
  readonly #timeline: string[] | undefined;

  /**
   * @param options - Failure, timeline-marker and timeline injection
   */
  constructor(options?: RecordingMailProviderOptions) {
    this.#failWith = options?.failWith;
    this.#timelineMarker = options?.timelineMarker;
    this.#timeline = options?.timeline;
  }

  connect(): Promise<void> {
    return Promise.resolve();
  }
  disconnect(): Promise<void> {
    return Promise.resolve();
  }
  isReady(): boolean {
    return true;
  }
  send(message: OutgoingMail): Promise<MailSendResult> {
    if (this.#failWith !== undefined) {
      return Promise.reject(this.#failWith);
    }
    if (this.#timeline !== undefined && this.#timelineMarker !== undefined) {
      this.#timeline.push(this.#timelineMarker);
    }
    this.sent.push(message);
    return Promise.resolve({ rejected: [] });
  }
}
