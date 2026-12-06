// Bun-only: the real Bun.serve smoke test lives here, not in tests/hono.test.ts.
// A Node http.Server started earlier in the same bun test process makes a later
// Bun.serve fetch return Bun's default page instead of the handler response
// (reproduced with a trivial inline handler, so it is a runtime quirk, not the
// middleware). Bun test runs each file in its own process, so this file stays
// clean. Jest ignores tests/bun/ by config.
import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { Logger } from '../../src/core/Logger';
import { zarioHonoLogger } from '../../examples/hono-server';

describe('hono request logging on a real Bun server (#102)', () => {
  test('Bun.serve logs the request the same way', async () => {
    const lines: string[] = [];
    const logger = new Logger({
      async: false, json: true, timestamp: false, colorize: false,
      transports: [{ write(data, formatter) { lines.push(formatter.format(data)); } }],
      redact: ['**.authorization', '**.cookie', '**.token', '**.password'],
    });
    const app = new Hono<{ Variables: { logger: Logger } }>();
    app.use(zarioHonoLogger(logger));
    app.get('/', (c) => {
      c.get('logger').info('Handling home route');
      return c.text('Hello with Zario logging!');
    });

    const server = Bun.serve({ fetch: app.fetch, port: 0 });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('Hello with Zario logging!');
      const completion = lines.map((line) => JSON.parse(line)).find((record) => record.message === 'Request completed');
      expect(completion).toMatchObject({ method: 'GET', route: '/', status: 200 });
    } finally {
      server.stop();
    }
  });
});
