import { describe, expect, it } from 'vitest';
import { hasPackage, notInstalledAddables } from '../../../src/agents/not-installed.ts';
import type { ProjectFacts } from '../../../src/agents/facts.ts';
import { agentFacts } from '../../fixtures/agent-facts.ts';

const addableNames = (facts: ProjectFacts): string[] =>
  notInstalledAddables(facts).map(([name]) => name);

describe('whether a project has a package', () => {
  it('counts a package the project declares directly, and nothing it does not', () => {
    const facts = agentFacts({ installed: new Set(['common', 'cache-plugin']) });
    expect(hasPackage(facts, 'cache-plugin')).toBe(true);
    expect(hasPackage(facts, 'auth-plugin')).toBe(false);
    expect(hasPackage(agentFacts({ installed: new Set<string>() }), 'common')).toBe(false);
  });

  it('counts a package the project has through its starter, configured arm or not', () => {
    const facts = agentFacts({ installed: new Set(['full-stack-starter']) });
    // Cache and storage are always registered; auth and the page plugin only once configured.
    for (const pkg of ['cache-plugin', 'storage-plugin', 'auth-plugin', 'react-router-plugin'])
      expect(hasPackage(facts, pkg), pkg).toBe(true);
    expect(hasPackage(facts, 'idempotency-plugin')).toBe(false);
    expect(hasPackage(facts, 'full-stack-starter')).toBe(true);
  });

  it('reads only the starter the project names', () => {
    const rest = agentFacts({ installed: new Set(['rest-starter']) });
    expect(hasPackage(rest, 'auth-plugin')).toBe(true);
    expect(hasPackage(rest, 'cache-plugin')).toBe(false);
    expect(hasPackage(rest, 'messaging-plugin')).toBe(false);
    const microservice = agentFacts({ installed: new Set(['microservice-starter']) });
    expect(hasPackage(microservice, 'messaging-plugin')).toBe(true);
    expect(hasPackage(microservice, 'cache-plugin')).toBe(false);
  });

  it('keeps the Not installed list on the same rule, so both sections agree', () => {
    const starter = agentFacts({ installed: new Set(['full-stack-starter']) });
    expect(hasPackage(starter, 'cache-plugin')).toBe(true);
    expect(addableNames(starter)).not.toContain('cache');
    expect(addableNames(starter)).not.toContain('storage');
    // A package no starter provides stays listed.
    expect(addableNames(starter)).toContain('idempotency');
    const rest = agentFacts({ installed: new Set(['rest-starter']) });
    expect(hasPackage(rest, 'cache-plugin')).toBe(false);
    expect(addableNames(rest)).toContain('cache');
    expect(hasPackage(agentFacts(), 'cache-plugin')).toBe(false);
    expect(addableNames(agentFacts())).toContain('cache');
  });
});
