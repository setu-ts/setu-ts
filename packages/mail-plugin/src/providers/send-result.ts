/**
 * The one reader every provider's answer goes through to become a
 * `MailSendResult`, shared with `MailService`'s dispatch so the capability
 * cannot disagree with itself about what an answer may carry.
 *
 * @module
 */
import type { MailSendResult } from '@setu-ts/common';

/**
 * Reads a backend's answer as a {@linkcode MailSendResult}: `rejected`
 * becomes a frozen copy of the answer's string entries, and `messageId` is
 * kept only when the answer carries a non-empty string. An answer of any
 * other shape — `undefined`, `null`, something else an injected transport or
 * client produced — reports an empty refusal list and no id.
 *
 * @param answer - The raw answer of a provider's send
 * @returns The normalised send result
 * @since 0.15.0
 */
export function readSendResult(answer: unknown): MailSendResult {
  const record =
    typeof answer === 'object' && answer !== null
      ? (answer as { readonly rejected?: unknown; readonly messageId?: unknown })
      : undefined;
  const rawRejected: unknown = record?.rejected;
  const list: readonly unknown[] = Array.isArray(rawRejected) ? rawRejected : [];
  const rejected = Object.freeze(
    list.filter((entry): entry is string => typeof entry === 'string'),
  );
  const messageId = record?.messageId;
  return {
    rejected,
    ...(typeof messageId === 'string' && messageId !== '' ? { messageId } : {}),
  };
}
