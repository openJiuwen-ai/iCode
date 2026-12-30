# Trust boundaries and data flow

## Local and network access

Development uses loopback addresses. Treat `.demo-data/` as private state. Authenticate network requests, restrict management access and backend ports, and use certificate-verified TLS 1.2 or later when deploying across a network. See the [deployment guide](../../../operations/applications/deployment/docs/offline-enterprise-deployment.md).

## Plugins and tools

The client allows local installation of third-party plugins by default. Plugins can reach workspaces, processes and local tools. Service plugins use host storage. Workers isolate faults but cannot contain malicious system calls. Review the source, publisher and digest before installing trusted code. A digest only verifies the bytes. Restrict write access to development directories. Untrusted code requires a separate sandbox with filesystem, network and process restrictions.

Treat instructions from models, websites, tools and project files as untrusted input. Check user authorization, destination and parameters before writing files, executing commands or sending data. Enforce authorization on the server.

## Session collection, sharing and deletion

Agents and model services may receive prompts, attachments and workspace context. Check each recipient’s policies and permissions before use.

The data platform plugin enables collection of sessions and commit records on first use. Sessions may contain full conversations, native records, tool inputs and outputs. Turn off collection in the collection settings to stop further capture and reporting. A corrupt consent file blocks collection and raises a storage error. Turning collection off leaves submitted data and pending work in place. Pending tasks may resume when you turn it back on. Discarding a queued task only changes its state.

Shared sessions use a server-side index and content storage. Disabling group sharing restricts future access through that group. Other grants remain effective. Remove blocking references before revoking a project session. Revocation leaves downloaded copies intact. Stopping the client leaves model provider records, native tool sessions, server data and backups intact. Handle deletion in each system under its own access and retention policy.

## Logs and diagnostics

The host sends spans, component identities and errors to Control over OTLP. Log only event types, durations and sanitized identifiers. Keep conversations, tool arguments, access tokens, signed URLs and database connection strings out of event names, attributes, exceptions and logs. The host filters common sensitive fields and some credential formats. Free text can still contain sensitive data. Review attachments and exception text before sharing diagnostics.

- A Node host can pass `enabled: false` to `setupTelemetry` to disable trace, event and metric reporting for that instance. Local logs, session collection, other instances and model requests have separate controls.
- Automation tokens use `diagnostics:read` to query telemetry and server logs and `diagnostics:export` to export them or request client log download links. Legacy unscoped tokens can query. Export requires an explicit grant. Tokens with `admin:full` have both permissions. Revocation blocks new requests with that token. Existing download links have their own expiry times.
- When a token specifies `groupIds`, Control limits diagnostics to eligible devices currently bound to members of any authorized group, even with `admin:full`. Request parameters can only narrow this scope. It applies to ID lookups, aggregates, exports and client log download links at issuance. Cross-device traces include only visible records and exclude server and Control browser events. Group-restricted tokens cannot access server logs, global alerts, historical reports or other results that cannot be separated by device. Interactive administrators and tokens without group restrictions retain their existing access.
- The client rotates logs per process. Delete remotely collected archives from the configured filesystem or object store. Control indexes up to 20,000 server log entries by default. When telemetry archiving is enabled, retention defaults to 72 hours for the full stream and 168 hours for the error stream. Capacity limits may cause earlier eviction.

Use [private reporting](../../../SECURITY.md) for suspected exposures.
