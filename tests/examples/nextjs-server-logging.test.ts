import { createServerLogger } from "../../examples/nextjs-server-logging";
import { createRouteHandlers } from "../../examples/nextjs-server-logging-handlers";
import type { Logger } from "../../src";
import type { LogData } from "../../src/types";
import type { Formatter } from "../../src/core/Formatter";

/**
 * Smoke tests for the Next.js server-side logging example. They drive the
 * route handlers with real Request objects and read the JSON log lines back,
 * so the doc sample and the run commands stay true.
 */
function capture() {
  const lines: string[] = [];
  const logger = createServerLogger([
    {
      write(data: LogData, formatter: Formatter) {
        lines.push(formatter.format(data));
      },
    },
  ]);
  const parsed = () => lines.map((line) => JSON.parse(line));
  return { logger, lines, parsed };
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("Next.js server-side logging example", () => {
  test("GET returns the greeting and tags every log line with the request ID", async () => {
    const { logger, parsed } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(
      new Request("http://localhost:3000/api/greet?name=amy"),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.hello).toBe("amy");
    expect(typeof body.requestId).toBe("string");
    expect(res.headers.get("x-request-id")).toBe(body.requestId);

    const records = parsed();
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(record.requestId).toBe(body.requestId);
    }
    const finished = records.find((r) => r.message === "request finished");
    expect(finished.status).toBe(200);
    expect(typeof finished.durationMs).toBe("number");
    expect(finished.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("GET reuses an incoming x-request-id header", async () => {
    const { logger, parsed } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(
      new Request("http://localhost:3000/api/greet", {
        headers: { "x-request-id": "req-9" },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.requestId).toBe("req-9");
    expect(res.headers.get("x-request-id")).toBe("req-9");
    expect(parsed().every((r) => r.requestId === "req-9")).toBe(true);
  });

  test("GET falls back to a UUID for an empty x-request-id header", async () => {
    const { logger, parsed } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(
      new Request("http://localhost:3000/api/greet", {
        headers: { "x-request-id": "" },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.requestId).not.toBe("");
    expect(UUID_PATTERN.test(body.requestId)).toBe(true);
    expect(res.headers.get("x-request-id")).toBe(body.requestId);
    expect(parsed().every((r) => r.requestId === body.requestId)).toBe(true);
  });

  test("GET falls back to a UUID for a whitespace x-request-id header", async () => {
    const { logger, parsed } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(
      new Request("http://localhost:3000/api/greet", {
        headers: { "x-request-id": "   " },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.requestId).not.toBe("   ");
    expect(UUID_PATTERN.test(body.requestId)).toBe(true);
    expect(res.headers.get("x-request-id")).toBe(body.requestId);
    expect(parsed().every((r) => r.requestId === body.requestId)).toBe(true);
  });

  test("GET falls back to a UUID for an overlong x-request-id header", async () => {
    const { logger } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(
      new Request("http://localhost:3000/api/greet", {
        headers: { "x-request-id": "a".repeat(200) },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(UUID_PATTERN.test(body.requestId)).toBe(true);
    expect(res.headers.get("x-request-id")).toBe(body.requestId);
  });

  test("GET falls back to a UUID for an x-request-id with spaces inside", async () => {
    const { logger } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(
      new Request("http://localhost:3000/api/greet", {
        headers: { "x-request-id": "bad id with spaces" },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(UUID_PATTERN.test(body.requestId)).toBe(true);
    expect(res.headers.get("x-request-id")).toBe(body.requestId);
  });

  test("GET falls back to a UUID for an x-request-id with a control character", async () => {
    const { logger } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(
      new Request("http://localhost:3000/api/greet", {
        headers: { "x-request-id": "req\x01injected" },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(UUID_PATTERN.test(body.requestId)).toBe(true);
    expect(res.headers.get("x-request-id")).toBe(body.requestId);
  });

  test("GET with fail logs request started before the error and returns 500 with the request ID header", async () => {
    const { logger, parsed } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(
      new Request("http://localhost:3000/api/greet?fail=1", {
        headers: { "x-request-id": "req-11" },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: "internal error" });
    expect(res.headers.get("x-request-id")).toBe("req-11");
    const records = parsed();
    const started = records.findIndex((r) => r.message === "request started");
    const failed = records.findIndex((r) => r.message === "request failed");
    expect(started).toBeGreaterThanOrEqual(0);
    expect(failed).toBeGreaterThan(started);
    const failedRecord = records[failed];
    expect(failedRecord.level).toBe("error");
    expect(failedRecord.requestId).toBe("req-11");
    expect(failedRecord.err.name).toBe("Error");
    expect(failedRecord.err.message).toBe("downstream timeout");
    expect(typeof failedRecord.err.stack).toBe("string");
  });

  test("GET with ?fail=0 returns 200", async () => {
    const { logger, parsed } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(new Request("http://localhost:3000/api/greet?fail=0"));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.hello).toBe("world");
    expect(parsed().some((r) => r.message === "request failed")).toBe(false);
  });

  test("GET with ?fail=false returns 200", async () => {
    const { logger, parsed } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(
      new Request("http://localhost:3000/api/greet?fail=false"),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.hello).toBe("world");
    expect(parsed().some((r) => r.message === "request failed")).toBe(false);
  });

  test("GET treats an empty name as missing", async () => {
    const { logger } = capture();
    const { GET } = createRouteHandlers(logger);

    const res = await GET(new Request("http://localhost:3000/api/greet?name="));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.hello).toBe("world");
  });

  test("the route file exports only GET, POST, and runtime", async () => {
    const route = await import("../../examples/nextjs-server-logging-route");
    expect(Object.keys(route).sort()).toEqual(["GET", "POST", "runtime"]);
    expect(route.runtime).toBe("nodejs");
  });

  test("POST censors password and authorization in the logged body", async () => {
    const { logger, parsed } = capture();
    const { POST } = createRouteHandlers(logger);

    const res = await POST(
      new Request("http://localhost:3000/api/greet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "amy",
          password: "s3cret",
          authorization: "Bearer x",
        }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.hello).toBe("amy");
    const received = parsed().find((r) => r.message === "request received");
    expect(received).toBeDefined();
    expect(received.body.name).toBe("amy");
    expect(received.body.password).toBe("[REDACTED]");
    expect(received.body.authorization).toBe("[REDACTED]");
  });

  test("POST censors token, secret, apiKey and access_token at any depth", async () => {
    const { logger, parsed } = capture();
    const { POST } = createRouteHandlers(logger);

    const res = await POST(
      new Request("http://localhost:3000/api/greet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "amy",
          token: "tok-1",
          secret: "shh",
          apiKey: "key-1",
          access_token: "at-1",
          nested: { token: "tok-2", password: "nested-secret" },
        }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.hello).toBe("amy");
    const received = parsed().find((r) => r.message === "request received");
    expect(received).toBeDefined();
    expect(received.body.name).toBe("amy");
    expect(received.body.token).toBe("[REDACTED]");
    expect(received.body.secret).toBe("[REDACTED]");
    expect(received.body.apiKey).toBe("[REDACTED]");
    expect(received.body.access_token).toBe("[REDACTED]");
    expect(received.body.nested.token).toBe("[REDACTED]");
    expect(received.body.nested.password).toBe("[REDACTED]");
  });

  test("POST censors api_key and refresh_token at any depth", async () => {
    const { logger, parsed } = capture();
    const { POST } = createRouteHandlers(logger);

    const res = await POST(
      new Request("http://localhost:3000/api/greet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "amy",
          api_key: "sk-1",
          refresh_token: "rt-1",
          nested: { api_key: "sk-2", refresh_token: "rt-2" },
        }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.hello).toBe("amy");
    const received = parsed().find((r) => r.message === "request received");
    expect(received).toBeDefined();
    expect(received.body.name).toBe("amy");
    expect(received.body.api_key).toBe("[REDACTED]");
    expect(received.body.refresh_token).toBe("[REDACTED]");
    expect(received.body.nested.api_key).toBe("[REDACTED]");
    expect(received.body.nested.refresh_token).toBe("[REDACTED]");
  });

  test("POST with malformed JSON returns 400 with the request ID header", async () => {
    const { logger, parsed } = capture();
    const { POST } = createRouteHandlers(logger);

    const res = await POST(
      new Request("http://localhost:3000/api/greet", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-bad-json",
        },
        body: "{not json",
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body).toEqual({ error: "invalid JSON" });
    expect(res.headers.get("x-request-id")).toBe("req-bad-json");
    const warned = parsed().find((r) => r.message === "bad request");
    expect(warned).toBeDefined();
    expect(warned.level).toBe("warn");
    expect(warned.requestId).toBe("req-bad-json");
    expect(warned.reason).toBe("invalid JSON");
  });

  test.each([
    ["JSON null", "null"],
    ["JSON array", '["amy"]'],
    ["JSON string", '"amy"'],
    ["JSON number", "42"],
    ["JSON boolean", "true"],
  ])("POST with %s returns 400 with the request ID header", async (_label, raw) => {
    const { logger, parsed } = capture();
    const { POST } = createRouteHandlers(logger);

    const res = await POST(
      new Request("http://localhost:3000/api/greet", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-non-object",
        },
        body: raw,
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body).toEqual({ error: "body must be a JSON object" });
    expect(res.headers.get("x-request-id")).toBe("req-non-object");
    const warned = parsed().find((r) => r.message === "bad request");
    expect(warned).toBeDefined();
    expect(warned.level).toBe("warn");
    expect(warned.requestId).toBe("req-non-object");
    expect(warned.reason).toBe("body must be a JSON object");
  });

  test("POST without a name returns 400 and logs a warning", async () => {
    const { logger, parsed } = capture();
    const { POST } = createRouteHandlers(logger);

    const res = await POST(
      new Request("http://localhost:3000/api/greet", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-no-name",
        },
        body: JSON.stringify({}),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body).toEqual({ error: "name is required" });
    expect(res.headers.get("x-request-id")).toBe("req-no-name");
    const warned = parsed().find((r) => r.message === "bad request");
    expect(warned).toBeDefined();
    expect(warned.level).toBe("warn");
    expect(warned.requestId).toBe("req-no-name");
    expect(warned.reason).toBe("name is required");
  });

  test("POST returns 500 with the request ID header when logging throws", async () => {
    // The stub child logs "request started" before the try block, then
    // throws on the next info call, which is inside the try block, so the
    // outer catch answers 500.
    const logged: string[] = [];
    let infoCalls = 0;
    const throwingLogger = {
      child() {
        return {
          info(message: string) {
            logged.push(message);
            infoCalls += 1;
            if (infoCalls > 1) throw new Error("transport down");
          },
          warn() {},
          error(...args: unknown[]) {
            logged.push(String(args[1] ?? args[0]));
          },
        };
      },
    };
    const { POST } = createRouteHandlers(
      throwingLogger as unknown as Logger,
    );

    const res = await POST(
      new Request("http://localhost:3000/api/greet", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": "req-post-500",
        },
        body: JSON.stringify({ name: "amy" }),
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: "internal error" });
    expect(res.headers.get("x-request-id")).toBe("req-post-500");
    expect(logged).toContain("request failed");
  });
});
