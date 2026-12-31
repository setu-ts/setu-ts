/**
 * The `IMailer` result contract: a mailer written as `Promise<void>` — before
 * `MailSendResult` existed — still implements `IMailer`, and a caller reads
 * the optional result with `?.`. No result means no information about refused
 * recipients, never that all were accepted.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { IMailer, MailMessage, MailSendResult } from '../../src/index.ts';

const MESSAGE: MailMessage = { to: 'to@x.test', subject: 's', text: 't' };
const ENVELOPE: Omit<MailMessage, 'html' | 'text'> = { to: 'to@x.test', subject: 's' };

/** A mailer written before `MailSendResult` existed: both methods answer void. */
class VoidMailer implements IMailer {
  send(_message: MailMessage): Promise<void> {
    return Promise.resolve();
  }
  sendTemplate(
    _template: string,
    _message: Omit<MailMessage, 'html' | 'text'>,
    _data: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    return Promise.resolve();
  }
}

/** A mailer that reports the precise result. */
class ResultMailer implements IMailer {
  send(_message: MailMessage): Promise<MailSendResult> {
    return Promise.resolve({ rejected: ['b@x.test'], messageId: '<m@x.test>' });
  }
  sendTemplate(
    _template: string,
    _message: Omit<MailMessage, 'html' | 'text'>,
    _data: Readonly<Record<string, unknown>>,
  ): Promise<MailSendResult> {
    return Promise.resolve({ rejected: [] });
  }
}

// Compile-time pins: the void mailer is assignable to IMailer, and the
// optional result reads with `?.` — both must keep compiling.
const voidMailer: IMailer = new VoidMailer();
const preciseMailer: IMailer = new ResultMailer();

describe('IMailer — the optional send result', () => {
  it('a Promise<void> mailer still implements IMailer; its result is no information', async () => {
    const result: MailSendResult | void = await voidMailer.send(MESSAGE);
    const rejected: readonly string[] | undefined = result?.rejected;
    expect(result).toBeUndefined();
    expect(rejected).toBeUndefined();

    const templated: MailSendResult | void = await voidMailer.sendTemplate('t', ENVELOPE, {});
    expect(templated).toBeUndefined();
    expect(templated?.rejected).toBeUndefined();
  });

  it('a precise mailer reports the refused recipients and the message id', async () => {
    const result = await preciseMailer.send(MESSAGE);
    expect(result?.rejected).toEqual(['b@x.test']);
    expect(result?.messageId).toBe('<m@x.test>');
    expect((await preciseMailer.sendTemplate('t', ENVELOPE, {}))?.rejected).toEqual([]);
  });
});
