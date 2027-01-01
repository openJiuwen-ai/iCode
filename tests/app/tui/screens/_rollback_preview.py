# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Supply standalone picker tests with the same backend plan as a live session."""

import asyncio
from types import SimpleNamespace

from chrys.service.mutations import rollback_entries
from chrys.service.mutations.rollback_preview import preview_plan


def plan_loader(tracker, cwd, *, refresh=None, augment=None):
    async def load(target):
        if refresh is not None:
            await refresh()
        plan = await asyncio.to_thread(preview_plan, tracker, target, cwd, augment)
        return await asyncio.to_thread(rollback_entries.render_plan_entries, tracker, target, cwd, plan)

    return load


def build_preview_state(tracker, target, cwd):
    return rollback_entries.render_plan_entries(tracker, target, cwd, preview_plan(tracker, target, cwd, None))


async def project_entries(tracker, target, cwd):
    entries, plan = await asyncio.to_thread(build_preview_state, tracker, target, cwd)
    return SimpleNamespace(preview_id="latest-preview"), entries, plan
