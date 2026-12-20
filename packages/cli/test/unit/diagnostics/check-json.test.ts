import { expect, it } from 'vitest';
import {
  checkJsonDocument,
  checkJsonProject,
  type ICheckJsonFinding,
} from '../../../src/diagnostics/check-json.ts';
import type { Finding } from '../../../src/diagnostics/diagnose.ts';
import { FINDING_IDS, findingId, findingPath } from '../../../src/diagnostics/ids.ts';
import { findingDocsUrl, findingRepairPath } from '../../../src/diagnostics/pointers.ts';
import { renderCheckFindings } from '../../../src/diagnostics/render.ts';
import { escapeName } from '../../../src/utils/names.ts';
import { CHECK_FINDINGS } from '../../fixtures/check-findings.ts';

it('the fixture carries one finding of every kind and both unwired outcomes', () => {
  const ids = new Set(
    Object.values(FINDING_IDS).flatMap((value) =>
      typeof value === 'string' ? [value] : Object.values(value),
    ),
  );
  expect(new Set(CHECK_FINDINGS.map(findingId))).toEqual(ids);
  const unwired = CHECK_FINDINGS.filter(
    (finding): finding is Extract<Finding, { kind: 'unwired' }> => finding.kind === 'unwired',
  );
  expect(new Set(unwired.map((finding) => finding.outcome))).toEqual(
    new Set(['unwired', 'unclassifiable']),
  );
});

it('serializes one finding of every kind to the documented shape, field by field', () => {
  for (const finding of CHECK_FINDINGS) {
    for (const strict of [false, true]) {
      const text: string[] = [];
      const counts = renderCheckFindings([finding], (line) => text.push(line), strict);
      const entry = checkJsonProject({
        dir: '/app',
        workspaceMember: false,
        findings: [finding],
        silenced: 0,
        strict,
      });
      expect(Object.keys(entry)).toEqual(['dir', 'errors', 'warnings', 'silenced', 'findings']);
      expect(entry.dir).toBe('/app');
      expect(entry.errors).toBe(counts.errors);
      expect(entry.warnings).toBe(counts.warnings);
      expect(entry.silenced).toBe(0);
      expect(entry.findings).toHaveLength(1);
      const serialized = entry.findings[0]!;
      const id = findingId(finding);
      expect(Object.keys(serialized)).toEqual([
        'id',
        'severity',
        'path',
        'message',
        'lines',
        'docsUrl',
        'repair',
      ]);
      expect(serialized.id).toBe(id);
      expect(serialized.severity).toBe(strict || id.startsWith('setu.E') ? 'error' : 'warning');
      expect(serialized.path).toBe(escapeName(findingPath(finding)));
      expect(serialized.docsUrl).toBe(findingDocsUrl(id));
      expect(serialized.repair).toBe(findingRepairPath(id, false));
      // The message and fix hints are exactly the text path's rendered lines:
      // the first line without its `severity id: ` prefix, then the rest.
      const base = id.startsWith('setu.E') ? 'error' : 'warning';
      expect(text[0]).toBe(`${base} ${id}: ${serialized.message}`);
      expect(serialized.lines).toEqual(text.slice(1));
    }
  }
});

it('carries the member name only when given, and the member repair form', () => {
  const finding = CHECK_FINDINGS[0]!;
  const member = checkJsonProject({
    dir: '/app/apps/api',
    member: 'api',
    workspaceMember: true,
    findings: [finding],
    silenced: 2,
    strict: false,
  });
  expect(Object.keys(member)).toEqual([
    'dir',
    'member',
    'errors',
    'warnings',
    'silenced',
    'findings',
  ]);
  expect(member.dir).toBe('/app/apps/api');
  expect(member.member).toBe('api');
  expect(member.silenced).toBe(2);
  expect(member.findings[0]!.repair).toBe(
    '../../node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
  );
  const standalone = checkJsonProject({
    dir: '/app',
    workspaceMember: false,
    findings: [finding],
    silenced: 0,
    strict: false,
  });
  const escaped = checkJsonProject({
    dir: '/app/apps/a\u0007b',
    member: 'a\u0007b',
    workspaceMember: true,
    findings: [],
    silenced: 0,
    strict: false,
  });
  expect(escaped.member).toBe(escapeName('a\u0007b'));
  expect(escaped.member).not.toContain('\u0007');
  expect(Object.keys(standalone)).not.toContain('member');
  expect(standalone.findings[0]!.repair).toBe(
    'node_modules/@setu-ts/cli/skills/setu-check/SKILL.md#setue001',
  );
});

it('keeps the unwired barrel suffix in message, and omits it for a stop', () => {
  const unwired = CHECK_FINDINGS.find(
    (finding) => finding.kind === 'unwired' && finding.outcome === 'unwired',
  )!;
  const stopped = CHECK_FINDINGS.find(
    (finding) => finding.kind === 'unwired' && finding.outcome === 'unclassifiable',
  )!;
  const entry = checkJsonProject({
    dir: '/app',
    workspaceMember: false,
    findings: [unwired, stopped],
    silenced: 0,
    strict: false,
  });
  const byId = new Map<string, ICheckJsonFinding>(
    entry.findings.map((serialized) => [serialized.id, serialized]),
  );
  expect(byId.get('setu.E006')!.message).toBe(
    'setu.config.ts does not reference registerGeneratedRoutes; consume the barrel exports: (src/controllers/index.ts)',
  );
  expect(byId.get('setu.W001')!.message).toBe(
    'could not classify setu.config.ts at line 1 (`globalThis`); setu check cannot tell whether it registers registerGeneratedRoutes',
  );
});

it('--strict promotes a warning to error severity and counts', () => {
  const warning = { kind: 'no-config', barrels: ['src/controllers/index.ts'] } as const;
  const lax = checkJsonProject({
    dir: '/app',
    workspaceMember: false,
    findings: [warning],
    silenced: 0,
    strict: false,
  });
  expect(lax.errors).toBe(0);
  expect(lax.warnings).toBe(1);
  expect(lax.findings[0]!.severity).toBe('warning');
  const strict = checkJsonProject({
    dir: '/app',
    workspaceMember: false,
    findings: [warning],
    silenced: 0,
    strict: true,
  });
  expect(strict.errors).toBe(1);
  expect(strict.warnings).toBe(0);
  expect(strict.findings[0]!.severity).toBe('error');
});

it('orders findings exactly as the text output prints them', () => {
  const findings = [CHECK_FINDINGS[8]!, CHECK_FINDINGS[0]!, CHECK_FINDINGS[12]!];
  const text: string[] = [];
  renderCheckFindings(findings, (line) => text.push(line));
  const printedIds = text
    .filter((line) => /^(?:error|warning) setu\./.test(line))
    .map((line) => line.split(' ')[1]!.replace(':', ''));
  const entry = checkJsonProject({
    dir: '/app',
    workspaceMember: false,
    findings,
    silenced: 0,
    strict: false,
  });
  expect(entry.findings.map((serialized) => serialized.id)).toEqual(printedIds);
});

it('a path with a control character and a quote round-trips through JSON.parse escaped', () => {
  const raw = 'src/controllers/we\u0007ird".controller.ts';
  const finding = { kind: 'artifact-unreadable', path: raw, reason: 'too-large' } as const;
  const entry = checkJsonProject({
    dir: '/ap\u0007p',
    workspaceMember: false,
    findings: [finding],
    silenced: 0,
    strict: false,
  });
  const doc = checkJsonDocument([entry]);
  const parsed = JSON.parse(JSON.stringify(doc, null, 2)) as typeof doc;
  const escaped = escapeName(raw);
  expect(escaped).toBe('src/controllers/we\\u0007ird".controller.ts');
  expect(parsed.projects[0]!.dir).toBe('/ap\\u0007p');
  expect(parsed.projects[0]!.findings[0]!.path).toBe(escaped);
  expect(parsed.projects[0]!.findings[0]!.message).toContain(escaped);
  expect(parsed.projects[0]!.findings[0]!.path).not.toContain('\u0007');
  expect(parsed).toEqual(doc);
});

it('wraps entries in the versioned document with no other fields', () => {
  const entry = checkJsonProject({
    dir: '/app',
    workspaceMember: false,
    findings: [],
    silenced: 0,
    strict: false,
  });
  expect(entry.findings).toEqual([]);
  const doc = checkJsonDocument([entry]);
  expect(Object.keys(doc)).toEqual(['version', 'projects']);
  expect(doc.version).toBe(1);
  expect(doc.projects).toEqual([entry]);
});
