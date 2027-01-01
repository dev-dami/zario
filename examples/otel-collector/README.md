# OpenTelemetry Collector quickstart

A minimal local Collector plus a small example app that sends it logs with
`OtlpTransport`. No new npm dependency: the app uses only `node:http`, and
the Collector runs from the pinned image in `docker-compose.yml`.

## Start

```bash
cd examples/otel-collector
docker compose up -d
bun run app.ts
```

`docker compose up -d` starts the Collector from
`otel/opentelemetry-collector:0.166.0` with the config in
`otel-collector-config.yaml`: OTLP receiver on 4318 (HTTP) and 4317 (gRPC),
batch processor, debug exporter. `bun run app.ts` starts the example app on
port 3000. It logs with service name `zario-otel-quickstart` to
`http://localhost:4318/v1/logs`.

## Try it

```bash
curl http://localhost:3000/
curl "http://localhost:3000/checkout?orderId=42&amount=90"
curl http://localhost:3000/boom
```

Watch the Collector output:

```bash
docker compose logs -f otel-collector
```

Look for a record with body `order paid`, severity INFO, and attributes
`orderId` 42, `amount` 90, and a `requestId`. Every record for one request
carries the same `requestId`, so one request is easy to follow. The `/boom`
request shows an error record with severity ERROR and
`exception.message` set to `payment provider timed out`.

## Stop

Stop the app first, with Ctrl-C, and wait for it to exit. It awaits
`log.close()` on shutdown, so buffered records still reach the Collector.
Then stop the Collector:

```bash
docker compose down
```

## Point it at a real backend

For a hosted backend, point the endpoint at it and pass credentials through
the environment, never in a file you commit:

```bash
OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=https://example-collector:4318/v1/logs \
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <token>" \
bun run app.ts
```

An `https` endpoint uses TLS. For a local Collector with TLS, set the
receiver `tls` settings in `otel-collector-config.yaml` and point the app at
the `https` URL. The same variables work in code through `OtlpTransport`
options `url` and `headers`. If the backend also collects traces, wire the
OpenTelemetry enricher from `docs/opentelemetry.md`: it adds `trace_id` and
`span_id` to each record, and the transport maps them to `traceId` and
`spanId` so the backend links each log to its trace.

## Troubleshooting

- No records in the Collector: check `docker compose logs otel-collector`
  for a config error, and check the app output for an `OtlpTransport
  error`. Records flush within 1 second by default, or when the app stops.
- Port 4318 already in use: change the `127.0.0.1:4318:4318` mapping in
  `docker-compose.yml` and point the app at the new port with
  `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`.
- The Collector exits at once: run `docker compose logs otel-collector`
  and fix the config file it names.
- Docker is not installed: the app still runs, and the test in
  `tests/otel-collector-quickstart.test.ts` checks the same payloads
  against a local stub endpoint with no Docker at all.
