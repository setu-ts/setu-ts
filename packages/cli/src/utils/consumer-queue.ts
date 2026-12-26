/**
 * The consumer-group name a generated subscription or responder reads under.
 *
 * One name has to be legal on every broker the CLI scaffolds, because a project
 * changes broker without its handlers being generated again.
 *
 * @module
 */
import { createHash } from 'node:crypto';

/** Service Bus's bound on a subscription name, the shortest of the brokers'. */
const MAX_LENGTH = 50;
/** What a shortened service part keeps before the handler's own name is cut. */
const MIN_SERVICE = 8;
const HASH_LENGTH = 8;

/**
 * Builds the queue name: `<service>.<name>`, with `.rpc` after it for a responder.
 *
 * The service part is changed only where a broker would refuse it: a character
 * outside letters, digits, `-` and `_` becomes `-`, a part that starts with
 * something other than a letter, or with `goog`, or that is `amq`, gets the prefix
 * `svc-`, and a name over 50 characters is cut, the service part first. A changed
 * name also carries a hash of the original, so two services never become one.
 *
 * @param service - The service's name, as its workspace or package manifest gives it
 * @param name - The handler's kebab-case name
 * @param kind - What the queue feeds; the two kinds never share one
 * @returns The queue name
 */
export function consumerQueue(
  service: string,
  name: string,
  kind: 'subscription' | 'responder',
): string {
  const suffix = kind === 'responder' ? '.rpc' : '';
  let part = service.replace(/[^A-Za-z0-9_-]/g, '-');
  if (!/^[A-Za-z]/.test(part) || /^goog/i.test(part) || part === 'amq') part = `svc-${part}`;
  const plain = `${part}.${name}${suffix}`;
  if (part === service && plain.length <= MAX_LENGTH) return plain;
  const hash = createHash('sha256')
    .update(`${service}\0${name}${suffix}`)
    .digest('hex')
    .slice(0, HASH_LENGTH);
  const cut = (text: string, length: number): string =>
    text.slice(0, Math.max(0, length)).replace(/[-_]+$/, '');
  const fixed = HASH_LENGTH + 2 + suffix.length;
  part = cut(part, Math.max(MIN_SERVICE, MAX_LENGTH - fixed - name.length));
  return `${part}-${hash}.${cut(name, MAX_LENGTH - fixed - part.length)}${suffix}`;
}
