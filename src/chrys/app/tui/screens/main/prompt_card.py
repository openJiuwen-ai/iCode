# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""The prompt-shortcut card for the draft a prompt shortcut expanded into, and where that draft goes.

The draft belongs to its shortcut (its :class:`ShortcutIntent`, kept by the
input bar with the draft's text and fields as one ``ChatDraft``) for as long
as it is edited; an edit that empties it, or a whole new draft, ends that.
Every ``!`command``` in such a draft runs when it is sent, and while that
draft is in the composer the card is shown whenever a send would run commands
or switch, so what Enter will do is on screen. A ready shortcut sent directly
by an Enter gesture may skip that draft-first preview. What the card shows, and what a send switches, are both
worked out from the declaration against the session at that moment: the
card shows only what differs. ✕, or the user picking an agent or model
themselves, drops only the switch: the commands still run.

Sending is the input flow's, like any message's: the engine switches the
session's own agent and model in one step (``SessionOnlySwitch``) and runs
the commands as part of admitting the message. This decides only whether a
draft goes now, and which switch it asks for.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Literal

from chrys.app.tui.widgets.chrome.prompt_card import CardChoice, CardState
from chrys.app.tui.widgets.chrome.prompt_draft import ShortcutIntent
from chrys.foundation.i18n import MessageRef, msg
from chrys.service.profiles.agents.registry import resolve_profile_selector
from chrys.service.profiles.models.resolver import is_managed_model_id, is_managed_model_route
from chrys.service.prompt_shortcuts.shell import shell_commands

if TYPE_CHECKING:
    from chrys.app.tui.widgets.chrome.prompt_draft import ChatDraft
    from chrys.service.profiles.agents.schema import AgentProfile

logger = logging.getLogger(__name__)

PROMPT_SHORTCUT_TITLE = msg("tui.prompt_card.title", fallback="Prompt shortcut")
_BUSY = msg(
    "tui.prompt_card.busy",
    fallback="Send it when the current task ends, or press “✕ Don't switch” to add it to the task as is.",
)
_BUSY_NEW_TURN = msg(
    "tui.prompt_card.busy_commands",
    fallback="This shortcut starts a new turn. Send it when the current task ends.",
)
_CONTINUE_IS_A_NOTE = msg(
    "tui.prompt_card.continue_is_a_note",
    fallback="Continue only sends notes. Press Enter to submit this draft.",
)
_MODEL_LOCKED = msg(
    "tui.prompt_card.model_locked",
    fallback="The agent fixes its own model, so the card's model was not applied.",
)

type ShortcutRoute = Literal["plain", "send", "keep"]
"""``plain``: the draft has no shortcut work and is sent as any text is. ``send``: it goes now as a new
message. ``keep``: it stays in the composer (the agent is busy or loading, or Continue was pressed)."""


@dataclass(frozen=True, slots=True)
class Option:
    """A pickable model: what the user sees and what a switch takes."""

    label: str
    value: str
    model_id: str = ""
    provider: str = ""


@dataclass(frozen=True, slots=True)
class PendingSwitch:
    """The session-only switch a send asks the engine for: an agent profile name and/or a model profile id."""

    agent: str = ""
    model_profile: str = ""


@dataclass(frozen=True, slots=True)
class DirectTarget:
    """Explicit targets, including those already active when Enter was pressed."""

    agent: str
    model_profile: str
    agent_id: str
    # A successful switch changes the work remaining, not the intended destination.
    switching: bool = field(compare=False)


@dataclass(frozen=True, slots=True)
class _ResolvedTarget:
    """One consistent reading of an intent against the session now."""

    agent: CardChoice | None
    model: CardChoice | None
    missing: bool
    switch_agent: str
    switch_model: str
    bound_agent: AgentProfile | None
    bound_model: str

    @property
    def switching(self) -> bool:
        return bool(self.switch_agent or self.switch_model)


@dataclass(frozen=True, slots=True)
class PromptCardCallbacks:
    """Screen-owned reads and effects the card needs."""

    show: Callable[[CardState], None]
    hide: Callable[[], None]
    agents: Callable[[], Sequence[AgentProfile]]
    """Agents a chat can switch to."""
    models: Callable[[], Sequence[Option]]
    """Selectable model profiles."""
    current_agent: Callable[[], tuple[str, str]]
    """The session agent's profile name and display name."""
    current_model: Callable[[str], tuple[str, str]]
    """Profile id and display name of the model that runs on *agent* (the current agent when empty) with no
    model switch: an agent's own model, else the session's."""
    agent_running: Callable[[], bool]
    agent_loading: Callable[[], bool]
    """The agent is starting or rebuilding: nothing can switch or send yet."""
    draft: Callable[[], ChatDraft]
    """The composer's draft now (``InputBar.draft``)."""
    draft_owner: Callable[[], ShortcutIntent | None]
    """What the composer's draft belongs to now, read without copying its text (``InputBar.draft_owner``)."""
    set_owner: Callable[[ShortcutIntent | None], None]
    """Change what the composer's draft belongs to, keeping its text."""
    notify: Callable[[MessageRef, MessageRef, str], None]
    """``(message, title, severity)``."""


def match_model(spec: str, options: Sequence[Option]) -> Option | None:
    """Find the profile a frontmatter ``model`` names, or None when nothing or more than one fits.

    In order: a profile id or name; ``provider/model`` with both parts matching
    (opencode's form); a model id. A model id several profiles share, for
    example the same model behind two gateways, names none of them: the
    request would go to whichever came first, so the user is told instead.
    """
    if is_managed_model_id(spec):
        # Only the exact profile ID pins the requested plugin source.
        return next((option for option in options if option.value == spec), None)
    if is_managed_model_route(spec):
        matches = [option for option in options if option.label.casefold() == spec.casefold()]
        return matches[0] if len(matches) == 1 and is_managed_model_id(matches[0].value) else None
    named = [option for option in options if spec in {option.value, option.label}]
    if named:
        return named[0] if len(named) == 1 else None
    provider, slash, model = spec.partition("/")
    candidates = [option for option in options if slash and option.provider == provider and option.model_id == model]
    if not candidates:
        # A model id may itself hold a slash (``anthropic/claude-…`` behind a router).
        candidates = [option for option in options if option.model_id == spec]
    return candidates[0] if len(candidates) == 1 else None


def shortcut_model_text(spec: str, options: Sequence[Option]) -> str:
    """A shortcut's ``model`` as listed: without its provider only when ``provider/model`` names a configured model.

    Anything else is shown as written, so a profile whose own name holds a
    slash (``team/fast``) is never cut to look like another model.
    """
    found = match_model(spec, options)
    provider, slash, model_id = spec.partition("/")
    if found is not None and slash and found.provider == provider and found.model_id == model_id:
        return model_id
    return spec


class PromptCardController:
    """Owns the card for the draft a prompt shortcut expanded into."""

    def __init__(self, callbacks: PromptCardCallbacks) -> None:
        self._callbacks = callbacks
        self._shown: CardState | None = None
        """What the card shows now, so a repaint that changes nothing paints nothing."""

    @property
    def active(self) -> bool:
        """Whether the composer's draft is a prompt shortcut's (its card shown or, with nothing to say, unseen)."""
        return self._callbacks.draft_owner() is not None

    # -- the draft's card --------------------------------------------------

    def on_draft_changed(self) -> None:
        """The draft's text or owner changed: measure the card again (a new command count, another owner)."""
        self._repaint()

    def drop_switch(self) -> None:
        """Keep the session's agent and model (✕); the draft stays the shortcut's, and its commands still run."""
        owner = self._callbacks.draft_owner()
        if owner is None or owner.switch_dropped:
            return
        self._callbacks.set_owner(replace(owner, switch_dropped=True))
        self._repaint()

    def on_user_pick(self) -> None:
        """The user chose an agent or model themselves: that wins over the draft's switch.

        The one caller is ``RuntimeConfigCallbacks.user_picked``, which says what
        counts as a choice. Every other change (a settings reload, a restore, a
        settings dialog's fallback, a send) only re-measures the card
        (:meth:`on_session_changed`).
        """
        self.drop_switch()

    def on_session_changed(self) -> None:
        """The session's agent or model changed, by anyone: measure the card again, keeping its declaration."""
        self._repaint()

    def _repaint(self) -> None:
        # The draft's card shows what differs from the session now and the
        # commands a send runs; a draft with neither keeps its card unseen.
        # Every keystroke repaints: only a shortcut's draft is worth reading whole.
        owner = self._callbacks.draft_owner()
        # What the draft says is what its send carries: a folded paste's commands count.
        state = None if owner is None else self._view(owner, self._callbacks.draft().sent_text())
        shown = state if state is not None and state.visible else None
        if shown == self._shown:
            return
        self._shown = shown
        if shown is None:
            self._callbacks.hide()
        else:
            self._callbacks.show(shown)

    def _view(self, intent: ShortcutIntent, text: str) -> CardState:
        """What the card says for *intent* and its draft *text*, measured against the session now."""
        resolved = self._resolve(intent)
        commands = 0 if intent.plugin_pin is not None else len(shell_commands(text))
        return CardState(name=intent.name, agent=resolved.agent, model=resolved.model, commands=commands)

    def _resolve(self, intent: ShortcutIntent) -> _ResolvedTarget:
        if intent.switch_dropped:
            return _ResolvedTarget(None, None, False, "", "", None, "")
        agent_choice, bound_agent, agent_missing = self._agent_target(intent.agent)
        model_choice, bound_model, model_missing = self._model_target(intent.model, _target(agent_choice))
        switch_agent = _target(agent_choice)
        switch_model = model_choice.value if model_choice is not None and model_choice.value is not None else ""
        return _ResolvedTarget(
            agent_choice,
            model_choice,
            agent_missing or model_missing,
            switch_agent,
            switch_model,
            bound_agent,
            bound_model,
        )

    # -- where the draft goes ----------------------------------------------

    def route(self, draft: ChatDraft, *, continue_button: bool, direct: DirectTarget | None = None) -> ShortcutRoute:
        """Where a submit gesture sends *draft*: as any text, now as a new message, or nowhere yet.

        A shortcut that requires authorization, commands, or a target switch
        opens a turn of its own.
        """
        owner = draft.owner
        if owner is None:
            return "plain"
        switching = direct.switching if direct is not None else self._resolve(owner).switching
        blocks_running = owner.plugin_pin is not None or bool(shell_commands(draft.sent_text()))
        if not blocks_running and not switching:
            return "plain"
        if self._callbacks.agent_loading():
            # Nothing happens until the agent is ready; the draft stays where it is.
            return "keep"
        if continue_button:
            self._callbacks.notify(_CONTINUE_IS_A_NOTE.bind(), PROMPT_SHORTCUT_TITLE.bind(), "warning")
            return "keep"
        if self._callbacks.agent_running():
            busy = _BUSY_NEW_TURN if blocks_running or direct else _BUSY
            self._callbacks.notify(busy.bind(), PROMPT_SHORTCUT_TITLE.bind(), "warning")
            return "keep"
        return "send"

    def target_of(self, draft: ChatDraft) -> DirectTarget | None:
        """Resolve explicit targets, refusing a missing or ambiguous choice."""
        if draft.owner is None:
            return None
        resolved = self._resolve(draft.owner)
        if resolved.missing:
            return None
        agent = resolved.bound_agent
        return DirectTarget(
            agent.name if agent else "", resolved.bound_model, agent.id if agent else "", resolved.switching
        )

    def pending_switch(self, draft: ChatDraft) -> PendingSwitch | None:
        """The switch *draft*'s send asks for, measured against the session now; None when there is none."""
        owner = draft.owner
        if owner is None or owner.switch_dropped:
            return None
        resolved = self._resolve(owner)
        if not resolved.switch_agent and not resolved.switch_model:
            return None
        return PendingSwitch(agent=resolved.switch_agent, model_profile=resolved.switch_model)

    def model_left_out(self) -> None:
        """Say that the engine left the card's model out: the agent runs a model of its own."""
        self._callbacks.notify(_MODEL_LOCKED.bind(), PROMPT_SHORTCUT_TITLE.bind(), "warning")

    # -- choices -----------------------------------------------------------

    def _agent_target(self, spec: str) -> tuple[CardChoice | None, AgentProfile | None, bool]:
        """The agent card choice, resolved profile and whether *spec* names none that exists."""
        if not spec:
            return None, None, False
        found = resolve_profile_selector(self._callbacks.agents(), spec)
        current_name, current = self._callbacks.current_agent()
        if found is None:
            return CardChoice(value=None, label=spec, current=current), None, True
        if found.name == current_name:
            return None, found, False
        return CardChoice(value=found.name, label=found.display_name or found.name, current=current), found, False

    def _model_target(self, spec: str, agent: str) -> tuple[CardChoice | None, str, bool]:
        """The model card choice, resolved profile id and whether *spec* names none that exists.

        *spec* is measured against what runs on *agent* (the current agent
        when empty) with no model switch.
        """
        if not spec:
            return None, "", False
        options = list(self._callbacks.models())
        current_id, current_label = self._callbacks.current_model(agent)
        found = match_model(spec, options)
        if found is None:
            return CardChoice(value=None, label=spec, current=current_label), "", True
        if found.value == current_id:
            return None, found.value, False
        return CardChoice(value=found.value, label=found.label, current=current_label), found.value, False


def _target(agent: CardChoice | None) -> str:
    """The agent a switch goes to; "" when the send stays on the current one."""
    return agent.value if agent is not None and agent.value is not None else ""


__all__ = [
    "PROMPT_SHORTCUT_TITLE",
    "DirectTarget",
    "Option",
    "PendingSwitch",
    "PromptCardCallbacks",
    "PromptCardController",
    "ShortcutIntent",
    "ShortcutRoute",
    "match_model",
    "shortcut_model_text",
]
