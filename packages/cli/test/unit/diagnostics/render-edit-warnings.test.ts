/**
 * Unit tests for {@linkcode renderEditWarnings}: a multi-line removed entry
 * prints one indented line per source line, and every piece still escapes the
 * control characters a terminal must not receive raw.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { renderEditWarnings } from '../../../src/diagnostics/render.ts';

const PATH = '/app/src/modules/orders/index.ts';
const RELATIVE = 'src/modules/orders/index.ts';
const HEADER = `warning: ${RELATIVE} differs from what setu sync writes; rewriting it removes:`;

function render(entries: readonly string[]): string[] {
  const lines: string[] = [];
  renderEditWarnings(new Map([[RELATIVE, entries]]), '/app', [PATH], (line) => lines.push(line));
  return lines;
}

describe('renderEditWarnings', () => {
  it('prints a multi-line entry one indented line per source line, with no escaped newline', () => {
    const lines = render(['/**\n * One.\n * Two.\n */']);
    expect(lines).toEqual([HEADER, '    /**', '     * One.', '     * Two.', '     */']);
    expect(lines.join('\n')).not.toContain('\\u000a');
  });

  it('still escapes a control character inside a removed entry', () => {
    const lines = render(['\u001b[31m']);
    expect(lines).toEqual([HEADER, '    \\u001b[31m']);
    expect(lines.join('\n')).not.toContain('\u001b');
  });
});
