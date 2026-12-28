import { expect } from 'vitest';
import { httpStatusHintOf, UnknownPayloadFieldError } from '@setu-ts/common';

export function expectUnknownReadField(error: unknown, renderedField: string): void {
  expect(error).toBeInstanceOf(UnknownPayloadFieldError);
  expect(httpStatusHintOf(error)?.status).toBe(400);
  expect(error).toHaveProperty(
    'message',
    expect.stringContaining(`has no payload field ${renderedField}.`),
  );
}
