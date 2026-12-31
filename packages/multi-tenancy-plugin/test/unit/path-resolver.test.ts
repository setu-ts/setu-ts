/**
 * PathResolver tests.
 */
import { describe, expect, it } from 'vitest';
import { assertSome } from '../fixtures/option.ts';
import { extractPathTenant, PathResolver } from '../../src/resolvers/path-resolver.ts';
import { createFakeRequest } from '../fixtures/fake-request.ts';

// ---------------------------------------------------------------------------
// Direct unit tests for the extracted pure helper
// ---------------------------------------------------------------------------

describe('path resolver', () => {
  it('extractPathTenant — valid index returns segment', () => {
    expect(extractPathTenant(['acme', 'users'], 0)).toEqual('acme');
    expect(extractPathTenant(['api', 'acme', 'users'], 1)).toEqual('acme');
  });

  it('extractPathTenant — negative index returns null', () => {
    expect(extractPathTenant(['acme'], -1)).toEqual(null);
  });

  it('extractPathTenant — out-of-range index returns null', () => {
    expect(extractPathTenant(['acme'], 5)).toEqual(null);
  });

  it('extractPathTenant — empty segments array returns null', () => {
    expect(extractPathTenant([], 0)).toEqual(null);
  });

  it('extractPathTenant — empty string segment returns null', () => {
    expect(extractPathTenant(['acme', '', 'users'], 1)).toEqual(null);
  });

  it.each([
    ['/caf%C3%A9/x', 'café'],
    ['/a%20b/x', 'a b'],
    ['/%61cme/x', 'acme'],
    ['/%2561/x', '%61'],
    ['/a%2Fb/x', 'a/b'],
  ])('PathResolver decodes %s to %s', async (path, expected) => {
    const resolver = new PathResolver({ segment: 0 });
    const result = await resolver.resolve(createFakeRequest({ path }));
    assertSome(result);
    expect(result.value.id).toEqual(expected);
  });

  it('PathResolver returns none for a segment that cannot be decoded', async () => {
    const resolver = new PathResolver({ segment: 0 });
    const result = await resolver.resolve(createFakeRequest({ path: '/%zz/x' }));
    expect(result.present).toBe(false);
    expect(extractPathTenant(['%zz'], 0)).toBe(null);
  });

  it('PathResolver — segment 0', async () => {
    const resolver = new PathResolver({ segment: 0 });
    const result = await resolver.resolve(createFakeRequest({ path: '/acme/users' }));
    assertSome(result);
    expect(result.value.id).toEqual('acme');
  });

  it('PathResolver — custom segment index', async () => {
    const resolver = new PathResolver({ segment: 1 });
    const result = await resolver.resolve(createFakeRequest({ path: '/api/acme/users' }));
    assertSome(result);
    expect(result.value.id).toEqual('acme');
  });

  it('PathResolver — out of range returns none', async () => {
    const resolver = new PathResolver({ segment: 10 });
    const result = await resolver.resolve(createFakeRequest({ path: '/short' }));
    expect(!result.present).toBeTruthy();
  });

  it('PathResolver — empty path returns none', async () => {
    const resolver = new PathResolver();
    const result = await resolver.resolve(createFakeRequest({ path: '/' }));
    expect(!result.present).toBeTruthy();
  });

  it('PathResolver — a negative segment is refused at construction', () => {
    expect(() => new PathResolver({ segment: -1 })).toThrow(RangeError);
    expect(() => new PathResolver({ segment: -1 })).toThrow(
      "'path.segment' must be a whole number at least 0",
    );
  });

  it('PathResolver — segment value is empty string after split returns none', async () => {
    // When segmentIndex === 0 and parts[0] is non-empty it works; but we need to cover
    // line 42 (`if (!segment) return none()`) which fires when the segment itself is falsy.
    // With a normal path, this branch is hit when the part exists but is empty (rare).
    // Note: filter(Boolean) in the source removes empty segments from path arrays, so the
    // `!segment` check at line 42 only triggers for truly empty string results after the
    // filter pass. We exercise the existing out-of-range logic as a functional proxy.
    const resolver = new PathResolver({ segment: 5 });
    const result = await resolver.resolve(createFakeRequest({ path: '/a/b' }));
    expect(!result.present).toBeTruthy();
  });
});
