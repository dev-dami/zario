import type { AddressInfo } from 'net';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { Logger } from '../src/core/Logger';
import { zarioHonoLogger } from '../examples/hono-server';

const SECRET = 'S3CRET-hono';

function setup() {
  const lines: string[] = [];
  const logger = new Logger({
    async: false, json: true, timestamp: false, colorize: false,
    transports: [{ write(data, formatter) { lines.push(formatter.format(data)); } }],
    redact: ['**.authorization', '**.cookie', '**.token', '**.password'],
  });
  const app = new Hono<{ Variables: { logger: Logger } }>();
  app.use(zarioHonoLogger(logger));
  // Another middleware that adds a secret-bearing response header, to prove
  // headers added outside the logger never reach the logs.
  app.use(async (c, next) => {
    await next();
    c.header('x-debug-secret', SECRET);
  });
  app.get('/', (c) => {
    c.get('logger').info('Handling home route');
    return c.text('Hello with Zario logging!');
  });
  app.get('/users/:id', (c) => {
    c.get('logger').info('Handling user route', { userId: c.req.param('id') });
    return c.json({ id: c.req.param('id') });
  });
  app.get('/slow', async (c) => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    return c.text('slow');
  });
  app.get('/error', () => {
    throw new Error('Simulated failure');
  });
  app.post('/login', async (c) => {
    const body = await c.req.json<{ user?: string; password?: string }>();
    c.get('logger').info('Login attempt', {
      user: body.user,
      password: body.password,
      headers: { authorization: c.req.header('authorization') },
    });
    return c.json({ ok: true });
  });
  app.post('/echo', async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    c.get('logger').info('Echo', { body });
    return c.json({ ok: true });
  });
  const records = () => lines.map((line) => JSON.parse(line));
  const completion = () => records().find((record) => record.message === 'Request completed');
  return { logger, lines, app, records, completion };
}

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { jest.restoreAllMocks(); });

describe('hono request logging (#102)', () => {
  test('a request logs a completion record and leaves the response alone', async () => {
    const { app, lines, completion } = setup();
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('Hello with Zario logging!');
    const done = completion();
    expect(done).toMatchObject({ level: 'info', method: 'GET', route: '/', status: 200 });
    expect(typeof done.requestId).toBe('string');
    expect(done.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(typeof done.durationMs).toBe('number');
    expect(done.durationMs).toBeGreaterThanOrEqual(0);
    const handled = JSON.parse(lines[0]!);
    expect(handled.message).toBe('Handling home route');
    expect(handled.requestId).toBe(done.requestId);
  });

  test('the route field is the matched template, not the concrete path', async () => {
    const { app, completion } = setup();
    const res = await app.request('/users/42');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"id":"42"}');
    expect(completion()).toMatchObject({ method: 'GET', route: '/users/:id', status: 200 });
  });

  test('concurrent requests get distinct request ids', async () => {
    const { app, records } = setup();
    const responses = await Promise.all(Array.from({ length: 10 }, () => app.request('/slow')));
    expect(responses.every((res) => res.status === 200)).toBe(true);
    const ids = records()
      .filter((record) => record.message === 'Request completed')
      .map((record) => record.requestId);
    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
  });

  test('a handler error still returns the usual 500 and is logged at error level', async () => {
    const { app, records, completion } = setup();
    const res = await app.request('/error');
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('Internal Server Error');
    expect(completion()).toMatchObject({ level: 'error', method: 'GET', route: '/error', status: 500 });
    // Exactly one completion record: the error must not also produce a
    // separate "Request failed" log from the middleware itself.
    expect(records().filter((record) => record.message === 'Request completed')).toHaveLength(1);
  });

  test('an unmatched path returns 404 and is logged at warn level', async () => {
    const { app, completion } = setup();
    const res = await app.request('/nope');
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('404 Not Found');
    expect(completion()).toMatchObject({ level: 'warn', method: 'GET', route: '/nope', status: 404 });
  });

  test('bodies and secret headers are never logged', async () => {
    const { app, lines } = setup();
    const res = await app.request('/login', {
      method: 'POST',
      // `x-api-key` and `note` are not in the redact list, so they show up if anything logs them.
      headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}`, 'x-api-key': SECRET },
      body: JSON.stringify({ user: 'alice', password: SECRET, note: SECRET }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true}');
    expect(lines.join()).not.toContain(SECRET);
    expect(lines.join()).toContain('[REDACTED]');
  });

  test('a handler logging the whole body still cannot leak a secret', async () => {
    const { app, lines } = setup();
    const res = await app.request('/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        user: 'alice',
        password: SECRET,
        headers: { authorization: `Bearer ${SECRET}` },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true}');
    expect(lines.join()).not.toContain(SECRET);
    expect(lines.join()).toContain('[REDACTED]');
  });

  test('a header added by other middleware is never logged', async () => {
    const { app, lines } = setup();
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-debug-secret')).toBe(SECRET);
    expect(lines.join()).not.toContain(SECRET);
  });

  test('a custom onError can use the request logger', async () => {
    const lines: string[] = [];
    const logger = new Logger({
      async: false, json: true, timestamp: false, colorize: false,
      transports: [{ write(data, formatter) { lines.push(formatter.format(data)); } }],
      redact: ['**.authorization', '**.cookie', '**.token', '**.password'],
    });
    const app = new Hono<{ Variables: { logger: Logger } }>();
    app.use(zarioHonoLogger(logger));
    app.onError((error, c) => {
      c.get('logger').error('Request failed', error);
      return c.text('Internal Server Error', 500);
    });
    app.get('/error', () => {
      throw new Error('Simulated failure');
    });
    const res = await app.request('/error');
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('Internal Server Error');
    const records = lines.map((line) => JSON.parse(line));
    const failed = records.find((record) => record.message === 'Request failed');
    const done = records.find((record) => record.message === 'Request completed');
    expect(failed).toBeDefined();
    expect(failed.requestId).toBe(done.requestId);
    expect(done).toMatchObject({ level: 'error', method: 'GET', route: '/error', status: 500 });
    expect(records.filter((record) => record.message === 'Request completed')).toHaveLength(1);
  });

  test('a prefix-mounted middleware logs the concrete path for unmatched routes', async () => {
    const lines: string[] = [];
    const logger = new Logger({
      async: false, json: true, timestamp: false, colorize: false,
      transports: [{ write(data, formatter) { lines.push(formatter.format(data)); } }],
      redact: ['**.authorization', '**.cookie', '**.token', '**.password'],
    });
    const app = new Hono<{ Variables: { logger: Logger } }>();
    app.use('/api/*', zarioHonoLogger(logger));
    app.get('/api/users/:id', (c) => c.json({ id: c.req.param('id') }));
    const records = () => lines.map((line) => JSON.parse(line));
    const completion = () => records().find((record) => record.message === 'Request completed');
    const hit = await app.request('/api/users/42');
    expect(hit.status).toBe(200);
    expect(await hit.text()).toBe('{"id":"42"}');
    expect(completion()).toMatchObject({ method: 'GET', route: '/api/users/:id', status: 200 });
    lines.length = 0;
    const miss = await app.request('/api/nope');
    expect(miss.status).toBe(404);
    expect(completion()).toMatchObject({ method: 'GET', route: '/api/nope', status: 404 });
  });

  test('a matched wildcard route logs its template', async () => {
    const { app, completion } = setup();
    app.get('/assets/*', (c) => c.text('asset'));
    expect((await app.request('/assets/a.js')).status).toBe(200);
    expect(completion()).toMatchObject({ method: 'GET', route: '/assets/*', status: 200 });
  });

  test('a secret in a route parameter is not logged', async () => {
    const { app, lines, completion } = setup();
    app.get('/reset/:token', (c) => { c.get('logger').info('Reset'); return c.text('ok'); });
    expect((await app.request(`/reset/${SECRET}`)).status).toBe(200);
    expect(completion()).toMatchObject({ route: '/reset/:token', status: 200 });
    expect(lines.join()).not.toContain(SECRET);
  });

  test('a thrown value that is not an Error is logged as a 500', async () => {
    const { app, records, completion } = setup();
    app.get('/string', () => { throw 'boom'; });
    await expect(app.request('/string')).rejects.toBe('boom');
    expect(completion()).toMatchObject({ level: 'error', route: '/string', status: 500 });
    expect(records()).toHaveLength(1);
  });

  test('a real Node server logs the request the same way', async () => {
    const { app, completion } = setup();
    const server = serve({ fetch: app.fetch, port: 0 });
    await new Promise<void>((resolve) => server.on('listening', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/users/7`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('{"id":"7"}');
      expect(completion()).toMatchObject({ method: 'GET', route: '/users/:id', status: 200 });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
