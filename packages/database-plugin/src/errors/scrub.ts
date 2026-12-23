/**
 * Removes bound values before driver errors reach an egress sink: Drizzle's
 * `Failed query:` wrapper, SQLSTATE class 22 messages that quote the input,
 * the MySQL messages that do (1366, 1292, 1525, 1411, 1526, 1690, 3854 and 1062), and Prisma's
 * `P2010`/`P2039` wrappers, whose message embeds one of those driver errors.
 */
import { MAX_CAUSE_DEPTH, prismaAdapterCause } from './classify.ts';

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
]);

/**
 * The key name MySQL writes at the END of a duplicate-entry message. Anchored
 * there and limited to identifier characters, so a value that itself contains
 * `' for key '…'` is never read as the key.
 */
const MYSQL_DUPLICATE_KEY_NAME = /' for key '([\w$.-]+)'$/;

/**
 * How many errors one scrub visits. It bounds a large `Promise.any` group; the
 * members are visited in order, so the ones a log prints first come first.
 */
const MAX_SCRUBBED_ERRORS = 512;

/**
 * The errors this module built. A repository error thrown inside
 * `db.transaction` is scrubbed once by the repository and again when the
 * transaction rejects; a rebuilt error no longer holds the driver's message,
 * so rebuilding it again would lose the name of the duplicate key.
 */
const rebuilt = new WeakSet<object>();

/** What one walk found: the errors, inner before outer, and each one's grouped members. */
interface ErrorTree {
  readonly nodes: readonly object[];
  readonly members: ReadonlyMap<object, readonly unknown[]>;
}

/**
 * Collects an error, its causes and the members of its `errors` group (an
 * `AggregateError`), each once, `MAX_CAUSE_DEPTH` levels deep and at most
 * {@linkcode MAX_SCRUBBED_ERRORS} in all.
 */
function errorTree(error: unknown): ErrorTree {
  const visited = new Set<object>();
  const nodes: object[] = [];
  const members = new Map<object, readonly unknown[]>();
  const visit = (value: unknown, depth: number): void => {
    if (typeof value !== 'object' || value === null) return;
    if (depth === MAX_CAUSE_DEPTH || visited.has(value)) return;
    if (visited.size === MAX_SCRUBBED_ERRORS) return;
    visited.add(value);
    visit(safeRead(value, 'cause'), depth + 1);
    const group = groupedErrors(value);
    if (group !== undefined) {
      members.set(value, group);
      for (const member of group) {
        if (visited.size === MAX_SCRUBBED_ERRORS) break;
        visit(member, depth + 1);
      }
    }
    nodes.push(value);
  };
  visit(error, 0);
  return { nodes, members };
}

/** A copy of the node's `errors` array, or `undefined` when it has none that can be read. */
function groupedErrors(node: object): readonly unknown[] | undefined {
  try {
    const errors = (node as { errors?: unknown }).errors;
    return Array.isArray(errors) ? errors.slice() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Scrubs query wrappers, data exceptions, MySQL's value-quoting messages and
 * Prisma's `P2010`/`P2039` wrappers over a bounded, cycle-safe walk of the
 * causes and grouped `errors`. Other nodes retain their identity and driver
 * fields.
 * @param error - The original rejection
 * @returns The diagnostic without bound values
 * @internal
 */
export function scrubDriverError(error: unknown): unknown {
  const { nodes, members } = errorTree(error);
  const replacements = new Map<object, object>();
  for (const node of nodes) {
    if (rebuilt.has(node) || !isError(node)) continue;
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
      replacements.set(node, clean);
      continue;
    }
    const code = safeRead(node, 'code');
    if (code === 'P2010' || code === 'P2039') {
      const adapterCause = prismaAdapterCause(node);
      const driverCode = adapterCause?.code;
      if (
        adapterCause !== undefined &&
        typeof driverCode === 'string' &&
        (SQLSTATE_DATA_EXCEPTION.test(driverCode) || PRISMA_MYSQL_DRIVER_CODES.has(driverCode))
      ) {
        replacements.set(node, scrubbedPrismaDriverError(node, code, driverCode, adapterCause));
        continue;
      }
    }
    if (typeof code === 'string' && SQLSTATE_DATA_EXCEPTION.test(code)) {
      replacements.set(node, scrubbedDataException(node, code));
    } else if (typeof code === 'string' && MYSQL_VALUE_QUOTING_CODES.has(code)) {
      replacements.set(node, scrubbedMysqlError(node, code, message));
    }
  }
  for (const clean of replacements.values()) rebuilt.add(clean);
  // Every replacement is allocated before linking, then links are made inner
  // first: a wrapper that cannot be redefined (a frozen error) is itself
  // replaced by a copy, and the nodes above it link to that copy. The error
  // path must never become the fault, so no relink is allowed to throw.
  const linked = (value: unknown): unknown =>
    typeof value === 'object' && value !== null ? (replacements.get(value) ?? value) : value;
  for (const node of nodes) {
    const replacement = replacements.get(node);
    const target = replacement ?? node;
    const cause = safeRead(node, 'cause');
    const nextCause = linked(cause);
    const relinkCause =
      nextCause !== undefined && (replacement !== undefined || nextCause !== cause);
    // A rebuilt node carries only the fields it was given, so it has no group.
    const group = replacement === undefined ? members.get(node) : undefined;
    const nextGroup = group?.map(linked);
    const relinkGroup = nextGroup?.some((member, index) => member !== group?.[index]) === true;
    if (!relinkCause && !relinkGroup) continue;
    try {
      if (relinkCause) {
        Object.defineProperty(target, 'cause', {
          value: nextCause,
          writable: true,
          configurable: true,
        });
      }
      if (relinkGroup) {
        Object.defineProperty(target, 'errors', {
          value: nextGroup,
          writable: true,
          configurable: true,
        });
      }
    } catch {
      replacements.set(node, copyWithLinks(node, nextCause, nextGroup));
    }
  }
  return linked(error);
}

/**
 * Copies an error whose links cannot be redefined, keeping its name, message,
 * stack and own enumerable fields (a driver `code`, for example). A group
 * stays an `AggregateError`.
 */
function copyWithLinks(
  node: object,
  cause: unknown,
  errors: readonly unknown[] | undefined,
): Error {
  const original = safeRead(node, 'message');
  const message = typeof original === 'string' ? original : '';
  const options = cause === undefined ? undefined : { cause };
  const copy =
    errors === undefined
      ? new Error(message, options)
      : new AggregateError(errors, message, options);
  for (const key of ownKeys(node)) {
    if (key !== 'cause' && key !== 'errors') {
      // Writable: an own enumerable `name` or `stack` is assigned below.
      Object.defineProperty(copy, key, {
        value: safeRead(node, key),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  copy.name = nameOf(node);
  const stack = safeRead(node, 'stack');
  if (typeof stack === 'string') copy.stack = stack;
  return copy;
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
function safeRead(node: object, key: string): unknown {
  try {
    return (node as Record<string, unknown>)[key];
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

/** The node's name when it is a string, otherwise `'Error'`. */
function nameOf(node: object): string {
  const name = safeRead(node, 'name');
  return typeof name === 'string' ? name : 'Error';
}

/**
 * The value-free summary every rebuilt driver error carries, shared so the
 * SQLSTATE, mysql2 and Prisma rebuilds cannot disagree. `code` is a SQLSTATE
 * class 22 code or a mysql2 name; `original` is the driver's own message,
 * read only for the duplicate key's name.
 */
function refusalSummary(code: string, original: unknown): string {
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
    PRISMA_MYSQL_DRIVER_CODES.get(driverCode) ?? driverCode,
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
          ...(typeof adapterCause.kind === 'string' ? { kind: adapterCause.kind } : {}),
        },
      },
    },
    enumerable: true,
  });
  return clean;
}
