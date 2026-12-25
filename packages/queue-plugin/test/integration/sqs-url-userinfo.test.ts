/**
 * A user name and password in an SQS queue URL never reach the AWS SDK.
 *
 * The SDK prints the whole URL when its host is not the region's own, so this
 * drives the real SDK, against a local server, and reads what it prints and
 * where it connects.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { adaptSqsModule, loadSqsModule, SqsQueue } from '../../src/adapters/sqs-queue.ts';
import type { ISqsTransport } from '../../src/adapters/sqs-queue.ts';
import { assertSqsLayout, withoutUserinfo } from '../../src/adapters/sqs-layout.ts';
import { FakeRuntimeServices } from '../fixtures/fake-runtime.ts';

const SECRET = 'canary-pw';
const LEVELS = ['log', 'warn', 'error', 'info', 'debug'] as const;

describe('a queue URL with a user name and password', () => {
  let server: Server;
  let host = '';
  const requests: Array<{ host: string | undefined; action: string; body: string }> = [];
  let printed: string[] = [];
  let transport: ISqsTransport;

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        const action = String(request.headers['x-amz-target']);
        requests.push({ host: request.headers.host, action, body });
        response.setHeader('content-type', 'application/x-amz-json-1.0');
        const { MessageBody = '' } = JSON.parse(body) as { MessageBody?: string };
        // `SendMessage` checks the body's checksum.
        const checksum = createHash('md5').update(MessageBody).digest('hex');
        response.end(JSON.stringify({ Attributes: {}, Messages: [], MD5OfMessageBody: checksum }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

  beforeEach(async () => {
    requests.length = 0;
    printed = [];
    for (const level of LEVELS) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        printed.push(args.map((value) => (value instanceof Error ? value.stack : value)).join(' '));
      });
    }
    // No `endpoint`: with one, the SDK never compares the URL's host.
    transport = adaptSqsModule(await loadSqsModule(), {
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await transport.close?.();
  });

  const COMMANDS: ReadonlyArray<readonly [string, (url: string) => Promise<unknown>]> = [
    ['SendMessage', (url) => transport.send(url, 'body')],
    ['ReceiveMessage', (url) => transport.receive(url, 1, 30)],
    ['DeleteMessage', (url) => transport.delete(url, 'receipt')],
    ['ChangeMessageVisibility', (url) => transport.changeVisibility(url, 'receipt', 1)],
    ['GetQueueAttributes', (url) => transport.getQueueAttributes!(url, ['QueueArn'])],
  ];

  it.each(COMMANDS)('%s connects to the host and prints no password', async (action, run) => {
    await run(`http://user:${SECRET}@${host}/1/jobs`);
    expect(requests).toHaveLength(1);
    expect(requests[0].host).toBe(host);
    expect(requests[0].action).toBe(`AmazonSQS.${action}`);
    expect(JSON.parse(requests[0].body)).toMatchObject({ QueueUrl: `http://${host}/1/jobs` });
    // The warning still comes, so the control on it is real.
    expect(printed.join('\n')).toContain(`QueueUrl=http://${host}/1/jobs differs`);
    expect(printed.join('\n')).not.toContain(SECRET);
  });

  it('covers a password whose text is not a valid URL', async () => {
    await transport.getQueueAttributes!(`http://user:${SECRET}/#x@${host}/1/jobs`, ['QueueArn']);
    expect(requests[0].host).toBe(host);
    expect(printed.join('\n')).not.toContain(SECRET);
  });

  it('covers the health check', async () => {
    const queue = new SqsQueue(new FakeRuntimeServices(0), {
      queues: { jobs: `http://user:${SECRET}@${host}/1/jobs` },
      region: 'us-east-1',
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    });
    await queue.connect();
    requests.length = 0;
    expect(await queue.isHealthy!()).toBe(true);
    expect(requests.map((request) => request.host)).toEqual([host]);
    expect(printed.join('\n')).not.toContain(SECRET);
    await queue.disconnect();
  });
});

describe('withoutUserinfo', () => {
  it.each([
    ['https://sqs.eu-west-1.amazonaws.com/123456789012/jobs.fifo', undefined],
    ['http://localhost:9324/000000000000/jobs', undefined],
    ['jobs', undefined],
    ['https://user:pw@host/1/jobs', 'https://host/1/jobs'],
    ['https://user@host:9324/1/jobs?a=b', 'https://host:9324/1/jobs?a=b'],
    ['HTTPS://user:p@w@host/1/jobs', 'HTTPS://host/1/jobs'],
    // `new URL` refuses the first and reads `user:1` as the host of the second.
    ['https://user:p/w@host/1/jobs', 'https://host/1/jobs'],
    ['https://user:1/w@host/1/jobs', 'https://host/1/jobs'],
    ['user:pw@host/1/jobs', 'host/1/jobs'],
    // The URL parser drops the space, so the scheme still has to be kept.
    [' https://user:pw@host/1/jobs', ' https://host/1/jobs'],
  ])('%s', (url, expected) => {
    expect(withoutUserinfo(url)).toBe(expected ?? url);
  });

  it('keeps a password out of a refusal that shows the path', () => {
    const url = `https://user:1/${SECRET}@host/1/jobs.fifo`;
    expect(() => assertSqsLayout({ jobs: url }, {})).toThrow('is a FIFO queue (/1/jobs.fifo)');
  });
});
