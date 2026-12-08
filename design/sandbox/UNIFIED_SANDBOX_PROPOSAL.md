# Unified sandbox integration

The initial proposal used a versioned profiles contract while the runtime entry
was still being discussed. The merged main branch now supplies the jiuwenbox
Shell backend, settings loader and lifecycle. The implementation therefore
converges on that existing user settings file instead of maintaining a parallel
configuration system.

The current proposal is concrete and intentionally small:

1. Select `process` or `jiuwenbox` with `sandbox.backend`; use `sandbox.enabled`
   as the common switch in the same user `settings.yaml`.
2. Preserve existing jiuwenbox options and the process backend's file policy,
   grants, audit and unavailable policy. Translate the two legacy selectors;
   reject conflicts instead of silently weakening protection.
3. Keep each runtime's actual protection and limitations explicit. Do not stack
   them, invent common capabilities, or promise live removal of confinement.
4. Deliver the core integration and working process implementation together in
   one PR and one wheel. Validate native macOS/Linux execution and the installed
   artifact as well as configuration and unit tests.

[Implemented contract and boundaries](UNIFIED_SANDBOX_INITIAL.md) describe the
input, returned selection, startup/reload rules and status. The previous
unshipped profiles/preflight implementation is retired, not a second public
configuration entry. Review feedback can refine this small surface without
committing to a general sandbox framework.
