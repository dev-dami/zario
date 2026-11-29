import { basename } from "path";
import { gzip } from "zlib";
import { promisify } from "util";
import { serialize, toPlain } from "../utils/serialize.js";
import type { Transport } from "./Transport.js";
import type { LogData } from "../types/index.js";
import type { Formatter } from "../core/Formatter.js";

const gzipAsync = promisify(gzip);

export interface OtlpTransportOptions {
  /**
   * The OTLP/HTTP logs endpoint. Default: `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, then
   * `OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/logs`, then `http://localhost:4318/v1/logs`.
   */
  url?: string;
  /** Request headers, for example an API key. Added to `OTEL_EXPORTER_OTLP_HEADERS`. */
  headers?: Record<string, string>;
  /** `service.name`. Default: `OTEL_SERVICE_NAME`, then `unknown_service:<executable>`. */
  serviceName?: string;
  /** More resource attributes, added to `OTEL_RESOURCE_ATTRIBUTES`. */
  resourceAttributes?: Record<string, string | number | boolean>;
  /** `"gzip"` or `"none"`. Default: `OTEL_EXPORTER_OTLP_COMPRESSION`, then `"none"`. */
  compression?: "gzip" | "none";
  /** Severity numbers for custom levels, for example `{ audit: 10 }`. */
  severities?: Record<string, number>;
  /** Records per request. Default: `512` */
  batchSize?: number;
  /** Maximum time (ms) a record waits before a request. Default: `1000` */
  flushInterval?: number;
  /** Records kept in memory. The oldest is dropped first. Default: `2048` */
  maxQueueSize?: number;
  /** Retries for 429, 502, 503 and 504, and for network errors. Default: `3` */
  maxRetries?: number;
  /** Request timeout (ms). Default: `OTEL_EXPORTER_OTLP_TIMEOUT`, then `10000`. */
  timeout?: number;
}

type AnyValue =
  | { stringValue: string } | { boolValue: boolean } | { intValue: string } | { doubleValue: number }
  | { arrayValue: { values: AnyValue[] } } | { kvlistValue: { values: KeyValue[] } } | Record<string, never>;
interface KeyValue { key: string; value: AnyValue }

/** OpenTelemetry severity numbers (logs data model). */
export const OTLP_SEVERITIES: Readonly<Record<string, number>> = {
  boring: 1, trace: 1, debug: 5, info: 9, warn: 13, error: 17, fatal: 21,
};

const RETRYABLE = new Set([429, 502, 503, 504]);
const HEX_TRACE = /^[0-9a-f]{32}$/;
const HEX_SPAN = /^[0-9a-f]{16}$/;

function anyValue(value: unknown): AnyValue {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    // int64 is a string in the JSON mapping of protobuf.
    return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(anyValue) } };
  if (value !== null && typeof value === "object") return { kvlistValue: { values: keyValues(value as Record<string, unknown>) } };
  return {};
}

function keyValues(object: Record<string, unknown>): KeyValue[] {
  return Object.entries(object).filter(([, v]) => v !== undefined).map(([key, value]) => ({ key, value: anyValue(value) }));
}

/** Parse "k1=v1,k2=v2", the format of the OTEL_* header and resource variables. */
function parseList(text: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const item of text?.split(",") ?? []) {
    const index = item.indexOf("=");
    if (index <= 0) continue;
    try {
      result[decodeURIComponent(item.slice(0, index).trim())] = decodeURIComponent(item.slice(index + 1).trim());
    } catch {
      // A wrong percent-encoding: skip the item.
    }
  }
  return result;
}

/**
 * Sends logs to an OpenTelemetry Collector, or any OTLP/HTTP endpoint (Grafana, Honeycomb, Datadog,
 * Axiom, and others), as OTLP JSON. It reads the standard `OTEL_*` variables.
 */
export class OtlpTransport implements Transport {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly resource: { attributes: KeyValue[] };
  private readonly compression: "gzip" | "none";
  private readonly severities: Record<string, number>;
  private readonly batchSize: number;
  private readonly flushInterval: number;
  private readonly maxQueueSize: number;
  private readonly maxRetries: number;
  private readonly timeout: number;
  private buffer: unknown[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sending: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private failure: { error: unknown } | undefined;
  private dropped = 0;
  private closed = false;

  constructor(options: OtlpTransportOptions = {}) {
    const env = process.env;
    const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.replace(/\/+$/, "");
    this.url = options.url ?? env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ?? (base ? `${base}/v1/logs` : "http://localhost:4318/v1/logs");
    new URL(this.url);
    this.headers = {
      ...parseList(env.OTEL_EXPORTER_OTLP_HEADERS),
      ...parseList(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS),
      ...options.headers,
      "Content-Type": "application/json",
    };
    const serviceName = options.serviceName ?? env.OTEL_SERVICE_NAME ?? `unknown_service:${basename(process.argv0 || "node")}`;
    this.resource = {
      attributes: keyValues({ ...parseList(env.OTEL_RESOURCE_ATTRIBUTES), ...options.resourceAttributes, "service.name": serviceName }),
    };
    this.compression = options.compression ?? (env.OTEL_EXPORTER_OTLP_COMPRESSION === "gzip" ? "gzip" : "none");
    if (this.compression === "gzip") this.headers["Content-Encoding"] = "gzip";
    this.severities = { ...OTLP_SEVERITIES, ...options.severities };
    this.batchSize = options.batchSize ?? 512;
    this.flushInterval = options.flushInterval ?? 1000;
    this.maxQueueSize = options.maxQueueSize ?? 2048;
    this.maxRetries = options.maxRetries ?? 3;
    this.timeout = options.timeout ?? (Number(env.OTEL_EXPORTER_OTLP_TIMEOUT) || 10_000);
  }

  /** The OTLP LogRecord of one record. */
  toLogRecord(data: LogData): Record<string, unknown> {
    const metadata: Record<string, unknown> = { ...(data.metadata ? toPlain(data.metadata) : {}) };
    const record: Record<string, unknown> = {
      timeUnixNano: String(BigInt(data.timestamp.getTime()) * 1_000_000n),
      observedTimeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
      severityNumber: this.severities[data.level] ?? 9,
      severityText: data.level,
      body: { stringValue: data.message },
    };
    // The trace fields of the OpenTelemetry enricher go to the record, where backends link them.
    for (const [field, target, pattern] of [["trace_id", "traceId", HEX_TRACE], ["span_id", "spanId", HEX_SPAN]] as const) {
      const value = metadata[field] ?? metadata[target];
      if (typeof value === "string" && pattern.test(value)) {
        record[target] = value;
        delete metadata[field];
        delete metadata[target];
      }
    }
    // Semantic conventions for exceptions.
    const err = metadata.err as { name?: unknown; message?: unknown; stack?: unknown } | undefined;
    if (err && typeof err === "object" && "message" in err) {
      delete metadata.err;
      Object.assign(metadata, { "exception.type": err.name, "exception.message": err.message, "exception.stacktrace": err.stack });
    }
    if (data.prefix) metadata.prefix = data.prefix;
    const attributes = keyValues(metadata);
    if (attributes.length) record.attributes = attributes;
    return record;
  }

  write(data: LogData, _formatter: Formatter): void {
    if (this.closed) return;
    this.buffer.push(this.toLogRecord(data));
    // An unreachable endpoint must not make memory grow without a limit.
    if (this.buffer.length > this.maxQueueSize) {
      this.buffer.shift();
      if (this.dropped++ === 0) console.error("OtlpTransport: the queue is full, so the oldest records are dropped");
    }
    if (this.buffer.length >= this.batchSize) this.sendBuffered();
    else this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.sendBuffered();
    }, this.flushInterval);
  }

  async writeAsync(data: LogData, formatter: Formatter): Promise<void> {
    this.write(data, formatter);
  }

  /** Records dropped because the queue was full. */
  getDroppedCount(): number {
    return this.dropped;
  }

  /** Send all buffered records, wait for every request, and report the first failure. */
  async flush(): Promise<void> {
    while (this.buffer.length > 0 || this.inFlight > 0) {
      this.sendBuffered();
      await this.sending;
    }
    if (this.failure) {
      const { error } = this.failure;
      this.failure = undefined;
      throw error;
    }
  }

  async close(): Promise<void> {
    try {
      await this.flush();
    } finally {
      this.closed = true;
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  // One request at a time keeps the order and does not overload the collector.
  private sendBuffered(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    while (this.buffer.length > 0) {
      const batch = this.buffer.splice(0, this.batchSize);
      this.inFlight++;
      this.sending = this.sending
        .then(() => this.send(batch))
        .catch((error: unknown) => {
          this.failure ??= { error };
          console.error("OtlpTransport error:", error instanceof Error ? error.message : String(error));
        })
        .finally(() => { this.inFlight--; });
    }
  }

  private async send(logRecords: unknown[]): Promise<void> {
    const json = serialize({ resourceLogs: [{ resource: this.resource, scopeLogs: [{ scope: { name: "zario" }, logRecords }] }] });
    const body = this.compression === "gzip" ? await gzipAsync(json) : json;
    for (let attempt = 0; ; attempt++) {
      let response: Response | undefined;
      let error: unknown;
      try {
        response = await fetch(this.url, { method: "POST", headers: this.headers, body, signal: AbortSignal.timeout(this.timeout) });
      } catch (caught) {
        error = caught;
      }
      if (response?.ok) {
        const reply = await response.json().catch(() => undefined) as { partialSuccess?: { rejectedLogRecords?: string | number; errorMessage?: string } } | undefined;
        const rejected = Number(reply?.partialSuccess?.rejectedLogRecords ?? 0);
        // A partial success is not retried (OTLP specification).
        if (rejected > 0) throw new Error(`OTLP endpoint rejected ${rejected} records: ${reply?.partialSuccess?.errorMessage ?? ""}`);
        return;
      }
      const retryable = !response || RETRYABLE.has(response.status);
      if (!retryable || attempt >= this.maxRetries) {
        if (!response) throw error;
        const text = await response.text().catch(() => "");
        throw new Error(`OTLP request failed with status ${response.status}: ${text.slice(0, 500)}`);
      }
      // Retry-After in seconds, if the endpoint sent it, else exponential backoff.
      const after = Number(response?.headers.get("retry-after"));
      const delay = Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 30_000) : 500 * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
