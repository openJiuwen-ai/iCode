# OpenTelemetry reference

iCode can record OpenTelemetry traces, logs, and metrics during agent runs, either locally or exported to an OTLP/gRPC collector.

## Enabling telemetry and choosing a destination

### Enablement settings

OpenTelemetry is disabled by default. Enable it in the TUI under [Settings → Safety → Telemetry](../guides/configuration/settings.md#telemetry) or via the environment variables below. **All settings on this page take effect after restarting iCode.**

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `CHRYS_OTEL` | `false` | Enable OpenTelemetry export |
| `CHRYS_OTEL_ENDPOINT` | Empty | Collector endpoint (corresponds to "Telemetry endpoint" in the TUI) |
| `CHRYS_OTEL_SENSITIVE_DATA` | `false` | Include prompts, model responses, and tool arguments in telemetry |

Boolean values accept `1`, `true`, `yes`, `on` and `0`, `false`, `no`, `off` (case-insensitive).

TUI changes are saved to `settings.yaml`. When an environment variable above is set to a valid value, it overrides the file without modifying it, and the TUI displays that value as read-only.

When OpenTelemetry is disabled, iCode neither stores nor sends telemetry data even if an endpoint or sensitive-data option is set.

### Data destinations

With OpenTelemetry enabled and no collector endpoint configured, traces and logs are written locally. Configuring any endpoint switches to remote export. Each signal's address is resolved by [Endpoint precedence](#endpoint-precedence):

| Data type | Local storage | Remote export (endpoint configured for this signal) |
| --- | --- | --- |
| Traces | `otel/traces.jsonl` in the session folder | Sent to collector |
| Logs | `otel/logs.jsonl` in the session folder | Sent to collector |
| Metrics | Not saved | Sent to collector |

Local files are created on first record. See [Find the session ID and storage location](../guides/daily-use/sessions.md#find-the-session-id-and-storage-location).

Once any collector endpoint is configured and iCode restarts, local telemetry storage stops. Failed remote exports do not fall back to local files, so data may be lost.

## Sensitive data

Enabling "Include sensitive data in telemetry" or setting `CHRYS_OTEL_SENSITIVE_DATA=true` may record prompts, model responses, tool arguments, and tool results—including file contents or credentials—in both local files and remote exports.

**When sensitive data is enabled, tool-call duration metrics also carry tool arguments**, so sensitive data may be sent even when exporting metrics only.

Verify storage permissions and retention policies before enabling this option. Disabling it does not remove previously recorded or exported data.

## Connecting to a collector

Remote export requires a running collector that accepts OTLP/gRPC. Set standard `OTEL_*` variables in the environment that launches iCode and restart (`.env` files are not loaded).

### Endpoint precedence

A **base endpoint** applies to all three signals and can be set via "Telemetry endpoint" in the TUI, `CHRYS_OTEL_ENDPOINT`, or `OTEL_EXPORTER_OTLP_ENDPOINT`. To override individual signals, set a signal-specific endpoint:

| Data type | Signal-specific endpoint variable |
| --- | --- |
| Traces | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` |
| Logs | `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` |
| Metrics | `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` |

Each signal uses the first non-empty endpoint in this order:

1. Signal-specific endpoint variable
2. `OTEL_EXPORTER_OTLP_ENDPOINT`
3. `CHRYS_OTEL_ENDPOINT`
4. "Telemetry endpoint" saved in the TUI

If no base endpoint is set and only one signal-specific endpoint is configured, only that signal is exported; the others are neither sent nor saved locally.

Standard `OTEL_EXPORTER_OTLP_*` variables do not appear in the TUI. If changing the TUI endpoint has no effect, check for higher-precedence environment variables.

### Protocol and address format

iCode supports OTLP/gRPC only; OTLP/HTTP is not supported. Leave `OTEL_EXPORTER_OTLP_PROTOCOL` unset or set it to `grpc`—setting `http/protobuf` or `http` causes OpenTelemetry initialization to fail completely (disabling local recording as well), while other unsupported values export nothing.

Include the URL scheme: `http://` for unencrypted local collectors, or `https://` for TLS connections to remote collectors.

### Authentication headers

If the collector requires header authentication, set:

| Environment variable | Scope |
| --- | --- |
| `OTEL_EXPORTER_OTLP_HEADERS` | All signals |
| `OTEL_EXPORTER_OTLP_TRACES_HEADERS` | Traces |
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS` | Logs |
| `OTEL_EXPORTER_OTLP_METRICS_HEADERS` | Metrics |

Use comma-separated `name=value` pairs with lowercase header names (gRPC rejects uppercase names). Values are sent verbatim without URL decoding:

```bash
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer <token>"
```

Signal-specific headers merge with general headers and override matching header names.

### Local connection example

Export traces, logs, and metrics to an unencrypted local collector at `http://localhost:4317`:

```bash
export CHRYS_OTEL=true
export CHRYS_OTEL_ENDPOINT=http://localhost:4317
icode
```

## Viewing data at the receiving service

### Service identity

The default `service.name` is `chrys`, with `service.version` set to the installed iCode version. When multiple instances share a collector, distinguish them with `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES`:

```bash
export OTEL_SERVICE_NAME=icode-test
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=staging,service.instance.id=test-01"
```

`OTEL_RESOURCE_ATTRIBUTES` takes comma-separated `name=value` pairs and overrides matching default attributes. A `service.name` entry in `OTEL_RESOURCE_ATTRIBUTES` overrides `OTEL_SERVICE_NAME`.

### Metrics and verification

When a metrics endpoint is configured (directly or via the base endpoint), iCode exports these metrics every 5 seconds:

| Metric | Unit | Measurement |
| --- | --- | --- |
| `gen_ai.client.operation.duration` | Seconds | Model request duration |
| `gen_ai.client.token.usage` | Tokens | Model request token counts, labeled by `gen_ai.token.type` (`input` or `output`) |
| `chrys.function.invocation.duration` | Seconds | Tool call duration |

Token usage is recorded only when the model response includes usage statistics. Trigger a model request or tool call and query the metrics above in your collector to verify export.

If no data arrives, check:

1. OpenTelemetry is enabled and iCode was restarted after changing settings.
2. The collector listens for OTLP/gRPC at the endpoint, `OTEL_EXPORTER_OTLP_PROTOCOL` is unset or `grpc`, and no higher-precedence endpoint variable overrides it.
3. Authentication headers are configured with lowercase names.
