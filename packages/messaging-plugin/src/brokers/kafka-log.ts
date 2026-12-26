/**
 * Sends kafkajs's own warnings and errors to the application's log.
 *
 * @module
 */
import type { GuardedLogger } from './broker-logger.ts';
import { describeError } from './describe-error.ts';

/** One entry as kafkajs hands it to a `logCreator`; read defensively. */
interface KafkaLogEntry {
  readonly namespace?: unknown;
  readonly level?: unknown;
  readonly log?: { readonly message?: unknown; readonly broker?: unknown };
}

/** kafkajs's `logLevel.WARN`; a lower number is more severe. */
const WARN = 2;

/** Advice printed at every start about a default this broker relies on. */
const PARTITIONER_NOTICE = 'KafkaJS v2.0.0 switched default partitioner';

/**
 * Builds the `logCreator` of a kafkajs client.
 *
 * Only the namespace, kafkajs's message and the broker address are written:
 * an entry's other fields can carry whole errors and message contents.
 *
 * @param logger - The application's logger
 * @returns The function kafkajs calls once per client
 */
export function kafkaLogCreator(logger: GuardedLogger): () => (entry: KafkaLogEntry) => void {
  return () => (entry) => {
    const { namespace, level, log } = entry;
    if (typeof level !== 'number' || level > WARN || typeof log?.message !== 'string') return;
    if (log.message.startsWith(PARTITIONER_NOTICE)) return;
    const source =
      typeof namespace === 'string' && namespace !== '' ? `kafkajs ${namespace}` : 'kafkajs';
    const broker = typeof log.broker === 'string' ? ` (broker ${log.broker})` : '';
    const line = new Error(`${log.message}${broker}`);
    line.name = source;
    logger.warn(describeError(line));
  };
}
