/** The freshness comparison `setu agents --check` and `setu check` share. @module */
import { describe, expect, it } from 'vitest';
import { VERSION } from '../../../src/constants.ts';
import { collectBriefStates, MalformedBriefMarkersError } from '../../../src/agents/staleness.ts';
import { BRIEF_BEGIN as begin, BRIEF_END as end } from '../../../src/agents/brief-file.ts';
import { createFakeFs } from '../../fixtures/fake-fs.ts';

/** A section shaped exactly as `renderBrief` renders it, with a swappable version and body. */
function planned(version: string, body = 'body'): string {
  return `${begin}\n\n# Setu-TS ${version} — agent brief\n\n${body}\n\n${end}\n`;
}

describe('collectBriefStates', () => {
  it('reports current when the section matches after whitespace folding', async () => {
    const fs = createFakeFs({ '/app/AGENTS.md': planned(VERSION) });
    const [state] = await collectBriefStates(fs, '/app', [
      { dir: '/app', section: planned(VERSION).replace('body', '  body  ') },
    ]);
    expect(state).toEqual({ path: '/app/AGENTS.md', state: 'current', version: VERSION });
  });
  it('reports stale when anything besides the heading version differs', async () => {
    const fs = createFakeFs({ '/app/AGENTS.md': planned(VERSION, 'old body') });
    const [state] = await collectBriefStates(fs, '/app', [
      { dir: '/app', section: planned(VERSION, 'new body') },
    ]);
    expect(state).toEqual({ path: '/app/AGENTS.md', state: 'stale', version: VERSION });
  });
  it('reports a version-stamp-only difference as stamped and names the version on disk', async () => {
    const fs = createFakeFs({ '/app/AGENTS.md': planned('0.12.0') });
    const [state] = await collectBriefStates(fs, '/app', [
      { dir: '/app', section: planned(VERSION) },
    ]);
    expect(state).toEqual({ path: '/app/AGENTS.md', state: 'stamped', version: '0.12.0' });
  });
  it('reports a missing or marker-less section as stale, whatever the planned version', async () => {
    const fs = createFakeFs();
    const [state] = await collectBriefStates(fs, '/app', [
      { dir: '/app', section: planned(VERSION) },
    ]);
    expect(state).toEqual({ path: '/app/AGENTS.md', state: 'stale', version: '' });
  });
  it('refuses a heading edited away as stale, not stamped', async () => {
    const fs = createFakeFs({
      '/app/AGENTS.md': planned(VERSION).replace(/^# Setu-TS .*$/m, '# A personal heading'),
    });
    const [state] = await collectBriefStates(fs, '/app', [
      { dir: '/app', section: planned(VERSION) },
    ]);
    expect(state).toEqual({ path: '/app/AGENTS.md', state: 'stale', version: '' });
  });
  it('refuses a planned section without the heading as stale', async () => {
    // A section this CLI never renders: the comparison stays fail-closed.
    const fs = createFakeFs({ '/app/AGENTS.md': planned(VERSION) });
    const [state] = await collectBriefStates(fs, '/app', [
      { dir: '/app', section: `${begin}\n\nno heading\n\n${end}\n` },
    ]);
    expect(state).toEqual({ path: '/app/AGENTS.md', state: 'stale', version: VERSION });
  });
  it('refuses malformed markers with the brief path in the error', async () => {
    const fs = createFakeFs({ '/app/AGENTS.md': `${begin}${begin}${end}` });
    // `setu check` matches this refusal by class, so the class is the contract.
    await expect(
      collectBriefStates(fs, '/app', [{ dir: '/app', section: planned(VERSION) }]),
    ).rejects.toThrow(MalformedBriefMarkersError);
    await expect(
      collectBriefStates(fs, '/app', [{ dir: '/app', section: planned(VERSION) }]),
    ).rejects.toThrow('/app/AGENTS.md: expected exactly one begin marker and one end marker');
  });
  it('refuses a brief whose AGENTS.md resolves outside the root', async () => {
    const fs = createFakeFs({ '/elsewhere/AGENTS.md': planned(VERSION) });
    await expect(
      collectBriefStates(fs, '/app', [{ dir: '/elsewhere', section: planned(VERSION) }]),
    ).rejects.toThrow(/outside/);
  });
  it('returns one state per brief, in order', async () => {
    const fs = createFakeFs({
      '/ws/AGENTS.md': planned('0.11.0'),
      '/ws/apps/api/AGENTS.md': planned(VERSION),
    });
    const states = await collectBriefStates(fs, '/ws', [
      { dir: '/ws', section: planned(VERSION) },
      { dir: '/ws/apps/api', section: planned(VERSION) },
    ]);
    expect(states.map((state) => [state.path, state.state])).toEqual([
      ['/ws/AGENTS.md', 'stamped'],
      ['/ws/apps/api/AGENTS.md', 'current'],
    ]);
  });
});
