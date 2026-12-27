/** Shared real-Kafka setup: create test topics, then wait until every partition is served. */
import type { Admin } from 'kafkajs';

/** The `type`s a topic or partition that is still being served can answer with. */
const SERVING_ERROR_TYPES: ReadonlySet<string> = new Set([
  'UNKNOWN_TOPIC_OR_PARTITION',
  'LEADER_NOT_AVAILABLE',
  'NOT_LEADER_FOR_PARTITION',
]);

/** Stops the `cause` walk; a real serving answer never wraps deeper than this. */
const MAX_CAUSE_DEPTH = 10;

/**
 * Creates topics and waits until every partition is served. kafkajs's own
 * `waitForLeaders` retries only LEADER_NOT_AVAILABLE, while Kafka 4 (KRaft)
 * can briefly answer UNKNOWN_TOPIC_OR_PARTITION for a topic it just created,
 * and a freshly placed partition can answer NOT_LEADER_FOR_PARTITION to an
 * offsets request; the poll retries exactly those types instead of trusting
 * kafkajs's wait.
 */
export async function createServedTopics(
  admin: Pick<Admin, 'createTopics' | 'fetchTopicOffsets'>,
  topics: Parameters<Admin['createTopics']>[0]['topics'],
): Promise<void> {
  // kafkajs defaults `waitForLeaders` to true; the poll below replaces that wait.
  await admin.createTopics({ topics, waitForLeaders: false });
  for (const { topic } of topics) await fetchTopicOffsets(admin, topic);
}

/**
 * Waits for a fresh topic's leaders to serve offsets, retrying only the error
 * types it can still answer while it is being served and preserving every
 * other failure as-is.
 *
 * @param admin - The connected admin (only `fetchTopicOffsets` is used)
 * @param topic - The topic whose offsets must be served
 * @param timeoutMs - How long to keep asking. A request that is under way is not cut
 *   short, and kafkajs retries inside it for about 10 s, so a test allows more than both
 * @returns The served offsets
 * @throws When a non-serving error reaches the poll, that error, unchanged
 * @throws When the topic never serves, an {@linkcode Error} carrying the last
 * serving error as its `cause`
 */
export async function fetchTopicOffsets(
  admin: Pick<Admin, 'fetchTopicOffsets'>,
  topic: string,
  timeoutMs = 20_000,
): ReturnType<Admin['fetchTopicOffsets']> {
  const deadline = performance.now() + timeoutMs;
  // Every failing pass either rethrows a non-serving error, throws at the
  // deadline, or awaits one 100 ms pause on the same clock the deadline
  // reads, so the loop always ends.
  for (;;) {
    try {
      return await admin.fetchTopicOffsets(topic);
    } catch (error) {
      if (!isServingError(error)) throw error;
      if (performance.now() >= deadline) {
        throw new Error(`Kafka did not serve topic ${topic} within ${timeoutMs} ms`, {
          cause: error,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** Whether the error, or an error wrapped in its `cause` chain, answers a serving type. */
function isServingError(error: unknown): boolean {
  let current: unknown = error;
  let depth = 0;
  // The depth bound ends even a cyclic `cause` chain; a real serving answer
  // wraps at most one error deep.
  while (typeof current === 'object' && current !== null && depth < MAX_CAUSE_DEPTH) {
    if (
      'type' in current &&
      typeof current.type === 'string' &&
      SERVING_ERROR_TYPES.has(current.type)
    ) {
      return true;
    }
    if (!('cause' in current)) return false;
    current = current.cause;
    depth++;
  }
  return false;
}
