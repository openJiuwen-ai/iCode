# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Command parsers usable before the headless and ACP runtimes are imported."""

from __future__ import annotations

import argparse

from chrys.app.parsing import (
    WORKDIR_OPTIONS,
    SanitizingArgumentParser,
    WorkspaceHelpFormatter,
    add_help_option,
    add_startup_session_option,
)
from chrys.foundation.branding import APP_COMMAND, APP_DISPLAY_NAME


def build_run_parser() -> argparse.ArgumentParser:
    """Build the ``chrys run`` argument parser."""
    parser = SanitizingArgumentParser(
        formatter_class=WorkspaceHelpFormatter,
        prog=f"{APP_COMMAND} run",
        description=f"Run an {APP_DISPLAY_NAME} agent headlessly until the final response.",
        add_help=False,
    )
    add_help_option(parser)
    parser.add_argument("prompt", nargs="?", help="Prompt to send to the agent")
    parser.add_argument(
        "-t",
        "--task",
        metavar="FILE",
        default=None,
        help="Read a text prompt relative to --workdir or the --workspace primary folder (encoding auto-detected)",
    )
    parser.add_argument("-a", "--agent", required=True, help="Agent profile id, name, or display name to run")
    parser.add_argument(
        "-m",
        "--model",
        metavar="MODEL",
        default=None,
        help="Active model profile id or name to use as the fallback model for this run",
    )
    add_startup_session_option(parser)
    workspace_flags = parser.add_mutually_exclusive_group()
    workspace_flags.add_argument("--workspace", metavar="WORKSPACE", help="Open a workspace by name or ID prefix")
    workspace_flags.add_argument(
        *WORKDIR_OPTIONS,
        metavar="DIR",
        dest="cwd",
        default=None,
        help="Working directory for the run",
    )
    parser.add_argument("--json", action="store_true", help="Emit JSON output")
    parser.add_argument(
        "-q",
        "--quiet",
        action="store_true",
        help="Do not show progress on stderr; only warnings, errors and the final response are printed",
    )
    return parser


def build_acp_parser() -> argparse.ArgumentParser:
    """Build the ``chrys acp`` argument parser."""
    parser = argparse.ArgumentParser(
        prog=f"{APP_COMMAND} acp",
        description=f"Run {APP_DISPLAY_NAME} as an Agent Client Protocol stdio server.",
        add_help=False,
    )
    add_help_option(parser)
    parser.add_argument("-a", "--agent", default="Code", help="Agent profile id, name, or display name to expose")
    parser.add_argument(
        "--approval",
        choices=["manual", "auto", "bypass"],
        default="manual",
        help="Initial approval mode for ACP sessions",
    )
    parser.add_argument(
        "-C",
        "--workdir",
        metavar="DIR",
        dest="cwd",
        default=None,
        help="Default working directory for ACP requests that omit cwd",
    )
    parser.add_argument(
        "--ask-user-timeout",
        metavar="SECONDS",
        type=int,
        default=None,
        help="Seconds to wait for ask_user replies; omit or pass <=0 to wait indefinitely (client owns timing)",
    )
    return parser
