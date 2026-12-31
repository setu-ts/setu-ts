/**
 * `AuthPlugin` drains account flows in `onShutdown` as well as `onStopping`.
 * The kernel runs `onStopping` BEFORE it drains in-flight requests
 * (application.ts: runStopping, then the request drain, then runShutdown), so
 * a flow a request starts after `onStopping` ran — and that is still pending
 * when `onShutdown` runs — was never awaited by shutdown. This test drives
 * exactly that ordering through a real kernel application: the request's
 * handler is held on a gate until `onStopping`'s drain has run, releases into
 * a delivery the test holds open, and shutdown must wait for it.
 *
 * Without the `onShutdown` line the flow is still pending when the request
 * drain finishes, nothing awaits it, and `stop()` resolves while the
 * delivery hangs — the `stopResolved` assertion below fails. With it, the
 * `onShutdown` drain awaits the delivery, so `stop()` stays pending until the
 * test releases the mailer.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IMailer, MailMessage, MailSendResult } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SessionPlugin } from '@setu-ts/session-plugin';
import { AuthPlugin } from '../../src/index.ts';
import { AccountFlowsService } from '../../src/accounts/account-flows.ts';
import {
  JWT_SECRET,
  MemoryDirectory,
  SESSION_SECRET,
  SIGNING_SECRET,
} from '../fixtures/account-app.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

/** A mailer that records every send and holds it on a deferred the test releases. */
class HoldingMailer implements IMailer {
  readonly sent: MailMessage[] = [];
  readonly templates: string[] = [];
  readonly #gate = Promise.withResolvers<void>();
  /**
   * The held sends' settlement — resolves when the test releases them.
   *
   * @returns The gate's promise
   */
  get released(): Promise<void> {
    return this.#gate.promise;
  }
  /** Releases every held send. */
  release(): void {
    this.#gate.resolve();
  }
  /** @inheritdoc */
  send(message: MailMessage): Promise<MailSendResult> {
    this.sent.push(message);
    return this.#gate.promise.then(() => ({ rejected: [] }));
  }
  /** @inheritdoc */
  sendTemplate(
    template: string,
    _envelope: Omit<MailMessage, 'html' | 'text'>,
    _data: Readonly<Record<string, unknown>>,
  ): Promise<MailSendResult> {
    this.templates.push(template);
    return this.#gate.promise.then(() => ({ rejected: [] }));
  }
}

describe('account-flows drain', () => {
  it('awaits a flow started after onStopping ran and still pending at onShutdown', async () => {
    const runtime = createFakeRuntime();
    const mailer = new HoldingMailer();
    const directory = new MemoryDirectory([
      {
        id: 'alice',
        email: 'alice@example.com',
        emailVerified: false,
        passwordHash: 'pbkdf2$old',
        sessionVersion: 1,
      },
    ]);
    const mailPlugin: IPlugin = {
      name: 'holding-mail',
      version: '1.0.0',
      provides: [CAPABILITIES.MAIL],
      register(ctx) {
        ctx.services.register(CAPABILITIES.MAIL, mailer);
      },
    };
    const app = createApplication({
      plugins: [
        RuntimePlugin({ platform: 'node', adapters: { node: () => runtime } }),
        SessionPlugin({ secret: SESSION_SECRET, store: 'memory' }),
        mailPlugin,
        AuthPlugin({
          jwt: { secret: JWT_SECRET },
          signedValues: { secret: SIGNING_SECRET },
          signIn: { providers: [], sessionStamp: (p) => directory.stamp(p.id) },
          accounts: {
            directory,
            passwordReset: { link: (t) => `https://app.test/reset?token=${t}` },
            emailVerification: { link: (t) => `https://app.test/verify?token=${t}` },
          },
        }),
      ],
    });

    // The handler is held on a gate until the test says so, so the flow
    // starts AFTER `onStopping` ran — the ordering the fix exists for.
    const handlerGate = Promise.withResolvers<void>();
    const handlerStarted = Promise.withResolvers<void>();
    app.router.post('/reset', async (ctx) => {
      handlerStarted.resolve();
      await handlerGate.promise;
      await ctx.services.get(CAPABILITIES.ACCOUNT_FLOWS).requestPasswordReset('alice@example.com');
      return ctx.response.json({ ok: true });
    });
    await app.start();

    // The real drain, counted: one per lifecycle phase that runs it.
    const drainSpy = vi.spyOn(AccountFlowsService.prototype, 'drain');
    let stopResolved = false;
    try {
      // The request is in flight — its handler has started and is gated —
      // BEFORE stop() runs, so the request drain waits for it.
      const request = app.fetch(new Request('http://test/reset', { method: 'POST' }));
      await handlerStarted.promise;
      const stopped = app.stop();
      void stopped.then(
        () => {
          stopResolved = true;
        },
        () => {
          stopResolved = true;
        },
      );

      // `onStopping` ran: its drain saw no pending flow (the handler is
      // still gated), so it returned at once.
      await vi.waitFor(() => expect(drainSpy).toHaveBeenCalledTimes(1));
      expect(stopResolved).toBe(false);

      // Release the handler: the flow starts NOW — after `onStopping` ran —
      // and its delivery reaches the held mailer.
      handlerGate.resolve();
      await request;
      await vi.waitFor(() => expect(mailer.sent).toHaveLength(1));

      // The delivery is pending and `onShutdown` must await it: shutdown
      // stays unsettled. Without the `onShutdown` drain, `stop()` resolved
      // after the request drain and this assertion fails.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(stopResolved).toBe(false);

      // Let the delivery settle; shutdown — which awaited it — finishes.
      mailer.release();
      await stopped;
      expect(stopResolved).toBe(true);
      // One drain per phase: `onStopping` (empty) and `onShutdown` (the flow).
      expect(drainSpy).toHaveBeenCalledTimes(2);
      expect(mailer.sent).toHaveLength(1);
    } finally {
      drainSpy.mockRestore();
      handlerGate.resolve();
      mailer.release();
    }
  });
});
