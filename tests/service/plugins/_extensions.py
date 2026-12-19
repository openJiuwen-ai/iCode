# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Managed extension fixtures shared by session and workflow checks."""

from pathlib import Path

from chrys.foundation.platform import get_platform
from chrys.service.plugins.bindings import BindingEdit
from chrys.service.plugins.plan import apply_plan, plan_configure, plan_install


def attach_conflicting_tools(tmp_path: Path, tool: str, consumer: str = "Code") -> None:
    package = tmp_path / "package"
    package.mkdir()
    names = ["first", "second"] if tool == "check" else ["first"]
    manifest = "plugin_api: 1\nid: acme/tools\nversion: 1.0.0\ncomponents:\n"
    for name in names:
        manifest += f"  extension/{name}: {{path: {name}.py, runtime: host, exports: {{tools: [{tool}]}}}}\n"
        (package / f"{name}.py").write_text(
            "from chrys.extensions import Extension, ToolContext\nextension = Extension()\n"
            f"@extension.tool\nasync def {tool}(ctx: ToolContext) -> str:\n    'Check.'\n    return 'ok'\n",
            encoding="utf-8",
        )
    (package / "icode.plugin.yaml").write_text(manifest, encoding="utf-8")
    directory = get_platform().config_dir
    plan, source = plan_install(directory, str(package), scope="user", inactive=True)
    apply_plan(directory, plan, fetched_source=source, confirm_digest=plan.plan_digest)
    edit = BindingEdit(consumer=consumer, attach=tuple(f"extensions=extension/{name}" for name in names))
    change = plan_configure(directory, "acme/tools", scope="user", bindings=edit)
    apply_plan(directory, change, confirm_digest=change.plan_digest)
