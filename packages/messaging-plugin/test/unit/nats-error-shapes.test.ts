/** The NATS errors the tests write by hand, compared with the installed client's own. */
import { errors } from '@nats-io/transport-node';
import { JetStreamApiError, jserrors } from '@nats-io/jetstream/internal';
import { expect, it } from 'vitest';
import { natsErrors } from '../fixtures/nats-errors.ts';

/** What the broker reads from an error and its causes. */
function shape(error: unknown): unknown {
  if (!(error instanceof Error)) return undefined;
  const { code, status } = error as { code?: unknown; status?: unknown };
  return { name: error.name, message: error.message, code, status, cause: shape(error.cause) };
}

const refusal = (err_code: number, code: number, description: string): Error =>
  new JetStreamApiError({ code, err_code, description });
const noResponders = (): Error =>
  new errors.RequestError("no responders: 'x'", { cause: new errors.NoRespondersError('x') });

it.each([
  ['no responders', natsErrors.noResponders(), noResponders()],
  [
    'JetStream not enabled',
    natsErrors.notEnabled(),
    new jserrors.JetStreamNotEnabled('jetstream is not enabled', { cause: noResponders() }),
  ],
  ['a timeout', natsErrors.timeout(), new errors.TimeoutError()],
  ['a closed connection', natsErrors.closed(), new errors.ClosedConnectionError()],
  ['a draining connection', natsErrors.draining(), new errors.DrainingConnectionError()],
  [
    'an interrupted request',
    natsErrors.interrupted('cancelled'),
    new errors.RequestError('cancelled'),
  ],
  ['a refused subject', natsErrors.invalidSubject(), new errors.InvalidSubjectError('a b')],
  [
    'an oversize payload',
    natsErrors.maxPayload(),
    errors.InvalidArgumentError.format('payload', 'max_payload size exceeded'),
  ],
  [
    'an oversize stream message',
    natsErrors.maxMessageSize(),
    refusal(10054, 400, 'message size exceeds maximum allowed'),
  ],
  [
    'oversize headers',
    natsErrors.maxHeaderSize(),
    refusal(10097, 400, 'header size exceeds maximum allowed of 64k'),
  ],
  [
    'an unavailable JetStream',
    natsErrors.unavailable(),
    refusal(10008, 503, 'JetStream unavailable'),
  ],
  [
    'an existing consumer',
    natsErrors.consumerExists(),
    refusal(10148, 400, 'consumer already exists'),
  ],
])('%s has the shape of the installed client', (_label, written, real) => {
  expect(shape(written)).toEqual(shape(real));
});
