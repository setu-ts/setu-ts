import { describe, expect, it } from 'vitest';
import { FINDING_IDS } from '../../../src/diagnostics/ids.ts';
import {
  findingAnchor,
  findingDocsUrl,
  findingRepairPath,
  REPAIR_SKILL_FILE,
} from '../../../src/diagnostics/pointers.ts';

const ALL_IDS = Object.values(FINDING_IDS).flatMap((value) =>
  typeof value === 'string' ? [value] : Object.values(value),
);

describe('finding pointers', () => {
  it('slugs an id the way a GitHub-style Markdown renderer slugs its heading', () => {
    expect(findingAnchor('setu.E001')).toBe('setue001');
    expect(findingAnchor('setu.W008')).toBe('setuw008');
  });

  it('builds the site URL of the repair section', () => {
    expect(findingDocsUrl('setu.E005')).toBe(
      'https://setu-ts.dev/packages/cli/check-repairs/#setue005',
    );
  });

  it('builds the installed path for a project and for a workspace member', () => {
    expect(findingRepairPath('setu.E001', false)).toBe(
      `node_modules/@setu-ts/cli/${REPAIR_SKILL_FILE}#setue001`,
    );
    expect(findingRepairPath('setu.E001', true)).toBe(
      `../../node_modules/@setu-ts/cli/${REPAIR_SKILL_FILE}#setue001`,
    );
  });

  it('gives every finding id a distinct anchor', () => {
    expect(ALL_IDS).toHaveLength(28);
    expect(new Set(ALL_IDS.map(findingAnchor)).size).toBe(ALL_IDS.length);
  });
});
