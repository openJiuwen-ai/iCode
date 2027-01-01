# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Parse frontend options without inspecting the remote workspace locally."""

from __future__ import annotations

from chrys.app.parsing import SanitizingArgumentParser, startup_session_id
from chrys.foundation.branding import APP_COMMAND
from chrys.foundation.util.session_ids import SESSION_SHORT_ID_LEN


def main(argv: list[str]) -> int:
    parser = SanitizingArgumentParser(
        prog=f"{APP_COMMAND} remote",
        usage="%(prog)s -C REMOTE_DIR [-s SESSION_ID | --resume] -- COMMAND [ARG ...]",
        description="Open a terminal chat over ACP stdio. Only run a trusted command.",
        epilog=f"Example: {APP_COMMAND} remote -C /srv/project -- ssh -T dev {APP_COMMAND} acp",
    )
    parser.add_argument("-C", "--workdir", required=True, help="Absolute workspace path on the agent host")
    session = parser.add_mutually_exclusive_group()
    session.add_argument("-s", "--session", type=startup_session_id, help="Restore a remote session by full UUID")
    session.add_argument("--resume", action="store_true", help="Choose a saved chat in the remote workspace")
    separator = argv.index("--") if "--" in argv else len(argv)
    args = parser.parse_args(argv[:separator])
    command = argv[separator + 1 :]
    if not command or not command[0]:
        parser.error("specify a trusted ACP command after --")
    if args.session and len(args.session) == SESSION_SHORT_ID_LEN:
        parser.error("remote sessions require a full UUID")
    from chrys.app.tui.remote import RemoteApp
    from chrys.foundation.patches.patcher import apply_keyboard_patches

    apply_keyboard_patches()
    return RemoteApp(command, args.workdir, args.session, resume=args.resume).run() or 0
