# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Perfetto slice selection shared by workflow trajectory tests."""

from __future__ import annotations

from chrys.service.analytics.export import perfetto_trace


def perfetto_workflow_slices(analysis, samples) -> list[dict]:
    payload = perfetto_trace(analysis, samples)
    events = payload["traceEvents"]
    assert isinstance(events, list)
    return [ev for ev in events if isinstance(ev, dict) and ev.get("ph") == "X"]
