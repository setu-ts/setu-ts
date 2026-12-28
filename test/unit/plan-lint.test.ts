/**
 * The plan linter's compatibility-statement rule.
 *
 * The rule exists so the release that carries a breaking change is chosen when
 * the break is designed (plan time) rather than discovered when a version is
 * cut; each case here shows the refusal firing and its corrected plan passing.
 *
 * @module
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { isCanonicalPlanName, lintText, planRootFiles } from '../../scripts/plan-lint.ts';

const SECTIONS = [
  '## 0. Objective & scope',
  '## 1. Contracts verified from SOURCE',
  '## 2. Committed-doc conflicts',
  '## 3. Design decisions',
  '## 4. Exported surface — every symbol names its consumer',
  '## 5. Implementation files',
  '## 6. Test plan',
  '## 7. Verification gates',
  '## 9. Out of scope',
];

/** A plan with every required section, and the given text under §4. */
function plan(surface: string, applications = '**Breaking for applications:** none'): string {
  return SECTIONS.map((heading) =>
    heading.startsWith('## 4.')
      ? `${heading}\n\n${surface}\n\n${applications}\n`
      : `${heading}\n\nText.\n`,
  ).join('\n');
}

const messages = (text: string) =>
  lintText('plans/milestone-999-x.md', text).errors.map((e) => e.message);

describe('plan-lint compatibility statement', () => {
  it('requires the statement, naming the two accepted forms', () => {
    const [message] = messages(plan('| Exported symbol | Kind | Consumer |\n| - | - | - |'));
    expect(message).toContain('missing compatibility statement');
    expect(message).toContain('**Breaking for implementors:** none');
    expect(message).toContain('ships in minor <X.Y.0>');
  });

  it('accepts `none` with a reason', () => {
    expect(
      messages(plan('**Breaking for implementors:** none — every addition is optional.')),
    ).toEqual([]);
  });

  it('accepts a break that names the minor carrying it, including across a reflowed line', () => {
    const inline =
      '**Breaking for implementors:** `Prompter.select` changes type — ships in minor `0.9.0`.';
    expect(messages(plan(inline))).toEqual([]);
    const reflowed =
      '**Breaking for implementors:** `IFoo` gains a required member, which breaks a\n' +
      'hand-written implementor — ships in minor 0.10.0.';
    expect(messages(plan(reflowed))).toEqual([]);
    expect(
      messages(
        plan('**Breaking for implementors:** a required member; carried by the next minor.'),
      ),
    ).toEqual([]);
  });

  it('refuses a break that names no minor, at the statement line', () => {
    const text = plan('**Breaking for implementors:** `IFoo.bar` becomes required.');
    const errors = lintText('plans/milestone-999-x.md', text).errors;
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('names a break but no minor release to carry it');
    expect(errors[0].line).toBe(text.split('\n').findIndex((l) => l.startsWith('**Breaking')) + 1);
  });

  it("does not read a mention two paragraphs later as the statement's minor", () => {
    const text = plan(
      '**Breaking for implementors:** `IFoo.bar` becomes required.\n\nUnrelated: 0.9.0.',
    );
    expect(messages(text)).toHaveLength(1);
  });

  it('still reports the pre-existing rules beside it', () => {
    const text = plan('**Breaking for implementors:** none') + '\n<FILL: left>\n';
    const found = messages(text);
    expect(found.some((m) => m.includes('unfilled template placeholder'))).toBe(true);
    expect(found.some((m) => m.includes('compatibility statement'))).toBe(false);
  });

  it('requires the applications statement, naming it', () => {
    const text = plan('**Breaking for implementors:** none', '');
    const errors = lintText('plans/milestone-999-x.md', text).errors;
    expect(errors).toHaveLength(1);
    expect(errors[0].line).toBeNull();
    expect(errors[0].message).toContain('missing compatibility statement');
    expect(errors[0].message).toContain('**Breaking for applications:** none');
    expect(errors[0].message).toContain('**Breaking for applications:** <what>');
  });

  it('accepts `none` for applications, in any case', () => {
    expect(messages(plan('**Breaking for implementors:** none'))).toEqual([]);
    expect(
      messages(
        plan(
          '**Breaking for implementors:** none',
          '**Breaking for applications:** None — every addition is optional.',
        ),
      ),
    ).toEqual([]);
  });

  it('accepts an applications break naming the minor on the paragraph second line', () => {
    expect(
      messages(
        plan(
          '**Breaking for implementors:** none',
          '**Breaking for applications:** the `timeout` option is removed,\n' +
            'which breaks callers — ships in minor 0.9.0.',
        ),
      ),
    ).toEqual([]);
  });

  it('refuses an applications break that names no minor, at the statement line', () => {
    const text = plan(
      '**Breaking for implementors:** none',
      '**Breaking for applications:** the `timeout` option is removed.',
    );
    const errors = lintText('plans/milestone-999-x.md', text).errors;
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain(
      'the applications statement names a break but no minor release to carry it',
    );
    expect(errors[0].line).toBe(
      text.split('\n').findIndex((l) => l.startsWith('**Breaking for applications')) + 1,
    );
  });

  it('does not read a version two paragraphs later as the applications statement minor', () => {
    const text = plan(
      '**Breaking for implementors:** none',
      '**Breaking for applications:** the `timeout` option is removed.\n\nUnrelated: 0.9.0.',
    );
    expect(messages(text)).toHaveLength(1);
  });

  it('reports both statements missing as two errors, one for each', () => {
    const text = plan('| Exported symbol | Kind | Consumer |\n| - | - | - |', '');
    const errors = lintText('plans/milestone-999-x.md', text).errors;
    expect(errors).toHaveLength(2);
    expect(errors[0].line).toBeNull();
    expect(errors[0].message).toContain('**Breaking for implementors:**');
    expect(errors[1].line).toBeNull();
    expect(errors[1].message).toContain('**Breaking for applications:**');
  });

  it('does not take a statement minor from the other statement', () => {
    const implementorsBreak = '**Breaking for implementors:** `IFoo.bar` becomes required.';
    const applicationsBreak = '**Breaking for applications:** the `timeout` option is removed.';
    expect(
      messages(plan(implementorsBreak, applicationsBreak + ' Ships in minor 0.9.0.')),
    ).toHaveLength(1);
    expect(
      messages(plan(implementorsBreak + ' Ships in minor 0.9.0.', applicationsBreak)),
    ).toHaveLength(1);
    // The same with no blank line between the two.
    const adjacent = `${implementorsBreak}\n${applicationsBreak} Ships in minor 0.9.0.`;
    expect(messages(plan(adjacent, ''))).toHaveLength(1);
  });

  // A release branch and `main` hold no `plans/` directory, so there is no template to read there.
  it.skipIf(!existsSync('plans/TEMPLATE.md'))(
    'holds both statements in the committed TEMPLATE',
    async () => {
      const template = await readFile('plans/TEMPLATE.md', 'utf8');
      expect(template).toContain('**Breaking for implementors:**');
      expect(template).toContain('**Breaking for applications:**');
    },
  );
});

describe('plan-lint canonical root names', () => {
  it('accepts a milestone number, a letter, and a numbered part of a lettered milestone', () => {
    expect(isCanonicalPlanName('milestone-98-x.md')).toBe(true);
    expect(isCanonicalPlanName('milestone-111e-x.md')).toBe(true);
    expect(isCanonicalPlanName('milestone-111e1-prettier-eslint.md')).toBe(true);
  });

  it('refuses scratch names and a part without its letter', () => {
    expect(isCanonicalPlanName('milestone-111e12-x.md')).toBe(false);
    expect(isCanonicalPlanName('fix-round-2.md')).toBe(false);
    expect(isCanonicalPlanName('milestone-111e1.md')).toBe(false);
  });
});

describe('planRootFiles', () => {
  const entry = (name: string, file = true) => ({ name, isFile: () => file });

  it('lists only Markdown files', async () => {
    const files = await planRootFiles(() =>
      Promise.resolve([entry('milestone-1-x.md'), entry('notes.txt'), entry('reviews', false)]),
    );
    expect(files).toEqual(['milestone-1-x.md']);
  });

  it('reads a tree without plans/ as holding no plans', async () => {
    const missing = Object.assign(new Error('no plans'), { code: 'ENOENT' });
    expect(await planRootFiles(() => Promise.reject(missing))).toEqual([]);
  });

  it('rethrows any other read failure', async () => {
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    await expect(planRootFiles(() => Promise.reject(denied))).rejects.toThrow('denied');
  });

  it('reads the real directory by default', async () => {
    expect(Array.isArray(await planRootFiles())).toBe(true);
  });
});
