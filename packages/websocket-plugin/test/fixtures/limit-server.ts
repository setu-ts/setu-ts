/**
 * Child server for the message limit: `/ws` answers each message with its
 * length, and every close and log line is printed. Arguments: the port and
 * `maxMessageBytes`, when set.
 *
 * @module
 */
import process from 'node:process';

import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { WebSocketPlugin } from '../../src/index.ts';

const limit = process.argv[3];
const app = createApplication({
  plugins: [
    RuntimePlugin(),
    WebSocketPlugin({
      ...(limit === undefined ? {} : { maxMessageBytes: Number(limit) }),
      routes: [
        {
          path: '/ws',
          handlers: {
            onMessage: (conn, data) => {
              conn.send(String(data.length));
            },
            onClose: (_conn, info) => {
              process.stdout.write(`${JSON.stringify({ closed: info.code })}\n`);
            },
          },
        },
      ],
    }),
  ],
});
await app.start({ port: Number(process.argv[2]), hostname: '127.0.0.1' });
process.stdout.write('{"msg":"ready"}\n');
