# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Tests for log secret redaction and sanitized exception summaries."""

from __future__ import annotations

import json
from urllib.parse import urlencode

import pytest

from chrys.foundation.errors import (
    REDACTED,
    format_exception_diagnostic,
    format_exception_log_summary,
    format_exception_traceback_for_log,
    redact_http_headers,
    redact_sensitive_text,
    redact_single_line_log_text,
    redact_structured_log_data,
    redact_url_for_http_log,
)


def test_redact_sensitive_text_scrubs_urls_headers_env_and_tokens() -> None:
    raw = (
        "POST https://alice:s3cr3t@mcp.example.com:8443/sse?token=tok123&api_key=k99#frag_secret failed; "
        "Authorization: Bearer super-secret-jwt-value\n"
        'Proxy-Authorization: Digest username="u", response="digest-secret"\n'
        "'x-api-key': 'raw-api-key'; "
        '{"api_key": "part1\\"part2", "token": "with\'quote"}; '
        "OPENAI_API_KEY=sk-proj-1234567890abcdef123456; "
        "Cookie: session=abc; theme=dark\n"
        "ghp_1234567890abcdef1234567890"
    )
    redacted = redact_sensitive_text(raw)

    for secret in (
        "s3cr3t",
        "alice:",
        "tok123",
        "k99",
        "frag_secret",
        "super-secret-jwt-value",
        "digest-secret",
        "raw-api-key",
        "part1",
        "part2",
        "with'quote",
        "sk-proj-1234567890abcdef123456",
        "session=abc",
        "ghp_1234567890abcdef1234567890",
    ):
        assert secret not in redacted

    assert f"https://{REDACTED}@mcp.example.com:8443/sse?{REDACTED}#{REDACTED}" in redacted
    assert f"Authorization: Bearer {REDACTED}" in redacted
    assert f"Proxy-Authorization: Digest {REDACTED}" in redacted
    assert f"'x-api-key': '{REDACTED}'" in redacted
    assert f"OPENAI_API_KEY={REDACTED}" in redacted


def test_redact_sensitive_text_preserves_non_secret_diagnostics_and_line_boundaries() -> None:
    text = (
        "Environment variable 'CHRYS_MCP_TOKEN' is required by MCP server 'github' env['TOKEN'], "
        "max_tokens=4096, prompt_tokens: 128, Working directory: /tmp/workspace, "
        "Bearer authentication is mandatory, "
        "url=https://api.example.com/v1/chat/completions\r\n"
        "x-api-key:\r\n"
        "nextline stays intact"
    )
    assert redact_sensitive_text(text) == text


def test_redact_sensitive_text_is_surrogate_safe_and_idempotent() -> None:
    text = "GET https://a.test/p?k=1#f Bearer secret123 path=/tmp/\udcff/file"
    once = redact_sensitive_text(text)
    assert "secret123" not in once
    assert f"https://a.test/p?{REDACTED}#{REDACTED}" in once
    assert once.encode("utf-8")
    assert redact_sensitive_text(once) == once


def test_redact_single_line_log_text_strips_controls_and_bounds_work() -> None:
    raw = "line one\r\nline two\tvalue\x1b[31mBearer sec123\x1b[0m\r\nx-api-key:\r\nnextline"
    cleaned = redact_single_line_log_text(raw)
    assert "\n" not in cleaned
    assert "\r" not in cleaned
    assert "\t" not in cleaned
    assert "\x1b" not in cleaned
    assert "sec123" not in cleaned
    assert "nextline" in cleaned

    # Oversized text containing a long secret fails closed without emitting an unredacted prefix.
    huge_secret = '{"api_key": "DEMO_SECRET_PREFIX' + ("q" * 10_000) + '"}'
    bounded = redact_single_line_log_text(huge_secret, max_chars=80)
    assert "DEMO_SECRET_PREFIX" not in bounded
    assert bounded.startswith("<omitted ")


def test_terminal_styling_preserves_safe_text_and_omits_ambiguous_lines() -> None:
    raw = "ready: \x1b[32mgreen\x1b[0m\r\nver\x1b[31mdict\x1b[0m\r\n  details\r\nfinished"

    assert redact_sensitive_text(raw) == f"ready: green\r\n{REDACTED}\r\n{REDACTED}\r\nfinished"
    assert redact_single_line_log_text(raw) == f"ready: green {REDACTED} {REDACTED} finished"
    assert redact_structured_log_data({"diagnostic": raw}) == {
        "diagnostic": f"ready: green {REDACTED} {REDACTED} finished"
    }
    assert json.loads(redact_sensitive_text(json.dumps({"diagnostic": raw}))) == {
        "diagnostic": f"ready: green\r\n{REDACTED}\r\n{REDACTED}\r\nfinished"
    }


def test_incomplete_terminal_escape_omits_diagnostic() -> None:
    raw = "state: pending\x1b[\nnext record"

    assert redact_sensitive_text(raw) == REDACTED
    assert redact_structured_log_data({"diagnostic": raw}) == {"diagnostic": REDACTED}


@pytest.mark.parametrize(
    "data",
    [
        {"\x1b[31mstatus": "ready"},
        {"name": "\x1b[31mX-Diagnostic", "value": "ready"},
        ["\x1b[31mX-Diagnostic", "ready"],
    ],
)
def test_diagnostic_fields_with_styled_labels_omit_the_associated_data(data: object) -> None:
    assert redact_structured_log_data(data) == REDACTED


def test_format_exception_diagnostic_walks_chain_redacts_and_collapses_lines() -> None:
    root = RuntimeError("GET https://host.test/mcp?api_key=leak123\r\nFAKE LOG LINE\nAuthorization: Bearer leak456")
    outer = ValueError("connect failed")
    outer.__cause__ = root

    summary = format_exception_diagnostic(outer)

    assert "ValueError: connect failed <- RuntimeError:" in summary
    assert f"https://host.test/mcp?{REDACTED}" in summary
    assert f"Authorization: Bearer {REDACTED}" in summary
    assert "leak123" not in summary
    assert "leak456" not in summary
    assert "\n" not in summary
    assert "\r" not in summary


def test_format_exception_diagnostic_handles_groups_cycles_broken_str_and_truncation() -> None:
    class _BrokenStrError(Exception):
        def __str__(self) -> str:
            raise RuntimeError("boom in __str__")

    cause = KeyError("outer-cause")
    group = ExceptionGroup("wrapped", [ValueError("member-err")])
    group.__cause__ = cause
    group_summary = format_exception_diagnostic(group)
    assert "KeyError" in group_summary
    assert "ValueError: member-err" in group_summary

    repeated_leaf = ValueError("same")
    huge_group = ExceptionGroup("many", [repeated_leaf] * 5000)
    assert "ValueError: same" in format_exception_diagnostic(huge_group)

    cycle = ValueError("loop")
    cycle.__cause__ = cycle
    assert format_exception_diagnostic(cycle) == "ValueError: loop"

    broken = _BrokenStrError()
    assert format_exception_diagnostic(broken) == "_BrokenStrError"

    huge = ValueError("x" * 2000)
    summary = format_exception_diagnostic(huge, max_chars=80)
    assert len(summary) == 80
    assert summary.endswith("…[truncated]")

    # Truncated quoted credential without a closing quote (e.g. upstream stderr/body preview) is still scrubbed.
    truncated_json = '{"api_key": "TRUNCATED_SECRET_PREFIX...'
    assert "TRUNCATED_SECRET_PREFIX" not in redact_sensitive_text(truncated_json)


def test_format_exception_traceback_for_log_omits_source_code_lines() -> None:
    def _raise_with_literal_secret() -> None:
        raise RuntimeError("failed with Bearer literal-secret-in-source")

    try:
        _raise_with_literal_secret()
    except RuntimeError as exc:
        formatted = format_exception_traceback_for_log(exc)

    assert "Traceback (most recent call last):" in formatted
    assert "_raise_with_literal_secret" in formatted
    assert "literal-secret-in-source" not in formatted
    assert "raise RuntimeError" not in formatted

    # Deep stack retains the innermost raise site (limit=-frame_limit) rather than outermost frames.
    def _leaf() -> None:
        raise ValueError("leaf-failure")

    def _deep(depth: int) -> None:
        if depth <= 0:
            _leaf()
        _deep(depth - 1)

    try:
        _deep(35)
    except ValueError as exc:
        deep_tb = format_exception_traceback_for_log(exc, frame_limit=10)
    assert "in _leaf" in deep_tb
    assert deep_tb.endswith("ValueError")
    assert "leaf-failure" not in deep_tb

    # Long outer message still leaves budget for the underlying cause in a chain.
    long_outer = RuntimeError("outer " + ("x" * 1500))
    long_outer.__cause__ = ValueError("root-cause")
    chained = format_exception_diagnostic(long_outer, max_chars=400)
    assert "ValueError: root-cause" in chained


def test_redact_http_headers_and_url_for_http_log() -> None:
    headers = redact_http_headers(
        [
            ("Authorization", "Bearer raw-secret"),
            ("X-Api-Key", "k-secret"),
            ("X-Api-Token", "api-tok-secret"),
            ("Cookie", "sid=abc"),
            ("Location", "https://example.test/cb?token=loc-secret&state=ok"),
            ("Content-Location", "/relative/cb?token=rel-secret&state=ok"),
            ("Content-Location", "//user:pw@example.test/next?token=proto-rel-secret"),
            ("X-Request-Id", "req-42"),
            ("anthropic-ratelimit-tokens-remaining", "9000"),
            ("Empty-Api-Key", ""),
        ]
    )
    assert headers == [
        ["Authorization", f"Bearer {REDACTED}"],
        ["X-Api-Key", REDACTED],
        ["X-Api-Token", REDACTED],
        ["Cookie", REDACTED],
        ["Location", f"https://example.test/cb?token={REDACTED}&state=ok"],
        ["Content-Location", f"/relative/cb?token={REDACTED}&state=ok"],
        ["Content-Location", f"//{REDACTED}@example.test/next?token={REDACTED}"],
        ["X-Request-Id", "req-42"],
        ["anthropic-ratelimit-tokens-remaining", "9000"],
        ["Empty-Api-Key", ""],
    ]

    url = redact_url_for_http_log(
        "https://user:pass@example.test/v1/chat?api-version=2024-02-01&api%5Fkey=secret-key&%74oken=tok#frag"
    )
    assert url == (
        f"https://{REDACTED}@example.test/v1/chat"
        f"?api-version=2024-02-01&api%5Fkey={REDACTED}&%74oken={REDACTED}#{REDACTED}"
    )

    apim_headers = redact_http_headers(
        [
            ("Ocp-Apim-Subscription-Key", "apim-secret"),
            ("X-Access-Key", "access-secret"),
            ("Content-Type", "application/json"),
        ]
    )
    assert apim_headers == [
        ["Ocp-Apim-Subscription-Key", REDACTED],
        ["X-Access-Key", REDACTED],
        ["Content-Type", "application/json"],
    ]


def test_redact_escaped_quotes_and_hyphenated_keys() -> None:
    import json

    from chrys.kernel.exceptions import ToolExecutionException

    # Multi-arg wrapped exception (repr() escaping) and nested JSON strings.
    wrapped = ToolExecutionException(
        "tool call failed",
        inner_exception=RuntimeError("{'x-api-key': 'wrapped-secret'}"),
    )
    summary = format_exception_diagnostic(wrapped)
    assert "wrapped-secret" not in summary
    assert "ToolExecutionException: tool call failed" in summary
    assert f"RuntimeError: {{'x-api-key': '{REDACTED}'}}" in summary

    escaped_repr = r"(\'x-api-key\': \'escaped-single-secret\')"
    assert "escaped-single-secret" not in redact_sensitive_text(escaped_repr)
    nested_json = '{"outer": "{\\"x-api-key\\": \\"nested-json-secret\\"}"}'
    assert "nested-json-secret" not in redact_sensitive_text(nested_json)

    # Hyphenated *-token / *-secret / *-subscription-key / *-access-key and camelCase keys.
    for sample, secret in (
        ("{'x-session-token': 'sess-tok-secret'}", "sess-tok-secret"),
        ("{'x-webhook-secret': 'wh-sec-secret'}", "wh-sec-secret"),
        ("{'Ocp-Apim-Subscription-Key': 'apim-body-secret'}", "apim-body-secret"),
        ("AWS_SECRET_ACCESS_KEY=aws-secret-value", "aws-secret-value"),
        ("authorizationToken: camel-auth-secret", "camel-auth-secret"),
    ):
        redacted = redact_sensitive_text(sample)
        assert secret not in redacted
        assert REDACTED in redacted

    # Nested JSON with escaped quotes inside Digest and api_key values.
    nested_inner = json.dumps(
        {
            "Proxy-Authorization": 'Digest username="u", response="SECRET_DIGEST"',
            "api_key": 'part1"SECRET_PART2',
        }
    )
    nested_redacted = redact_sensitive_text(json.dumps({"payload": nested_inner}))
    assert "SECRET_DIGEST" not in nested_redacted
    assert "SECRET_PART2" not in nested_redacted

    # Nested JSON with standard single-backslash escapes (\u0026, \u00e9, \/, \b\f\n\r\t) and trailing backslashes.
    for raw_nested, secret in (
        (r'{"error":"{\"password\":\"p\u0026SEC1\"}"}', "SEC1"),
        (r'{"error":"{\"password\":\"caf\u00e9-SEC2\"}"}', "SEC2"),
        (r'{"error":"{\"api_key\":\"a\/b\bc\fd\ne\rf\tg-SEC3\"}"}', "SEC3"),
        (r'{"error":"{\"Authorization\":\"Bearer tok\u0026SEC4\"}"}', "SEC4"),
        (r'{"error":"{\"Cookie\":\"sid=a\u0026SEC5\"}"}', "SEC5"),
        (r"{\'password\': \'p\u0026SEC6\', \'next\': \'ok\'}", "SEC6"),
        (r'{"error":"{\"password\":\"a\u005C\"SEC7\",\"status\":\"ok\"}"}', "SEC7"),
        ('{\\"password\\": \\"TRUNCATED_SEC8\\', "TRUNCATED_SEC8"),
        ("{\\'password\\': \\'TRUNCATED_SEC9\\", "TRUNCATED_SEC9"),
    ):
        scrubbed = redact_sensitive_text(raw_nested)
        assert secret not in scrubbed
        assert REDACTED in scrubbed
    # Even runs of encoded backslashes (\u005c / \\) end the value without swallowing the next credential key.
    for even_bs in (r"\u005c\u005c", r"\u005C\u005C", r"\\\u005c", r"\u005c\\"):
        two_creds = '{"error":"{\\"password\\":\\"SEC_A' + even_bs + '\\",\\"api_key\\":\\"SEC_B\\"}"}'
        scrubbed = redact_sensitive_text(two_creds)
        assert "SEC_A" not in scrubbed
        assert "SEC_B" not in scrubbed
        assert json.loads(json.loads(scrubbed)["error"]) == {"password": REDACTED, "api_key": REDACTED}
    for tricky_val in ("p&SEC_V", "café-SEC_V", 'a"b-SEC_V', "end-SEC_V\\", "end-SEC_V\\\\", "end-SEC_V\\\\\\"):
        double_json = json.dumps({"error": json.dumps({"password": tricky_val, "status": "keep_me"})})
        scrubbed = redact_sensitive_text(double_json)
        assert "SEC_V" not in scrubbed
        assert "keep_me" in scrubbed

    # Multiline JSON with newline between colon and quoted value.
    multiline = '{\n  "x-api-key":\n    "multiline-key",\n  "Authorization":\n    "Bearer multi-auth",\n  "Cookie":\n    "sid=multi-cookie"\n}'
    multiline_redacted = redact_sensitive_text(multiline)
    for secret in ("multiline-key", "multi-auth", "multi-cookie"):
        assert secret not in multiline_redacted


@pytest.mark.parametrize("escape_inner_slashes", [False, True])
@pytest.mark.parametrize("escape_outer_slashes", [False, True])
@pytest.mark.parametrize("unicode_backslashes", [False, True])
def test_nested_json_redaction_preserves_fields_across_serializers(
    escape_inner_slashes: bool, escape_outer_slashes: bool, unicode_backslashes: bool
) -> None:
    message = {
        "gatewayToken": 'fixture/path\n"label"é\\',
        "api_key": "fixture/next",
        "status": "keep/this",
    }
    inner = json.dumps(message).replace("gatewayToken", r"gateway\u0054oken")
    if escape_inner_slashes:
        inner = inner.replace("/", r"\/")
    outer = json.dumps({"detail": inner, "status": "outer/ok"})
    if escape_outer_slashes:
        outer = outer.replace("/", r"\/")
    if unicode_backslashes:
        outer = outer.replace(r"\\", r"\u005c")

    scrubbed = redact_sensitive_text(outer)
    decoded = json.loads(scrubbed)
    assert decoded["status"] == "outer/ok"
    assert json.loads(decoded["detail"]) == {**message, "gatewayToken": REDACTED, "api_key": REDACTED}
    assert redact_sensitive_text(scrubbed) == scrubbed


def test_plain_json_does_not_interpret_literal_unicode_escapes_in_keys() -> None:
    fields = {r"gateway\u0054oken": "keep-this-label", "gatewayToken": "fixture-value"}
    expected = {**fields, "gatewayToken": REDACTED}
    assert json.loads(redact_sensitive_text(json.dumps(fields))) == expected


@pytest.mark.parametrize("field", ["Authorization", "Proxy-Authenticate", "Cookie", "X-Api-Key"])
def test_header_with_quoted_component_owns_the_whole_field(field: str) -> None:
    text = f'{field}: "sample first part", second part\r\n  third part\r\nContent-Length: 15'
    assert redact_sensitive_text(text) == f"{field}: {REDACTED}\r\nContent-Length: 15"


def test_routine_structured_url_headers_receive_full_url_and_line_redaction() -> None:
    payload = {
        "location": "https://example.test/callback?mode=compact#top",
        "link": '<next?view=compact>; rel="next"\ncontinued',
    }
    assert redact_structured_log_data(payload) == {
        "location": f"https://example.test/callback?{REDACTED}#{REDACTED}",
        "link": f'<next?{REDACTED}>; rel="next" continued',
    }


def test_text_redaction_still_masks_the_query_after_http_capture_sanitizes_the_fragment() -> None:
    capture_url = redact_url_for_http_log("https://example.test/callback?mode=compact#top")
    expected = f"https://example.test/callback?{REDACTED}#{REDACTED}"
    assert redact_sensitive_text(capture_url) == expected
    assert redact_sensitive_text(expected) == expected


@pytest.mark.parametrize("delimiter", [";", ",", "&", "}", "]", ")"])
@pytest.mark.parametrize("field", ["PASSWORD=", "X-Api-Key: "])
def test_unquoted_diagnostic_redacts_punctuation_within_a_sensitive_field(delimiter: str, field: str) -> None:
    diagnostic = f"Request declined {field}sample{delimiter}part status=401"
    expected = f"Request declined {field}{REDACTED} status=401"

    assert redact_sensitive_text(diagnostic) == expected
    assert redact_sensitive_text(expected) == expected


def test_unquoted_secret_container_owns_multiline_values() -> None:
    raw = 'token: {\n"detail": "sample value"\n}\nstatus=ready'
    assert redact_sensitive_text(raw) == f"token: {REDACTED}\nstatus=ready"


def test_redact_auth_schemes_and_folded_headers() -> None:
    # Arbitrary RFC 9110 Authorization / Proxy-Authorization schemes (single-token and multi-param).
    assert redact_sensitive_text("Authorization: ApiKey demo-secret") == f"Authorization: ApiKey {REDACTED}"
    assert (
        redact_sensitive_text("Authorization: Demo.Extension DEMO_AUTH") == f"Authorization: Demo.Extension {REDACTED}"
    )
    assert (
        redact_sensitive_text("Proxy-Authorization: NTLM TlRMTVNTUAABAAAAB4IIog==")
        == f"Proxy-Authorization: NTLM {REDACTED}"
    )
    assert (
        redact_sensitive_text("Authorization: CustomScheme key=abc, sig=def")
        == f"Authorization: CustomScheme {REDACTED}"
    )
    assert (
        redact_sensitive_text("{'Authorization': 'ApiKey quoted-demo-secret', 'status': 401}")
        == f"{{'Authorization': 'ApiKey {REDACTED}', 'status': 401}}"
    )
    # Unquoted header lines consume the full field value to EOL so arbitrary RFC 9110 syntax cannot leak.
    assert redact_sensitive_text("Authorization: ApiKey demo-secret, status=401") == f"Authorization: ApiKey {REDACTED}"
    assert redact_sensitive_text("Authorization: Bearer abc==, status=401") == f"Authorization: Bearer {REDACTED}"
    assert redact_sensitive_text('Authorization: Bearer "QUOTED_SECRET"') == f"Authorization: Bearer {REDACTED}"
    assert redact_sensitive_text("Authorization: Basic 'QUOTED_BASIC'") == f"Authorization: Basic {REDACTED}"
    # Idempotency across repeated passes.
    once = redact_sensitive_text("Authorization: ApiKey demo-secret")
    assert redact_sensitive_text(once) == once

    # Folded continuation lines (obs-fold) for both Authorization and non-auth credential keys.
    folded = redact_single_line_log_text("Authorization: Bearer part1\n  part2-secret\nstatus=401")
    assert "part1" not in folded and "part2-secret" not in folded and "status=401" in folded
    folded_colon = redact_single_line_log_text("Authorization:\n  Bearer folded-secret\nstatus=401")
    assert "folded-secret" not in folded_colon and "status=401" in folded_colon
    folded_params = redact_single_line_log_text(
        "Authorization: CustomScheme k1=v1,\n  k2=folded-param-secret\nstatus=401"
    )
    assert "v1" not in folded_params and "folded-param-secret" not in folded_params and "status=401" in folded_params
    folded_api_key = redact_sensitive_text("X-Api-Key:\r\n  FOLDED_API_SECRET\nstatus=401")
    assert "FOLDED_API_SECRET" not in folded_api_key and "status=401" in folded_api_key
    folded_password = redact_sensitive_text("password:\n  FOLDED_PW_SECRET\nnext=ok")
    assert "FOLDED_PW_SECRET" not in folded_password and "next=ok" in folded_password
    # Unindented next line after an empty credential header is preserved.
    assert redact_sensitive_text("X-Api-Key:\nstatus=401") == "X-Api-Key:\nstatus=401"


def test_redact_ipv6_db_uris_escaped_solidus_and_cloud_query_headers() -> None:
    # IPv6 URLs (including zone IDs, query params, brackets in query, and fragments) and DB/SSH URIs.
    ipv6_redacted = redact_sensitive_text("http://[::1]:8080/mcp?key=demo-credential&sig=demo-sig#frag-secret")
    assert ipv6_redacted == f"http://[::1]:8080/mcp?{REDACTED}#{REDACTED}"
    assert redact_sensitive_text("[http://[::1]:8080/mcp?key=demo-credential]") == f"[http://[::1]:8080/mcp?{REDACTED}]"
    assert (
        redact_sensitive_text("https://example.test/?token=left[right]DEMO_SUFFIX#DEMO_FRAGMENT")
        == f"https://example.test/?{REDACTED}#{REDACTED}"
    )
    ipv6_zone = redact_sensitive_text("http://user:pw@[fe80::1%25eth0]:8080/mcp?signature=sig-secret")
    assert ipv6_zone == f"http://{REDACTED}@[fe80::1%25eth0]:8080/mcp?{REDACTED}"
    db_uri = redact_sensitive_text("postgres://admin:db-secret@db.internal:5432/app?sslmode=require")
    assert db_uri == f"postgres://{REDACTED}@db.internal:5432/app?{REDACTED}"
    assert redact_sensitive_text("ssh://git:ssh-pass@host.test/org/repo") == f"ssh://{REDACTED}@host.test/org/repo"
    # JSON-escaped solidus URLs redact userinfo and query secrets and remain idempotent.
    escaped_url = redact_sensitive_text(r'{"url":"https:\/\/u:pw-secret@h.test\/x?token=tok-secret"}')
    assert "pw-secret" not in escaped_url and "tok-secret" not in escaped_url
    assert f"https://{REDACTED}@h.test/x?{REDACTED}" in escaped_url
    assert redact_sensitive_text(escaped_url) == escaped_url

    # AWS SigV4 / Azure Functions / camelCase / semicolon-delimited query keys and malformed scheme-relative fallback.
    cloud_url = redact_url_for_http_log(
        "https://fn.example.test/api?code=fn-secret&X-Amz-Signature=amz-sig-secret"
        "&accessToken=at-sec&clientSecret=cs-sec&sessionToken=st-sec&authorization=az-sec"
        "&credentials=cr-sec;token=semi-sec&api-version=1"
    )
    for secret in ("fn-secret", "amz-sig-secret", "at-sec", "cs-sec", "st-sec", "az-sec", "cr-sec", "semi-sec"):
        assert secret not in cloud_url
    assert "api-version=1" in cloud_url
    # Semicolon-delimited query keys mask through the next '&' once a sensitive key is matched.
    assert (
        redact_url_for_http_log(
            "https://example.test/cb?access_token=part;opaque=SEMI_SECRET&mode=test;api_key=k2;tail=s&a=1;bare_secret&b=2"
        )
        == f"https://example.test/cb?access_token={REDACTED}&mode=test;api_key={REDACTED}&a=1;{REDACTED}&b=2"
    )
    # Bracketed query keys (token[], user[password]) are redacted.
    bracket_url = redact_url_for_http_log("https://example.test/cb?token[]=BR_TOK&user[password]=BR_PW&ok=1")
    assert "BR_TOK" not in bracket_url and "BR_PW" not in bracket_url and "ok=1" in bracket_url
    assert redact_url_for_http_log("//user:p@ss-secret@[::1:bad/cb?token=q-sec") == REDACTED
    authless = redact_url_for_http_log("https:?token=authless-sec&v=1")
    assert "authless-sec" not in authless and f"token={REDACTED}&v=1" in authless
    authless_path = redact_url_for_http_log("https:/path?token=authless-path-sec")
    assert "authless-path-sec" not in authless_path and f"token={REDACTED}" in authless_path
    assert redact_http_headers(
        [
            ("x-functions-key", "fn-hdr-secret"),
            ("Referer", "https://app.example.test/cb?token=ref-secret&ok=1"),
            (
                "Link",
                (
                    '<https://api.example.test/p2?token=link-secret>; rel="next"; '
                    'anchor="https://api.example.test/root?token=anchor-secret", '
                    '<https://api.example.test/p1?api_key=k1>; rel="prev"'
                ),
            ),
            (
                "WWW-Authenticate",
                'Bearer resource_metadata="https://auth.example.test/.well-known?token=meta-secret"',
            ),
            (
                "Proxy-Authenticate",
                'Bearer resource_metadata="https://proxy.example.test/meta?api_key=proxy-meta-secret"',
            ),
        ]
    ) == [
        ["x-functions-key", REDACTED],
        ["Referer", f"https://app.example.test/cb?token={REDACTED}&ok=1"],
        [
            "Link",
            (
                f'<https://api.example.test/p2?token={REDACTED}>; rel="next"; '
                f'anchor="https://api.example.test/root?token={REDACTED}", '
                f'<https://api.example.test/p1?api_key={REDACTED}>; rel="prev"'
            ),
        ],
        [
            "WWW-Authenticate",
            f"Bearer {REDACTED}",
        ],
        [
            "Proxy-Authenticate",
            f"Bearer {REDACTED}",
        ],
    ]


def test_redact_linear_time_and_safe_exception_text_redacts_directly() -> None:
    import time

    import httpx

    from chrys.foundation.errors import safe_exception_text

    # Linear-time scanning on long hyphenated strings and trailing-bracket URLs.
    hyphenated = "-".join(["a"] * 4095) + "-x"
    bracketed_url = "https://example.test/path" + ("]" * 4000)
    incomplete_unicode_bs = '{"error":"{\\"password\\":\\"diagnostic text' + (r"\u005c" * 200) + '"}'
    start = time.process_time()
    assert redact_sensitive_text(hyphenated) == hyphenated
    assert redact_sensitive_text(bracketed_url) == bracketed_url
    _ = redact_sensitive_text(incomplete_unicode_bs)
    assert (time.process_time() - start) < 1.0

    # safe_exception_text itself redacts general and httpx non-status exceptions directly.
    plain = safe_exception_text(RuntimeError("Authorization: Bearer direct-secret\nnext"))
    assert "direct-secret" not in plain and "\n" not in plain
    req = httpx.Request("GET", "https://api.example.test/v1?token=req-secret")
    conn_err = httpx.ConnectError("proxy https://u:pw-secret@proxy.test/ failed", request=req)
    safe_conn = safe_exception_text(conn_err)
    assert "req-secret" not in safe_conn and "pw-secret" not in safe_conn
    assert f"https://api.example.test/v1?{REDACTED}" in safe_conn


def test_format_exception_traceback_preserves_terminal_and_deep_cause_frames() -> None:
    def _deep_cause(depth: int) -> None:
        if depth <= 0:
            raise ValueError("origin failure https://api.test/v1?api_key=origin-secret")
        _deep_cause(depth - 1)

    def _wrapper_raise() -> None:
        try:
            _deep_cause(35)
        except ValueError as cause:
            raise RuntimeError("wrapped failure") from cause

    try:
        _wrapper_raise()
    except RuntimeError as exc:
        formatted = format_exception_traceback_for_log(exc, frame_limit=12)

    assert "in _deep_cause" in formatted
    assert "in _wrapper_raise" in formatted
    assert "origin-secret" not in formatted


def test_redact_rfc9110_auth_schemes_folded_cookies_and_relative_urls() -> None:
    long_scheme = "VeryLongCustomAuthenticationSchemeV12345"
    text = (
        f"Authorization: {long_scheme} long-scheme-secret\n"
        "Authorization: Custom+V1 super-secret-val\n"
        "Authorization: CustomParam key = spaced-param-secret\n"
        'Authorization: CustomQuoted k="a\\"QUOTED_ESCAPE_SECRET"\n'
        "Authorization: ApiKey ABCDEF,SECRET_D\n"
        "Cookie: sid=first-cookie]BRACKET_SECRET\r\n"
        " theme=second-cookie\n"
        "ref=//user:pass@cdn.example.test/asset?token=proto-secret#frag\n"
        "ipv6proto=//[::1]:8080?token=ipv6-proto-secret\n"
        "rel=/api/v1/items#access_token=rel-secret\n"
        "dotrel=../callback?token=dot-rel-secret\n"
        "apos=https://host.test/v1?token=a'b_APOS_SECRET\n"
        "compact={'url':'https://host.test/v1?token=compact-sec','other':'keep_val'}"
    )
    redacted = redact_sensitive_text(text)
    assert f"Authorization: {long_scheme} <redacted>" in redacted
    assert "Authorization: Custom+V1 <redacted>" in redacted
    assert "Authorization: CustomParam <redacted>" in redacted
    assert "Authorization: CustomQuoted <redacted>" in redacted
    assert "Authorization: ApiKey <redacted>" in redacted
    for secret in (
        "long-scheme-secret",
        "super-secret-val",
        "spaced-param-secret",
        "QUOTED_ESCAPE_SECRET",
        "ABCDEF",
        "SECRET_D",
        "first-cookie",
        "BRACKET_SECRET",
        "second-cookie",
        "user:pass",
        "proto-secret",
        "ipv6-proto-secret",
        "rel-secret",
        "dot-rel-secret",
        "APOS_SECRET",
        "compact-sec",
    ):
        assert secret not in redacted
    assert "/api/v1/items#<redacted>" in redacted
    assert "../callback?<redacted>" in redacted
    assert "'other':'keep_val'" in redacted


def test_redact_unified_key_classifier_and_semicolon_query_neighbors() -> None:
    text = (
        "MY_SERVICE_KEY=svc-secret AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE "
        '{"signing_key": "sig-secret", "sort_key": "created_at", "public_key": "pk_visible"}'
    )
    redacted = redact_sensitive_text(text)
    assert "svc-secret" not in redacted
    assert "AKIAIOSFODNN7EXAMPLE" not in redacted
    assert "sig-secret" not in redacted
    assert '"sort_key": "created_at"' in redacted
    assert '"public_key": "pk_visible"' in redacted

    assert (
        redact_url_for_http_log("https://api.test/v1?token=first-secret;api-version=1")
        == "https://api.test/v1?token=<redacted>"
    )
    assert (
        redact_url_for_http_log("https://api.test/v1?api-version=1;token=mid-secret;zone=west")
        == "https://api.test/v1?api-version=1;token=<redacted>"
    )
    assert (
        redact_url_for_http_log("https://api.test/v1?api-version=1;token=last-secret")
        == "https://api.test/v1?api-version=1;token=<redacted>"
    )


@pytest.mark.parametrize("field", ["X-Auth", "signature", "passphrase", "apiKeys", "access_tokens"])
def test_credential_field_names_are_shared_across_log_formats(field: str) -> None:
    value = "sample-private-value"
    assert redact_http_headers([(field, value)]) == [[field, REDACTED]]
    assert redact_structured_log_data({field: value, "public_key": "visible"}) == {
        field: REDACTED,
        "public_key": "visible",
    }
    assert redact_sensitive_text(f"{field}={value} max_tokens=4096") == f"{field}={REDACTED} max_tokens=4096"
    url = f"https://example.test/mcp?{field}={value}&mode=connect"
    assert redact_url_for_http_log(url) == f"https://example.test/mcp?{field}={REDACTED}&mode=connect"


@pytest.mark.parametrize("field", ["Authorization", "Proxy-Authorization", "WWW-Authenticate", "Proxy-Authenticate"])
def test_every_auth_field_uses_the_same_policy_in_every_format(field: str) -> None:
    value = 'Digest realm="example", opaque="sample-private-value"'
    expected = f"Digest {REDACTED}"
    assert redact_http_headers([(field, value)]) == [[field, expected]]
    assert redact_structured_log_data({field: value}) == {field: expected}
    assert json.loads(redact_sensitive_text(json.dumps({field: value}))) == {field: expected}
    folded = f'{field}: Digest realm="example",\r\n  opaque="sample-private-value"\r\nContent-Length: 15'
    assert redact_sensitive_text(folded) == f"{field}: {expected}\r\nContent-Length: 15"


def test_environment_auth_field_keeps_scheme_and_masks_value() -> None:
    diagnostic = 'HTTP_AUTHORIZATION=Digest realm="example", opaque="sample-private-value"'
    assert redact_sensitive_text(diagnostic) == f"HTTP_AUTHORIZATION=Digest {REDACTED}"


def test_credential_header_masks_full_value_and_keeps_next_header() -> None:
    assert redact_sensitive_text("X-Api-Key: sample private value\r\nContent-Length: 15") == (
        f"X-Api-Key: {REDACTED}\r\nContent-Length: 15"
    )


def test_truncated_nested_diagnostic_leaves_following_fields_visible() -> None:
    message = json.dumps({"detail": '{"api_key": "sample-private-value', "status": 401})
    projected = redact_sensitive_text(message)
    assert "sample-private-value" not in projected
    assert json.loads(projected)["status"] == 401


def test_nested_callback_url_with_query_is_masked_in_capture() -> None:
    callback = "https://identity.example.test/cb?token=sample-private-value"
    plain = "https://identity.example.test/cb"
    query = urlencode({"redirect": callback, "fallback": plain, "mode": "connect"})
    result = redact_url_for_http_log(f"https://example.test/mcp?{query}")
    assert result == f"https://example.test/mcp?redirect={REDACTED}&{urlencode({'fallback': plain, 'mode': 'connect'})}"


def test_format_exception_diagnostic_bounds_scan_across_large_exception_group(monkeypatch: pytest.MonkeyPatch) -> None:
    from chrys.foundation.errors import redaction as redaction_module

    scanned_chars = 0
    original = redaction_module.redact_single_line_log_text

    def _counting_redact(text: str, *, max_chars: int = 1200) -> str:
        nonlocal scanned_chars
        scanned_chars += len(text)
        return original(text, max_chars=max_chars)

    monkeypatch.setattr(redaction_module, "redact_single_line_log_text", _counting_redact)

    members = [RuntimeError("Cookie: " + ("a=1;" * 1800)) for _ in range(31)]
    group = ExceptionGroup("batch failed", members)
    summary = format_exception_diagnostic(group)
    assert len(summary) <= 1200
    assert scanned_chars <= redaction_module._MAX_SUMMARY_SCAN_CHARS
    assert "a=1" not in summary


def test_format_exception_traceback_prioritizes_explicit_cause_over_deep_group_member() -> None:
    def _deep_sibling(depth: int) -> None:
        if depth <= 0:
            raise ValueError("deep sibling")
        _deep_sibling(depth - 1)

    def _explicit_primary_cause() -> None:
        raise RuntimeError("primary root cause")

    sibling_exc: ValueError | None = None
    try:
        _deep_sibling(30)
    except ValueError as err:
        sibling_exc = err
    assert sibling_exc is not None

    primary_exc: RuntimeError | None = None
    try:
        _explicit_primary_cause()
    except RuntimeError as err:
        primary_exc = err
    assert primary_exc is not None

    try:
        raise ExceptionGroup("group wrapper", [sibling_exc]) from primary_exc
    except ExceptionGroup as group_exc:
        formatted = format_exception_traceback_for_log(group_exc, frame_limit=12)

    assert "in _explicit_primary_cause" in formatted


def test_redact_json_numeric_credentials_structured_data_and_bounded_pydantic() -> None:
    import httpx

    from chrys.foundation.errors import redact_structured_log_data, safe_exception_text

    assert json.loads(redact_sensitive_text('{"password": 123456, "port": 8080}')) == {
        "password": REDACTED,
        "port": 8080,
    }
    container_summary = format_exception_diagnostic(
        RuntimeError(
            '{"credentials": ["LIST_SEC", "LIST_SEC2"], "ok": 1} '
            '{"credentials": {"nested": "OBJ_SEC"}, "keep": true} '
            '{"outer": "{\\"credentials\\": [\\"NESTED_SEC\\"], \\"diag\\": \\"keep_inner\\"}", "neighbor": 42} '
            '{"credentials": ["MALFORMED_SEC'
        )
    )
    for secret in ("LIST_SEC", "LIST_SEC2", "OBJ_SEC", "NESTED_SEC", "MALFORMED_SEC"):
        assert secret not in container_summary
    assert '"ok": 1' in container_summary
    assert '"keep": true' in container_summary
    assert "keep_inner" in container_summary
    assert '"neighbor": 42' in container_summary

    nested_escaped_fixture = {
        "credentials": [{"detail": 'Parser message: expected "]" here.'}, {"note": "audit-fixture"}],
        "diagnostic": "inner-retained",
    }
    nested_escaped_summary = format_exception_diagnostic(
        RuntimeError(json.dumps({"detail": json.dumps(nested_escaped_fixture), "outer": "outer-retained"}))
    )
    assert "audit-fixture" not in nested_escaped_summary
    assert "inner-retained" in nested_escaped_summary
    assert "outer-retained" in nested_escaped_summary

    # Python-formatted mapping (as OpenAI/Anthropic SDKs format parsed 400 bodies) with brackets in single-quoted strings.
    py_dict_payload = repr(
        {
            "credentials": [{"detail": "expected ']' here"}, {"note": "PY_CONTAINER_SECRET"}],
            "diagnostic": "py-retained",
        }
    )
    py_summary = format_exception_diagnostic(RuntimeError(f"Error code: 400 - {py_dict_payload}"))
    assert "PY_CONTAINER_SECRET" not in py_summary
    assert "py-retained" in py_summary
    assert redact_single_line_log_text("hello world", max_chars=0) == ""

    payload = {
        "X-Api-Key": "STRUCT_API_SECRET",
        "Authorization": "Bearer STRUCT_BEARER",
        "Location": "../callback?token=LOC_SECRET",
        "WWW-Authenticate": 'Bearer realm="api", error_description="CHALLENGE_SECRET"',
        "https://u:p@host.test/v1?token=KEY_URL_SECRET": "ok",
        "?token=QUERY_ONLY_KEY_SECRET": "ok2",
        "headers": [["X-Api-Key", "PAIR_API_SECRET"], ["Location", "../cb?token=PAIR_LOC_SECRET"]],
        "nested": ["ok", "https://u:p@host.test/v1?token=STRUCT_Q"],
    }
    redacted_payload = redact_structured_log_data(payload)
    assert isinstance(redacted_payload, dict)
    assert redacted_payload["X-Api-Key"] == REDACTED
    assert redacted_payload["Authorization"] == f"Bearer {REDACTED}"
    assert redacted_payload["Location"] == f"../callback?{REDACTED}"
    assert redacted_payload["WWW-Authenticate"] == f"Bearer {REDACTED}"
    assert redacted_payload["headers"] == [["X-Api-Key", REDACTED], ["Location", f"../cb?{REDACTED}"]]
    for secret in (
        "KEY_URL_SECRET",
        "QUERY_ONLY_KEY_SECRET",
        "PAIR_API_SECRET",
        "PAIR_LOC_SECRET",
        "LOC_SECRET",
        "CHALLENGE_SECRET",
    ):
        assert secret not in str(redacted_payload)
    assert redacted_payload["nested"] == ["ok", f"https://{REDACTED}@host.test/v1?{REDACTED}"]

    huge_tree = {f"k{i}": "x" * 2000 for i in range(40)}
    bounded = redact_structured_log_data(huge_tree)
    assert isinstance(bounded, dict)
    assert "..." in bounded or any(isinstance(v, str) and "<omitted" in v for v in bounded.values())

    huge_numeric = [[list(range(40)) for _ in range(40)] for _ in range(10)]
    bounded_num = redact_structured_log_data(huge_numeric)
    assert len(str(bounded_num)) < 4096

    req = httpx.Request("POST", "https://mcp.example.test/v1?token=REDIR_SECRET")
    too_many = httpx.TooManyRedirects("Exceeded maximum allowed redirects.", request=req)
    projected = safe_exception_text(too_many)
    assert "Exceeded maximum allowed redirects." in projected
    assert "REDIR_SECRET" not in projected

    class _FakePydanticError(Exception):
        __module__ = "pydantic_core._pydantic_core"

        def error_count(self) -> int:
            return 100_000

        def errors(self, **_kwargs: object) -> list[dict[str, str]]:
            raise AssertionError("errors() must not materialize large error lists")

    assert safe_exception_text(_FakePydanticError()) == "100000 validation error(s)"


def test_provider_status_remains_available_when_structured_diagnostics_exceed_scan_limit() -> None:
    import anthropic
    import httpx
    import openai

    from chrys.foundation.errors import safe_exception_text

    response = httpx.Response(429, request=httpx.Request("POST", "https://example.test/v1/models"))
    body = {f"detail_{index}": "diagnostic " * 100 for index in range(10)}
    for error_type in (openai.APIStatusError, anthropic.APIStatusError):
        error = error_type("request declined", response=response, body=body)
        assert safe_exception_text(error).startswith("Error code: 429 - <omitted ")
        assert "Error code: 429 - <omitted " in format_exception_diagnostic(error)


@pytest.mark.parametrize(
    "body",
    [
        {"diagnostic field name": "ready"},
        ["diagnostic field name", "ready"],
    ],
)
def test_provider_status_keeps_oversized_field_names_outside_diagnostic_scan(
    monkeypatch: pytest.MonkeyPatch, body: object
) -> None:
    import httpx
    import openai

    from chrys.foundation.errors import redaction, safe_exception_text

    monkeypatch.setattr(redaction, "_MAX_SUMMARY_SCAN_CHARS", 12)
    response = httpx.Response(429, request=httpx.Request("POST", "https://example.test/v1/models"))
    error = openai.APIStatusError("request declined", response=response, body=body)

    assert safe_exception_text(error) == "Error code: 429 - <redacted>"


@pytest.mark.asyncio
async def test_provider_sdk_status_errors_redact_nested_json_credential_containers() -> None:
    import json

    import anthropic
    import httpx
    import openai

    inner = {
        "credentials": [{"detail": 'Parser message: expected "]" here.'}, {"note": "SDK_NESTED_SECRET"}],
        "diagnostic": "inner-retained",
    }
    fixture = {"error": {"message": json.dumps(inner), "status": "outer-retained"}}

    async def _respond(request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, request=request, json=fixture)

    for client_cls, err_cls in (
        (openai.AsyncOpenAI, openai.APIStatusError),
        (anthropic.AsyncAnthropic, anthropic.APIStatusError),
    ):
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(_respond)) as http,
            client_cls(
                http_client=http,
                base_url="https://example.test/v1",
                api_key="synthetic-for-mock-only",
                max_retries=0,
            ) as client,
        ):
            with pytest.raises(err_cls) as exc_info:
                await client.models.list()
        summary = format_exception_diagnostic(exc_info.value)
        assert "SDK_NESTED_SECRET" not in summary
        assert "inner-retained" in summary
        assert "outer-retained" in summary

    # In-band HTTP 200 error envelopes (ErrorEnvelopeError inherits from openai.APIStatusError).
    from chrys.service.llm.chat_completions.validation import (
        ErrorEnvelopeError,
        parse_completion,
        validate_stream_response,
    )

    envelope_fixture = {"error": {"message": json.dumps(inner), "status": "outer-retained", "type": "invalid_request"}}

    async def _respond_200(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, request=request, json=envelope_fixture)

    for stream in (False, True):
        async with (
            httpx.AsyncClient(transport=httpx.MockTransport(_respond_200)) as http,
            openai.AsyncOpenAI(
                http_client=http,
                base_url="https://example.test/v1",
                api_key="synthetic-for-mock-only",
                max_retries=0,
            ) as client,
        ):
            raw_resp = await client.chat.completions.with_raw_response.create(
                model="synthetic",
                messages=[{"role": "user", "content": "test"}],
                stream=stream,
            )
            with pytest.raises(ErrorEnvelopeError) as env_exc:
                if stream:
                    await validate_stream_response(raw_resp)
                else:
                    parse_completion(raw_resp)
        env_summary = format_exception_diagnostic(env_exc.value)
        assert "SDK_NESTED_SECRET" not in env_summary
        assert "inner-retained" in env_summary
        assert "outer-retained" in env_summary


def test_local_protocol_error_cause_h11_redacts_rejected_header_value() -> None:
    import h11
    import httpx

    req = httpx.Request("POST", "https://api.example.test/v1/chat?token=REQ_SECRET")
    inner = h11.LocalProtocolError("Illegal header value b'Bearer REJECTED_HDR_SECRET\\n'")
    outer = httpx.LocalProtocolError("Illegal header value b'Bearer REJECTED_HDR_SECRET\\n'", request=req)
    outer.__cause__ = inner

    summary = format_exception_diagnostic(outer)
    assert "REJECTED_HDR_SECRET" not in summary
    assert "REQ_SECRET" not in summary
    assert "LocalProtocolError" in summary
    assert f"https://api.example.test/v1/chat?{REDACTED}" in summary


def test_camel_case_generic_token_and_secret_keys_redacted_across_all_surfaces() -> None:
    from chrys.foundation.errors import redact_structured_log_data

    url = redact_url_for_http_log(
        "https://gw.example.test/api?gatewayToken=GW_TOK_SECRET&sessionSecret=SESS_SEC&maxTokens=4096"
    )
    assert "GW_TOK_SECRET" not in url and "SESS_SEC" not in url and "maxTokens=4096" in url

    headers = redact_http_headers(
        [("gatewayToken", "GW_HDR_SECRET"), ("sessionSecret", "SESS_HDR_SEC"), ("publicKey", "pub-ok")]
    )
    assert headers == [["gatewayToken", REDACTED], ["sessionSecret", REDACTED], ["publicKey", "pub-ok"]]

    structured = redact_structured_log_data(
        {"gatewayToken": "GW_STRUCT_SECRET", "sessionSecret": "SESS_STRUCT_SEC", "maxTokens": 2048, "publicKey": "pub"}
    )
    assert structured == {
        "gatewayToken": REDACTED,
        "sessionSecret": REDACTED,
        "maxTokens": 2048,
        "publicKey": "pub",
    }

    text = redact_sensitive_text("gatewayToken=GW_TXT_SECRET sessionSecret=SESS_TXT_SEC maxTokens=1024")
    assert "GW_TXT_SECRET" not in text and "SESS_TXT_SEC" not in text and "maxTokens=1024" in text


def test_quoted_credential_keys_keep_camel_case_boundaries() -> None:
    import ast
    import json

    original = {"gatewayToken": "gateway example", "sessionSecret": "session example", "publicKey": "documented"}
    expected = {"gatewayToken": REDACTED, "sessionSecret": REDACTED, "publicKey": "documented"}

    assert json.loads(redact_sensitive_text(json.dumps(original))) == expected
    assert ast.literal_eval(redact_sensitive_text(repr(original))) == expected
    nested = json.dumps({"message": json.dumps(original)})
    assert json.loads(json.loads(redact_sensitive_text(nested))["message"]) == expected
    escaped_key = r'{"gateway\u0054oken": "gateway example"}'
    assert json.loads(redact_sensitive_text(escaped_key)) == {"gatewayToken": REDACTED}


@pytest.mark.parametrize("scheme", ["postgresql+psycopg", "jdbc:mariadb", "ldaps"])
def test_free_text_redacts_userinfo_in_uri_schemes(scheme: str) -> None:
    text = f"Provider at {scheme}://sample:fixture-password@example.test/path?mode=example"
    expected = f"Provider at {scheme}://{REDACTED}@example.test/path?{REDACTED}"
    assert redact_sensitive_text(text) == expected
    assert redact_sensitive_text(expected) == expected


def test_nested_named_headers_use_the_same_policy_as_header_pairs() -> None:
    payload = {
        "headers": [
            {"name": "Authorization", "value": "Basic sample-credential"},
            {"name": "X-Api-Key", "value": "sample-account-key"},
            {"name": "Content-Type", "value": "application/json"},
        ],
        "authorization_code": "sample-oauth-code",
        "session_id": "context-id",
    }
    assert redact_structured_log_data(payload) == {
        "headers": [
            {"name": "Authorization", "value": f"Basic {REDACTED}"},
            {"name": "X-Api-Key", "value": REDACTED},
            {"name": "Content-Type", "value": "application/json"},
        ],
        "authorization_code": REDACTED,
        "session_id": "context-id",
    }
    url = "https://example.test/callback?session_id=sample-session&authorization_code=code-value&view=compact"
    expected = f"https://example.test/callback?session_id={REDACTED}&authorization_code={REDACTED}&view=compact"
    assert redact_url_for_http_log(url) == expected


def test_redact_structured_log_data_handles_deep_nested_json_recursion_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import chrys.foundation.errors.redaction as redaction_module
    from chrys.foundation.errors import redact_structured_log_data

    def _boom(_text: str) -> object:
        raise RecursionError("maximum recursion depth exceeded")

    monkeypatch.setattr(redaction_module.json, "loads", _boom)
    result = redact_structured_log_data({"payload": '{"token": "DEEP_SECRET"}'})
    assert isinstance(result, dict)
    assert "DEEP_SECRET" not in str(result)
    assert "<omitted" in str(result["payload"])


def test_folded_header_continuation_escaped_json_key_unquoted_container_and_malformed_link() -> None:
    import time

    from chrys.foundation.errors import redact_structured_log_data

    # Folded continuation after an initial token on non-auth credential headers.
    folded_after_first = redact_single_line_log_text("X-Api-Key: first\r\n  SECOND_SECRET\nstatus=401")
    assert "first" not in folded_after_first
    assert "SECOND_SECRET" not in folded_after_first
    assert "status=401" in folded_after_first

    # JSON-escaped credential keys inside diagnostic prose.
    escaped_key = redact_sensitive_text(r'provider error: {"api\u005fkey":"ESCAPED_KEY_SECRET","ok":1}')
    assert "ESCAPED_KEY_SECRET" not in escaped_key
    assert '"ok":1' in escaped_key

    # Unquoted container values and bracketed structured keys.
    assert "P2_SECRET" not in redact_sensitive_text("password: [p1, P2_SECRET]")
    assert "B_SECRET" not in redact_sensitive_text("secret: {a: A_SECRET, b: B_SECRET}")
    assert redact_structured_log_data({"token[]": "BR_STRUCT_SECRET"}) == {"token[]": REDACTED}

    # Malformed Link header with many unclosed '<' stays linear-time and fails closed.
    malformed_link = "<" * 32000 + "https://example.test/cb?token=LINK_SECRET"
    start = time.process_time()
    redacted_link = redact_http_headers([("Link", malformed_link)])
    assert (time.process_time() - start) < 0.5
    assert "LINK_SECRET" not in redacted_link[0][1]
    assert redacted_link[0][1] == REDACTED


def test_automatic_summary_uses_types_and_http_status_without_formatting_the_message() -> None:
    import httpx

    class UnprintableError(ValueError):
        def __str__(self) -> str:
            pytest.fail("automatic logs must not format third-party error text")

    request = httpx.Request("GET", "https://example.test/")
    transport = httpx.HTTPStatusError("arbitrary upstream response", request=request, response=httpx.Response(401))
    error = UnprintableError("arbitrary error")
    error.__cause__ = transport
    assert format_exception_log_summary(error) == "UnprintableError <- HTTPStatusError (HTTP 401)"


@pytest.mark.parametrize(
    "address",
    [
        "https://example.test/endpoint",
        "//example.test/endpoint",
        "../endpoint",
    ],
)
def test_nested_json_url_diagnostics_preserve_structure_and_mask_query(address: str) -> None:
    detail = {"connection": f"Endpoint {address}?token=fixture", "status": 401, "path": r"C:\\Users\\demo"}
    encoded = json.dumps(detail).replace("/", r"\/")
    wire = json.dumps({"detail": encoded, "attempt": 2}).replace("/", r"\/")
    sanitized = redact_sensitive_text(wire)
    outer = json.loads(sanitized)
    assert outer["attempt"] == 2
    assert json.loads(outer["detail"]) == {**detail, "connection": f"Endpoint {address}?{REDACTED}"}
    assert redact_sensitive_text(sanitized) == sanitized


@pytest.mark.parametrize("escapes", [1, 2, 3])
def test_url_redaction_normalizes_escaped_slashes_in_prose(escapes: int) -> None:
    delimiter = chr(92) * escapes + "/"
    url = "https://example.test/endpoint?token=diagnostic-placeholder".replace("/", delimiter)
    text = f"Request to ({url}) ended."
    assert redact_sensitive_text(text) == f"Request to (https://example.test/endpoint?{REDACTED}) ended."


@pytest.mark.parametrize("origin", ["https://example.test", "//example.test", ".."])
@pytest.mark.parametrize("punctuation", [".", ";", ":"])
def test_url_redaction_preserves_prose_quotes_and_internal_apostrophes(origin: str, punctuation: str) -> None:
    address = f"{origin}/worker's.v2"
    redacted = redact_sensitive_text(f"Request to '{address}?trace=fixture'{punctuation} Status: 401")
    assert redacted == f"Request to '{address}?{REDACTED}'{punctuation} Status: 401"
    assert redact_sensitive_text(redacted) == redacted


@pytest.mark.parametrize("quote", ['"', "'", '\\"'])
def test_diagnostic_masks_malformed_field_and_preserves_the_next_line(quote: str) -> None:
    key = f"{quote}password{quote}"
    malformed = f"Provider detail: {key}: diagnostic fixture, continued\n  field continuation\nHTTP status: 401"
    expected = f"Provider detail: {key}: {REDACTED}\nHTTP status: 401"
    assert redact_sensitive_text(malformed) == expected
    assert redact_sensitive_text(expected) == expected


@pytest.mark.parametrize("scalar", ["true", "false", "null", "42"])
def test_diagnostic_masks_json_scalar_without_consuming_the_next_field(scalar: str) -> None:
    masked = redact_sensitive_text(f'Provider detail: {{"password": {scalar}, "status": 401}}')
    assert masked == f'Provider detail: {{"password": {REDACTED}, "status": 401}}'
    assert redact_sensitive_text(masked) == masked
