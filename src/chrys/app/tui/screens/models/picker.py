# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ModelsScreen — modal for browsing and selecting model profiles."""

from __future__ import annotations

from enum import StrEnum
from typing import TYPE_CHECKING, ClassVar

from textual import on
from textual.containers import VerticalGroup
from textual.content import Content
from textual.widgets import OptionList
from textual.widgets.option_list import Option

from chrys.app.tui.binding_display import CLOSE_BINDING, localized_binding
from chrys.app.tui.i18n import render_str, widget_localizer
from chrys.app.tui.screens.dialogs.base import BaseDialog
from chrys.app.tui.util.picker_text import wrap_description
from chrys.foundation.i18n import msg
from chrys.foundation.i18n.formatting import sanitize_legacy_scalar
from chrys.foundation.text.reading_order import reading_order

if TYPE_CHECKING:
    from textual.app import ComposeResult

    from chrys.service.profiles.models.registry import ModelProfileRegistry

_PROFILE_OPTION_PREFIX = "profile:"
_MANAGE_OPTION_ID = "action:manage"

_MODELS = msg("tui.model_picker.title", fallback="Models")
_SESSION_MODELS = msg("tui.model_picker.session", fallback="Models · This session only")
_MANAGE_MODELS = msg("tui.model_picker.manage", fallback="Manage models…")
_HIDDEN_PROFILES = msg(
    "tui.model_picker.hidden_profiles",
    fallback="{count} incomplete profile hidden",
    plural_fallback="{count} incomplete profiles hidden",
)


class ModelPickerAction(StrEnum):
    """Non-profile actions returned by the model picker."""

    MANAGE = "manage"


type ModelPickerResult = str | ModelPickerAction | None


class ModelsScreen(BaseDialog[ModelPickerResult]):
    """Modal for selecting model profiles or opening model settings.

    Single click selects and dismisses. Current profile is dimmed and disabled.
    Escape cancels.
    """

    DEFAULT_CSS = """
    ModelsScreen {
        align: center middle;
    }
    ModelsScreen > #container {
        width: 60;
        max-width: 90%;
        max-height: 90%;
        height: auto;
        background: $surface;
        border: round $tui-border-primary $border-opacity;
        border-title-align: left;
        border-title-color: $primary;
        padding: 0;
        overflow-x: hidden;
    }
    ModelsScreen > #container > OptionList {
        height: auto;
        max-height: 100%;
        border: none;
        padding: 0 0 0 1;
        scrollbar-size: 1 1;
    }
    """

    BINDINGS: ClassVar[list] = [
        localized_binding("escape", "dismiss", CLOSE_BINDING),
    ]

    def __init__(
        self, rows: list[tuple[str, str]], current_profile_id: str, *, hidden_count: int | None = None
    ) -> None:
        self._rows = rows
        self._current_profile_id = current_profile_id
        self._hidden_count = hidden_count
        super().__init__()

    @classmethod
    def from_registry(cls, registry: ModelProfileRegistry, current_profile_id: str) -> ModelsScreen:
        """Local pickers can also manage hidden or incomplete profiles."""
        from chrys.service.profiles.models.schema import is_model_profile_selectable

        profiles = registry.list_profiles()
        rows = [(p.id, p.name) for p in profiles if is_model_profile_selectable(p)]
        rows.sort(key=lambda row: reading_order(row[1]))
        return cls(rows, current_profile_id, hidden_count=len(profiles) - len(rows))

    def compose(self) -> ComposeResult:
        with VerticalGroup(id="container") as container:
            title = _SESSION_MODELS if self._hidden_count is None else _MODELS
            container.border_title = render_str(widget_localizer(self), title.bind())
            yield OptionList()

    def on_mount(self) -> None:
        if not self._composed_live:
            return
        ol = self.query_one(OptionList)
        # Estimate usable width: container width - border(2) - padding(1) - scrollbar(1)
        content_width = ol.size.width or 54
        for profile_id, label in self._rows:
            is_current = profile_id == self._current_profile_id
            name = sanitize_legacy_scalar(label)
            content = Content.assemble((f"◦ {name}", "bold #888888") if is_current else (name, "bold"))
            ol.add_option(Option(content, id=f"{_PROFILE_OPTION_PREFIX}{profile_id}", disabled=is_current))

        hidden_count = self._hidden_count
        if hidden_count is None:
            return
        if self._rows:
            ol.add_option(None)
        localizer = widget_localizer(self)
        desc = ""
        if hidden_count:
            hidden_text = render_str(localizer, _HIDDEN_PROFILES.bind(count=hidden_count))
            desc = wrap_description(hidden_text, content_width)
        manage_content = Content.assemble(
            (render_str(localizer, _MANAGE_MODELS.bind()), "bold"),
            f"\n{desc}" if desc else "",
        )
        ol.add_option(Option(manage_content, id=_MANAGE_OPTION_ID))

    @on(OptionList.OptionSelected)
    def _on_selected(self, event: OptionList.OptionSelected) -> None:
        """Single click selects and dismisses."""
        option_id = event.option.id
        if not option_id:
            return
        namespace_and_value = option_id.split(":", maxsplit=1)
        if len(namespace_and_value) != 2:
            return
        namespace, value = namespace_and_value
        if namespace == "profile":
            self.dismiss(value)
        elif namespace == "action" and value == "manage":
            self.dismiss(ModelPickerAction.MANAGE)
