import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';

const app = createApplication({
  plugins: [
    RuntimePlugin(),
    WebSocketPlugin({
      heartbeatMs: 50,
      idleTimeoutMs: 350,
      routes: [{ path: '/ws', handlers: {} }],
    }),
  ],
});
await app.start({ port: Number(process.argv[2]), hostname: '127.0.0.1' });
process.stdout.write('websocket ready\n');
