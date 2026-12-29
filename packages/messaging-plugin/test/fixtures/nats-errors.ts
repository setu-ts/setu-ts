/** Error shapes returned by the NATS transport and JetStream client. */
function named(name: string, message: string, cause?: Error): Error {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { name });
}

function api(code: number, status: number, message: string, name = 'JetStreamApiError'): Error {
  return Object.assign(named(name, message), { code, status });
}

function noResponders(subject = 'x'): Error {
  const message = `no responders: '${subject}'`;
  return named('RequestError', message, named('NoResponders', message));
}

export const natsErrors = {
  noResponders,
  notEnabled: (subject?: string): Error =>
    named('JetStreamNotEnabled', 'jetstream is not enabled', noResponders(subject)),
  notEnabledBare: (): Error => named('JetStreamNotEnabled', 'jetstream is not enabled'),
  timeout: (): Error => named('TimeoutError', 'timeout'),
  closed: (): Error => named('ClosedConnectionError', 'closed connection'),
  draining: (): Error => named('DrainingConnectionError', 'connection draining'),
  interrupted: (message: string): Error => named('RequestError', message),
  permission: (): Error =>
    named(
      'RequestError',
      'permission violation',
      named('PermissionViolationError', 'permission violation'),
    ),
  invalidSubject: (): Error => named('InvalidSubjectError', "illegal subject: 'a b'"),
  maxPayload: (): Error => named('InvalidArgumentError', "'payload' max_payload size exceeded"),
  fetchExpiry: (): Error => named('InvalidArgumentError', "'expires' must be at least 1000ms"),
  invalidArgument: (): Error => named('InvalidArgumentError', 'invalid argument'),
  maxMessageSize: (): Error => api(10054, 400, 'message size exceeds maximum allowed'),
  maxHeaderSize: (): Error => api(10097, 400, 'header size exceeds maximum allowed of 64k'),
  unavailable: (): Error => api(10008, 503, 'JetStream unavailable'),
  wrappedUnavailable: (): Error =>
    named(
      'JetStreamNotEnabled',
      'jetstream is not enabled',
      api(10008, 503, 'JetStream unavailable'),
    ),
  streamNotFound: (message = 'stream not found'): Error =>
    api(10059, 404, message, 'StreamNotFoundError'),
  streamNotFoundByCode: (): Error => api(10059, 404, 'no matching stream'),
  consumerExists: (message = 'consumer already exists'): Error => api(10148, 400, message),
  workQueueRequiresAll: (): Error =>
    api(10101, 400, 'consumer must be deliver all on workqueue stream'),
  workQueueOverlap: (): Error =>
    api(10100, 400, 'filtered consumer not unique on workqueue stream'),
};
