/**
 * V13-326: the five shapes that reached a log unmasked before the shared
 * redaction walker saw the JSON form, through a real kernel application with
 * the stock LoggerPlugin. A plain object carrying the same secret is the
 * control: it was masked before the fix and is masked still.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import type { ILogger } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { LoggerPlugin } from '../../src/plugin/logger-plugin.ts';

const SECRET_URL = 'postgres://u:pw@host/db';
const MASKED_URL = 'postgres://***@host/db';
const PASSWORD = 'hunter2';

/** Shape 2: a class instance whose prototype `toJSON` writes the secret URL. */
class SecretHolder {
  toJSON(): { url: string } {
    return { url: SECRET_URL };
  }
}

/** Shape 4: a class instance carrying the secret URL as an own field. */
class Connection {
  readonly url = SECRET_URL;
}

/** Shape 5: a class instance carrying the password as an own field. */
class Credentials {
  readonly password = PASSWORD;
}

/**
 * Starts a real kernel application, captures what the logger writes while
 * `emit` runs, and stops the application. Output capture follows the
 * console-swap pattern the other integration tests use.
 */
async function withCapturedLines(emit: (logger: ILogger) => void): Promise<readonly string[]> {
  const app = createApplication({
    plugins: [RuntimePlugin(), LoggerPlugin({ level: 'info' })],
  });
  const lines: string[] = [];
  try {
    await app.start({ port: 0, hostname: '127.0.0.1' });
    const logger = app.services.get<ILogger>(CAPABILITIES.LOGGER);
    const consoleRef = console as { log: (...args: unknown[]) => void };
    const original = consoleRef.log;
    consoleRef.log = (...args: unknown[]): void => {
      lines.push(args.map(String).join(' '));
    };
    try {
      emit(logger);
    } finally {
      consoleRef.log = original;
    }
  } finally {
    await app.stop();
  }
  return lines;
}

describe('LoggerPlugin (integration): redaction sees what the serializer writes (V13-326)', () => {
  it('writes no secret for the five leaked shapes, and masks the plain-object control', async () => {
    const lines = await withCapturedLines((logger) => {
      // Shape 1: an own `toJSON` returning a string with URL userinfo.
      logger.info('own-tojson', { error: { kind: 'x', toJSON: () => `failed ${SECRET_URL}` } });
      // Shape 2: a class instance whose prototype `toJSON` writes { url }.
      logger.info('prototype-tojson', { holder: new SecretHolder() });
      // Shape 3: an own `toJSON` nested one level deeper.
      logger.info('nested-tojson', { deep: { nested: { toJSON: () => SECRET_URL } } });
      // Shape 4: a class instance with a url field holding userinfo.
      logger.info('class-url', { conn: new Connection() });
      // Shape 5: a class instance with a password field.
      logger.info('class-password', { creds: new Credentials() });
      // Control: a plain object — masked before the fix and after.
      logger.info('control', { url: SECRET_URL });
    });

    // Every shape produced its line: nothing was dropped on the way out.
    for (const msg of [
      'own-tojson',
      'prototype-tojson',
      'nested-tojson',
      'class-url',
      'class-password',
      'control',
    ]) {
      expect(lines.some((line) => line.includes(`"msg":"${msg}"`))).toBe(true);
    }
    // No captured line carries the secret URL's userinfo or the password.
    for (const line of lines) {
      expect(line).not.toContain(':pw@');
      expect(line).not.toContain(PASSWORD);
    }
    // The masked form is what the lines carry.
    expect(lines.some((line) => line.includes(MASKED_URL))).toBe(true);
  });
});
