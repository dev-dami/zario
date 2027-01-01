# Send logs to OpenTelemetry

`OtlpTransport` sends logs to an OpenTelemetry Collector, or straight to any backend
that takes OTLP over HTTP: Grafana Cloud, Honeycomb, Datadog, Axiom, New Relic,
Dash0, SigNoz, and others. It uses the
[OTLP/HTTP JSON](https://opentelemetry.io/docs/specs/otlp/#otlphttp) format and
the standard `OTEL_*` variables, and needs no OpenTelemetry package.

```ts
import { zario } from "zario";
import { OtlpTransport } from "zario/transports";

const log = zario({ transports: [new OtlpTransport({ serviceName: "checkout-api" })] });

log.info("order paid", { orderId: 42, amount: 90 });
await log.close(); // sends what is buffered
```

With no options, it posts to `http://localhost:4318/v1/logs`, the default of a local Collector.

## Run the local Collector quickstart

`examples/otel-collector/` has a pinned Collector image and config plus a
small example app that logs to it. Start the Collector, start the app, then
open `http://localhost:3000/` and
`http://localhost:3000/checkout?orderId=42&amount=90` and watch the records
in the Collector debug output. Full steps, TLS notes and troubleshooting are
in [examples/otel-collector/README.md](../examples/otel-collector/README.md).

## Configure with environment variables

| Variable | Use |
|---|---|
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Full URL of the logs endpoint |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL. `/v1/logs` is added |
| `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_LOGS_HEADERS` | `key=value,key2=value2`, for example an API key |
| `OTEL_SERVICE_NAME` | `service.name` |
| `OTEL_RESOURCE_ATTRIBUTES` | `deployment.environment=prod,service.version=1.4.0` |
| `OTEL_EXPORTER_OTLP_COMPRESSION` | `gzip` |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | Milliseconds |

Options in code win over the variables.

## How records map

| Zario | OTLP LogRecord |
|---|---|
| timestamp | `timeUnixNano` |
| level | `severityNumber` (trace 1, debug 5, info 9, warn 13, error 17, fatal 21) and `severityText` |
| message | `body` |
| metadata | `attributes`, with nested objects and arrays kept |
| `err` | `exception.type`, `exception.message`, `exception.stacktrace` |
| `trace_id`, `span_id` | `traceId`, `spanId`, so the backend links the log to its trace |

The [OpenTelemetry enricher](./advanced-usage.md) adds `trace_id` and `span_id`
from the active span. Redaction and field encryption run before the transport.

## Delivery

Records are sent in batches (`batchSize`, default 512, or after `flushInterval`,
default 1 s), one request at a time, in order. 429, 502, 503 and 504 and network
errors are retried `maxRetries` times, with `Retry-After` when the endpoint sends it.
A partial success is not retried, as the specification says. Up to `maxQueueSize`
records (default 2048) wait while the endpoint is down, and the oldest are dropped
first. `flush()` and `close()` report the first failure.

## Limits

- OTLP over HTTP with JSON only. gRPC and protobuf are not supported.
- Logs only. Use the OpenTelemetry SDK for traces and metrics.
- Records in the buffer are lost if the process is killed. Await `log.close()` before exit.

[Transports](./transports.md) | [Syslog](./syslog.md) | [Safety](./safety.md)
