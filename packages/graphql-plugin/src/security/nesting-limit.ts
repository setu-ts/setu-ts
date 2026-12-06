/**
 * Source-level nesting limit — a bound checked BEFORE the parser runs.
 *
 * graphql's parser is recursive, so a deeply nested document can exhaust the
 * call stack before any validation rule or token budget sees it. This scan
 * counts the nesting of `{` and `[` in the source text itself, so a document
 * over the limit is refused for the cost of one linear pass and never reaches
 * `parse`.
 *
 * It counts only structural nesting: a brace inside a string, a block string,
 * or a `#` comment is text, not a level. It never recurses — a single forward
 * cursor and an integer depth counter — so a 100,000-level document costs a
 * linear scan and cannot overflow the stack itself. It returns `true` at the
 * first level over the limit, so a pathological document is abandoned as soon
 * as it is proven over budget rather than scanned to its end.
 *
 * A normal string ends at its closing quote or, unterminated, at the next line
 * break, as graphql's lexer ends it; an unterminated block string runs to the
 * end of the source. Either is a syntax error graphql's parser reports
 * afterwards.
 *
 * @module
 */

/**
 * Report whether `source` is nested deeper than `maxNestingDepth`.
 *
 * Nesting is the number of currently open `{` and `[` at any point in the
 * source, ignoring those inside comments, strings, and block strings.
 *
 * @param source - The raw GraphQL document
 * @param maxNestingDepth - The maximum allowed nesting; `0` is never passed in (the caller skips the check)
 * @returns `true` as soon as the open `{` plus `[` count exceeds the limit, otherwise `false`
 */
export function exceedsNesting(source: string, maxNestingDepth: number): boolean {
  const length = source.length;
  let depth = 0;
  let index = 0;

  while (index < length) {
    const char = source[index];

    // A comment runs from `#` to the next line break (`\n` or `\r`). The `#`
    // itself does not open a level, and nothing inside is counted.
    if (char === '#') {
      index += 1;
      while (index < length && source[index] !== '\n' && source[index] !== '\r') {
        index += 1;
      }
      continue;
    }

    // A normal string or a block string: nothing inside either is counted.
    if (char === '"') {
      if (source[index + 1] === '"' && source[index + 2] === '"') {
        // Block string: ends at `"""`, except an escaped `\"""` which is
        // content, not the terminator.
        index += 3;
        while (index < length) {
          if (
            source[index] === '\\' &&
            source[index + 1] === '"' &&
            source[index + 2] === '"' &&
            source[index + 3] === '"'
          ) {
            index += 4;
            continue;
          }
          if (source[index] === '"' && source[index + 1] === '"' && source[index + 2] === '"') {
            index += 3;
            break;
          }
          index += 1;
        }
      } else {
        // Normal string: `\` escapes the next character, so `\"` is content
        // and the scan skips both rather than ending the string there.
        index += 1;
        while (index < length) {
          if (source[index] === '\\') {
            index += 2;
            continue;
          }
          if (source[index] === '"') {
            index += 1;
            break;
          }
          // graphql's lexer ends a normal string at a line break (an
          // unterminated string); stop here too, so braces after it count.
          if (source[index] === '\n' || source[index] === '\r') {
            break;
          }
          index += 1;
        }
      }
      continue;
    }

    if (char === '{' || char === '[') {
      depth += 1;
      if (depth > maxNestingDepth) {
        return true;
      }
      index += 1;
      continue;
    }

    // A closing brace never drives the count below zero: a stray `}` is a
    // syntax error the parser reports, not a way to buy depth back.
    if (char === '}' || char === ']') {
      if (depth > 0) {
        depth -= 1;
      }
      index += 1;
      continue;
    }

    index += 1;
  }

  return false;
}

/**
 * Whether a variables value nests objects and arrays deeper than
 * `maxNestingDepth`.
 *
 * Variables travel as JSON beside the document, so the source scan above never
 * sees them, yet graphql coerces a value for a recursive input type with a
 * recursive walk. Each object or array counts one level, the variables object
 * itself included, so `{ "a": { "b": [1] } }` is three levels deep. The walk
 * uses an explicit stack and stops at the first container over the limit. A
 * container reached twice (only possible for a value built in code, never for
 * parsed JSON) is walked again only when reached deeper than before, so a
 * shared part is measured at its deepest position; a container met again on
 * its own path is a cycle — infinitely deep — and is refused at once.
 *
 * @param value - The variables value (any JSON-like value)
 * @param maxNestingDepth - The deepest nesting allowed; the caller skips `0`
 * @returns `true` once a container sits deeper than `maxNestingDepth`
 */
export function variablesExceedNesting(value: unknown, maxNestingDepth: number): boolean {
  const deepest = new WeakMap<object, number>();
  // Containers on the path from the root to the one being walked: meeting one
  // of them again is a cycle, refused whatever the limit (a limit as large as
  // Number.MAX_SAFE_INTEGER would otherwise keep the walk going).
  const onPath = new Set<object>();
  type Step =
    | { readonly kind: 'enter'; readonly value: unknown; readonly depth: number }
    | { readonly kind: 'leave'; readonly value: object };
  const stack: Step[] = [{ kind: 'enter', value, depth: 1 }];

  while (stack.length > 0) {
    const step = stack.pop();
    if (step === undefined) continue;
    if (step.kind === 'leave') {
      onPath.delete(step.value);
      continue;
    }
    const current = step.value;
    if (current === null || typeof current !== 'object') continue;
    if (onPath.has(current)) return true;
    const previous = deepest.get(current);
    if (previous !== undefined && previous >= step.depth) continue;
    deepest.set(current, step.depth);
    if (step.depth > maxNestingDepth) return true;
    onPath.add(current);
    stack.push({ kind: 'leave', value: current });
    const children = Array.isArray(current) ? current : Object.values(current);
    for (const child of children) {
      if (child !== null && typeof child === 'object') {
        stack.push({ kind: 'enter', value: child, depth: step.depth + 1 });
      }
    }
  }

  return false;
}
