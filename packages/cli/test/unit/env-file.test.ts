import { describe, expect, it } from 'vitest';

import { isCoveredDotenvName, readEnvFilePath } from '../../src/templates/env-file.ts';

describe('isCoveredDotenvName', () => {
  it('covers the default name and .env.* names the container rules match', () => {
    for (const name of ['.env', '.env.local', '.env.prod']) {
      expect(isCoveredDotenvName(name)).toBe(true);
    }
  });

  // `.env.example` matches `.env.*` too, but the generated rules deliberately KEEP
  // it for the image, so it is not covered as a secret file.
  it('does not cover the example the rules deliberately keep', () => {
    expect(isCoveredDotenvName('.env.example')).toBe(false);
  });

  it('does not cover a custom name outside the .env family', () => {
    for (const name of ['local.env', 'secrets', '.env.']) {
      expect(isCoveredDotenvName(name)).toBe(false);
    }
  });
});

describe('readEnvFilePath', () => {
  it('accepts an omitted flag and a valid nested relative path', () => {
    expect(readEnvFilePath(undefined)).toEqual({ ok: true });
    expect(readEnvFilePath('config/.env.local')).toEqual({
      ok: true,
      path: 'config/.env.local',
    });
  });

  it('rejects a missing, empty, or non-string value', () => {
    for (const value of [true, '', ['.env']] as const) {
      const result = readEnvFilePath(value);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain('needs a relative path');
    }
  });

  it('rejects absolute paths, traversal, and invalid path segments', () => {
    for (const value of ['/etc/env', '../.env', 'config/../.env', 'config//.env', 'env file']) {
      const result = readEnvFilePath(value);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain('inside the generated project');
    }
  });

  it('rejects a path ending in .example, the committed example name', () => {
    for (const value of [
      '.env.example',
      'secrets.example',
      'config/local.example',
      '.env.EXAMPLE',
      'secrets.Example',
    ]) {
      const result = readEnvFilePath(value);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain('must not end in .example');
    }
    expect(readEnvFilePath('example.env')).toEqual({
      ok: true,
      path: 'example.env',
    });
  });
});
