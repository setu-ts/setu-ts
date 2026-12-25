/** Refusals of SQS and SNS targets the adapters cannot serve. Internal; never barrel-exported. */

/** What an error shows of a queue URL: its path, never its userinfo or query. */
export function queuePath(url: string): string {
  return URL.canParse(url) ? new URL(url).pathname : 'not a URL';
}

/** Whether a queue URL or topic ARN names a FIFO resource, whose names must end this way. */
export function isFifo(target: string): boolean {
  return target.endsWith('.fifo');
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
 * @throws {TypeError} When a name has no queue URL
 * @throws {RangeError} When two names share a URL, or a URL names a FIFO queue
 */
export function assertSqsLayout(
  queues: Readonly<Record<string, string | undefined>>,
  deadLetterQueues: Readonly<Record<string, string | false | undefined>>,
): void {
  const owners = new Map<string, string>();
  for (const [name, url] of Object.entries(queues)) {
    if (typeof url !== 'string') {
      throw new TypeError(`SQS queues[${JSON.stringify(name)}] is not a queue URL`);
    }
    refuseFifo('queues', name, url);
    const owner = owners.get(url);
    if (owner !== undefined) {
      throw new RangeError(
        `SQS queues: ${JSON.stringify(owner)} and ${JSON.stringify(name)} have the same queue ` +
          `URL (${queuePath(url)}). SQS cannot deliver by job name, so each would take the other's jobs; ` +
          'give each name its own queue',
      );
    }
    owners.set(url, name);
  }
  for (const [name, url] of Object.entries(deadLetterQueues)) {
    if (typeof url === 'string') refuseFifo('deadLetterQueues', name, url);
  }
}

function refuseFifo(option: string, name: string, url: string): void {
  if (!isFifo(url)) return;
  throw new RangeError(
    `SQS ${option}[${JSON.stringify(name)}] is a FIFO queue (${queuePath(url)}); only standard queues are ` +
      'supported, because FIFO queues refuse the per-message delays that delayed jobs and ' +
      'retries need',
  );
}
