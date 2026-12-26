# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Settings panel layout: which persisted settings render where, and how.

The panel is a renderer over :class:`~chrys.foundation.config.spec.SettingSpec`
metadata; this module is the single place that decides which tab and section a
key lives in, which control variant it gets, and what hint sits under it. Keys
that are persisted but deliberately not rendered yet are listed in
:data:`DEFERRED_KEYS` so an architecture test can prove nothing was forgotten.
"""

from __future__ import annotations

import sys
from dataclasses import dataclass
from enum import Enum, auto

from chrys.foundation.i18n import MessageDef, msg
from chrys.foundation.sandbox.selection import SANDBOX_KEYS, SandboxBackend

# ── Tab titles ─────────────────────────────────────────────────────────
_TAB_GENERAL = msg("tui.settings.tab.general", fallback="General")
_TAB_MODELS_AGENTS = msg("tui.settings.tab.models_agents", fallback="Models & Agents")
_TAB_SAFETY = msg("tui.settings.tab.safety", fallback="Safety")
_TAB_SESSIONS = msg("tui.settings.tab.sessions", fallback="Sessions")
_TAB_TOOLS = msg("tui.settings.tab.tools", fallback="Tools")
_TAB_NOTIFICATIONS = msg("tui.settings.tab.notifications", fallback="Notifications")

# ── Section titles ─────────────────────────────────────────────────────
_SECTION_APPEARANCE = msg("tui.settings.section.appearance", fallback="Appearance")
_SECTION_INPUT = msg("tui.settings.section.input", fallback="Input")
_SECTION_UPDATES = msg("tui.settings.section.updates", fallback="Updates")
_SECTION_SESSION_TITLES = msg("tui.settings.section.session_titles", fallback="Titles")
_SECTION_AGENT = msg("tui.settings.section.agent", fallback="Agent")
_SECTION_MEMORY = msg("tui.settings.section.memory", fallback="Memory")
_SECTION_MODEL_ROLES = msg("tui.settings.section.model_roles", fallback="Model roles")
_SECTION_LLM = msg("tui.settings.section.llm", fallback="LLM")
_SECTION_APPROVAL = msg("tui.settings.section.approval", fallback="Approval")
_SECTION_SANDBOX = msg("tui.settings.section.sandbox", fallback="Sandbox")
_SECTION_PROMPT_SHORTCUTS = msg("tui.settings.section.prompt_shortcuts", fallback="Prompt shortcuts")
_HINT_SANDBOX = msg(
    "tui.settings.hint.sandbox",
    fallback="Restart after switching backends or changing process protection.",
)
_SECTION_WORKDIR_TRUST = msg("tui.settings.section.workdir_trust", fallback="Working directory trust")
_SECTION_CREDENTIALS = msg("tui.settings.section.credentials", fallback="Credentials")
_SECTION_DIAGNOSTICS = msg("tui.settings.section.diagnostics", fallback="Diagnostics")
_SECTION_TELEMETRY = msg("tui.settings.section.telemetry", fallback="Telemetry")
_SECTION_LOCATION = msg("tui.settings.section.location", fallback="Location")
_SECTION_ROLLBACK = msg("tui.settings.section.rollback", fallback="Rollback")
_SECTION_FILE_BACKUPS = msg("tui.settings.section.file_backups", fallback="File backups")
_SECTION_DISPLAY = msg("tui.settings.section.display", fallback="Display preferences")
_SECTION_WORKSPACE_NOTICE = msg("tui.settings.section.workspace_notice", fallback="File changes")
_SECTION_NOTIFICATIONS = msg("tui.settings.section.notifications", fallback="Notifications")
_SECTION_FILE_SEARCH = msg("tui.settings.section.file_search", fallback="File search")
_SECTION_IMAGES = msg("tui.settings.section.images", fallback="Images")
_SECTION_WEB = msg("tui.settings.section.web", fallback="Web search")
_SECTION_ASK_USER = msg("tui.settings.section.ask_user", fallback="Ask user")

# ── Hints (short, one line; defaults spelled out because there is no reset) ──
_HINT_UI_THEME = msg("tui.settings.hint.ui.theme", fallback="Preview themes with F9.")
_HINT_UI_LOCALE = msg(
    "tui.settings.hint.ui.locale",
    fallback="Language of menus, hints and messages; changes apply immediately.",
)
_HINT_UI_CHAT_IMAGE_GRAPHICS = msg(
    "tui.settings.hint.ui.chat.image_graphics",
    fallback=(
        "Show images in full color in Ghostty, kitty, iTerm2 3.7.5 or later, WezTerm, VS Code with terminal images "
        "on and Windows Terminal 1.22 or later, asking the terminal at startup which one it is. When off, or in "
        "other terminals, images are drawn with colored blocks."
    ),
)
_HINT_APP_UPDATE_CHECK = msg(
    "tui.settings.hint.app.update_check",
    fallback="Once a day at startup, look up the newest version and show it on the welcome screen. Sends no personal data.",
)
_HINT_HISTORY_PROMPT_ENABLED = msg(
    "tui.settings.hint.history.prompt.enabled",
    fallback="Remember what you type so you can bring it back later with Ctrl+R.",
)
_HINT_SESSION_TITLE_AUTO = msg(
    "tui.settings.hint.session.title.auto",
    fallback="Update the session title after each successful turn.",
)
_HINT_AGENT_DEFAULT_PROFILE = msg(
    "tui.settings.hint.agent.default_profile",
    fallback="Agent started by default at the next launch.",
)
_HINT_MEMORY_ENABLED = msg(
    "tui.settings.hint.memory.enabled",
    fallback="Off by default. Lets the agent remember your preferences and project notes across sessions.",
)
_HINT_MODEL_ROLE_SESSION_TITLE = msg(
    "tui.settings.hint.model.role.session_title",
    fallback="Model that writes session titles.",
)
_HINT_MODEL_ROLE_APPROVAL_JUDGE = msg(
    "tui.settings.hint.model.role.approval_judge",
    fallback="Model that judges tool approvals in auto mode.",
)
_HINT_MODEL_ROLE_BUDDY = msg(
    "tui.settings.hint.model.role.buddy",
    fallback="Model that writes what the buddy says when petted.",
)
_HINT_LLM_RETRY_MAX_TRANSIENT = msg(
    "tui.settings.hint.llm.retry.max_transient",
    fallback="Blank = the frontend default ({default}); 0 = never retry; at most {maximum}.",
)
_HINT_LLM_CREDENTIAL_COMMAND_TTL_SECONDS = msg(
    "tui.settings.hint.llm.credential_command.ttl_seconds",
    fallback="How often a {{{{!command}}}} value runs again; at least 60 seconds. A token the service refuses is replaced at once.",
)
_HINT_APPROVAL_DEFAULT_MODE = msg(
    "tui.settings.hint.approval.default_mode",
    fallback="Approval mode for the next launch. Use /approval to change both the current mode and this default.",
)
_HINT_APPROVAL_AUTO_REVIEW = msg(
    "tui.settings.hint.approval.auto_review",
    fallback=(
        "Only used in auto mode. Defaults to direct review. "
        "Direct review judges the action as a whole; individual risk checks use a fixed checklist "
        "and ask you to confirm any flagged risk."
    ),
)
_HINT_APPROVAL_TIMEOUT_SECONDS = msg(
    "tui.settings.hint.approval.timeout_seconds",
    fallback=(
        "Seconds to wait for human approval in TUI and ACP; timeout rejects the call. "
        "Default 0 means no timeout. Restart to apply."
    ),
)
_HINT_APPROVAL_ALLOW_GIT_WRITES = msg(
    "tui.settings.hint.approval.allow_git_writes",
    fallback=(
        "Non-sensitive files inside a Git repository in the session's folders are written and edited "
        "without approval. "
        "When off, the current approval mode applies."
    ),
)
_HINT_APPROVAL_DEFER_WHILE_JUDGING = msg(
    "tui.settings.hint.approval.defer_while_judging",
    fallback=(
        "In auto mode, calls the approval judge approves run without a dialog; the dialog opens only when a call "
        "is flagged or cannot be evaluated. Turn this off to see each call while it is evaluated and decide first."
    ),
)
_HINT_WORKDIR_CONFIG_ENABLED = msg(
    "tui.settings.hint.workdir.config_enabled",
    fallback="Load settings from .chrys/settings.yaml in each session's primary working directory.",
)
_HINT_UI_PROMPT_SHORTCUTS_DIRECT_SEND = msg(
    "tui.settings.hint.ui.prompt_shortcuts.direct_send",
    fallback=(
        "When you type an exact ready shortcut name, Enter sends without previewing; "
        "choosing from suggestions, Tab, or missing arguments still previews. "
        "!`command` runs immediately without tool approval (including working-directory/workspace shortcuts "
        "and arguments/pastes), and agent/model switches apply right away."
    ),
)
_HINT_WORKDIR_HOOKS_ENABLED = msg(
    "tui.settings.hint.workdir.hooks_enabled",
    fallback="Load hooks from .chrys/hooks in each session's primary working directory, alongside your global hooks.",
)
_HINT_WORKDIR_SKILLS_ENABLED = msg(
    "tui.settings.hint.workdir.skills_enabled",
    fallback="Allow agents to load skills from .agents/skills in the working directory and the workspace's reference folders.",
)
HINT_WORKDIR_CONFIG_DORMANT = msg(
    "tui.settings.hint.workdir.config_dormant",
    fallback="Working directory settings found ({count} key) — enable to apply them.",
    plural_fallback="Working directory settings found ({count} keys) — enable to apply them.",
)
_HINT_LOG_RAW_HTTP_CAPTURE = msg(
    "tui.settings.hint.log.raw_http_capture",
    fallback=(
        "Writes raw model HTTP requests and responses in plain text to <session>/llm_raw_http.jsonl,"
        " including prompts, model output, and any credentials in URLs, custom headers, or request bodies."
    ),
)
_HINT_OTEL_ENABLED = msg(
    "tui.settings.hint.otel.enabled",
    fallback="Record traces and logs of what the agent does.",
)
_HINT_OTEL_ENDPOINT = msg(
    "tui.settings.hint.otel.endpoint",
    fallback="Send telemetry to a collector, e.g. http://localhost:4317. Blank = keep it in the session folder.",
)
_HINT_OTEL_SENSITIVE_DATA = msg(
    "tui.settings.hint.otel.sensitive_data",
    fallback="Records prompts, model responses, tool arguments, and tool results in telemetry.",
)
_HINT_STORAGE_SESSION_ROOT_DIR = msg(
    "tui.settings.hint.storage.session_root_dir",
    fallback="Blank = {default}. Sessions are stored under <root>/sessions.",
)
_HINT_ROLLBACK_SNAPSHOTS_KEEP = msg(
    "tui.settings.hint.rollback.snapshots_keep",
    fallback="Per-turn snapshots kept for /rollback; default {default}.",
)
_HINT_MUTATIONS_SNAPSHOT_MAX_IDLE_DAYS = msg(
    "tui.settings.hint.mutations.snapshot.max_idle_days",
    fallback=(
        "Delete file backups of idle sessions at startup. "
        "Conversations and turn /rollback stay intact, only file restore and diff previews are removed. "
        "Cleanup requires an absolute session storage path and a sessions folder without a symlink or junction. "
        "Default {default} disables."
    ),
)
_HINT_SEARCH_RESPECT_GITIGNORE = msg(
    "tui.settings.hint.tools.search.respect_gitignore",
    fallback="Apply Git ignore rules to grep and glob searches. Hidden paths and other ignore rules still apply when off.",
)
_HINT_TOOLS_IMAGE_SEND_LIMIT_KB = msg(
    "tui.settings.hint.tools.image.send_limit_kb",
    fallback=(
        "Larger images are compressed before they are sent, earlier ones in the session included; "
        "from 32 to 3072, default {default}. Lower it if a request with images fails as too large, then retry."
    ),
)
_HINT_TOOLS_ASK_USER_INLINE = msg(
    "tui.settings.hint.tools.ask_user.inline",
    fallback="Answer the agent's questions inside the conversation instead of a popup.",
)
_HINT_TOOLS_ASK_USER_TIMEOUT_SECONDS = msg(
    "tui.settings.hint.tools.ask_user.timeout_seconds",
    fallback="Blank = default {default} seconds; 0 = no timeout.",
)
_HINT_TOOLS_WEB_SEARCH_MODE = msg(
    "tui.settings.hint.tools.web_search.mode",
    fallback=(
        "auto uses the agent profile's search providers, or Exa's public search when it names none. "
        "Applies only to agents that include web search."
    ),
)
_HINT_TOOLS_WEB_SEARCH_NUM_RESULTS = msg(
    "tui.settings.hint.tools.web_search.num_results",
    fallback="Results per search when the agent does not ask for a number; default {default}.",
)
_HINT_TOOLS_WEB_FETCH_MODE = msg(
    "tui.settings.hint.tools.web_fetch.mode",
    fallback="Used by agents whose profile sets no mode; off turns web fetch off for them.",
)
_HINT_TOOLS_WEB_EGRESS_PROXY_URL = msg(
    "tui.settings.hint.tools.web_egress.proxy_url",
    fallback="An http(s)://host:port proxy for all web tool traffic; blank connects directly.",
)
_HINT_TOOLS_WEB_EGRESS_PROXY_DNS = msg(
    "tui.settings.hint.tools.web_egress.proxy_dns",
    fallback=(
        "local checks every address before connecting. remote lets the proxy resolve names, as fake-IP "
        "proxies need, and leaves blocking private addresses to the proxy. Applies only with a proxy URL."
    ),
)
_HINT_TOOLS_WEB_SEARCH_CUSTOM_ENDPOINTS = msg(
    "tui.settings.hint.tools.web_search.custom_endpoints",
    fallback="JSON list of custom_http search endpoints profiles may use, each with the credentials it may receive.",
)
_HINT_TOOLS_WEB_SEARCH_PRIVATE_ORIGINS = msg(
    "tui.settings.hint.tools.web_search.private_origins",
    fallback="JSON list of origins on private or local networks that web search may reach.",
)
_HINT_TOOLS_WEB_SEARCH_HTTP_ORIGINS = msg(
    "tui.settings.hint.tools.web_search.http_origins",
    fallback="JSON list of origins web search may reach over unencrypted HTTP.",
)
_HINT_WORKSPACE_CHANGE_NOTICE_ENABLED = msg(
    "tui.settings.hint.workspace.change_notice.enabled",
    fallback="Tell the agent about files changed outside the conversation at turn boundaries.",
)


class Suggestions(Enum):
    """App-layer suggestion lists for open ``TEXT`` keys (not a closed choice set)."""

    AGENT_PROFILES = auto()
    MODEL_PROFILES = auto()
    """``(profile id, display name)`` — for keys that store a profile id."""


class RowKind(Enum):
    """How a row is rendered beyond what ``Kind`` alone decides."""

    PLAIN = auto()
    SESSION_ROOT = auto()
    """The one path row: input + folder browser + migration entry point."""


WORKDIR_CONFIG_KEY = "workdir.config_enabled"
"""The row whose hint swaps to :data:`HINT_WORKDIR_CONFIG_DORMANT` while it is off and a working directory file waits."""


class HintArgs(Enum):
    """Which arguments a hint message binds (resolved by the row at render time)."""

    NONE = auto()
    FIELD_DEFAULT = auto()
    """``default`` = the field's built-in default."""
    RETRY_DEFAULTS = auto()
    """``default`` = the TUI's frontend retry default, ``maximum`` = the cap."""
    SESSION_ROOT_DEFAULT = auto()
    """``default`` = the default session root directory."""


class Placeholder(Enum):
    """What an empty text field shows in grey (resolved by the row at projection time)."""

    NONE = auto()
    RETRY_DEFAULT = auto()
    """The TUI's frontend retry default (what a blank retry cap falls back to)."""


@dataclass(frozen=True, slots=True)
class SettingRowSpec:
    """One rendered setting."""

    key: str
    hint: MessageDef | None = None
    hint_args: HintArgs = HintArgs.NONE
    placeholder: Placeholder = Placeholder.NONE
    suggestions: Suggestions | None = None
    special: RowKind = RowKind.PLAIN


@dataclass(frozen=True, slots=True)
class SettingsSection:
    title: MessageDef
    rows: tuple[SettingRowSpec, ...]


def sandbox_backends() -> tuple[SandboxBackend, ...]:
    """Choices offered by this build's platform in Settings."""
    if sys.platform == "linux":
        return (SandboxBackend.PROCESS, SandboxBackend.JIUWENBOX)
    if sys.platform == "darwin":
        return (SandboxBackend.PROCESS,)
    return ()


@dataclass(frozen=True, slots=True)
class SettingsTab:
    id: str
    """Also the argument accepted by ``/settings <tab>``."""
    title: MessageDef
    sections: tuple[SettingsSection, ...]
    custom_pane: bool = False
    """Rendered by a dedicated pane rather than the generic row renderer."""

    @property
    def visible_sections(self) -> tuple[SettingsSection, ...]:
        """Mount and relabel the same sections without changing the persisted settings schema."""
        if sandbox_backends():
            return self.sections
        return tuple(section for section in self.sections if section.title is not _SECTION_SANDBOX)


GENERAL_TAB_ID = "general"
NOTIFICATIONS_TAB_ID = "notifications"
SESSIONS_TAB_ID = "sessions"

TABS: tuple[SettingsTab, ...] = (
    SettingsTab(
        id=GENERAL_TAB_ID,
        title=_TAB_GENERAL,
        sections=(
            SettingsSection(
                _SECTION_APPEARANCE,
                (
                    SettingRowSpec("ui.theme", hint=_HINT_UI_THEME),
                    SettingRowSpec("ui.locale", hint=_HINT_UI_LOCALE),
                ),
            ),
            SettingsSection(
                _SECTION_DISPLAY,
                (SettingRowSpec("ui.chat.image_graphics", hint=_HINT_UI_CHAT_IMAGE_GRAPHICS),),
            ),
            SettingsSection(
                _SECTION_INPUT,
                (SettingRowSpec("history.prompt.enabled", hint=_HINT_HISTORY_PROMPT_ENABLED),),
            ),
            SettingsSection(
                _SECTION_UPDATES,
                (SettingRowSpec("app.update_check", hint=_HINT_APP_UPDATE_CHECK),),
            ),
        ),
    ),
    SettingsTab(
        id="models",
        title=_TAB_MODELS_AGENTS,
        sections=(
            SettingsSection(
                _SECTION_AGENT,
                (
                    SettingRowSpec(
                        "agent.default_profile",
                        hint=_HINT_AGENT_DEFAULT_PROFILE,
                        suggestions=Suggestions.AGENT_PROFILES,
                    ),
                ),
            ),
            SettingsSection(
                _SECTION_MEMORY,
                (SettingRowSpec("memory.enabled", hint=_HINT_MEMORY_ENABLED),),
            ),
            SettingsSection(
                _SECTION_MODEL_ROLES,
                (
                    SettingRowSpec(
                        "model.role.session_title",
                        hint=_HINT_MODEL_ROLE_SESSION_TITLE,
                        suggestions=Suggestions.MODEL_PROFILES,
                    ),
                    SettingRowSpec(
                        "model.role.approval_judge",
                        hint=_HINT_MODEL_ROLE_APPROVAL_JUDGE,
                        suggestions=Suggestions.MODEL_PROFILES,
                    ),
                    SettingRowSpec(
                        "model.role.buddy",
                        hint=_HINT_MODEL_ROLE_BUDDY,
                        suggestions=Suggestions.MODEL_PROFILES,
                    ),
                ),
            ),
            SettingsSection(
                _SECTION_LLM,
                (
                    SettingRowSpec(
                        "llm.retry.max_transient",
                        hint=_HINT_LLM_RETRY_MAX_TRANSIENT,
                        hint_args=HintArgs.RETRY_DEFAULTS,
                        placeholder=Placeholder.RETRY_DEFAULT,
                    ),
                ),
            ),
        ),
    ),
    SettingsTab(
        id="safety",
        title=_TAB_SAFETY,
        sections=(
            SettingsSection(
                _SECTION_APPROVAL,
                (
                    SettingRowSpec("approval.default_mode", hint=_HINT_APPROVAL_DEFAULT_MODE),
                    SettingRowSpec("approval.allow_git_writes", hint=_HINT_APPROVAL_ALLOW_GIT_WRITES),
                    SettingRowSpec("approval.auto_review", hint=_HINT_APPROVAL_AUTO_REVIEW),
                    SettingRowSpec("approval.timeout_seconds", hint=_HINT_APPROVAL_TIMEOUT_SECONDS),
                    SettingRowSpec("ui.approval.defer_while_judging", hint=_HINT_APPROVAL_DEFER_WHILE_JUDGING),
                ),
            ),
            SettingsSection(_SECTION_SANDBOX, (SettingRowSpec("sandbox.backend", hint=_HINT_SANDBOX),)),
            SettingsSection(
                _SECTION_WORKDIR_TRUST,
                (
                    SettingRowSpec(WORKDIR_CONFIG_KEY, hint=_HINT_WORKDIR_CONFIG_ENABLED),
                    SettingRowSpec("workdir.hooks_enabled", hint=_HINT_WORKDIR_HOOKS_ENABLED),
                    SettingRowSpec("workdir.skills_enabled", hint=_HINT_WORKDIR_SKILLS_ENABLED),
                ),
            ),
            SettingsSection(
                _SECTION_PROMPT_SHORTCUTS,
                (SettingRowSpec("ui.prompt_shortcuts.direct_send", hint=_HINT_UI_PROMPT_SHORTCUTS_DIRECT_SEND),),
            ),
            SettingsSection(
                _SECTION_CREDENTIALS,
                (SettingRowSpec("llm.credential_command.ttl_seconds", hint=_HINT_LLM_CREDENTIAL_COMMAND_TTL_SECONDS),),
            ),
            SettingsSection(
                _SECTION_DIAGNOSTICS,
                (SettingRowSpec("log.raw_http_capture", hint=_HINT_LOG_RAW_HTTP_CAPTURE),),
            ),
            SettingsSection(
                _SECTION_TELEMETRY,
                (
                    SettingRowSpec("otel.enabled", hint=_HINT_OTEL_ENABLED),
                    SettingRowSpec("otel.endpoint", hint=_HINT_OTEL_ENDPOINT),
                    SettingRowSpec("otel.sensitive_data", hint=_HINT_OTEL_SENSITIVE_DATA),
                ),
            ),
        ),
    ),
    SettingsTab(
        id=SESSIONS_TAB_ID,
        title=_TAB_SESSIONS,
        sections=(
            SettingsSection(
                _SECTION_SESSION_TITLES,
                (SettingRowSpec("session.title.auto", hint=_HINT_SESSION_TITLE_AUTO),),
            ),
            SettingsSection(
                _SECTION_LOCATION,
                (
                    SettingRowSpec(
                        "storage.session_root_dir",
                        hint=_HINT_STORAGE_SESSION_ROOT_DIR,
                        hint_args=HintArgs.SESSION_ROOT_DEFAULT,
                        special=RowKind.SESSION_ROOT,
                    ),
                ),
            ),
            SettingsSection(
                _SECTION_ROLLBACK,
                (
                    SettingRowSpec(
                        "rollback.snapshots_keep",
                        hint=_HINT_ROLLBACK_SNAPSHOTS_KEEP,
                        hint_args=HintArgs.FIELD_DEFAULT,
                    ),
                ),
            ),
            SettingsSection(
                _SECTION_FILE_BACKUPS,
                (
                    SettingRowSpec(
                        "mutations.snapshot.max_idle_days",
                        hint=_HINT_MUTATIONS_SNAPSHOT_MAX_IDLE_DAYS,
                        hint_args=HintArgs.FIELD_DEFAULT,
                    ),
                ),
            ),
        ),
    ),
    SettingsTab(
        id="tools",
        title=_TAB_TOOLS,
        sections=(
            SettingsSection(
                _SECTION_FILE_SEARCH,
                (SettingRowSpec("tools.search.respect_gitignore", hint=_HINT_SEARCH_RESPECT_GITIGNORE),),
            ),
            SettingsSection(
                _SECTION_IMAGES,
                (
                    SettingRowSpec(
                        "tools.image.send_limit_kb",
                        hint=_HINT_TOOLS_IMAGE_SEND_LIMIT_KB,
                        hint_args=HintArgs.FIELD_DEFAULT,
                    ),
                ),
            ),
            SettingsSection(
                _SECTION_WEB,
                (
                    SettingRowSpec("tools.web_search.mode", hint=_HINT_TOOLS_WEB_SEARCH_MODE),
                    SettingRowSpec(
                        "tools.web_search.num_results",
                        hint=_HINT_TOOLS_WEB_SEARCH_NUM_RESULTS,
                        hint_args=HintArgs.FIELD_DEFAULT,
                    ),
                    SettingRowSpec("tools.web_fetch.mode", hint=_HINT_TOOLS_WEB_FETCH_MODE),
                    SettingRowSpec("tools.web_egress.proxy_url", hint=_HINT_TOOLS_WEB_EGRESS_PROXY_URL),
                    SettingRowSpec("tools.web_egress.proxy_dns", hint=_HINT_TOOLS_WEB_EGRESS_PROXY_DNS),
                    SettingRowSpec("tools.web_search.custom_endpoints", hint=_HINT_TOOLS_WEB_SEARCH_CUSTOM_ENDPOINTS),
                    SettingRowSpec("tools.web_search.private_origins", hint=_HINT_TOOLS_WEB_SEARCH_PRIVATE_ORIGINS),
                    SettingRowSpec("tools.web_search.http_origins", hint=_HINT_TOOLS_WEB_SEARCH_HTTP_ORIGINS),
                ),
            ),
            SettingsSection(
                _SECTION_ASK_USER,
                (
                    SettingRowSpec("tools.ask_user.inline", hint=_HINT_TOOLS_ASK_USER_INLINE),
                    SettingRowSpec(
                        "tools.ask_user.timeout_seconds",
                        hint=_HINT_TOOLS_ASK_USER_TIMEOUT_SECONDS,
                        hint_args=HintArgs.FIELD_DEFAULT,
                    ),
                ),
            ),
            SettingsSection(
                _SECTION_WORKSPACE_NOTICE,
                (SettingRowSpec("workspace.change_notice.enabled", hint=_HINT_WORKSPACE_CHANGE_NOTICE_ENABLED),),
            ),
        ),
    ),
    SettingsTab(
        id=NOTIFICATIONS_TAB_ID,
        title=_TAB_NOTIFICATIONS,
        # Rendered by NotificationsPane; the rows are listed so the coverage
        # invariant (rendered + deferred == every persisted key) stays exact.
        sections=(
            SettingsSection(
                _SECTION_NOTIFICATIONS,
                (
                    SettingRowSpec("notifications.enabled"),
                    SettingRowSpec("notifications.delivery.desktop"),
                    SettingRowSpec("notifications.delivery.sound"),
                    SettingRowSpec("notifications.suppress_when_focused"),
                    SettingRowSpec("notifications.events.approval_required"),
                    SettingRowSpec("notifications.events.ask_user"),
                    SettingRowSpec("notifications.events.turn_complete"),
                    SettingRowSpec("notifications.events.turn_error"),
                ),
            ),
        ),
        custom_pane=True,
    ),
)

DEFERRED_KEYS: frozenset[str] = frozenset(
    {
        # Advanced tab candidates (not built yet).
        "ui.chat.file_snapshot_inline_chars",
        "mutations.trace.mode",
        "mutations.trace.fsatrace_path",
        # Owned by a dedicated editor (Ctrl+O keymap picker, F4 model picker).
        "ui.editor.keymap",
        "model.profile.active",
        # Held back from the panel for now.
        "tools.result.ceiling_tokens",
        "app.dev_mode",
        "context.warn_threshold_pct",
        # Keep the backend/config surface while its product UX is undecided.
        "trajectory.verify_commands",
        "approval.baseline_learning_interval_replies",
        # Web-tool tuning knobs settable via the user settings file; the panel
        # keeps only the common web controls (modes, results, proxy, search grants).
        "tools.web_search.timeout_seconds",
        "tools.web_fetch.max_tokens",
        "tools.web_fetch.timeout_seconds",
        "tools.web_fetch.private_origins",
        "tools.web_fetch.http_origins",
        "tools.web_fetch.allowed_origins",
        "tools.web_fetch.denied_origins",
        # Low-frequency keys with a natural home, held back until asked for.
        "workspace.mru_max_entries",
        "mutations.snapshot.max_file_mb",
        "mutations.snapshot.skip_binary",
        "mutations.coordination.enabled",
        "mutations.parallel_implicit_tools",
        "workspace.change_notice.max_entries",
        # Advanced sandbox policy stays in the user YAML.
        "sandbox.files.on_unavailable",
        "sandbox.files.audit.redact_paths",
        "sandbox.files.main.allow_paths",
        "sandbox.files.commands.allow_paths",
        "sandbox.files.floor.extra",
        "sandbox.files.commands.write_paths",
        "sandbox.url",
        "sandbox.token",
        "sandbox.network",
    }
)

TAB_IDS: tuple[str, ...] = tuple(tab.id for tab in TABS)


def rendered_row_specs() -> tuple[SettingRowSpec, ...]:
    """Every row across every tab, in layout order."""
    return tuple(row for tab in TABS for section in tab.sections for row in section.rows)


def rendered_keys() -> frozenset[str]:
    return frozenset(row.key for row in rendered_row_specs()) | frozenset(SANDBOX_KEYS)


def tab_by_id(tab_id: str) -> SettingsTab | None:
    for tab in TABS:
        if tab.id == tab_id:
            return tab
    return None
