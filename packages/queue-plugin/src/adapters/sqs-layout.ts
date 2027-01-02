/** Refusals of SQS and SNS targets the adapters cannot serve. Internal; never barrel-exported. */

/** What an error shows of a queue URL: its path, never its userinfo or query. */
export function queuePath(url: string): string {
  const shown = withoutUserinfo(url);
  return URL.canParse(shown) ? new URL(shown).pathname : 'not a URL';
}

/**
 * A queue URL without its user name and password.
 *
 * The AWS SDK prints the whole URL when its host is not the region's own, and
 * connects to the host alone. Everything between the scheme and the last `@`
 * goes, rather than only what the URL parser calls userinfo: a password with an
 * unescaped `/`, `?` or `#` makes the text unparsable or puts its rest in the
 * path. A queue URL has no `@` of its own, since queue names cannot contain one.
 */
export function withoutUserinfo(url: string): string {
  return url.replace(/^(\s*[a-z][a-z\d+.-]*:\/\/)?.*@/is, '$1');
}

/** Whether a queue URL or topic ARN names a FIFO resource, whose names must end this way. */
export function isFifo(target: string): boolean {
  return target.endsWith('.fifo');
}

function queueIdentity(url: string): string {
  const address = withoutUserinfo(url);
  if (!URL.canParse(address)) return address;
  const parsed = new URL(address);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/u, '')}`;
}

/**
 * Checks the configured queues before anything is sent or received.
 *
 * SQS gives a message to whichever reader asks, so two names on one queue take
 * each other's jobs. Refused for an application that only adds jobs too: the
 * consumer of that queue would lose them.
 *
 * @param queues - Job name to queue URL
 * @param deadLetterQueues - Job name to target URL, or `false`; an unset one
 *   (an environment variable that is missing) is as if it were left out
 * @throws {TypeError} When a name has no queue URL, or a target is neither a URL
 *   nor `false`
 * @throws {RangeError} When two names share a URL, or a URL names a FIFO queue
 */
export function assertSqsLayout(
  queues: Readonly<Record<string, string | undefined>>,
  deadLetterQueues: Readonly<Record<string, string | false | undefined>>,
): void {
  const owners = new Map<string, string>();
  for (const [name, url] of Object.entries(queues)) {
    if (typeof url !== 'string' || url.trim() === '') {
      throw new TypeError(`SQS queues[${JSON.stringify(name)}] is not a queue URL`);
    }
    const identity = queueIdentity(url);
    refuseFifo('queues', name, url, identity);
    const owner = owners.get(identity);
    if (owner !== undefined) {
      throw new RangeError(
        `SQS queues: ${JSON.stringify(owner)} and ${JSON.stringify(name)} have the same queue ` +
          `URL (${queuePath(url)}). SQS cannot deliver by job name, so each would take the other's jobs; ` +
          'give each name its own queue',
      );
    }
    owners.set(identity, name);
  }
  for (const [name, url] of Object.entries(deadLetterQueues)) {
    if (url === undefined || url === false) continue;
    if (typeof url !== 'string' || url.trim() === '') {
      throw new TypeError(
        `SQS deadLetterQueues[${JSON.stringify(name)}] is not a queue URL or false`,
      );
    }
    refuseFifo('deadLetterQueues', name, url, queueIdentity(url));
  }
}

function refuseFifo(option: string, name: string, url: string, identity: string): void {
  if (!isFifo(identity)) return;
  throw new RangeError(
    `SQS ${option}[${JSON.stringify(name)}] is a FIFO queue (${queuePath(url)}); only standard queues are ` +
      'supported, because FIFO queues refuse the per-message delays that delayed jobs and ' +
      'retries need',
  );
}
