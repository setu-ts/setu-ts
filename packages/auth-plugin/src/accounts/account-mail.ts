/**
 * Mail for the account flows: a named template, or a built-in body.
 *
 * @module
 */
import type { IMailer } from '@setu-ts/common';
import type { AccountMailOptions } from '../interfaces/index.ts';

/** Which flow a mail belongs to. */
export type AccountMailKind = 'password-reset' | 'email-verification';

/** Default subject lines. */
const SUBJECTS: Readonly<Record<AccountMailKind, string>> = {
  'password-reset': 'Reset your password',
  'email-verification': 'Verify your email address',
};

/** The sentence that introduces the link. */
const LEADS: Readonly<Record<AccountMailKind, string>> = {
  'password-reset': 'Use this link to choose a new password:',
  'email-verification': 'Use this link to verify your email address:',
};

/** The sentence after the link. */
const TAILS: Readonly<Record<AccountMailKind, string>> = {
  'password-reset': 'If you did not ask to reset your password, ignore this message.',
  'email-verification': 'If you did not create an account, ignore this message.',
};

/**
 * Escapes text for an HTML text node or a double-quoted attribute.
 *
 * @param value - The text
 * @returns The escaped text
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sends one flow's mail.
 *
 * @param mailer - The mailer
 * @param kind - The flow
 * @param to - The recipient
 * @param link - The link carrying the token
 * @param expiresAt - When the token expires (ms since epoch)
 * @param options - Template, subject and sender
 * @returns Nothing
 * @throws Whatever the mailer throws
 */
export async function sendAccountMail(
  mailer: IMailer,
  kind: AccountMailKind,
  to: string,
  link: string,
  expiresAt: number,
  options: AccountMailOptions | undefined,
): Promise<void> {
  const subject = options?.subject ?? SUBJECTS[kind];
  const envelope = {
    to,
    subject,
    ...(options?.from === undefined ? {} : { from: options.from }),
  };
  const expires = new Date(expiresAt).toISOString();
  if (options?.template !== undefined) {
    await mailer.sendTemplate(options.template, envelope, { link, expiresAt: expires });
    return;
  }
  const text = `${LEADS[kind]}\n\n${link}\n\nThe link expires at ${expires}.\n\n${TAILS[kind]}\n`;
  const href = escapeHtml(link);
  const html =
    `<p>${escapeHtml(LEADS[kind])}</p>\n<p><a href="${href}">${href}</a></p>\n` +
    `<p>The link expires at ${escapeHtml(expires)}.</p>\n<p>${escapeHtml(TAILS[kind])}</p>\n`;
  await mailer.send({ ...envelope, text, html });
}
