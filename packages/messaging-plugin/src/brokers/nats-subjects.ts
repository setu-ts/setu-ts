/**
 * The subject spaces the framework keeps for itself inside a JetStream stream:
 * delayed messages and dead letters.
 *
 * @module
 */

/** A subject space of one stream. */
interface SubjectSpace {
  /** What the stream has to capture. */
  readonly wildcard: string;
  /** Builds the subject of one message from the application's and an id. */
  readonly subject: (topic: string, id: string) => string;
}

function space(prefix: string, streamName: string): SubjectSpace {
  const start = `${prefix}.${streamName}.`;
  return { wildcard: `${start}>`, subject: (topic, id) => `${start}${topic}.${id}` };
}

/**
 * The subject space JetStream message schedules occupy for ONE stream (M149
 * D7 R7, I9): `_setu_sched.<stream>.`. A delayed publish goes to its OWN
 * subject here, never to the topic itself, so a consumer filtered on the topic
 * never sees the scheduling message. The space is per stream because NATS
 * refuses two streams whose subjects overlap: one fixed `_setu_sched.>` let
 * only one broker-created stream exist per server. A stream name cannot
 * contain `.`, `*`, `>`, `/`, `\` or whitespace (nats.js refuses them before the wire,
 * and so does the server), so `<stream>` is always one subject token.
 *
 * @param streamName - The broker's JetStream stream name
 * @returns The stream's wildcard (what the stream captures) and the subject
 *   builder for one delayed publish (`_setu_sched.<stream>.<topic>.<uuid>`)
 * @internal
 */
export function scheduleSubjects(streamName: string): SubjectSpace {
  return space('_setu_sched', streamName);
}

/**
 * The subject space of the messages that used up their attempts:
 * `_setu_dead.<stream>.<subject>.<consumer>`. A consumer name cannot contain
 * `.`, `*`, `>` or whitespace, so it is one subject token.
 *
 * @param streamName - The broker's JetStream stream name
 * @returns The stream's wildcard and the subject builder for one copy
 * @since 0.15.0
 * @internal
 */
export function deadSubjects(streamName: string): SubjectSpace {
  return space('_setu_dead', streamName);
}

/** The longest part of an application's subject a dead-letter subject repeats, in bytes. */
const MAX_REPEATED = 2_000;

/**
 * Shortens a subject for use inside another one: the server closes the
 * connection of a client whose command line passes 4,096 bytes.
 *
 * @param subject - The subject a message was published to
 * @returns The subject, or its leading tokens and `_long`
 * @internal
 */
export function shortenSubject(subject: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(subject).length <= MAX_REPEATED) return subject;
  let bytes = 0;
  const kept: string[] = [];
  for (const token of subject.split('.')) {
    bytes += encoder.encode(token).length + 1;
    if (bytes > MAX_REPEATED) break;
    kept.push(token);
  }
  return [...kept, '_long'].join('.');
}

/**
 * Reports whether a subject belongs to the framework.
 *
 * @param subject - A subject, or a subscription's filter
 * @returns `true` inside `_setu_sched.` and `_setu_dead.`
 */
export function isReservedSubject(subject: string): boolean {
  return /^_setu_(?:sched|dead)\./.test(subject);
}

/**
 * Refuses a topic inside the framework's own subject spaces.
 *
 * @param topic - The caller's topic
 * @throws {TypeError} When the topic starts with a reserved prefix
 */
export function refuseReservedSubject(topic: string): void {
  if (isReservedSubject(topic)) {
    throw new TypeError('A NATS topic must not start with "_setu_sched." or "_setu_dead."');
  }
}

/**
 * Refuses a subject with white space, which NATS does not allow.
 *
 * @param subject - The topic or the subject made from it
 * @throws {TypeError} When it has white space
 */
export function refuseWhiteSpace(subject: string): void {
  if (/[ \t\r\n]/u.test(subject)) {
    throw new TypeError('A NATS topic must not contain white space');
  }
}

/**
 * Reports whether one subject pattern matches everything another one does.
 *
 * @param pattern - The wider pattern, for example a subject of the stream
 * @param other - The pattern or subject to cover
 * @returns `true` when every subject of `other` matches `pattern`
 */
export function subjectCovers(pattern: string, other: string): boolean {
  const wide = pattern.split('.');
  const narrow = other.split('.');
  for (const [index, token] of wide.entries()) {
    if (token === '>') return index < narrow.length;
    const against = narrow[index];
    if (against === undefined || against === '>') return false;
    if (token !== '*' && token !== against) return false;
  }
  return wide.length === narrow.length;
}

/** What a stream's config says about keeping dead letters. */
export interface DeadLetterSupport {
  /** `undefined` when the config could not be read. */
  readonly keeps: boolean | undefined;
  /** Whether an acknowledged message leaves the stream. */
  readonly workQueue: boolean;
}

/**
 * Reads whether a stream keeps dead letters: it must capture their subjects,
 * and not drop messages no consumer is waiting for, as `interest` retention does.
 *
 * @param info - What `streams.info` or `streams.add` resolved to
 * @param streamName - The broker's JetStream stream name
 * @returns The answer; unknown for a config that cannot be read
 */
export function readDeadLetterSupport(info: unknown, streamName: string): DeadLetterSupport {
  const config = (info as { config?: { subjects?: unknown; retention?: unknown } } | null)?.config;
  const subjects = config?.subjects;
  if (!Array.isArray(subjects)) return { keeps: undefined, workQueue: false };
  const { wildcard } = deadSubjects(streamName);
  return {
    keeps:
      config?.retention !== 'interest' &&
      subjects.some((subject) => typeof subject === 'string' && subjectCovers(subject, wildcard)),
    workQueue: config?.retention === 'workqueue',
  };
}
