# Unified sandbox configuration: executable review draft

This isolated implementation draft was introduced in `d9abbb7d` on PR1
`bdc92fa1` and is retained in runtime-code baseline `d54ba9a6`.
It adds a pure common layer and contract examples. No existing production
entrypoint imports it; the running application still uses its existing guard
configuration and behavior. Do not put the proposed YAML into live settings yet.

## 中文摘要

本轮把统一配置提案变成可运行的解析器、不可变决策和能力预检契约，供双方
评审。初稿没有改动既有生产文件；当前 PR1 另已完成两轮行为修复。没有接通新配置到启动、
Shell、TUI 或 ACP，也没有实现两个真实后端的统一运行时。

初稿验证配置来源、后端选择、拒绝行为及能力范围。测试中的适配器仅返回
预设能力，不执行命令，不证明 Linux/macOS 内核隔离。旧配置迁移、真实后端
生命周期、CLI/env 名称及设置面板注册等仍须评审和后续接入。

公共层现在显式返回 `ready`（当前上下文已就绪）与 `active`（所报告实例已激活），
二者缺省均为 false；空 `require` 也不能跳过状态检查。激活状态不能替代具体能力的
`enforced` 检查。探测超时/OS 访问错误转换为安全的 `SandboxError`，取消和编程错误
继续传播。jiuwenbox 保留 `guarded` 默认值，网络要求与有效模式冲突时拒绝解析，
需要离线时显式设置 `options.network: offline`。这些仍是未接线的内部契约。

## Implemented surface

- `foundation/sandbox/configuration.py`: `resolve_configuration` consumes an
  already-read **sandbox section**, separately from extracted environment/CLI
  override fields and a workdir section. It does no filesystem or environment IO.
- `models.py`: immutable decision, per-field source, safe configuration errors,
  typed backend options, scoped capability IDs and reports.
- `options.py`: explicit `process` and `jiuwenbox` option schemas, without engine
  discovery or imports. This schema list does not mean an adapter is installed.
- `preflight.py`: injected trusted probe map, selected-backend preflight and
  mandatory requirement checking. No production registry or engine activation.
- `tests/foundation/unified_sandbox/`: two example probes and contract tests.

## Try the pure configuration API

Run through the project's `uv run python` environment:

```python
from chrys.foundation.sandbox.configuration import resolve_configuration
from chrys.foundation.sandbox.models import Capability, CapabilityReport
from chrys.foundation.sandbox.preflight import preflight

decision = resolve_configuration({
    "version": 1,
    "enabled": True,
    "profile": "isolated-shell",
    "profiles": {
        "isolated-shell": {
            "backend": "jiuwenbox",
            "require": {"shell.write_boundary": True},
            "options": {"network": "offline"},
        },
    },
})

class ExampleProbe:
    def probe(self, decision):
        capabilities = frozenset({Capability.SHELL_WRITE, Capability.NETWORK_OFFLINE})
        return CapabilityReport("jiuwenbox", capabilities, capabilities, ready=True)

if decision is not None:
    report = preflight(decision, {"jiuwenbox": ExampleProbe()})
    print(report)  # available, NOT enforced; no service was contacted or started
```

Replacing `shell.write_boundary` with `file_tools.read_boundary` refuses the
Shell-only report. Calling preflight with an empty adapter map refuses the missing
selected adapter. Neither case tries a different backend or executes on the host.

## Draft behavior and deliberate boundaries

1. Inputs use nested mappings, not flattened settings keys. Existing settings
   registration/flattening needs a separate reviewed integration. No new OS env
   names or flags are installed. `environment`/`cli` are fields extracted by a
   future caller, not `os.environ` or raw argv.
2. USER < ENV < CLI for `enabled`, `profile`, `on_unavailable`. Only USER defines
   profiles. Every supplied trusted override is validated, even if a later source
   shadows it. Definitions come from USER; diagnostic provenance is retained.
3. Versioned workdir settings are ignored with a diagnostic and cannot define
   profiles, disable protection, change failure policy, or redirect a service.
   Legacy workdir-only process requests remain on the untouched legacy path.
4. `None` means no new-schema input and returns `None` for future legacy handoff.
   Explicit unversioned/legacy sections or mixed new/old fields raise an error.
   This is not an implementation of legacy migration or equivalence detection.
5. Version 1 requires a selected user-defined profile even when disabled. All
   profiles have structural/requirement validation; only the selected profile
   needs a known backend and typed options. Inactive backend options are opaque
   mappings and do not import a package or contact a service.
6. Process options are empty in this draft; existing paths, grants and security
   floors remain in the legacy implementation. jiuwenbox options are network,
   HTTP(S) service origin and token. Endpoint/token values are omitted from repr
   and error messages. This is not a general-purpose secret serializer: callers
   must not serialize the entire decision/options for logs or subprocess argv.
7. `network: offline` and `network: guarded` imply mandatory scoped capabilities.
   An adapter must verify the actual service mode; merely reading the option or
   finding the package is insufficient. `host` requests no network isolation.
   External-service negotiation is still unimplemented; don't infer enforcement
   from the client configuration, including the default guarded mode. Conflicting
   explicit network requirements and the effective mode raise `network_conflict`,
   including when the mode comes from the guarded default. Requirements do not
   silently change options; inactive profiles remain inert until selected.
8. `require: false` removes that explicit requirement; it never turns a protection
   off. Unknown requirements are errors even when false. Mandatory requirements
   cannot be waived by `on_unavailable: warn`. No warn continuation is implemented.
9. `supported`, `available`, `enforced` are different sets, scoped by capability ID.
   `ready` and `active` are separate explicit booleans, both false by default.
   Preflight requires readiness and forbids activation, even with empty `require`.
   Preflight reports must have no enforced capabilities. After a future activation,
   `check_requirements(..., activated=True)` checks a fresh owned-runtime report.
   It requires both readiness and activation before testing required capabilities.
   This helper trusts the adapter's facts; it cannot prove kernel enforcement.
10. Probes in this draft may inspect facts without side effects; they cannot
    activate confinement, spawn services, or execute commands. Async remote
    negotiation and resource ownership require a separate lifecycle contract.

## Configuration input and returned data

This section defines the **current internal Python contract**. It is not a new
JSON/ACP response schema or a registered settings-file format. The configuration
file is intended to contain `sandbox: {...}`; callers extract that nested section
and pass it to `resolve_configuration(user, environment=..., cli=..., workdir=...)`.
The current parser does not read the file, flatten keys or inspect raw argv/env.

### Input fields and defaults

| Input | Type and default | Rule |
| --- | --- | --- |
| `user` | mapping or `None` | `None` means absent new schema, not disabled; nonempty env/CLI overrides then fail |
| `version` | exact integer `1`, required | Booleans, strings and unknown versions are rejected |
| `enabled` | shared boolean-coercer input; default `False` | Returned as `bool`; malformed values are rejected, including shadowed trusted values |
| `profile` | user-defined profile name, required | Lowercase identifier; must resolve even when disabled |
| `on_unavailable` | exact string `refuse` or `warn`; default `refuse` | This draft stores policy but implements no warning continuation |
| `profiles` | mapping of names to profile definitions, required | Only the user layer defines these; inactive profiles still receive structural/requirement validation |
| `profiles.<name>.backend` | lowercase identifier, required | Selected backend must be `process` or `jiuwenbox`; inactive unknown backends need not load |
| `profiles.<name>.require` | capability-name to YAML boolean mapping; default `{}` | `True` requires a capability; `False` does not disable it; unknown names always fail |
| `profiles.<name>.options` | mapping, default `{}` | Selected options use the backend schema; unknown selected options fail |
| `environment` / `cli` | extracted field mappings or `None` | Only `enabled`, `profile`, `on_unavailable`; precedence USER < ENV < CLI |
| `workdir` | separate mapping or `None` | Cannot change versioned policy; nonempty input adds `workdir_sandbox_ignored` |

Selected process options must be empty. Selected jiuwenbox options are `network`
(`guarded` by default, or `host`/`offline`), `url` (empty for bundled service) and
`token` (empty by default). URL/token must be strings; current nonempty URLs must
be HTTP(S) origins. All new-schema failure-policy/network values are exact enum
strings; do not assume the legacy loader's whitespace/case normalization here.
A future migration layer must normalize old input using its established semantics.

For the selected jiuwenbox profile, an offline requirement conflicts with guarded
or host mode; a guarded requirement conflicts with offline or host mode. Requiring
both is an error. This also applies to a disabled but explicitly selected profile,
just like other selected-option validation. With no conflicting requirement, an
omitted network mode still means guarded. `require: false` neither disables that
mode nor requests its opposite. To require offline behavior, set both the
requirement and `options.network: offline` (or set the option alone, which implies
the requirement). External service configuration is not evidence that it enforces
the selected mode; its adapter must report verified facts before admission.

### Resolution result: `SandboxDecision | None`

The parser returns one immutable snapshot for the selected profile. It does not
return the entire configuration file or an execution result. No `version` field is
returned: only schema version 1 is accepted by this draft; a public response
version, if needed, must be separately defined before exposing these objects.

| Field | Python type | Meaning |
| --- | --- | --- |
| `enabled` | `bool` | Requested activation, not evidence of protection |
| `profile` | `str` | Effective selected profile name |
| `backend` | `str` | Selected backend ID; not an import path |
| `on_unavailable` | `FailurePolicy` | `REFUSE` or `WARN`; never waives mandatory requirements |
| `required` | `frozenset[Capability]` | Explicit true requirements plus mandatory requirements implied by network options |
| `options` | `ProcessOptions` or `JiuwenboxOptions` | Typed selected-backend options; internal trusted data, potentially including secrets |
| `origins` | `tuple[tuple[str, Source], ...]` | Sources for `enabled`, `profile`, `on_unavailable`, `profiles`; defaults use `Source.DEFAULT`, definitions use `Source.USER` |
| `diagnostics` | `tuple[str, ...]` | Currently empty or `("workdir_sandbox_ignored",)` |

`origins` currently records top-level layer provenance, not source filenames,
line numbers or a separate origin for every backend option/derived requirement.
Sets have no stable ordering. `Source` enum numeric values are not a wire format.
The resolver constructs validated snapshots; adapter authors must use the declared
immutable field types. These dataclasses are not general validators for arbitrary
untyped objects supplied directly to their constructors.

### Preflight result: `CapabilityReport | None`

`preflight(decision, adapters)` calls only the selected trusted probe. A disabled
decision returns `None` without calling any probe. An enabled decision either
returns a checked report or raises `SandboxError` for policy/admission and expected
OS/transport failures; unexpected adapter defects and control-flow exceptions
propagate as described below. It never returns a success-like
empty report to conceal a missing adapter or unsatisfied requirement.

| Field | Python type | Meaning |
| --- | --- | --- |
| `backend` | `str` | Must match the decision's backend |
| `ready` | `bool`, keyword-only, default `False` | Adapter has positively established readiness in the reported context; absent/unknown is not success |
| `active` | `bool`, keyword-only, default `False` | The owned runtime instance is activated; must be `False` during preflight |
| `supported` | `frozenset[Capability]` | Capabilities the adapter reports it can support |
| `available` | `frozenset[Capability]` | Supported capabilities available in the probed context |
| `enforced` | `frozenset[Capability]` | Actually active capabilities; **must be empty in preflight** |

State fields require exact booleans, not truthy strings or integers. `active`
requires `ready`; nonempty `available` requires `ready`, and nonempty `enforced`
requires `active`. `supported` may be nonempty on an unavailable backend.
The report also requires `enforced <= available <= supported`. Capabilities are scoped
IDs such as `file_tools.read_boundary` and `shell.write_boundary`; one cannot
substitute for the other. After future runtime activation, a fresh owned-runtime
report is checked with `check_requirements(..., activated=True)`. That function
returns `None` on success. A disabled decision is never admission authorization;
use the disabled `preflight` result (`None`) for that separate path. For enabled
decisions, readiness is mandatory in both phases; preflight rejects active
reports, while post-activation checking additionally requires `active=True`.
Only then does it check `enforced`, not merely `available`. Empty requirements do
not waive these state checks; explicit ready/active claims can have empty sets
when no scoped capability was requested, but that proves no enumerated protection.
State and capabilities are trusted adapter facts, not independent proof of kernel
confinement. Reuse neither another runtime's report nor one from before a reload.

Reason codes, quantitative limits, evidence freshness/ownership and a safe public
status projection still require a lifecycle/wire contract before runtime/frontend
integration. These two state fields do not define that future public schema.

### End-to-end example of the pure contract

This fixture uses no real service, command or kernel sandbox:

```python
from chrys.foundation.sandbox.configuration import resolve_configuration
from chrys.foundation.sandbox.models import Capability, CapabilityReport, JiuwenboxOptions
from chrys.foundation.sandbox.preflight import preflight

sandbox_section = {
    "version": 1,
    "enabled": True,
    "profile": "isolated-shell",
    "profiles": {
        "isolated-shell": {
            "backend": "jiuwenbox",
            "require": {"shell.write_boundary": True},
            "options": {"network": "offline"},
        },
    },
}
decision = resolve_configuration(sandbox_section)
assert decision is not None and decision.enabled is True
assert decision.options == JiuwenboxOptions(network="offline")
assert decision.required == frozenset({Capability.SHELL_WRITE, Capability.NETWORK_OFFLINE})

class ExampleProbe:
    def probe(self, decision):
        return CapabilityReport("jiuwenbox", decision.required, decision.required, ready=True)

report = preflight(decision, {"jiuwenbox": ExampleProbe()})
assert report is not None and report.available == decision.required
assert report.ready is True and report.active is False
assert report.enforced == frozenset()  # availability is not activation
```

The following continuation demonstrates post-activation admission with a **fake**
owned-runtime report. Only a real adapter could supply those facts in production:

```python
from chrys.foundation.sandbox.models import Capability, CapabilityReport, FailurePolicy, ProcessOptions, SandboxDecision, SandboxError
from chrys.foundation.sandbox.preflight import check_requirements

capabilities = frozenset({Capability.FILE_READ})
decision = SandboxDecision(True, "files", "process", FailurePolicy.REFUSE, capabilities, options=ProcessOptions(), origins=())
ready = CapabilityReport("process", capabilities, capabilities, ready=True)
try:
    check_requirements(decision, ready, activated=True)
except SandboxError as error:
    assert str(error).startswith("backend_inactive:")
else:
    raise AssertionError("readiness alone must not authorize activation")

active = CapabilityReport("process", capabilities, capabilities, capabilities, ready=True, active=True)
check_requirements(decision, active, activated=True)
```

There are three distinct resolution outcomes: absent new schema (`None`, future
legacy handoff), valid explicit configuration (a decision, possibly disabled), and
invalid configuration (`SandboxError`). Preflight's disabled `None` is a different
API outcome; neither `None` value means successful runtime enforcement.

### Errors and sensitive data

`SandboxError` is currently a `ValueError` subclass with a safe textual message,
not a structured `{code, path, message}` DTO. Current message prefixes include
`invalid_configuration`, `missing_configuration`, `unknown_profile`,
`unknown_requirement`, `unknown_backend`, `invalid_options`, `adapter_unavailable`,
`backend_mismatch`, `requirements_not_met`, `invalid_probe` and
`invalid_capability_report`, `backend_unavailable`, `backend_inactive`,
`sandbox_disabled`, `probe_timeout`, `probe_unavailable` and `network_conflict`.
There is no `.code`/`.path` property or stable public
error payload yet. Callers must not treat exception text as a finalized wire API.

At the synchronous probe boundary, `TimeoutError` becomes `probe_timeout`, and
other `OSError` subclasses become `probe_unavailable`. Messages are fixed, with
exception context suppressed in displayed tracebacks; raw endpoint/token values
are never copied into the diagnostic. A trusted adapter's existing `SandboxError`
is preserved and must already satisfy the safe-message contract. An adapter must
map library-specific transport exceptions to these types. Cancellation and
process control (`CancelledError`, `KeyboardInterrupt`, `SystemExit`) propagate,
as do unexpected programming errors such as `TypeError`; they are not a warning
continuation or a successful fallback. Exception objects, including hidden
contexts, are not public diagnostic DTOs and must not be serialized wholesale.

URL/token values are omitted from repr and parser diagnostics, but remain in the
internal options object. `dataclasses.asdict(decision)` is **not redacted** and must
not be used for logs, frontend/ACP responses or child argv. Before externalizing
status, define an explicit allowlisted, versioned projection with safe diagnostics
and stable enum names; do not expose internal options or raw source values.

## Proposed compatibility path

We propose using this executable draft as the shared starting point, then adapting
the two backends without replacing their enforcement engines. This is a concrete
candidate for discussion, not a claim that migration or runtime integration works.

- Keep a single versioned profile entry point. Map legacy `sandbox.files.*` to
  process and the legacy #341 settings to jiuwenbox, preserving effective source,
  grants, service behavior and failure policy. With only one legacy configuration,
  keep its behavior; reject ambiguous dual enablement or conflicting new/old inputs
  with migration guidance. Do not silently choose a backend or rewrite user files.
- The mappings above are planned. Today the pure parser rejects legacy/mixed
  fields; `None` only provides a future handoff seam. Existing production paths
  still read their existing configuration.
- Align jiuwenbox options with
  [its ae79ea0a client](https://github.com/MichaelLing83/openJiuwen-iCode/blob/ae79ea0a899a92a3184d6ddc57f388cb8c850748/src/chrys/service/sandbox/client.py#L52),
  including HTTP(S) and `unix://`. The draft currently rejects Unix addresses;
  add parser and real-client tests before claiming address compatibility.
- Test bundled versus external service network policy, service negotiation,
  settings reload, retained leases for in-flight commands and cancellation/close.
  Specify which option changes reload safely within the selected backend; the
  proposal still requires a fresh runtime for backend changes, especially for
  irreversible process confinement. Do not infer enforcement from configuration.
- Recommend landing the existing PR1 fixes and common contract with an explicit
  legacy compatibility policy, then adapting PR2 after PR1 merges and preparing a
  jiuwenbox adapter against the agreed contract. Migration and actual backend
  acceptance precede production wiring. Maintainers and authors may revise this
  sequence or the contract after reviewing the concrete implementation.

## Dependencies and next integration steps

```text
PR1 common decision/configuration contracts
  +--> process adapter (PR2, after PR1 merges)
  +--> jiuwenbox adapter (on top of the engine in #341 or merged main)
```

There is no import dependency on #341 in this draft. Its engine correctness fixes
can proceed independently. Once the common API is accepted, its adapter should
consume the resolved decision, negotiate service features, report actual network
and quota capabilities, and wrap its existing Shell execution/lifecycle ownership.
It must not parse a competing copy of sandbox settings. We can draft that adapter;
ownership and real-engine acceptance still need agreement with its authors.

For the process adapter, keep the existing distribution identity checks, before-
threads activation, irreversible confinement, broker and grant/floor semantics.
The common probe is not a replacement for `foundation.guard` or its `ToolCallHost`.

Before production wiring: agree schema/precedence and legacy migration; define
early process preparation vs session/Shell execution ownership; preserve startup,
serve-child, fork, cancellation, denial metadata and ACP status regressions. Then
run real backend and installed-package acceptance. Runtime backend switching and
composition remain deferred.

## Review questions

- Is the nested versioned profile schema worth its integration cost, or should
  the first public schema be smaller while retaining the same decision type?
- Should the new schema expose `warn`, or keep it legacy-only? It currently stores
  the value but never authorizes fallback.
- The draft proposes explicit ready/active states plus scoped capabilities. What
  evidence and owned-runtime identity must each adapter bind to a report, especially
  for external services and leased instances surviving a settings reload? Which
  capabilities need quantitative limits before real quota requirements?
- Keep guarded as the network default and reject conflicts as implemented, or
  later allow requirements to derive an omitted option? No such inference is
  implemented; explicit contradictory settings must still fail.
- Should new configuration require explicit migration when legacy settings exist?
- Which PR owns jiuwenbox adaptation after the common layer is accepted?

Validation evidence is recorded separately for the exact candidate SHA. Passing
these contract tests does not mean unified runtime or combined sandbox acceptance.
