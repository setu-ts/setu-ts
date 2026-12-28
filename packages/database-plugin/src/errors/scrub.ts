/**
 * Removes bound values before driver errors reach an egress sink: Drizzle's
 * `Failed query:` wrapper, SQLSTATE class 22 messages that quote the input,
 * the MySQL messages that do (1366, 1292, 1525, 1411, 1526, 1690, 3854 and 1062), MongoDB's
 * duplicate key (11000), and Prisma's `P2010`/`P2039` wrappers, whose message embeds one of those
 * driver errors.
 */
import { MAX_CAUSE_DEPTH, MONGO_DUPLICATE_KEY, prismaAdapterCause } from './classify.ts';

/**
 * The mysql2 codes whose server message quotes a value: 1366
 * (`Incorrect integer value: '<value>' for column …`), 1292
 * (`Incorrect datetime value: '<value>' for column …` or `Truncated incorrect
 * DOUBLE value: '<value>'`, whose quoted text can be a STORED value), 1525
 * (`Incorrect TIMESTAMP value: '<value>'`), 1411
 * (`Incorrect <type> value: '<value>' for function <name>`), 1526
 * (`Table has no partition for value <value>`), 1690
 * (`<type> value is out of range in '<expression>'`), 3854
 * (`Cannot convert string '<value>' from <charset> to <charset>`) and 1062
 * (`Duplicate entry '<value>' for key '<key>'`).
 */
const MYSQL_VALUE_QUOTING_CODES: ReadonlySet<string> = new Set([
  'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
  'ER_TRUNCATED_WRONG_VALUE',
  'ER_WRONG_VALUE',
  'ER_WRONG_VALUE_FOR_TYPE',
  'ER_NO_PARTITION_FOR_GIVEN_VALUE',
  'ER_DATA_OUT_OF_RANGE',
  'ER_CANNOT_CONVERT_STRING',
  'ER_DUP_ENTRY',
]);

/** SQLSTATE class 22 — a data exception, whose PostgreSQL message quotes the input. */
const SQLSTATE_DATA_EXCEPTION = /^22[0-9A-Z]{3}$/;

/**
 * The numeric driver codes Prisma's MySQL adapter reports as `originalCode`,
 * mapped to the mysql2 names the direct-driver scrub reads, so both paths
 * summarize one code the same way.
 */
const PRISMA_MYSQL_DRIVER_CODES: ReadonlyMap<string, string> = new Map([
  ['1366', 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD'],
  ['1292', 'ER_TRUNCATED_WRONG_VALUE'],
  ['1525', 'ER_WRONG_VALUE'],
  ['1411', 'ER_WRONG_VALUE_FOR_TYPE'],
  ['1526', 'ER_NO_PARTITION_FOR_GIVEN_VALUE'],
  ['1690', 'ER_DATA_OUT_OF_RANGE'],
  ['3854', 'ER_CANNOT_CONVERT_STRING'],
  ['1062', 'ER_DUP_ENTRY'],
  ['3819', 'ER_CHECK_CONSTRAINT_VIOLATED'],
  ['3024', 'ER_QUERY_TIMEOUT'],
]);

/** MariaDB's number for a refused CHECK, which MySQL gives another meaning. */
const MARIADB_CHECK_CODE = '4025';

/** The mysql2 name of a Prisma adapter's MySQL code, or the code itself. */
function prismaDriverCode(code: string, message: unknown): string {
  if (code === MARIADB_CHECK_CODE && typeof message === 'string') {
    return /^CONSTRAINT .+ failed for /s.test(message) ? 'ER_CONSTRAINT_FAILED' : code;
  }
  return PRISMA_MYSQL_DRIVER_CODES.get(code) ?? code;
}

/** How each driver's message names the CHECK constraint, limited to identifier characters. */
const CHECK_CONSTRAINT_NAMES: readonly RegExp[] = [
  /violates check constraint "([\w$.-]{1,128})"$/,
  /^Check constraint '([\w$.-]{1,128})' is violated/,
  /^CONSTRAINT `?([\w$.-]{1,128})`? failed for /,
  /^(?:D1_ERROR: )?CHECK constraint failed: ([\w$.-]{1,128})(?:$|: SQLITE_CONSTRAINT)/,
];

/** The value-free summary of a CHECK refusal: a trigger can put any text in the rest. */
function checkSummary(message: unknown): string {
  const name =
    typeof message === 'string'
      ? CHECK_CONSTRAINT_NAMES.map((pattern) => pattern.exec(message)?.[1]).find(Boolean)
      : undefined;
  return `CHECK constraint failed${name === undefined ? '' : `: ${name}`}`;
}

/** A safe diagnostic for failures whose driver message can carry rejected data. */
function constraintOrTimeoutSummary(code: unknown, message: unknown): string | undefined {
  if (
    code === '23514' ||
    code === 'ER_CHECK_CONSTRAINT_VIOLATED' ||
    code === 'ER_CONSTRAINT_FAILED' ||
    (typeof message === 'string' && /^(?:D1_ERROR: )?CHECK constraint failed/.test(message))
  )
    return checkSummary(message);
  if (code === '57014' || code === 'ER_QUERY_TIMEOUT')
    return 'The database cancelled the statement.';
  return undefined;
}

/**
 * The key name MySQL writes at the END of a duplicate-entry message. Anchored
 * there and limited to identifier characters, so a value that itself contains
 * `' for key '…'` is never read as the key.
 */
const MYSQL_DUPLICATE_KEY_NAME = /' for key '([\w$.-]+)'$/;

/** How MongoDB's duplicate-key message starts, after any prefix the server puts before it. */
const MONGO_DUPLICATE_KEY_TEXT = 'E11000 duplicate key error';

/**
 * Where that message starts quoting the values. Everything before the FIRST
 * one is the server's own text, so the index name is read only from there.
 */
const MONGO_DUPLICATE_KEY_VALUES = ' dup key: ';

/** The index name, which a collation can follow. */
const MONGO_INDEX_NAME = / index: (.+?)(?: collation: .*)?$/s;

/**
 * How many leading members are always visited in a group reached through causes
 * and such members. It is the number the framework's serializer prints per
 * group (`serializeError` in common), so a large group can never use up the
 * budget of an error a log will show.
 */
const PRINTED_MEMBERS = 8;

/**
 * How many group members one scrub visits beyond the printed ones. The members
 * past it stay as they are.
 */
const MAX_FURTHER_MEMBERS = 4096;

/**
 * How many unvisited members one scrub carries over into the groups it has to
 * write again. It bounds the work for arrays of absurd length, which lose the
 * members past it.
 */
const MAX_CARRIED_MEMBERS = 100_000;

/**
 * The errors this module built. A repository error thrown inside
 * `db.transaction` is scrubbed once by the repository and again when the
 * transaction rejects; a rebuilt error no longer holds the driver's message,
 * so rebuilding it again would lose the name of the duplicate key.
 */
const rebuilt = new WeakSet<object>();

/** The two properties through which one error reaches another. */
type LinkKey = 'cause' | 'errors';

/** What one error points at, as the walk read it. */
interface ErrorLinks {
  readonly cause: unknown;
  /** The visited members of its `errors` array, or `undefined` when it has none. */
  readonly members: readonly unknown[] | undefined;
}

/**
 * Collects an error, its causes and the members of its `errors` group (an
 * `AggregateError`), `MAX_CAUSE_DEPTH` levels deep.
 *
 * Breadth first, in two rounds: every cause and the first
 * {@linkcode PRINTED_MEMBERS} of each group, then the remaining members within
 * {@linkcode MAX_FURTHER_MEMBERS}. An error reached again closer to the root is
 * followed again, because its own links may have been past the depth limit.
 */
function errorLinks(error: unknown): ReadonlyMap<object, ErrorLinks> {
  const links = new Map<object, ErrorLinks>();
  const depths = new Map<object, number>();
  const printed: Array<readonly [value: unknown, depth: number]> = [[error, 0]];
  const further: Array<readonly [value: unknown, depth: number]> = [];
  let budget = MAX_FURTHER_MEMBERS;
  const visit = (value: unknown, depth: number, queue: typeof printed, always: number): void => {
    if (typeof value !== 'object' || value === null || depth === MAX_CAUSE_DEPTH) return;
    const seen = depths.get(value);
    if (seen !== undefined && seen <= depth) return;
    depths.set(value, depth);
    let found = links.get(value);
    if (found === undefined) {
      const members = readMembers(value, 0, always + budget);
      if (members !== undefined) budget -= Math.max(0, members.length - always);
      found = { cause: safeRead(value, 'cause'), members };
      links.set(value, found);
    }
    queue.push([found.cause, depth + 1]);
    found.members?.forEach((member, index) => {
      (index < always ? queue : further).push([member, depth + 1]);
    });
  };
  // Both loops also run over the entries `visit` appends.
  for (const [value, depth] of printed) visit(value, depth, printed, PRINTED_MEMBERS);
  for (const [value, depth] of further) visit(value, depth, further, 0);
  return links;
}

/**
 * Reads the node's `errors` members from index `start` up to `end`, or
 * `undefined` when it has no `errors` array. Read one index at a time: a member
 * that cannot be read must not keep its siblings from being cleaned.
 */
function readMembers(node: object, start: number, end: number): unknown[] | undefined {
  try {
    const errors = (node as { errors?: unknown }).errors;
    if (!Array.isArray(errors)) return undefined;
    const last = Math.min(errors.length, end);
    const members: unknown[] = [];
    for (let index = start; index < last; index++) members.push(safeRead(errors, String(index)));
    return members;
  } catch {
    return undefined;
  }
}

/**
 * Scrubs query wrappers, data exceptions, MySQL's value-quoting messages,
 * MongoDB's duplicate key and Prisma's `P2010`/`P2039` wrappers over a bounded, cycle-safe walk of the
 * causes and grouped `errors`. Other nodes retain their identity and driver
 * fields.
 * @param error - The original rejection
 * @returns The diagnostic without bound values
 * @internal
 */
export function scrubDriverError(error: unknown): unknown {
  const links = errorLinks(error);
  const replacements = new Map<object, Error>();
  for (const node of links.keys()) {
    const clean = rebuilt.has(node) || !isError(node) ? undefined : rebuildOf(node);
    if (clean === undefined) continue;
    keepSyscall(node, clean);
    rebuilt.add(clean);
    replacements.set(node, clean);
  }
  const relinks = relinksFor(links, replacements);
  // Every replacement now exists, so the links can be made in any order, cycles
  // included.
  const linked = (value: unknown): unknown =>
    typeof value === 'object' && value !== null ? (replacements.get(value) ?? value) : value;
  let carried = MAX_CARRIED_MEMBERS;
  for (const [node, { cause, members }] of links) {
    const target = replacements.get(node) ?? node;
    if (relinks.cause.has(node) && cause !== undefined) redefine(target, 'cause', linked(cause));
    if (relinks.errors.has(node) && members !== undefined) {
      const unvisited = readMembers(node, members.length, members.length + carried) ?? [];
      carried -= unvisited.length;
      redefine(target, 'errors', members.map(linked).concat(unvisited));
    }
  }
  return linked(error);
}

/** The value-free error to log in place of `node`, or `undefined` when it quotes no value. */
function rebuildOf(node: Error): Error | undefined {
  // Every read goes through `safeRead`: a driver error is foreign input, and
  // an accessor that throws must not turn the error path into the fault.
  const query = safeReadOwn(node, 'query');
  const params = safeReadOwn(node, 'params');
  const message = safeRead(node, 'message');
  if (
    typeof query === 'string' &&
    isArray(params) &&
    typeof message === 'string' &&
    message.startsWith('Failed query: ')
  ) {
    const clean = new Error(`Failed query: ${query}`);
    clean.name = nameOf(node);
    clean.stack = withFramesOf(clean.message, safeRead(node, 'stack'), safeRead(node, 'message'));
    Object.defineProperty(clean, 'query', { value: query, enumerable: true });
    return clean;
  }
  const code = safeRead(node, 'code');
  if (code === 'P2010' || code === 'P2039') {
    const adapterCause = prismaAdapterCause(node);
    const driverCode = adapterCause?.code;
    if (
      adapterCause !== undefined &&
      typeof driverCode === 'string' &&
      (SQLSTATE_DATA_EXCEPTION.test(driverCode) ||
        PRISMA_MYSQL_DRIVER_CODES.has(driverCode) ||
        constraintOrTimeoutSummary(
          prismaDriverCode(driverCode, adapterCause.message),
          adapterCause.message,
        ) !== undefined)
    ) {
      return scrubbedPrismaDriverError(node, code, driverCode, adapterCause);
    }
  }
  if (
    code === MONGO_DUPLICATE_KEY &&
    typeof message === 'string' &&
    message.includes(MONGO_DUPLICATE_KEY_TEXT)
  ) {
    return scrubbedMongoDuplicate(node, message);
  }
  const summary = constraintOrTimeoutSummary(code, message);
  if (summary !== undefined) {
    const clean = new Error(summary);
    clean.name = nameOf(node);
    clean.stack = withFramesOf(clean.message, safeRead(node, 'stack'), message);
    if (typeof code === 'string' || typeof code === 'number') {
      Object.defineProperty(clean, 'code', { value: code, enumerable: true });
    }
    return clean;
  }
  if (typeof code !== 'string') return undefined;
  if (SQLSTATE_DATA_EXCEPTION.test(code)) return scrubbedDataException(node, code);
  return MYSQL_VALUE_QUOTING_CODES.has(code) ? scrubbedMysqlError(node, code, message) : undefined;
}

/**
 * Finds the links to write: those of every replaced error, and those above it
 * that reach it. An error that refuses the change (a frozen one) gets a copy in
 * `replacements`, and the errors above that copy follow in turn.
 *
 * @returns The errors to relink, by the property to write
 */
function relinksFor(
  links: ReadonlyMap<object, ErrorLinks>,
  replacements: Map<object, Error>,
): Readonly<Record<LinkKey, ReadonlySet<object>>> {
  const parents = new Map<object, Array<readonly [parent: object, key: LinkKey]>>();
  const addParent = (child: unknown, parent: object, key: LinkKey): void => {
    if (typeof child !== 'object' || child === null) return;
    const known = parents.get(child);
    if (known === undefined) parents.set(child, [[parent, key]]);
    else known.push([parent, key]);
  };
  for (const [node, { cause, members }] of links) {
    addParent(cause, node, 'cause');
    for (const member of new Set(members)) addParent(member, node, 'errors');
  }
  // A rebuilt error carries only the fields it was given, so it gets no group.
  const relinks = { cause: new Set(replacements.keys()), errors: new Set<object>() };
  const touched = new Set(replacements.keys());
  const pending = [...touched];
  const copied = new Set<object>();
  const compared = { cause: new Set<object>(), errors: new Set<object>() };
  const relink = (node: object, key: LinkKey): void => {
    if (relinks[key].has(node) || (replacements.has(node) && !copied.has(node))) return;
    relinks[key].add(node);
    // Redefining the property as it is answers whether it can be written.
    if (copied.has(node) || redefine(node, key, safeRead(node, key))) return;
    const copy = copyOf(node);
    if (rebuilt.has(node)) rebuilt.add(copy);
    copied.add(node);
    replacements.set(node, copy);
    relinks.cause.add(node);
    relinks.errors.add(node);
    pending.push(node);
  };
  // Also runs over the errors appended on the way up.
  for (const node of pending) {
    for (const [parent, key] of parents.get(node) ?? []) {
      if (replacements.has(node)) {
        relink(parent, key);
      } else if (!compared[key].has(parent)) {
        compared[key].add(parent);
        if (!readsSame(parent, key, links.get(parent)!)) relink(parent, key);
      }
      if (!touched.has(parent)) {
        touched.add(parent);
        pending.push(parent);
      }
    }
  }
  return relinks;
}

/**
 * Whether reading a link again gives what the walk read. An accessor can build
 * a new wrapper around the driver's error on each read; the cleaned one must
 * then be written in its place.
 */
function readsSame(node: object, key: LinkKey, { cause, members }: ErrorLinks): boolean {
  if (key === 'cause') return Object.is(safeRead(node, 'cause'), cause);
  const again = readMembers(node, 0, members?.length ?? 0);
  return again?.every((member, index) => Object.is(member, members?.[index])) === true;
}

/** Sets a link, answering `false` when the error refuses the change. */
function redefine(node: object, key: LinkKey, value: unknown): boolean {
  try {
    Object.defineProperty(node, key, { value, writable: true, configurable: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies an error whose links cannot be redefined, keeping its name, message,
 * stack, own enumerable fields (a driver `code`, for example) and own symbols,
 * which carry the serializer's brands. Only an `AggregateError` is copied as
 * one: the serializer prints the `errors` of no other class. The caller sets the
 * links.
 */
function copyOf(node: object): Error {
  const original = safeRead(node, 'message');
  const message = typeof original === 'string' ? original : '';
  const copy = isAggregate(node) ? new AggregateError([], message) : new Error(message);
  for (const key of ownKeys(node)) {
    if (key !== 'cause') {
      // Writable: an own enumerable `name` or `stack` is assigned below.
      Object.defineProperty(copy, key, {
        value: safeRead(node, key),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  for (const symbol of ownSymbols(node)) {
    Object.defineProperty(copy, symbol, { value: safeRead(node, symbol), configurable: true });
  }
  keepSyscall(node, copy);
  copy.name = nameOf(node);
  const stack = safeRead(node, 'stack');
  if (typeof stack === 'string') copy.stack = stack;
  return copy;
}

function keepSyscall(node: object, copy: Error): void {
  if (Object.hasOwn(copy, 'syscall')) return;
  const syscall = safeRead(node, 'syscall');
  if (
    syscall === 'connect' ||
    syscall === 'getaddrinfo' ||
    syscall === 'read' ||
    syscall === 'write'
  ) {
    Object.defineProperty(copy, 'syscall', { value: syscall, enumerable: true });
  }
}

/**
 * Replaces the stack's header, which repeats the original message, with
 * `message`, keeping only what follows the header.
 *
 * The header is `<name>: <original message>`, and the original message may
 * span lines and quote bound values — so the header is located by finding the
 * original message itself, never by searching for the first frame-shaped
 * line, which a value such as `x\n    at forged (evil.js:1:1)` would fake
 * (M113g audit round 3, L6). When the original message is not found on the
 * stack's first line, no frames are kept: losing frames is safe, keeping a
 * header that may carry a value is not.
 */
function withFramesOf(message: string, stack: unknown, original: unknown): string {
  if (typeof stack !== 'string') return message;
  let rest: string | undefined;
  if (typeof original === 'string' && original !== '') {
    const at = stack.indexOf(original);
    if (at >= 0 && !stack.slice(0, at).includes('\n')) rest = stack.slice(at + original.length);
  } else {
    const newline = stack.indexOf('\n');
    rest = newline < 0 ? '' : stack.slice(newline);
  }
  return rest !== undefined && rest.startsWith('\n') ? message + rest : message;
}

/**
 * Reads one property of a foreign error, answering `undefined` when its
 * accessor throws.
 */
function safeRead(node: object, key: string | symbol): unknown {
  try {
    return (node as Record<string | symbol, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** {@linkcode safeRead} for an own property only; an inherited one reads as absent. */
function safeReadOwn(node: object, key: string): unknown {
  try {
    return Object.hasOwn(node, key) ? safeRead(node, key) : undefined;
  } catch {
    return undefined;
  }
}

/** `value instanceof Error`, answering `false` for a proxy that refuses the check. */
function isError(value: object): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

/** `value instanceof AggregateError`, answering `false` for a proxy that refuses the check. */
function isAggregate(value: object): boolean {
  try {
    return value instanceof AggregateError;
  } catch {
    return false;
  }
}

/** `Array.isArray`, answering `false` for a revoked proxy, which makes it throw. */
function isArray(value: unknown): boolean {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

/** The node's own enumerable keys, or none when a proxy refuses to list them. */
function ownKeys(node: object): string[] {
  try {
    return Object.keys(node);
  } catch {
    return [];
  }
}

/** The node's own symbols, or none when a proxy refuses to list them. */
function ownSymbols(node: object): symbol[] {
  try {
    return Object.getOwnPropertySymbols(node);
  } catch {
    return [];
  }
}

/** The node's name when it is a string, otherwise `'Error'`. */
function nameOf(node: object): string {
  const name = safeRead(node, 'name');
  return typeof name === 'string' ? name : 'Error';
}

/**
 * The value-free summary a rebuilt SQL driver error carries, shared so the
 * SQLSTATE, mysql2 and Prisma rebuilds cannot disagree. `code` is a SQLSTATE
 * class 22 code or a mysql2 name; `original` is the driver's own message,
 * read only for the duplicate key's name.
 */
function refusalSummary(code: string, original: unknown): string {
  const summary = constraintOrTimeoutSummary(code, original);
  if (summary !== undefined) return summary;
  if (!MYSQL_VALUE_QUOTING_CODES.has(code)) return `Data exception (SQLSTATE ${code})`;
  if (code === 'ER_DUP_ENTRY') {
    const key =
      typeof original === 'string' ? MYSQL_DUPLICATE_KEY_NAME.exec(original)?.[1] : undefined;
    return `Duplicate entry${key === undefined ? '' : ` for key '${key}'`} (MySQL ${code})`;
  }
  return `Refused value (MySQL ${code})`;
}

/**
 * Rebuilds a SQLSTATE class 22 (data exception) cause from its code alone:
 * PostgreSQL's message quotes the rejected input
 * (`invalid input syntax for type uuid: "<value>"`), so the message, stack
 * header and driver fields (`where`, `detail`) all go, while classification
 * still reads the code.
 */
function scrubbedDataException(node: Error, code: string): Error {
  const clean = new Error(refusalSummary(code, safeRead(node, 'message')));
  clean.name = nameOf(node);
  clean.stack = withFramesOf(clean.message, safeRead(node, 'stack'), safeRead(node, 'message'));
  Object.defineProperty(clean, 'code', { value: code, enumerable: true });
  const severity = safeRead(node, 'severity');
  if (typeof severity === 'string') {
    Object.defineProperty(clean, 'severity', { value: severity, enumerable: true });
  }
  return clean;
}

/**
 * Rebuilds a MySQL error whose message quotes the input from its code: the
 * message, the stack header and mysql2's `sqlMessage` and `sql` (the statement
 * with the values written in) all go. A duplicate entry keeps the name of the
 * key it hit, which carries no value. Classification still reads the code.
 */
function scrubbedMysqlError(node: Error, code: string, original: unknown): Error {
  const clean = new Error(refusalSummary(code, original));
  clean.name = nameOf(node);
  clean.stack = withFramesOf(clean.message, safeRead(node, 'stack'), original);
  Object.defineProperty(clean, 'code', { value: code, enumerable: true });
  const errno = safeRead(node, 'errno');
  if (typeof errno === 'number') {
    Object.defineProperty(clean, 'errno', { value: errno, enumerable: true });
  }
  return clean;
}

/**
 * Rebuilds MongoDB's duplicate-key error from its code: the message, the stack
 * header, `keyValue`, `errorResponse` and a bulk write's `writeErrors` all
 * carry the value and all go. The index name stays, as MySQL's key name does.
 */
function scrubbedMongoDuplicate(node: Error, message: string): Error {
  const values = message.indexOf(MONGO_DUPLICATE_KEY_VALUES);
  const index = values < 0 ? undefined : MONGO_INDEX_NAME.exec(message.slice(0, values))?.[1];
  const clean = new Error(
    `Duplicate key${index === undefined ? '' : ` for index '${index}'`} (MongoDB ${MONGO_DUPLICATE_KEY})`,
  );
  clean.name = nameOf(node);
  clean.stack = withFramesOf(clean.message, safeRead(node, 'stack'), message);
  Object.defineProperty(clean, 'code', { value: MONGO_DUPLICATE_KEY, enumerable: true });
  return clean;
}

/**
 * Rebuilds a Prisma `P2010` (raw statement) or `P2039` (model query) error
 * whose message embeds the driver's: the invocation rendering and the driver
 * message go, while the own `code` and the adapter cause's `originalCode` and
 * `kind` stay, so classification reads the rebuilt error exactly like the
 * original.
 */
function scrubbedPrismaDriverError(
  node: Error,
  code: string,
  driverCode: string,
  adapterCause: NonNullable<ReturnType<typeof prismaAdapterCause>>,
): Error {
  const summary = refusalSummary(
    prismaDriverCode(driverCode, adapterCause.message),
    adapterCause.message,
  );
  const clean = new Error(
    `${code === 'P2039' ? 'Database error' : 'Raw query failed'} (${code}): ${summary}`,
  );
  clean.name = nameOf(node);
  clean.stack = withFramesOf(clean.message, safeRead(node, 'stack'), safeRead(node, 'message'));
  Object.defineProperty(clean, 'code', { value: code, enumerable: true });
  Object.defineProperty(clean, 'meta', {
    value: {
      driverAdapterError: {
        cause: {
          originalCode: driverCode,
          ...(driverCode === MARIADB_CHECK_CODE ? { originalMessage: summary } : {}),
          ...(typeof adapterCause.kind === 'string' ? { kind: adapterCause.kind } : {}),
        },
      },
    },
    enumerable: true,
  });
  return clean;
}
