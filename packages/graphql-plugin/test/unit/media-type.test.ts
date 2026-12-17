/**
 * Tests for media-type.ts
 */

import { describe, expect, it } from 'vitest';
import {
  CONTENT_TYPE_GRAPHQL,
  CONTENT_TYPE_JSON,
  negotiateGraphqlMediaType,
} from '../../src/http/media-type.ts';

describe('media-type', () => {
  it('returns json for null accept', () => {
    expect(negotiateGraphqlMediaType(null)).toBe('json');
  });

  it('returns json for empty accept', () => {
    expect(negotiateGraphqlMediaType('')).toBe('json');
  });

  it('returns json for application/json', () => {
    expect(negotiateGraphqlMediaType('application/json')).toBe('json');
  });

  it('returns graphql-response for application/graphql-response+json', () => {
    expect(negotiateGraphqlMediaType('application/graphql-response+json')).toBe('graphql-response');
  });

  it('returns graphql-response when graphql-response is in multi-value accept', () => {
    expect(negotiateGraphqlMediaType('text/html, application/graphql-response+json, */*')).toBe(
      'graphql-response',
    );
  });

  it('returns json for */*', () => {
    expect(negotiateGraphqlMediaType('*/*')).toBe('json');
  });

  it('returns json for text/html', () => {
    expect(negotiateGraphqlMediaType('text/html')).toBe('json');
  });

  it('is case-insensitive', () => {
    expect(negotiateGraphqlMediaType('APPLICATION/GRAPHQL-RESPONSE+JSON')).toBe('graphql-response');
  });

  it('honours q=0 and an invalid q as not acceptable', () => {
    // RFC 9110 §12.4.2: q=0 means "not acceptable", and an invalid q makes the
    // range unusable; JSON is still acceptable in both headers.
    expect(
      negotiateGraphqlMediaType('application/graphql-response+json;q=0, application/json'),
    ).toBe('json');
    expect(negotiateGraphqlMediaType('application/graphql-response+json;q=nope')).toBe('json');
  });

  it('exports correct content types', () => {
    expect(CONTENT_TYPE_JSON).toBe('application/json; charset=utf-8');
    expect(CONTENT_TYPE_GRAPHQL).toBe('application/graphql-response+json; charset=utf-8');
  });
});
