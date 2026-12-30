import type { ILogger } from '@setu-ts/common';
import { describeError } from '@setu-ts/common';

/** Logs a run of failed publishes as one line at its start and one at its end. */
export class PublishOutage {
  readonly #logger: ILogger | undefined;
  #failures = 0;

  constructor(logger?: ILogger) {
    this.#logger = logger;
  }

  /** Reports either a synchronous transport failure or a rejected publish. */
  async publish(room: string, send: () => Promise<void>): Promise<void> {
    try {
      await send();
    } catch (error) {
      this.#failed(room, error);
      return;
    }
    this.recovered();
  }

  #failed(room: string, error: unknown): void {
    if (this.#failures > 0) {
      this.#failures++;
      return;
    }
    try {
      this.#logger?.warn('websocket: backplane publish failed', {
        room,
        error: describeError(error),
      });
      this.#failures = 1;
    } catch {
      // The next failure can report the outage.
    }
  }

  /** Ends the run after a publish that succeeded by any way. */
  recovered(): void {
    const failures = this.#failures;
    if (failures === 0) return;
    this.#failures = 0;
    try {
      this.#logger?.info('websocket: backplane publish recovered', { failures });
    } catch {
      // The outage is already over.
    }
  }
}
