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
  /** What the page adds when the title and status are not always the same. */
  readonly note?: string;
}

/** Types with a meaning of their own, beyond their status. */
export const NAMED_PROBLEM_TYPES: readonly ProblemType[] = [
  {
    slug: 'validation',
    title: 'Validation Error',
    status: 400,
    meaning: 'The request does not match what the endpoint accepts.',
    action: 'Correct the fields listed in the errors member, then send the request again.',
    note: 'A service that checks the content itself can answer 422 Unprocessable Entity instead.',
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
    slug: 'write-conflict',
    title: 'Write Conflict',
    status: 409,
    meaning: 'Another request changed the same data at the same time, so nothing was saved.',
    action: 'Send the same request again after a short wait.',
  },
  {
    slug: 'lock-timeout',
    title: 'Lock Timeout',
    status: 409,
    meaning: 'The data was locked by other work for too long, so nothing was saved.',
    action: 'Send the same request again after a short wait.',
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
    slug: 'invalid-field-value',
    title: 'Invalid Field Value',
    status: 400,
    meaning: 'The database refused a value for its type, format, length or range.',
    action: 'Change the value. The same request fails again.',
  },
  {
    slug: 'database-unavailable',
    title: 'Database Unavailable',
    status: 503,
    meaning: 'The service could not reach its database, or lost the connection to it.',
    action:
      'Try again later. A write may have been saved, so repeat one only with an idempotency key or after a check.',
  },
  {
    slug: 'database-pool-saturated',
    title: 'Database Pool Saturated',
    status: 503,
    meaning: 'Every database connection was busy, so the request did nothing.',
    action: 'Send the same request again after a short wait.',
  },
  {
    slug: 'database-timeout',
    title: 'Database Timeout',
    status: 504,
    meaning: 'The database did not answer in time.',
    action:
      'A write may have been saved. Check the result first, or repeat the request with its idempotency key.',
  },
  {
    slug: 'database-connection-lost',
    title: 'Database Connection Lost',
    status: 504,
    meaning: 'The connection to the database closed before it answered.',
    action:
      'A write may have been saved. Check the result first, or repeat the request with its idempotency key.',
  },
];

const status = (code: number, title: string, meaning: string, action: string): ProblemType => ({
  slug: String(code),
  title,
  status: code,
  meaning,
  action,
});

/** The types that the RFC 7807 format makes from a status alone. */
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
    'The caller is known but may not do this.',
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
    'Send it again, with an idempotency key if it writes data.',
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
    422,
    'Unprocessable Entity',
    'The body was read, but its content is not acceptable.',
    'Correct the content. An errors member, when present, names the fields.',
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
    'Try again later, with an idempotency key if the request writes data.',
  ),
  status(
    503,
    'Service Unavailable',
    'The service, or something it needs, is not available now.',
    'Try again later, after the time in the Retry-After header when there is one.',
  ),
  status(
    504,
    'Gateway Timeout',
    'Something behind the service did not answer in time.',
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
