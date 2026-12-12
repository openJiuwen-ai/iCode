# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Pure policy contracts: owner identity and lifetime, config snapshot, tool rules, navigation URL checks."""

from __future__ import annotations

import pytest

from icode_browser_use.policy import TOOL_SPECS, BrowserConfig, check_navigation_url, normalize_origin, resolve_owner
from icode_browser_use.protocol import BrowserError

CFG = BrowserConfig()


def test_main_chat_owns_one_browser_per_session_whatever_agent_runs_the_turn() -> None:
    first = resolve_owner("s1", "turn", "turn-1", CFG)
    assert first == resolve_owner("s1", None, "turn-9", CFG)
    assert first.scope == "session" and first.idle_seconds == CFG.session_idle_seconds
    assert resolve_owner("s2", "turn", "turn-1", CFG).key != first.key


def test_sub_agents_and_workflow_nodes_own_short_lived_invocation_browsers() -> None:
    sub = resolve_owner("s1", "sub_agent", "call-1", CFG)
    assert sub.scope == "invocation" and sub.idle_seconds == CFG.invocation_idle_seconds
    assert resolve_owner("s1", "sub_agent", "call-2", CFG).key != sub.key
    assert resolve_owner("s1", "workflow_node", "call-1", CFG).key != sub.key


@pytest.mark.parametrize(
    ("kind", "invocation_id"),
    [("side_question", "q-1"), ("sub_agent", None), ("workflow_node", ""), ("future_kind", "x-1")],
)
def test_side_questions_and_unidentified_invocations_get_no_browser(kind: str, invocation_id: str | None) -> None:
    with pytest.raises(BrowserError) as exc_info:
        resolve_owner("s1", kind, invocation_id, CFG)
    assert exc_info.value.code == "unavailable"


def test_config_is_a_parsed_snapshot_with_safe_fallbacks() -> None:
    assert BrowserConfig.from_env({}) == BrowserConfig()
    cfg = BrowserConfig.from_env(
        {
            "ICODE_BROWSER_MAX_INSTANCES": "0",
            "ICODE_BROWSER_SESSION_IDLE_SECONDS": "not-a-number",
            "ICODE_BROWSER_OP_TIMEOUT": "0",
            "ICODE_BROWSER_SCREENSHOT_KEEP": "-3",
            "ICODE_BROWSER_ALLOWED_ORIGINS": " HTTP://127.0.0.1:8765/ , http://localhost:3000,, ",
        }
    )
    assert cfg.max_instances == 1 and cfg.session_idle_seconds == CFG.session_idle_seconds
    assert cfg.op_timeout == 0 and cfg.screenshot_keep == 0
    assert cfg.allowed_origins == {"http://127.0.0.1:8765", "http://localhost:3000"}

    # Non-finite values (inf, -inf, nan) must never crash int() conversion or silently disable deadlines.
    non_finite = BrowserConfig.from_env(
        {
            "ICODE_BROWSER_MAX_INSTANCES": "inf",
            "ICODE_BROWSER_SCREENSHOT_KEEP": "nan",
            "ICODE_BROWSER_OP_TIMEOUT": "inf",
            "ICODE_BROWSER_START_TIMEOUT": "-inf",
            "ICODE_BROWSER_CLOSE_TIMEOUT": "NaN",
        }
    )
    assert non_finite == BrowserConfig()


def test_tool_specs_cover_exactly_the_eight_tools_and_the_dialog_allowlist() -> None:
    assert set(TOOL_SPECS) == {
        "browser_goto",
        "browser_act",
        "browser_read",
        "browser_query",
        "browser_tabs",
        "browser_dialog",
        "browser_screenshot",
        "browser_close",
    }
    assert {name for name, spec in TOOL_SPECS.items() if spec.allowed_with_dialog} == {
        "browser_dialog",
        "browser_close",
    }


@pytest.mark.parametrize(
    "url",
    [
        "https://example.com/a?b=1",
        "http://shop.example:8080/",
        "https://xn--fiq228c.com/",
        "https://8.8.8.8/",
        "https://[2001:4860:4860::8888]/",
        "https://cafe.be/",
    ],
)
def test_public_urls_pass(url: str) -> None:
    check_navigation_url(url, frozenset())


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "about:blank",
        "chrome://settings",
        "ftp://example.com/",
        "example.com",
    ],
)
def test_non_http_urls_are_blocked(url: str) -> None:
    with pytest.raises(BrowserError) as exc_info:
        check_navigation_url(url, frozenset())
    assert exc_info.value.code == "blocked"


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:8000/",
        "http://app.localhost/",
        "http://127.0.0.1/",
        "http://127.0.0.1./",
        "http://[::1]/",
        "http://10.0.0.5/",
        "http://192.168.1.1/",
        "http://169.254.169.254/latest/meta-data",
        "http://0.0.0.0/",
        "http://2130706433/",
        "http://127.1/",
        "http://0x7f.0.0.1/",
        "http://0177.0.0.1/",
        "http://[::ffff:127.0.0.1]/",
        "http://user:pw@127.0.0.1/",
    ],
)
def test_literal_loopback_and_private_targets_are_blocked(url: str) -> None:
    with pytest.raises(BrowserError) as exc_info:
        check_navigation_url(url, frozenset())
    assert exc_info.value.code == "blocked"


def test_allowed_origins_open_only_the_listed_local_testbed() -> None:
    allowed = frozenset({"http://127.0.0.1:8765"})
    assert check_navigation_url("http://127.0.0.1:8765/l1-form", allowed) is None
    assert check_navigation_url("https://EXAMPLE.org./path", allowed) == "example.org"
    assert check_navigation_url("https://1.1.1.1/", allowed) is None
    assert check_navigation_url("https://0x08080808/", allowed) == "0x08080808"
    with pytest.raises(BrowserError) as exc_info:
        check_navigation_url("http://127.0.0.1:8766/", allowed)
    assert exc_info.value.code == "blocked"


def test_allowed_origins_normalize_default_ports_and_ignore_non_origins() -> None:
    assert normalize_origin("HTTP://127.0.0.1:80/") == "http://127.0.0.1"
    assert normalize_origin("https://localhost:443") == "https://localhost"
    assert normalize_origin("http://[::1]:80") == "http://[::1]"
    assert normalize_origin("http://[::1]:8080/") == "http://[::1]:8080"
    assert normalize_origin("http://127.0.0.1:8765/admin") is None
    assert normalize_origin("http://user:pw@127.0.0.1:8765") is None

    cfg = BrowserConfig.from_env(
        {
            "ICODE_BROWSER_ALLOWED_ORIGINS": (
                "http://127.0.0.1:80, https://localhost:443/, http://[::1]:80, http://127.0.0.1:8765/only-path"
            )
        }
    )
    assert cfg.allowed_origins == {"http://127.0.0.1", "https://localhost", "http://[::1]"}

    check_navigation_url("http://127.0.0.1/", cfg.allowed_origins)
    check_navigation_url("http://127.0.0.1:80/page", cfg.allowed_origins)
    check_navigation_url("https://localhost/app", cfg.allowed_origins)
    check_navigation_url("http://[::1]/", cfg.allowed_origins)
    # Also works when allowed_origins is passed unnormalized directly in Python.
    check_navigation_url("http://127.0.0.1/page", frozenset({"http://127.0.0.1:80"}))
    with pytest.raises(BrowserError) as exc_info:
        check_navigation_url("http://127.0.0.1:8765/only-path", cfg.allowed_origins)
    assert exc_info.value.code == "blocked"


@pytest.mark.parametrize("url", ["http://example.com:99999/", "http://[::1/"])
def test_malformed_urls_are_bad_requests(url: str) -> None:
    with pytest.raises(BrowserError) as exc_info:
        check_navigation_url(url, frozenset())
    assert exc_info.value.code == "bad_request"
