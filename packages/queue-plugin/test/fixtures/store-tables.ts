/**
 * Shared stored-job bodies for the adapters that keep a job as JSON text
 * (Memory, Redis, RabbitMQ). One row per case a stored-body read must answer,
 * so every adapter reads the same bodies the same way. The job-state
 * sequences live beside these rows.
 *
 * Plain data on purpose: imports nothing from a test runner.
 *
 * @module
 */

/**
 * One stored body, the read call for it, and the job the read must answer.
 *
 * @since 0.15.0
 */
export interface StoredJobBodyRow {
  /** What the row covers. */
  readonly label: string;
  /** The stored body, as the store keeps it. */
  readonly raw: string;
  /** The job name the read is for. */
  readonly name: string;
  /** The job id the read is for; `null` takes the id in the body. */
  readonly id: string | null;
  /** The job the read must answer, or `null` when it must refuse the body. */
  readonly expect: Record<string, unknown> | null;
}

/** Where a job stands, as a store's record read reports it. */
export type JobStateName = 'waiting' | 'delayed' | 'active' | 'completed' | 'failed';

/**
 * One step of a job's life in a store: what the store is asked to do, and —
 * for a read — the record the job must read as afterwards.
 *
 * @since 0.15.0
 */
export interface JobStateStep {
  /** What the step covers. */
  readonly label: string;
  readonly action:
    | { readonly kind: 'add'; readonly availableAtMs: number }
    | { readonly kind: 'reserve' }
    | {
        readonly kind: 'requeue';
        readonly availableAtMs: number;
        readonly attempts: number;
        readonly waitMs?: number;
      }
    | { readonly kind: 'deadLetter' }
    | { readonly kind: 'ack' }
    | { readonly kind: 'advance'; readonly toMs: number }
    | { readonly kind: 'read' };
  /** The record the job must read as after this step, or `null` for the other steps. */
  readonly expect: { readonly state: JobStateName; readonly attempts: number } | null;
}

/** One named run of steps over one job in one store. */
export interface JobStateSequence {
  /** What the sequence covers. */
  readonly name: string;
  readonly steps: readonly JobStateStep[];
}

/**
 * The job-state sequences of one job in one store: the attempts and state a
 * record carries through runs, failures, retries and outcomes; a run a stop
 * put back that is not counted; and a job whose wait reads `delayed` and then
 * `waiting` although nobody took it. The store's clock starts at 1000.
 *
 * @since 0.15.0
 */
export const JOB_STATE_SEQUENCES: readonly JobStateSequence[] = [
  {
    name: 'a job that fails to its last attempt',
    steps: [
      { label: 'added due now', action: { kind: 'add', availableAtMs: 1000 }, expect: null },
      {
        label: 'before the first attempt',
        action: { kind: 'read' },
        expect: { state: 'waiting', attempts: 0 },
      },
      { label: 'the first run starts', action: { kind: 'reserve' }, expect: null },
      {
        label: 'during the first run',
        action: { kind: 'read' },
        expect: { state: 'active', attempts: 1 },
      },
      {
        label: 'the first run fails, and the retry waits',
        action: { kind: 'requeue', availableAtMs: 1200, attempts: 2 },
        expect: null,
      },
      {
        label: 'between the failure and the retry',
        action: { kind: 'read' },
        expect: { state: 'delayed', attempts: 1 },
      },
      { label: 'the retry time has come', action: { kind: 'advance', toMs: 1200 }, expect: null },
      {
        label: 'due again, nobody has taken it',
        action: { kind: 'read' },
        expect: { state: 'waiting', attempts: 1 },
      },
      { label: 'the second run starts', action: { kind: 'reserve' }, expect: null },
      {
        label: 'during the second run',
        action: { kind: 'read' },
        expect: { state: 'active', attempts: 2 },
      },
      {
        label: 'the second run fails, and the last retry waits',
        action: { kind: 'requeue', availableAtMs: 1300, attempts: 3 },
        expect: null,
      },
      {
        label: 'the last retry time has come',
        action: { kind: 'advance', toMs: 1300 },
        expect: null,
      },
      { label: 'the third run starts', action: { kind: 'reserve' }, expect: null },
      {
        label: 'during the third run',
        action: { kind: 'read' },
        expect: { state: 'active', attempts: 3 },
      },
      { label: 'the last attempt fails', action: { kind: 'deadLetter' }, expect: null },
      {
        label: 'after the last failure',
        action: { kind: 'read' },
        expect: { state: 'failed', attempts: 3 },
      },
    ],
  },
  {
    name: 'a job that completes',
    steps: [
      { label: 'added due now', action: { kind: 'add', availableAtMs: 1000 }, expect: null },
      {
        label: 'before the first attempt',
        action: { kind: 'read' },
        expect: { state: 'waiting', attempts: 0 },
      },
      { label: 'the run starts', action: { kind: 'reserve' }, expect: null },
      {
        label: 'during the run',
        action: { kind: 'read' },
        expect: { state: 'active', attempts: 1 },
      },
      { label: 'the run succeeds', action: { kind: 'ack' }, expect: null },
      {
        label: 'after the success',
        action: { kind: 'read' },
        expect: { state: 'completed', attempts: 1 },
      },
    ],
  },
  {
    name: 'a run a stop put back is not counted',
    steps: [
      { label: 'added due now', action: { kind: 'add', availableAtMs: 1000 }, expect: null },
      {
        label: 'before the first attempt',
        action: { kind: 'read' },
        expect: { state: 'waiting', attempts: 0 },
      },
      { label: 'the first run starts', action: { kind: 'reserve' }, expect: null },
      {
        label: 'during the first run',
        action: { kind: 'read' },
        expect: { state: 'active', attempts: 1 },
      },
      {
        label: 'a stop puts the run back',
        action: { kind: 'requeue', availableAtMs: 1000, attempts: 1, waitMs: 0 },
        expect: null,
      },
      {
        label: 'the run is not counted, and the job is due again',
        action: { kind: 'read' },
        expect: { state: 'waiting', attempts: 0 },
      },
      { label: 'the run starts again', action: { kind: 'reserve' }, expect: null },
      {
        label: 'the started run counts',
        action: { kind: 'read' },
        expect: { state: 'active', attempts: 1 },
      },
    ],
  },
  {
    name: 'a job that was taken and put back before any run',
    steps: [
      { label: 'added due now', action: { kind: 'add', availableAtMs: 1000 }, expect: null },
      { label: 'taken', action: { kind: 'reserve' }, expect: null },
      {
        label: 'put back with the stored attempt number',
        action: { kind: 'requeue', availableAtMs: 1000, attempts: 0, waitMs: 0 },
        expect: null,
      },
      {
        label: 'no attempt has counted',
        action: { kind: 'read' },
        expect: { state: 'waiting', attempts: 0 },
      },
    ],
  },
  {
    name: 'a job added with a delay reads delayed, then waiting',
    steps: [
      { label: 'added with a wait', action: { kind: 'add', availableAtMs: 1100 }, expect: null },
      {
        label: 'before its time has come',
        action: { kind: 'read' },
        expect: { state: 'delayed', attempts: 0 },
      },
      { label: 'its time comes', action: { kind: 'advance', toMs: 1100 }, expect: null },
      {
        label: 'due, nobody has taken it',
        action: { kind: 'read' },
        expect: { state: 'waiting', attempts: 0 },
      },
    ],
  },
];

/** The fields of the ordinary body every row starts from. */
const BASE_BODY: Record<string, unknown> = {
  id: 'j1',
  name: 'resize',
  data: { n: 1 },
  attempts: 1,
  maxAttempts: 3,
  availableAtMs: 1000,
};

/** The job an ordinary read answers. */
function job(overrides: Record<string, unknown>): Record<string, unknown> {
  return { ...BASE_BODY, ...overrides };
}

/** Writes a body object as the text a store keeps. */
function raw(overrides: Record<string, unknown>): string {
  return JSON.stringify({ ...BASE_BODY, ...overrides });
}

/** A headers value with `__proto__` as an own property, as JSON.parse reads it back. */
const PROTO_HEADERS: Record<string, string> = {};
Object.defineProperty(PROTO_HEADERS, '__proto__', {
  value: 'keep',
  enumerable: true,
  writable: true,
  configurable: true,
});

/**
 * One row per case of reading a stored job body: the ordinary body, the
 * bodies refused outright, the ids a call may give, the stored counts and
 * their repaired values, the optional members and their ranges, the headers,
 * the payload, and the fields past the stored shape.
 *
 * @since 0.15.0
 */
export const STORED_JOB_BODY_ROWS: readonly StoredJobBodyRow[] = [
  // The ordinary body, with every member as stored.
  {
    label: 'an ordinary body with every member',
    raw: raw({ headers: { a: 'x' }, priority: 2, timeoutMs: 500 }),
    name: 'resize',
    id: 'j1',
    expect: job({ headers: { a: 'x' }, priority: 2, timeoutMs: 500 }),
  },
  // Bodies that are not a stored job at all.
  {
    label: 'text that is no JSON',
    raw: '{"id":"j1"',
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'empty text',
    raw: '',
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'JSON null',
    raw: 'null',
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'a JSON number',
    raw: '5',
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'a JSON string',
    raw: '"resize"',
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'a JSON array',
    raw: '[{"id":"j1","name":"resize"}]',
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  // An id or name that does not meet the call.
  {
    label: 'another id',
    raw: raw({}),
    name: 'resize',
    id: 'j2',
    expect: null,
  },
  {
    label: 'another name',
    raw: raw({}),
    name: 'other',
    id: 'j1',
    expect: null,
  },
  {
    label: 'an id that is no string',
    raw: raw({ id: 5 }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'a name that is no string',
    raw: raw({ name: 7 }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  // A call that gives no id takes the one in the body.
  {
    label: 'the id in the body is taken when the call gives none',
    raw: raw({ id: 'j9' }),
    name: 'resize',
    id: null,
    expect: job({ id: 'j9' }),
  },
  {
    label: 'a body without an id is refused when the call gives none',
    raw: '{"name":"resize","data":{"n":1},"attempts":1,"maxAttempts":3,"availableAtMs":1000}',
    name: 'resize',
    id: null,
    expect: null,
  },
  {
    label: 'a body whose id is no text is refused when the call gives none',
    raw: raw({ id: 5 }),
    name: 'resize',
    id: null,
    expect: null,
  },
  // A stored count that cannot be read refuses the body.
  {
    label: 'missing attempts',
    raw: '{"id":"j1","name":"resize","data":{"n":1},"maxAttempts":3,"availableAtMs":1000}',
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'attempts as text',
    raw: raw({ attempts: '1' }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'attempts as null',
    raw: raw({ attempts: null }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'missing availableAtMs',
    raw: '{"id":"j1","name":"resize","data":{"n":1},"attempts":1,"maxAttempts":3}',
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'availableAtMs as text',
    raw: raw({ availableAtMs: '1000' }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'availableAtMs as null',
    raw: raw({ availableAtMs: null }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'missing maxAttempts',
    raw: '{"id":"j1","name":"resize","data":{"n":1},"attempts":1,"availableAtMs":1000}',
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'maxAttempts as text',
    raw: raw({ maxAttempts: '3' }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  // The attempt budget, repaired into 1 to 1000000.
  {
    label: 'maxAttempts null becomes the ceiling',
    raw: raw({ maxAttempts: null }),
    name: 'resize',
    id: 'j1',
    expect: job({ maxAttempts: 1_000_000 }),
  },
  {
    label: 'maxAttempts 0 becomes 1',
    raw: raw({ maxAttempts: 0 }),
    name: 'resize',
    id: 'j1',
    expect: job({ maxAttempts: 1 }),
  },
  {
    label: 'maxAttempts -3 becomes 1',
    raw: raw({ maxAttempts: -3 }),
    name: 'resize',
    id: 'j1',
    expect: job({ maxAttempts: 1 }),
  },
  {
    label: 'maxAttempts 2.5 becomes 2',
    raw: raw({ maxAttempts: 2.5 }),
    name: 'resize',
    id: 'j1',
    expect: job({ maxAttempts: 2 }),
  },
  {
    label: 'maxAttempts 5000000 becomes the ceiling',
    raw: raw({ maxAttempts: 5_000_000 }),
    name: 'resize',
    id: 'j1',
    expect: job({ maxAttempts: 1_000_000 }),
  },
  // The attempt count, repaired into 0 to 1000000.
  {
    label: 'attempts -1 becomes 0',
    raw: raw({ attempts: -1 }),
    name: 'resize',
    id: 'j1',
    expect: job({ attempts: 0 }),
  },
  {
    label: 'attempts 2.5 becomes 2',
    raw: raw({ attempts: 2.5 }),
    name: 'resize',
    id: 'j1',
    expect: job({ attempts: 2 }),
  },
  {
    label: 'attempts 5000000 becomes the ceiling',
    raw: raw({ attempts: 5_000_000 }),
    name: 'resize',
    id: 'j1',
    expect: job({ attempts: 1_000_000 }),
  },
  // An optional member at either end of its range is kept.
  ...[{ priority: 0 }, { priority: 9 }, { timeoutMs: 1 }, { timeoutMs: 2_147_483_647 }].map(
    (member) => ({
      label: `${JSON.stringify(member)} is kept`,
      raw: raw(member),
      name: 'resize',
      id: 'j1',
      expect: job(member),
    }),
  ),
  // An optional member outside its range refuses the body.
  {
    label: 'priority as text',
    raw: raw({ priority: 'high' }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'priority negative',
    raw: raw({ priority: -1 }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'priority as a fraction',
    raw: raw({ priority: 2.5 }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'priority above 9',
    raw: raw({ priority: 10 }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'timeoutMs as text',
    raw: raw({ timeoutMs: '500' }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'timeoutMs 0',
    raw: raw({ timeoutMs: 0 }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'timeoutMs as a fraction',
    raw: raw({ timeoutMs: 1.5 }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  {
    label: 'timeoutMs above the timer limit',
    raw: raw({ timeoutMs: 2_147_483_648 }),
    name: 'resize',
    id: 'j1',
    expect: null,
  },
  // Headers: values that are not text are dropped, the job is kept.
  {
    label: 'header values that are not text are dropped',
    raw: raw({ headers: { a: 'x', b: 1, c: null } }),
    name: 'resize',
    id: 'j1',
    expect: job({ headers: { a: 'x' } }),
  },
  {
    label: 'headers as text are left out and the job is kept',
    raw: raw({ headers: 'abc' }),
    name: 'resize',
    id: 'j1',
    expect: job({}),
  },
  {
    label: 'headers as a list are left out and the job is kept',
    raw: raw({ headers: ['a'] }),
    name: 'resize',
    id: 'j1',
    expect: job({}),
  },
  {
    label: 'headers as null are left out and the job is kept',
    raw: raw({ headers: null }),
    name: 'resize',
    id: 'j1',
    expect: job({}),
  },
  {
    label: 'a header named __proto__ stays an own property',
    raw: '{"id":"j1","name":"resize","data":{"n":1},"attempts":1,"maxAttempts":3,"availableAtMs":1000,"headers":{"__proto__":"keep"}}',
    name: 'resize',
    id: 'j1',
    expect: job({ headers: PROTO_HEADERS }),
  },
  // The payload: absent and null are different bodies.
  {
    label: 'a body without data keeps the job without a data property',
    raw: '{"id":"j1","name":"resize","attempts":1,"maxAttempts":3,"availableAtMs":1000}',
    name: 'resize',
    id: 'j1',
    expect: { id: 'j1', name: 'resize', attempts: 1, maxAttempts: 3, availableAtMs: 1000 },
  },
  {
    label: 'data null stays null',
    raw: raw({ data: null }),
    name: 'resize',
    id: 'j1',
    expect: job({ data: null }),
  },
  // Fields past the stored shape change nothing.
  {
    label: 'unknown extra fields are dropped',
    raw: raw({ extra: 'drop-me' }),
    name: 'resize',
    id: 'j1',
    expect: job({}),
  },
];
