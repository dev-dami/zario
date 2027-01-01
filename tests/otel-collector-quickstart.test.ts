import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startQuickstartServer } from "../examples/otel-collector/app.js";
import type { QuickstartServer } from "../examples/otel-collector/app.js";

interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string; boolValue?: boolean; doubleValue?: number };
}

interface OtlpLogRecord {
  severityNumber?: number;
  severityText?: string;
  body?: { stringValue?: string };
  attributes?: OtlpAttribute[];
}

interface OtlpPayload {
  resourceLogs?: {
    resource?: { attributes?: OtlpAttribute[] };
    scopeLogs?: { logRecords?: OtlpLogRecord[] }[];
  }[];
}

function attributeValue(record: OtlpLogRecord, key: string): string | undefined {
  for (const attribute of record.attributes ?? []) {
    if (attribute.key === key) {
      return attribute.value.stringValue ?? attribute.value.intValue;
    }
  }
  return undefined;
}

function allRecords(payloads: OtlpPayload[]): OtlpLogRecord[] {
  return payloads.flatMap((payload) =>
    (payload.resourceLogs ?? []).flatMap((resourceLogs) =>
      (resourceLogs.scopeLogs ?? []).flatMap((scopeLogs) => scopeLogs.logRecords ?? []),
    ),
  );
}

function allResourceAttributes(payloads: OtlpPayload[]): OtlpAttribute[] {
  return payloads.flatMap((payload) =>
    (payload.resourceLogs ?? []).flatMap((resourceLogs) => resourceLogs.resource?.attributes ?? []),
  );
}

function listenOnEphemeral(server: http.Server): Promise<number> {
  return new Promise<number>((resolve) => {
    server.listen(0, () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

describe("OpenTelemetry Collector quickstart", () => {
  const received: OtlpPayload[] = [];
  let stub: http.Server;
  let stubPort = 0;

  beforeAll(async () => {
    stub = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        try {
          received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as OtlpPayload);
        } catch {
          // A malformed body is a test failure only if no valid body arrives.
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      });
    });
    stubPort = await listenOnEphemeral(stub);
  });

  afterAll(async () => {
    await closeServer(stub);
  });

  it("sends correlated records with service name, severity and attributes to the OTLP endpoint", async () => {
    const app: QuickstartServer = await startQuickstartServer({
      port: 0,
      endpoint: `http://127.0.0.1:${stubPort}/v1/logs`,
    });
    const base = `http://127.0.0.1:${app.port}`;

    expect((await fetch(`${base}/`)).status).toBe(200);
    expect((await fetch(`${base}/checkout?orderId=42&amount=90`)).status).toBe(200);
    expect((await fetch(`${base}/boom`)).status).toBe(500);
    await app.close();

    expect(received.length).toBeGreaterThan(0);
    const records = allRecords(received);
    expect(records.length).toBe(7);

    const serviceNames = allResourceAttributes(received)
      .filter((attribute) => attribute.key === "service.name")
      .map((attribute) => attribute.value.stringValue);
    expect(serviceNames).toContain("zario-otel-quickstart");

    const orderPaid = records.find((record) => record.body?.stringValue === "order paid");
    expect(orderPaid).toBeDefined();
    expect(orderPaid?.severityNumber).toBe(9);
    expect(orderPaid?.severityText).toBe("info");
    expect(attributeValue(orderPaid as OtlpLogRecord, "orderId")).toBe("42");
    expect(attributeValue(orderPaid as OtlpLogRecord, "amount")).toBe("90");
    const checkoutRequestId = attributeValue(orderPaid as OtlpLogRecord, "requestId");
    expect(checkoutRequestId).toBeTruthy();

    const failed = records.find((record) => record.body?.stringValue === "checkout failed");
    expect(failed).toBeDefined();
    expect(failed?.severityNumber).toBe(17);
    expect(failed?.severityText).toBe("error");
    expect(attributeValue(failed as OtlpLogRecord, "exception.message")).toBe(
      "payment provider timed out",
    );

    // Correlation: one requestId per request, shared by that request's records.
    const byRequest = new Map<string, OtlpLogRecord[]>();
    for (const record of records) {
      const requestId = attributeValue(record, "requestId");
      if (!requestId) continue;
      const group = byRequest.get(requestId) ?? [];
      group.push(record);
      byRequest.set(requestId, group);
    }
    expect(byRequest.size).toBe(3);
    for (const group of byRequest.values()) {
      expect(group.length).toBe(2);
    }
    expect(byRequest.get(checkoutRequestId as string)?.length).toBe(2);
  });

  it("answers 400 to an invalid request target and keeps running", async () => {
    const app = await startQuickstartServer({ port: 0, endpoint: `http://127.0.0.1:${stubPort}/v1/logs` });
    const status = await new Promise<number | undefined>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: app.port, path: "//", agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    expect(status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${app.port}/`)).status).toBe(200);
    await app.close();
  });

  it("reports the failure when the endpoint rejects the batch", async () => {
    const failing = http.createServer((_req, res) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("boom");
    });
    const failingPort = await listenOnEphemeral(failing);
    const app: QuickstartServer = await startQuickstartServer({
      port: 0,
      endpoint: `http://127.0.0.1:${failingPort}/v1/logs`,
    });
    expect((await fetch(`http://127.0.0.1:${app.port}/`)).status).toBe(200);
    await expect(app.close()).rejects.toThrow("500");
    await closeServer(failing);
  });

  it("ships a pinned Collector image and a debug-exporter config", () => {
    const dir = join(process.cwd(), "examples", "otel-collector");
    const compose = readFileSync(join(dir, "docker-compose.yml"), "utf8");
    const config = readFileSync(join(dir, "otel-collector-config.yaml"), "utf8");
    expect(compose).toContain("otel/opentelemetry-collector:0.166.0");
    expect(compose).toContain("4318:4318");
    expect(config).toContain("verbosity: detailed");
    expect(config).toContain("debug");
    expect(config).toContain("otlp");
  });
});
