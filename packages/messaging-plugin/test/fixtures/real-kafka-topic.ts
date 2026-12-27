/** A real Kafka topic for one test, in a package that has no kafkajs itself. */
import { Kafka, logLevel } from 'kafkajs';
import { createServedTopics } from './kafka-topics.ts';

/**
 * Creates a topic and waits until its partitions have leaders.
 *
 * @returns Deletes the topic again
 */
export async function realKafkaTopic(
  brokers: string[],
  topic: string,
  partitions: number,
): Promise<() => Promise<void>> {
  const admin = new Kafka({ brokers, logLevel: logLevel.NOTHING }).admin();
  await admin.connect();
  try {
    await createServedTopics(admin, [{ topic, numPartitions: partitions, replicationFactor: 1 }]);
  } catch (error) {
    await admin.disconnect();
    throw error;
  }
  return async () => {
    await admin.deleteTopics({ topics: [topic] });
    await admin.disconnect();
  };
}
