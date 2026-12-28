# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The HTTP client Chrys builds for a default profile matches the one each SDK builds itself.

Chrys builds every profile's pool so it can own and close it; a default
profile must still connect exactly as the SDK would have.  The only allowed
difference is ``base_url``, which the SDKs never rely on: they send absolute
URLs.
"""

from __future__ import annotations

import ssl
from pathlib import Path
from typing import Any
from unittest.mock import patch

import anthropic
import certifi
import httpx
import openai
import pytest

from chrys.service.llm.clients import _build_profile_http_client, create_client
from chrys.service.profiles.models.schema import BoundModelProfile, ModelProfile

_BASE_URLS = {"openai": "https://provider.example/v1", "anthropic": "https://provider.example"}
_PROXY_ENVS = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY")


def _profile(provider: str) -> ModelProfile:
    return ModelProfile(
        id="p",
        name="p",
        provider=provider,
        model_id="test-model",
        api_key="sk-test",
        base_url=_BASE_URLS[provider],
        http_max_retries=0,
    )


def _timeout(profile: ModelProfile) -> httpx.Timeout:
    return httpx.Timeout(
        connect=profile.http_connect_timeout,
        read=profile.http_read_timeout,
        write=profile.http_read_timeout,
        pool=profile.http_read_timeout,
    )


def _sdk_built_http_client(provider: str, timeout: httpx.Timeout) -> httpx.AsyncClient:
    if provider == "anthropic":
        return anthropic.AsyncAnthropic(api_key="sk-test", base_url=_BASE_URLS[provider], timeout=timeout)._client
    return openai.AsyncOpenAI(api_key="sk-test", base_url=_BASE_URLS[provider], timeout=timeout)._client


def _pool_facts(transport: Any) -> dict[str, Any]:
    pool = transport._pool
    proxy_url = getattr(pool, "_proxy_url", None)
    return {
        "pool": type(pool).__name__,
        "max_connections": pool._max_connections,
        "max_keepalive_connections": pool._max_keepalive_connections,
        "keepalive_expiry": pool._keepalive_expiry,
        "http1": pool._http1,
        "http2": pool._http2,
        "retries": pool._retries,
        "socket_options": pool._socket_options,
        "verify_mode": pool._ssl_context.verify_mode,
        "check_hostname": pool._ssl_context.check_hostname,
        "verify_flags": pool._ssl_context.verify_flags,
        "roots": set(pool._ssl_context.get_ca_certs(binary_form=True)),
        "cert_store": pool._ssl_context.cert_store_stats(),
        "proxy_url": None if proxy_url is None else (proxy_url.scheme, proxy_url.host, proxy_url.port),
    }


def _client_facts(client: httpx.AsyncClient) -> dict[str, Any]:
    return {
        "timeout": client.timeout,
        "follow_redirects": client.follow_redirects,
        "max_redirects": client.max_redirects,
        "trust_env": client.trust_env,
        "headers": dict(client.headers),
        "transport": _pool_facts(client._transport),
        "mounts": {
            pattern.pattern: None if transport is None else _pool_facts(transport)
            for pattern, transport in client._mounts.items()
        },
    }


def _hook_names(client: httpx.AsyncClient) -> dict[str, list[str]]:
    return {event: [hook.__qualname__ for hook in hooks] for event, hooks in client.event_hooks.items()}


@pytest.fixture
def clean_network_env(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    for name in (*_PROXY_ENVS, *(name.lower() for name in _PROXY_ENVS), "SSL_CERT_FILE", "SSL_CERT_DIR"):
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


def _proxies(monkeypatch: pytest.MonkeyPatch, _tmp_path: Path) -> None:
    monkeypatch.setenv("HTTPS_PROXY", "http://https-proxy.example:3128")
    monkeypatch.setenv("ALL_PROXY", "http://all-proxy.example:8080")
    monkeypatch.setenv("NO_PROXY", "localhost,.internal.example")


def _ca_bundle(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    pem = Path(certifi.where()).read_text(encoding="utf-8")
    end = "-----END CERTIFICATE-----"
    first = pem[pem.index("-----BEGIN CERTIFICATE-----") : pem.index(end) + len(end)]
    bundle = tmp_path / "ca.pem"
    bundle.write_text(first + "\n", encoding="utf-8")
    monkeypatch.setenv("SSL_CERT_FILE", str(bundle))


def _ca_directory(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("SSL_CERT_DIR", str(tmp_path))


_ENVIRONMENTS = {
    "default": lambda _monkeypatch, _tmp_path: None,
    "proxies": _proxies,
    "ca_bundle": _ca_bundle,
    "ca_directory": _ca_directory,
}


@pytest.mark.parametrize("environment", sorted(_ENVIRONMENTS))
@pytest.mark.parametrize("provider", ["openai", "anthropic"])
async def test_chrys_built_client_matches_the_sdk_default(
    provider: str, environment: str, clean_network_env: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _ENVIRONMENTS[environment](clean_network_env, tmp_path)
    profile = _profile(provider)
    timeout = _timeout(profile)
    sdk_built = _sdk_built_http_client(provider, timeout)
    chrys_built = _build_profile_http_client(profile, timeout)
    try:
        sdk_facts = _client_facts(sdk_built)
        assert _client_facts(chrys_built) == sdk_facts
        # The allowed differences: base_url, and Chrys's route hooks.
        assert chrys_built.base_url != sdk_built.base_url
        assert chrys_built.base_url == httpx.URL("")
        assert sdk_built.event_hooks == {"request": [], "response": []}
        assert _hook_names(chrys_built) == {
            "request": ["build_route_hooks.<locals>.stamp", "build_request_tracking_hooks.<locals>.prepared"],
            "response": ["build_route_hooks.<locals>.record", "build_request_tracking_hooks.<locals>.received"],
        }
    finally:
        await sdk_built.aclose()
        await chrys_built.aclose()

    if environment == "proxies":
        assert {pattern: facts and facts["proxy_url"] for pattern, facts in sdk_facts["mounts"].items()} == {
            "https://": (b"http", b"https-proxy.example", 3128),
            "all://": (b"http", b"all-proxy.example", 8080),
            "all://localhost": None,
            "all://*.internal.example": None,
        }
    if environment == "ca_bundle":
        assert sdk_facts["transport"]["cert_store"]["x509_ca"] == 1
    if provider == "anthropic":
        assert sdk_facts["transport"]["socket_options"]


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
@pytest.mark.parametrize("bypass", [False, True])
@pytest.mark.parametrize(
    ("environment", "source"), [("default", "cadata"), ("ca_bundle", "cafile"), ("ca_directory", "capath")]
)
async def test_one_ca_load_per_client_even_with_proxy_mounts(
    provider: str, bypass: bool, environment: str, source: str, clean_network_env: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # Both SDKs construct proxy transports before applying explicit bypass mounts.
    _proxies(clean_network_env, tmp_path)
    _ENVIRONMENTS[environment](clean_network_env, tmp_path)
    profile = _profile(provider)
    profile.bypass_proxy = bypass
    with patch.object(ssl, "create_default_context", wraps=ssl.create_default_context) as create:
        client = _build_profile_http_client(profile, _timeout(profile))
    async with client:
        create.assert_called_once()
        assert create.call_args.kwargs.keys() == {source}
        ctx = client._transport._pool._ssl_context
        proxies = [transport for transport in client._mounts.values() if transport is not None]
        assert len(proxies) == (0 if bypass else 2)
        assert all(transport._pool._ssl_context is ctx for transport in proxies)


@pytest.mark.parametrize("comment", ["", "# Autorité\n"], ids=["ascii", "non-ascii-comment"])
async def test_new_client_rereads_certifi_bundle(
    comment: str, clean_network_env: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    original = Path(certifi.where()).read_bytes()
    bundle = tmp_path / "roots.pem"
    clean_network_env.setattr(certifi, "where", lambda: str(bundle))
    profile = _profile("openai")
    bundle.write_bytes(original)
    async with _build_profile_http_client(profile, _timeout(profile)) as first:
        before = first._transport._pool._ssl_context
        first_root = ssl.DER_cert_to_PEM_cert(before.get_ca_certs(binary_form=True)[0])
        bundle.write_text(comment + first_root, encoding="utf-8")
        async with _build_profile_http_client(profile, _timeout(profile)) as second:
            after = second._transport._pool._ssl_context
            assert after is not before
            assert after.cert_store_stats()["x509_ca"] == 1
            assert before.cert_store_stats()["x509_ca"] > 1


@pytest.mark.parametrize("contents", [b"", b"# comment only", b"-----BEGIN CERTIFICATE-----\nbroken"])
async def test_invalid_certifi_bundle_cannot_fall_back_to_system_roots(
    contents: bytes, clean_network_env: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    bundle = tmp_path / "roots.pem"
    bundle.write_bytes(contents)
    clean_network_env.setattr(certifi, "where", lambda: str(bundle))
    profile = _profile("openai")
    with pytest.raises(ssl.SSLError):
        async with _build_profile_http_client(profile, _timeout(profile)):
            pytest.fail("Invalid CA bundle accepted")


async def test_injected_transport_needs_no_ca_bundle(clean_network_env: pytest.MonkeyPatch) -> None:
    profile = _profile("openai")
    transport = httpx.MockTransport(lambda _request: httpx.Response(200))
    with patch.object(certifi, "where", side_effect=AssertionError("unnecessary CA lookup")):
        async with _build_profile_http_client(profile, _timeout(profile), transport=transport) as client:
            assert client._transport is transport


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
async def test_managed_client_ignores_environment_ca(
    provider: str, clean_network_env: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _proxies(clean_network_env, tmp_path)
    clean_network_env.setenv("SSL_CERT_FILE", str(tmp_path / "missing.pem"))
    profile = BoundModelProfile(
        id="bound",
        name="bound",
        provider=provider,
        binding="review",
        key_env="REVIEW_TOKEN",
        base_url=_BASE_URLS[provider],
    )
    with patch.object(ssl, "create_default_context", wraps=ssl.create_default_context) as create:
        client = _build_profile_http_client(profile, _timeout(profile))
    async with client:
        assert client.trust_env is False
        create.assert_called_once()
        assert create.call_args.kwargs.keys() == {"cadata"}


class _Stop(Exception):
    """Raised by the request hook so no request leaves the process."""


@pytest.mark.parametrize(
    ("provider", "url"),
    [
        ("openai", "https://provider.example/v1/chat/completions"),
        ("anthropic", "https://provider.example/v1/messages"),
    ],
)
async def test_sdk_requests_use_absolute_urls(provider: str, url: str) -> None:
    stack = await create_client(_profile(provider))
    raw = stack.inner.inner
    sdk = raw.sdk_client
    http_client: httpx.AsyncClient = sdk._client
    seen: list[httpx.URL] = []

    async def record(request: httpx.Request) -> None:
        seen.append(request.url)
        raise _Stop

    http_client.event_hooks = {"request": [record], "response": []}
    try:
        with pytest.raises(Exception):  # noqa: B017 - the SDK wraps the hook's error in its own type
            if provider == "anthropic":
                await sdk.messages.create(
                    model="test-model", max_tokens=1, messages=[{"role": "user", "content": "hi"}]
                )
            else:
                await sdk.chat.completions.create(model="test-model", messages=[{"role": "user", "content": "hi"}])
    finally:
        await stack.aclose()

    assert http_client.base_url == httpx.URL("")
    assert seen == [httpx.URL(url)]
