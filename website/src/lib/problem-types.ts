/**
 * What each `https://setu-ts.dev/errors/<slug>` page says.
 *
 * `test/problem-type-pages.test.ts` at the repository root checks this list
 * against every type the packages write, so a new type needs an entry here.
 */
export interface ProblemType {
  /** The last segment of the type URI. */
  readonly slug: string;
  /** The `title` member of the problem body. */
  readonly title: string;
  readonly status: number;
  readonly meaning: string;
  /** What a client can do about it. */
  readonly action: string;
}

/** The database refused one call; what the request wrote before it may stay. */
const REPEAT_AFTER_A_WAIT =
  'An earlier write of this request may have been saved. Send it again after a short wait if the service says that is safe, or check the result first.';

/** The outcome of a write is unknown. */
const CHECK_FIRST =
  'A write may have been saved. Check the result first, or send the request again if the service says that is safe.';

/** Types with a meaning of their own, beyond their status. */
export const NAMED_PROBLEM_TYPES: readonly ProblemType[] = [
  {
    slug: 'validation',
    title: 'Validation Error',
    status: 400,
    meaning: 'The request does not match what the endpoint accepts.',
    action: 'Correct the fields listed in the errors member, then send the request again.',
  },
  {
    slug: 'not-acceptable',
    title: 'Not Acceptable',
    status: 406,
    meaning: 'The endpoint offers none of the media types in the Accept header.',
    action: 'Ask for one of the types listed in the offered member.',
  },
  {
    slug: 'unsupported-api-version',
    title: 'Bad Request',
    status: 400,
    meaning: 'The request names no API version of this endpoint, or one it does not have.',
    action: 'Send one of the versions listed in the versions member.',
  },
  {
    slug: 'idempotency-key-in-use',
    title: 'Idempotency Key In Use',
    status: 409,
    meaning: 'A request with the same idempotency key is still being worked on.',
    action: 'Wait a moment, then send the same request with the same key again.',
  },
  {
    slug: 'idempotency-key-reused',
    title: 'Idempotency Key Reused',
    status: 422,
    meaning: 'The idempotency key was already used with a different request.',
    action: 'Check what the first request saved, then use a new key for the changed request.',
  },
  {
    slug: 'write-conflict',
    title: 'Write Conflict',
    status: 409,
    meaning:
      'Other work changed the same data at the same time, so the database refused this write.',
    action: REPEAT_AFTER_A_WAIT,
  },
  {
    slug: 'lock-timeout',
    title: 'Lock Timeout',
    status: 409,
    meaning: 'Other work held a lock on the data for too long, so the database refused this write.',
    action: REPEAT_AFTER_A_WAIT,
  },
  {
    slug: 'version-conflict',
    title: 'Version Conflict',
    status: 409,
    meaning: 'The record was changed after it was read.',
    action: 'Load the record again, apply the change to it, then save it with its new version.',
  },
  {
    slug: 'duplicate-key',
    title: 'Duplicate Key',
    status: 409,
    meaning: 'A record with the same unique value already exists.',
    action: 'Change the value or use the existing record. The same request fails again.',
  },
  {
    slug: 'foreign-key-violation',
    title: 'Foreign Key Violation',
    status: 409,
    meaning: 'A record that this one refers to is missing, or another record still refers to it.',
    action: 'Create or remove the related record first, or change the request.',
  },
  {
    slug: 'not-null-violation',
    title: 'Not Null Violation',
    status: 400,
    meaning: 'A required field has no value.',
    action: 'Send a value for it.',
  },
  {
    slug: 'check-violation',
    title: 'Check Violation',
    status: 400,
    meaning: 'A database check rejected the write.',
    action: 'Correct the input before retrying.',
  },
  {
    slug: 'invalid-field-value',
    title: 'Invalid Field Value',
    status: 400,
    meaning: 'The database refused a value for its type, format, length or range.',
    action: 'Change the value; the same request fails again. If the value is right, report it.',
  },
  {
    slug: 'database-unavailable',
    title: 'Database Unavailable',
    status: 503,
    meaning: 'The service could not reach its database.',
    action:
      'Try again later. A write may have been saved, so check it before you repeat one, unless the service says a repeat is safe.',
  },
  {
    slug: 'database-pool-saturated',
    title: 'Database Pool Saturated',
    status: 503,
    meaning: 'No database connection was free when the request needed one.',
    action: REPEAT_AFTER_A_WAIT,
  },
  {
    slug: 'database-timeout',
    title: 'Database Timeout',
    status: 504,
    meaning: 'The database did not answer in time or cancelled the statement.',
    action: CHECK_FIRST,
  },
  {
    slug: 'database-connection-lost',
    title: 'Database Connection Lost',
    status: 504,
    meaning: 'The connection to the database closed before it answered.',
    action: CHECK_FIRST,
  },
  {
    slug: 'database-unconfirmed',
    title: 'Database Unconfirmed',
    status: 504,
    meaning: 'The database did not confirm that it completed the call.',
    action: CHECK_FIRST,
  },
];

const status = (code: number, title: string, meaning: string, action: string): ProblemType => ({
  slug: String(code),
  title,
  status: code,
  meaning,
  action,
});

/** The types that the RFC 7807 format, removed in 0.15.0, made from a status alone. */
export const STATUS_PROBLEM_TYPES: readonly ProblemType[] = [
  status(
    400,
    'Bad Request',
    'The service could not read the request, or refused what it says.',
    'Change the request. The same request fails again.',
  ),
  status(
    401,
    'Unauthorized',
    'The request carries no valid credentials.',
    'Sign in, or send a valid token or API key.',
  ),
  status(
    403,
    'Forbidden',
    'The service refuses this request from this caller.',
    'Ask the owner of the service for access.',
  ),
  status(
    404,
    'Not Found',
    'Nothing is available at this address to this caller.',
    'Check the path and any id in it.',
  ),
  status(
    406,
    'Not Acceptable',
    'The endpoint cannot answer in a form the request accepts.',
    'Change the Accept header.',
  ),
  status(
    408,
    'Request Timeout',
    'The request took too long to arrive or to finish.',
    'Send it again. If it writes data, check the result first, unless the service says a repeat is safe.',
  ),
  status(
    409,
    'Conflict',
    'The request conflicts with the current state of the data.',
    'Load the current state, then decide whether to send a changed request.',
  ),
  status(
    410,
    'Gone',
    'What was at this address is no longer offered.',
    'Remove the link or the call.',
  ),
  status(413, 'Payload Too Large', 'The body is over the size limit.', 'Send a smaller body.'),
  status(
    415,
    'Unsupported Media Type',
    'The endpoint does not read the type or the encoding of this body.',
    'Send the body in a type the endpoint documents, with a matching Content-Type.',
  ),
  status(
    416,
    'Range Not Satisfiable',
    'The part of the file asked for starts past its end.',
    'Ask for a range that starts inside the file, or for the whole file.',
  ),
  status(
    422,
    'Unprocessable Entity',
    'The body was read, but its content is not acceptable.',
    'Correct the content. An errors member, when present, names the fields. If the detail names an idempotency key, that key was used with other content: check what it saved, then use a new one.',
  ),
  status(
    429,
    'Too Many Requests',
    'The caller sent more requests than its limit allows.',
    'Wait for the time in the Retry-After header, when there is one, then go on.',
  ),
  status(
    451,
    'Unavailable For Legal Reasons',
    'The service may not offer this for a legal reason.',
    'Ask the owner of the service.',
  ),
  status(
    500,
    'Internal Server Error',
    'Something failed inside the service.',
    'Report it with the time and the instance member. A write may have been saved.',
  ),
  status(
    501,
    'Not Implemented',
    'The service does not support this operation.',
    'Use another operation. The same request fails again.',
  ),
  status(
    502,
    'Bad Gateway',
    'Another service behind this one gave a bad answer.',
    'Try again later. If the request writes data, check the result first, unless the service says a repeat is safe.',
  ),
  status(
    503,
    'Service Unavailable',
    'The service, or something it needs, is not available now.',
    'Try again later, after the time in the Retry-After header when there is one. A write may have been saved, so check it before you repeat one.',
  ),
  status(
    504,
    'Gateway Timeout',
    'Something behind the service did not answer in time, or failed before it confirmed the request.',
    'A write may have been saved. Check the result before you send the request again.',
  ),
];

export const PROBLEM_TYPES: readonly ProblemType[] = [
  ...NAMED_PROBLEM_TYPES,
  ...STATUS_PROBLEM_TYPES,
];

/** The errors sidebar, by group. */
export const PROBLEM_TYPE_NAVIGATION = [
  { label: 'Problem types', items: NAMED_PROBLEM_TYPES },
  { label: 'By status', items: STATUS_PROBLEM_TYPES },
].map(({ label, items }) => ({
  label,
  items: items.map(({ slug }) => ({ label: slug, href: `/errors/${slug}/` })),
}));
