# Review scope

| Area | Evidence |
|---|---|
| Architecture | Trace real callers, dependencies, state owners, public plugin contracts and resource limits. See [architecture](../../architecture/overview.md) |
| Runtime contracts | Check identity, permissions, inputs, persistent formats, first installation, upgrade, cancellation and cleanup |
| Tests | Compare the full change with a fixed target commit. Choose [relevant checks](../../../engineering/docs/testing-gates.md) and distinguish new runs, reused results, skipped tests and gaps. |
| Errors | Exercise denial paths and explicit failures. Follow the [fallback policy](../../../engineering/docs/fallback-policy.md) for exceptions |
| Observability | Correlate actions, traces and results from production entry points. Check redaction and behavior during telemetry failures |

Review the complete change, adjacent callers and assertions. Explain coverage changes to shared tests, rules, triggers and exceptions. Report location, impact and evidence for confirmed problems separately from open questions and missing coverage. Report installation, upgrade and deployment coverage separately from source tests.
