# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""ShellMutationDetector — heuristic command parser for file mutation targets.

Best-effort detection of files that a shell command will modify.
Used as a fast supplementary hint alongside :class:`WorkspaceScanner`
for targeted pre-snapshotting.

Detection coverage::

    rm, git rm, del, Remove-Item, unlink  -> DELETE
    mv, git mv, move, Move-Item, rename   -> MOVE
    cp, copy, Copy-Item                   -> CREATE (destination)
    touch, New-Item                       -> CREATE
    sed -i, chmod, chown, chgrp, tee      -> MODIFY
    Set-Content, Add-Content, Out-File    -> MODIFY
    Output redirections: > file, >> file  -> CREATE / MODIFY

Explicit directory changes and transfer operands are hints for the
bounded pre-command scan. The pipeline matches move and copy patterns
against the observed names, including names from earlier transfers.

Inherent limitations::

    - File writes inside scripts (``python script.py``)
    - Commands behind aliases or shell functions
    - Arbitrary shell expansion and recursive removal of deep trees
    - Here-documents (``cat <<EOF > file``)

These limitations are why WorkspaceScanner is the primary detection
mechanism.  ShellMutationDetector serves as a fast supplementary hint.
"""

from __future__ import annotations

import contextlib
import glob
import os
import re
import shlex
from dataclasses import dataclass, field
from pathlib import Path
from typing import NamedTuple

from chrys.foundation.platform import get_platform
from chrys.service.mutations.coordination import landing_key
from chrys.service.mutations.git_state import entry_display_path
from chrys.service.mutations.path_identity import spelling_key
from chrys.service.mutations.types import MutationOp

_QUOTED = r"""'[^']*'|"(?:\\.|[^"\\])*"|\\."""
_WINDOWS_QUOTED = r"""'[^']*'|"[^"]*"|\\"""


type _Location = tuple[str, str | None]


class _Subshell(NamedTuple):
    active: list[_Location]
    success: list[_Location]
    failure: list[_Location]
    previous: str
    outputs: set[str]


def _touch_operands(args: list[str]) -> list[str]:
    """Only accept timestamp selection flags and an explicit end of options."""
    index = 0
    while index < len(args) and args[index] in ("-a", "-m"):
        index += 1
    if args[index : index + 1] == ["--"]:
        index += 1
    elif any(arg.startswith("-") for arg in args[index:]):
        return []
    operands = args[index:]
    # A lone dash can designate stdout instead of a file.
    return operands if all(arg and arg != "-" for arg in operands) else []


class GitRevision(NamedTuple):
    cwd: str
    modes: tuple[str, ...]
    revision: str
    paths: list[str]
    command: str


def _worktree_revision(args: list[str], cwd: str, modes: list[str]) -> GitRevision | None:
    """Recognize literal revisions that may replace clean working files."""
    if not args or args[0] not in ("restore", "reset", "checkout", "switch"):
        return None
    command = args[0]
    options, paths = args[1:], []
    if "--" in options:
        sep = options.index("--")
        options, paths = options[:sep], options[sep + 1 :]
    if command == "reset" and "--hard" not in options:
        return None
    if (
        command == "restore"
        and {"--staged", "-S"}.intersection(options)
        and not {"-W", "--worktree"}.intersection(options)
    ):
        return None
    revision = ""
    tokens = iter(options)
    for token in tokens:
        if command == "restore" and token in ("-s", "--source"):
            revision = next(tokens, "")
        elif command == "restore" and token.startswith("--source="):
            revision = token.partition("=")[2]
        elif command == "restore" and token.startswith("-s"):
            revision = token[2:]
        elif (command == "checkout" and token in ("-b", "-B")) or (
            command == "switch" and token in ("-c", "-C", "--create", "--force-create")
        ):
            # The new branch name is not the starting revision.
            if not next(tokens, ""):
                return None
        elif (command in ("checkout", "switch") and token in ("-t", "--track", "--track=direct", "--no-track")) or (
            command == "switch" and (token == "--discard-changes" or token.startswith(("--create=", "--force-create=")))
        ):
            continue
        elif token == "-" and command in ("checkout", "switch") and not revision:
            # The porcelain shorthand is not a revision understood by diff.
            revision = "@{-1}"
        elif token in (
            "--hard",
            "--worktree",
            "-W",
            "--staged",
            "-S",
            "-q",
            "--quiet",
            "--detach",
            "-f",
            "--force",
            "--no-overlay",
        ):
            continue
        elif token.startswith("-"):
            return None
        elif command == "restore" or (command == "checkout" and revision):
            paths.append(token)
        elif not revision:
            revision = token
        else:
            return None
    if (
        not revision
        or revision.startswith("-")
        or ".." in revision
        or not re.fullmatch(r"[\w./@~^+-]+|@\{-[1-9]\d*\}", revision)
    ):
        return None
    if command == "restore" and not paths:
        return None
    return GitRevision(cwd, tuple(modes), revision, paths, command)


@dataclass(slots=True)
class EmptyOutput:
    """Locations and enclosing redirections needed to establish an empty creation."""

    cwds: set[str] = field(default_factory=set)
    candidates: set[str] = field(default_factory=set)
    enclosing: set[str] = field(default_factory=set)


@dataclass(slots=True)
class ShellEvidence:
    """Keep scan priority separate from evidence of the last writer."""

    directories: set[str] = field(default_factory=set)
    direct_targets: set[str] = field(default_factory=set)
    removed_children: set[str] = field(default_factory=set)
    removals: set[str] = field(default_factory=set)
    removal_globs: set[str] = field(default_factory=set)
    git_revisions: list[GitRevision] = field(default_factory=list)
    git_removals: dict[tuple[str, tuple[str, ...]], set[str]] = field(default_factory=dict)
    metadata: set[str] = field(default_factory=set)
    # A single operand can resolve to different paths after a conditional cd.
    empty_outputs: dict[str, EmptyOutput] = field(default_factory=dict)
    link_sources: dict[str, set[str]] = field(default_factory=dict)
    link_replacements: set[str] = field(default_factory=set)
    link_copies: set[ShellTransfer] = field(default_factory=set)
    followed_copies: set[ShellTransfer] = field(default_factory=set)
    # True when any occurrence follows a command-line directory link.
    recursive_copies: dict[ShellTransfer, bool] = field(default_factory=dict)
    dereference_copies: set[ShellTransfer] = field(default_factory=set)
    recursive_aliases: dict[str, bool] = field(default_factory=dict)
    input_paths: set[str] = field(default_factory=set)
    filter_globs: set[str] = field(default_factory=set)


class ShellTransfer(NamedTuple):
    source: str
    destination: str
    pattern: bool
    move: bool
    contents: bool = False
    may_redirect: bool = False
    source_hint: str | None = None


class ShellMutationDetector:
    """Heuristic detection of file mutation targets in shell commands."""

    _DELETE_CMDS = frozenset({"rm", "del", "remove-item", "unlink"})
    _MOVE_CMDS = frozenset({"mv", "move", "move-item", "rename"})
    _COPY_CMDS = frozenset({"cp", "copy", "copy-item"})
    _CREATE_CMDS = frozenset({"touch", "new-item"})
    _MODIFY_CMDS = frozenset({"sed", "chmod", "chown", "chgrp", "tee", "truncate"})
    _POWERSHELL_CONTENT_CMDS = frozenset({"set-content", "add-content", "out-file"})
    _POWERSHELL_DELETE_CMDS = frozenset({"remove-item"})
    _POWERSHELL_MOVE_CMDS = frozenset({"move-item"})
    _POWERSHELL_COPY_CMDS = frozenset({"copy-item"})
    _POWERSHELL_CREATE_CMDS = frozenset({"new-item"})
    _POWERSHELL_CMDS = (
        _POWERSHELL_CONTENT_CMDS
        | _POWERSHELL_DELETE_CMDS
        | _POWERSHELL_MOVE_CMDS
        | _POWERSHELL_COPY_CMDS
        | _POWERSHELL_CREATE_CMDS
    )
    _POWERSHELL_PATH_PARAMS = frozenset({"-path", "-literalpath", "-filepath"})
    _POWERSHELL_DESTINATION_PARAMS = frozenset({"-destination"})
    _POWERSHELL_NAME_PARAMS = frozenset({"-name"})
    _POWERSHELL_VALUE_PARAMS = frozenset(
        {
            "-credential",
            "-encoding",
            "-erroraction",
            "-errorvariable",
            "-filter",
            "-exclude",
            "-include",
            "-informationaction",
            "-informationvariable",
            "-inputobject",
            "-itemtype",
            "-newerthan",
            "-olderthan",
            "-outbuffer",
            "-outvariable",
            "-pipelinevariable",
            "-progressaction",
            "-stream",
            "-value",
            "-warningaction",
            "-warningvariable",
            "-width",
        }
    )

    @classmethod
    def detect_targets(
        cls,
        command: str,
        cwd: str | None = None,
    ) -> list[tuple[str, MutationOp]]:
        """Return likely mutation targets for a shell command."""
        return cls.inspect_command(command, cwd)[0]

    @classmethod
    def inspect_command(
        cls,
        command: str,
        cwd: str | None = None,
        *,
        shell: str = "shell",
        evidence: ShellEvidence | None = None,
    ) -> tuple[list[tuple[str, MutationOp]], list[ShellTransfer], bool]:
        """Return candidate paths, ordered transfers and whether any scope was dropped."""
        from chrys.foundation.util.shell_tokens import split_with_operators
        from chrys.service.mutations.prover import supports_empty_output_tracking, touch_has_time_operand

        targets: list[tuple[str, MutationOp]] = []
        transfers: list[ShellTransfer] = []
        hardlinks: set[int] = set()
        removes_entries = False
        # Git Bash uses POSIX escapes even on Windows. Only callers without
        # a specific shell need the platform default.
        windows_paths = get_platform().is_windows if shell == "shell" else shell in ("powershell", "pwsh", "cmd")
        if not windows_paths:
            # Keep quoted and escaped hashes in operands. A comment cannot
            # establish a write, even when it contains a command separator.
            command = re.sub(rf"{_QUOTED}|(?P<comment>(?<!\S)#[^\n]*)", lambda m: "" if m["comment"] else m[0], command)
        # The body of a single quoted here-document is literal data, not
        # additional commands. Never skip a suffix after the closing line.
        if not windows_paths and "\n" in command:
            header, _, body = command.partition("\n")
            delimiter = re.fullmatch(r"""\s*cat\s+<<\s*(['"])(\w+)\1\s*>\s*[\w./-]+\s*""", header)
            if delimiter:
                lines = body.removesuffix("\n").split("\n")
                if lines[-1] == delimiter[2] and delimiter[2] not in lines[:-1]:
                    command = header
        segments = split_with_operators(command, keep_clobber=not windows_paths, backslash_escapes=not windows_paths)
        # Only expand ordinary rm globs in simple deletion chains. A
        # preceding move or copy can change which names the glob matches.
        removal_chain = len(segments) == 1 or all(
            operator in ("&&", "") and re.match(r"\s*\(*\s*(?:cd|rm|git\s+rm)\s", part) for part, operator in segments
        )
        evidence = evidence or ShellEvidence()
        # The scanner also visits skipped branches. Only use simple foreground
        # commands as additional evidence for otherwise unverified empty files.
        control_known = (
            not windows_paths
            and not any(token in command for token in ("$", "`", "<<", "{", "}", "\\\n"))
            # POSIX treats carriage returns as filename bytes, not separators.
            and not re.search(r"[^\S \t\n]", command)
            and not any(op in ("|", "&") for _, op in segments)
        )

        directories_may_change = False

        def note_empty_outputs(start: int, directory: str) -> None:
            # A missing alternative cannot be entered unless a preceding step
            # can create it. Keep its path as a competing observation anyway.
            reachable = True
            if len(active) > 1 and not directories_may_change:
                try:
                    os.lstat(directory)
                except FileNotFoundError:
                    reachable = False
                except OSError:
                    pass  # Keep the dependency so identity verification fails closed.
            for index, (path, _) in enumerate(targets[start:]):
                # Every alternative depends on the same set of directories.
                # A moved cwd can put the actual output outside all candidates.
                output = empty_operands.setdefault(index, EmptyOutput())
                output.candidates.add(path)
                if reachable:
                    output.cwds.add(directory)
                    evidence.empty_outputs[path] = output
                    if subshells:
                        subshells[-1].outputs.add(path)

        def single_redirect(text: str) -> bool:
            # A failed earlier redirection skips later opens and the command
            # itself, even if the following command returns success.
            return "/.." not in text and bool(re.fullmatch(r"\s*[012]?>\|?\s*[\w./-]+\s*", text))

        def group_keeps_output(path: str) -> bool:
            # A group opens its redirection before running the body. A move
            # through an alias can remove that name even under another spelling.
            name = spelling_key(os.path.basename(path))
            return not evidence.removals and not any(
                t.pattern or spelling_key(os.path.basename(t.source)) == name for t in transfers if t.move
            )

        links: dict[Path, set[Path]] = {}
        uncertain_names: set[str] = set()

        def crosses_link(directory: Path) -> bool:
            return not uncertain_names.isdisjoint(directory.parts) or not links.keys().isdisjoint(
                (directory, *directory.parents)
            )

        def redirects_for(text: str, directory: str) -> str:
            return cls._strip_redirects(text, directory, targets, windows_paths, evidence.input_paths)

        def inspect(segment: str, location: _Location, *, piped: bool) -> _Location:
            nonlocal removes_entries, truncated, control_known, directories_may_change
            resolve_cwd, previous_cwd = location
            start_targets = len(targets)
            segment_text = segment
            segment = redirects_for(segment, resolve_cwd)
            # Parse tokens. PowerShell uses backslash as a path separator,
            # so keep a non-POSIX parse alongside the normal POSIX one for
            # cmdlet-specific extraction.
            try:
                tokens = shlex.split(segment)
            except ValueError:
                control_known = False
                tokens = segment.split()
            try:
                powershell_tokens = [cls._strip_powershell_quotes(token) for token in shlex.split(segment, posix=False)]
            except ValueError:
                powershell_tokens = [cls._strip_powershell_quotes(token) for token in segment.split()]
            if windows_paths and "\\" in segment:
                tokens = powershell_tokens
            if not tokens:
                if explicit and not segment.strip() and single_redirect(segment_text):
                    note_empty_outputs(start_targets, resolve_cwd)
                return location

            # Skip env var assignments
            idx = 0
            while idx < len(tokens) and "=" in tokens[idx] and not tokens[idx].startswith("="):
                # Changing command lookup or cd semantics invalidates the inferred locations.
                name = tokens[idx].partition("=")[0].removesuffix("+").partition("[")[0]
                if name in {"PATH", "CDPATH", "HOME", "PWD", "OLDPWD"}:
                    control_known = False
                idx += 1
            if idx >= len(tokens):
                return location

            cmd_name = tokens[idx]
            if not supports_empty_output_tracking(cmd_name) or "(" in re.sub(_QUOTED, "", segment):
                control_known = False
            args = tokens[idx + 1 :]
            # A link made during execution can change where name/.. leads.
            # The scan target has already collapsed that component.
            if any(".." in Path(arg).parts[1:] for arg in args if "/.." in arg):
                control_known = False
            # Strip path prefix (e.g. /usr/bin/rm -> rm)
            cmd_base = os.path.basename(cmd_name).lower()
            if cmd_base in {"mkdir", "rmdir", "mv", "cp", "ln", "rm", "unlink"}:
                directories_may_change = True

            # Budget priority uses only original, unexpanded operands.
            # Wrappers, subshells and new cwd semantics can add observations
            # but must not consume an existing directory's reservation.
            direct = not subshells and cmd_base != "command"
            raw_args = args
            if segment_text != segment:
                try:
                    raw_args = shlex.split(segment_text)[idx + 1 :]
                except ValueError:
                    direct = False
            if cmd_base == "command" and args and not args[0].startswith("-"):
                cmd_base, args = os.path.basename(args[0]).lower(), args[1:]
            if not windows_paths and cmd_base in ("sh", "bash") and ">" in segment:
                # The outer proof can be invalidated by later commands
                # (e.g. rm of a temporary link). Keep literal inner writes
                # as scan hints only, without propagating their proof.
                from chrys.service.mutations.prover import prove_command_outputs

                if body := re.fullmatch(r"(?:/bin/)?(?:ba)?sh\s+-c\s+'([^']*)'\s*", segment):
                    nested = prove_command_outputs(body[1], resolve_cwd, shell=cmd_base)
                    targets.extend(
                        (writer, MutationOp.MODIFY)
                        for writer in (*nested.proven_outputs, *nested.proven_inplace_edits)
                        if landing_key(writer) in nested.expected and not os.path.isdir(writer)
                    )
            if cmd_base == "cd":
                physical_cd = False
                while args and args[0] in ("-P", "-L", "--"):
                    option = args.pop(0)
                    if option == "--":
                        break
                    physical_cd = option == "-P"
                if len(args) > 1:
                    # zsh can substitute two operands in the current path.
                    # The last operand is only a scan hint, never proof of a landing.
                    control_known = False
                operand = args[-1] if args else "~"
                if not args or re.search(r"(?:^|\s)~(?:[/\\]|$)", segment.rstrip()):
                    operand = os.path.expanduser(operand)
                if args == ["-"]:
                    directory = previous_cwd
                    if directory is None:
                        truncated = True
                elif any(c in operand for c in "$`{}") or glob.has_magic(operand) or operand.startswith("~"):
                    truncated = True
                    directory = None
                elif physical_cd:
                    # A prior move or link can change the physical route before cd runs.
                    if directories_may_change:
                        control_known = False
                    directory = os.path.realpath(os.path.join(resolve_cwd, operand))
                else:
                    directory = cls._resolve_shell_path(resolve_cwd, operand)
                # A previous segment can create the directory at runtime.
                # The failure branch keeps the old location.
                return (directory, resolve_cwd) if directory else location
            command_cwd = resolve_cwd
            git_command = cmd_base == "git"
            if git_command:
                # Preserve pathspec semantics for the bounded ls-files query.
                # Do not forward configuration or options that change repositories.
                modes: list[str] = []
                while args:
                    flag = args[0]
                    if flag in ("-C", "-c") and len(args) >= 2:
                        if flag == "-C":
                            command_cwd = cls._resolve_shell_path(command_cwd, args[1])
                        args = args[2:]
                    elif flag in ("-P", "--no-pager", "-p", "--paginate", "--no-optional-locks"):
                        args = args[1:]
                    elif flag in (
                        "--literal-pathspecs",
                        "--no-literal-pathspecs",
                        "--glob-pathspecs",
                        "--noglob-pathspecs",
                        "--icase-pathspecs",
                    ):
                        modes.append(flag)
                        args = args[1:]
                    else:
                        break
                if update := _worktree_revision(args, command_cwd, modes):
                    evidence.git_revisions.append(update)
                elif args[:1] == ["mv"]:
                    cmd_base, args = "mv", args[1:]
                elif args[:1] == ["rm"]:
                    # Even a clean Git blob can differ from the working copy
                    # (e.g. CRLF). Snapshot the actual entries before deletion.
                    options = args[1 : args.index("--")] if "--" in args else args[1:]
                    dry_run = any(opt.startswith("-") and not opt.startswith("--") and "n" in opt for opt in options)
                    if not dry_run and not {"--cached", "--dry-run"}.intersection(options):
                        literals = ["--"]
                        operands = cls._transfer_operands(args[1:])
                        masks = cls._transfer_operands(cls._glob_masks(segment, args[1:]))
                        for index, operand in enumerate(operands):
                            target = cls._resolve_file_path(command_cwd, operand)
                            if (
                                "--icase-pathspecs" in modes
                                or glob.has_magic(operand)
                                or operand.startswith(":")
                                or os.path.isdir(target)
                            ):
                                # POSIX expands an unquoted wildcard before
                                # Git applies its literal pathspec options.
                                options_key = tuple(modes)
                                if (
                                    not windows_paths
                                    and len(operands) == len(masks)
                                    and operand == masks[index]
                                    and glob.has_magic(operand)
                                    and ("--literal-pathspecs" in modes or "--noglob-pathspecs" in modes)
                                ):
                                    options_key = ("--glob-pathspecs",)
                                evidence.git_removals.setdefault((command_cwd, options_key), set()).add(operand)
                            else:
                                literals.append(operand)
                        cmd_base, args = "rm", literals

            if cmd_base == "ln":
                operands = cls._transfer_operands(args)
                options = args[: args.index("--")] if "--" in args else args
                may_replace = any(
                    a == "--force" or (a.startswith("-") and not a.startswith("--") and "f" in a) for a in options
                )
                no_follow = any(
                    a in ("--no-dereference", "--no-target-directory") or re.match(r"^-[^-]*[hnT]", a) for a in options
                )
                is_symbolic = any(
                    a == "--symbolic" or (a.startswith("-") and not a.startswith("--") and "s" in a) for a in options
                )
                if not is_symbolic:
                    if len(operands) == 1:
                        src = cls._resolve_file_path(command_cwd, operands[0])
                        dst = os.path.normpath(os.path.join(command_cwd, os.path.basename(src)))
                        hardlinks.add(len(transfers))
                        transfers.append(ShellTransfer(src, dst, False, False))
                    elif len(operands) == 2:
                        # A hard link followed by unlink transfers the same
                        # content as a copy followed by deletion.
                        src, dst = (cls._resolve_file_path(command_cwd, a) for a in operands)
                        hardlinks.add(len(transfers))
                        transfers.append(ShellTransfer(src, dst, False, False))
                    elif len(operands) > 2:
                        dest = cls._resolve_file_path(command_cwd, operands[-1])
                        for arg in operands[:-1]:
                            src = cls._resolve_file_path(command_cwd, arg)
                            landing = os.path.normpath(os.path.join(dest, os.path.basename(src)))
                            hardlinks.add(len(transfers))
                            transfers.append(ShellTransfer(src, landing, False, False))
                if operands:
                    # ln can replace the named entry or create a child
                    # inside it. With no destination it uses the cwd.
                    target = Path(operands[-1])
                    replace_only = None
                    if len(operands) == 1:
                        candidates = [(Path(command_cwd) / target.name, target)]
                    else:
                        destination = Path(cls._resolve_file_path(command_cwd, operands[-1]))
                        candidates = [(destination / Path(arg).name, Path(arg)) for arg in operands[:-1]]
                        if target.name not in ("", "..") and len(operands) == 2:
                            candidates.append((destination, Path(operands[0])))
                            if no_follow and not operands[-1].endswith("/") and destination.is_symlink():
                                replace_only = destination
                    for path, referent in candidates:
                        link = Path(landing_key(str(path)))
                        # A previous link can change the spelling of the parent.
                        if crosses_link(link.parent):
                            uncertain_names.add(link.name)
                        # Resolve relative targets at the link, even if a later
                        # command removes the alias before the after-scan.
                        physical = Path(entry_display_path(str(path)))
                        if may_replace and (replace_only is None or path == replace_only):
                            evidence.link_replacements.add(str(path))
                        # A moved symlink keeps its text and is interpreted
                        # relative to its new parent. Hard links bind at ln.
                        origin = referent if is_symbolic else Path(command_cwd) / referent
                        evidence.link_sources.setdefault(str(path), set()).add(str(origin))
                        for key in (link, Path(landing_key(str(physical)))):
                            links.setdefault(key, set()).add(physical.parent / referent)
                return location

            if cmd_base == "mkdir":
                evidence.directories.update(
                    cls._resolve_file_path(command_cwd, arg) for arg in args if arg and not arg.startswith("-")
                )
            if cmd_base in cls._DELETE_CMDS:
                removes_entries = True
                evidence.removals.update(
                    cls._resolve_file_path(command_cwd, arg) for arg in cls._transfer_operands(args)
                )
            filter_args = None
            if not git_command and not windows_paths and (piped or len(targets) > start_targets):
                from chrys.service.mutations.prover import filter_operands

                filter_args = filter_operands(cmd_base, args)
            if (cmd_base == "rm" or filter_args) and not git_command and not windows_paths:
                masks = cls._glob_masks(segment, args)
                if filter_args:
                    # Input observations survive pipelines. They provide no
                    # evidence about which process wrote the final output.
                    operands = filter_args
                    masks = masks[-len(operands) :]
                    evidence.input_paths.update(
                        cls._resolve_file_path(command_cwd, arg)
                        for arg, mask in zip(operands, masks, strict=True)
                        if not glob.has_magic(mask) and not any(c in arg for c in "$`{}")
                    )
                else:
                    operands, masks = cls._transfer_operands(args), cls._transfer_operands(masks)
                for arg, mask in zip(operands, masks, strict=True):
                    # Only removals require a literal parent. Input hints never authorize writes.
                    parent, leaf = os.path.split(arg)
                    if (
                        (filter_args or (removal_chain and cmd_name == "rm" and segment_text == segment))
                        and not truncated
                        and arg == mask
                        and (glob.has_magic(leaf) or glob.has_magic(parent))
                        and (filter_args or not glob.has_magic(parent))
                        and not any(c in arg for c in "$`{}[")
                        and "**" not in arg
                    ):
                        patterns = evidence.filter_globs if filter_args else evidence.removal_globs
                        patterns.add(cls._resolve_file_path(command_cwd, arg))
                    if not filter_args and transfers and os.path.basename(mask) == "*":
                        evidence.removed_children.add(os.path.realpath(os.path.join(command_cwd, os.path.dirname(arg))))

            start = len(transfers)
            operand_start = len(targets)
            powershell_targets = cls._detect_from_powershell(powershell_tokens, resolve_cwd, transfers)
            if powershell_targets is not None:
                targets.extend(powershell_targets)
            else:
                targets.extend(
                    cls._detect_from_command(cmd_base, args, command_cwd, transfers, None if windows_paths else segment)
                )
            if cmd_base in {"touch", "chmod", "chown", "chgrp"} and len(segments) == 1:
                evidence.metadata.update(p for p, _ in targets[operand_start:])
            # A compound command can lose its literal proof after a transfer.
            # Keep explicit empty creations separate from possible scan targets.
            if (
                (explicit or simple_touch_list)
                and segment == segment_text
                and cmd_name in ("touch", "/usr/bin/touch", "/bin/touch")
                and (operands := _touch_operands(args))
            ):
                # The potential time operand remains a scan target, never creation evidence.
                first_file = operand_start + 1 if touch_has_time_operand(operands) else operand_start
                note_empty_outputs(first_file, command_cwd)
            if cmd_base in cls._DELETE_CMDS or cmd_base in cls._MOVE_CMDS or cmd_base == "rmdir":
                # Globs and directory operations can invalidate several earlier
                # names. Carry only a directly moved temporary file forward.
                prior = evidence.empty_outputs
                evidence.empty_outputs = {}
                if (
                    explicit
                    and segment == segment_text
                    and len(active) == 1
                    and cmd_name == "mv"
                    and (len(args) == 2 or (len(args) == 3 and args[0] == "--"))
                    and len(transfers) == start + 1
                ):
                    move = transfers[start]
                    source = prior.get(move.source)
                    if source and source.candidates == {move.source} and not move.pattern:
                        destinations = [p for p, op in targets[operand_start:] if op is MutationOp.MOVE]
                        dest = destinations[-1]
                        evidence.empty_outputs[dest] = EmptyOutput(
                            source.cwds | {command_cwd}, {dest}, source.enclosing
                        )
            # Classify by role before resolving relative and absolute names.
            baseline = {path for path, _ in targets[start_targets:operand_start]}
            if len(transfers) == start:
                baseline.update(path for path, _ in targets[operand_start:])
            elif not git_command and direct:
                files = [arg for arg in raw_args if not arg.startswith("-")]
                if len(files) >= 2:
                    src, dst = (os.path.normpath(os.path.join(initial[0], f)) for f in files[-2:])
                    if transfers[-1].move:
                        baseline.add(src)
                    baseline.update((dst, os.path.join(dst, os.path.basename(src))))
            if not direct:
                baseline.clear()
            if command_cwd != initial[0]:
                baseline.intersection_update(os.path.normpath(arg) for arg in args if os.path.isabs(arg))
            evidence.direct_targets.update(baseline)
            # A later source can cross a new or replaced link, even
            # when the shell removes it before the after-scan.
            if links:
                for i in range(start, len(transfers)):
                    item = transfers[i]
                    source = Path(landing_key(item.source))
                    # A copy can dereference the final link itself (cp -L).
                    directory = source.parent if item.move else source
                    if (
                        (item.pattern and glob.has_magic(str(directory)))
                        or crosses_link(directory)
                        or crosses_link(Path(landing_key(os.path.realpath(directory))))
                    ):
                        hint = None
                        alias = source if item.contents else source.parent
                        parents = links.get(alias)
                        if parents and len(parents) == 1 and not os.path.lexists(alias):
                            parent = next(iter(parents))
                            if item.contents or item.pattern:
                                hint = str(parent)
                            elif item.move:
                                hint = str(parent / Path(item.source).name)
                        item = transfers[i] = item._replace(may_redirect=True, source_hint=hint)
                    # Extra routes only constrain rollback. They never authorize
                    # scanning or writing an inferred destination.
                    dst = Path(item.destination)
                    for parent in (dst, *dst.parents):
                        for target in links.get(Path(landing_key(str(parent))), ()):
                            transfers.append(
                                item._replace(destination=str(target / dst.relative_to(parent)), may_redirect=True)
                            )
            # Match the final transfers, including any link redirects above.
            if cmd_base == "cp":
                options = args[: args.index("--")] if "--" in args else args
                recursive = any(a in ("--archive", "--recursive") or re.match(r"^-[^-]*[aRr]", a) for a in options)
                # The last link option wins, including in nonrecursive copies.
                follow = "P" if recursive else "L"
                for option in options:
                    if option in ("--archive", "--no-dereference", "--dereference"):
                        follow = "L" if option == "--dereference" else "P"
                    elif re.match(r"^-[^-]", option):
                        for flag in option[1:]:
                            if flag in "HLPad":
                                follow = "P" if flag in "ad" else flag
                if recursive:
                    for item in transfers[start:]:
                        if not (item.contents or follow in "HL"):
                            evidence.recursive_copies.setdefault(item, False)
                            continue
                        evidence.recursive_copies[item] = True
                        if follow == "L":
                            evidence.dereference_copies.add(item)
                        if item.pattern:
                            continue
                        referents = links.get(Path(landing_key(item.source)))
                        if referents and len(referents) == 1 and not os.path.lexists(item.source):
                            alias = str(next(iter(referents)))
                        elif not item.contents and os.path.islink(item.source):
                            alias = item.source
                        else:
                            continue
                        evidence.recursive_aliases[alias] = follow == "L" or evidence.recursive_aliases.get(
                            alias, False
                        )
                if follow in "HL":
                    evidence.followed_copies.update(transfers[start:])
                if recursive or follow == "P":
                    evidence.link_copies.update(transfers[start:])
            return location

        # Carry both exit possibilities until the next operator selects
        # them. A skipped cd cannot change the shell's directory.
        initial: _Location = (cwd or os.getcwd(), None)

        truncated = False

        def bounded(locations: list[_Location]) -> list[_Location]:
            nonlocal truncated
            unique = list(dict.fromkeys(locations))
            if len(unique) <= 8:
                return unique
            truncated = True
            return [*unique[:7], initial]

        quoted = _WINDOWS_QUOTED if windows_paths else _QUOTED
        success = failure = [initial]
        previous = ""
        subshells: list[_Subshell] = []
        # Only a successful trailing && chain establishes completion. Earlier
        # commands can fail silently, so keep only plain lists of local touches.
        simple_touch_list = all(
            op in (";", "\n", "") and re.fullmatch(r"\s*touch(?:\s+[\w.][\w.-]*)+\s*", part) for part, op in segments
        )
        final_start = len(segments) - 1
        while final_start > 0 and segments[final_start - 1][1] == "&&":
            final_start -= 1
        for index, (segment, operator) in enumerate(segments):
            if previous == "&&":
                active = success
            elif previous == "||":
                active = failure
            else:
                active = bounded(success + failure)
            segment = segment.strip()
            # A subshell inherits the current directory, but not branches
            # that skipped it. Restore those at the matching close.
            while segment.startswith("(") and not segment.startswith("(("):
                # A prior operation could itself have installed the outer
                # redirect target (e.g. a link to a directory). Seeing that
                # entry would not establish that the group ever ran.
                if directories_may_change:
                    control_known = False
                subshells.append(_Subshell(active, success, failure, previous, set()))
                success = failure = active
                previous = ""
                segment = segment[1:].lstrip()
            ends: list[int] = []
            if subshells:
                depth = 0
                for match in re.finditer(rf"{quoted}|(?P<paren>[()])", segment):
                    if match["paren"] == "(":
                        depth += 1
                    elif match["paren"] == ")":
                        if depth:
                            depth -= 1
                        else:
                            ends.append(match.start())
                            if len(ends) == len(subshells):
                                break
            body = segment[: ends[0]].rstrip() if ends else segment
            empty_operands: dict[int, EmptyOutput] = {}
            explicit = (
                control_known
                and not subshells
                and index >= final_start
                and previous != "||"
                and not glob.has_magic(body)
                and "~" not in body
            )
            changed = [inspect(body, location, piped=operator == "|") for location in active]
            for i, end in enumerate(ends):
                active, success, failure, previous, nested = subshells.pop()
                changed = active
                redirects = segment[end + 1 : ends[i + 1] if i + 1 < len(ends) else None]
                empty_operands = {}
                simple_output = (
                    control_known
                    and previous not in ("&&", "||")
                    and not any(s.previous in ("&&", "||") for s in subshells)
                    and single_redirect(redirects)
                    and "/" not in redirects
                )
                # A later success can mask a failed open in a read-only cwd.
                # An empty file in another candidate is then ambiguous.
                if simple_output and index < final_start and len(active) > 1:
                    simple_output = all(os.access(directory, os.W_OK | os.X_OK) for directory, _ in active)
                for outer, _ in active:
                    start = len(targets)
                    redirects_for(redirects, outer)
                    if simple_output and len(targets) > start and group_keeps_output(targets[start][0]):
                        note_empty_outputs(start, outer)
                # The outer redirection opens before anything inside runs.
                # Require a single observable landing or drop the inner claims.
                if nested and redirects.strip():
                    guard = empty_operands.get(0)
                    for path in nested:
                        if guard is None or len(guard.candidates) != 1:
                            evidence.empty_outputs.pop(path, None)
                        elif path in evidence.empty_outputs:
                            evidence.empty_outputs[path].enclosing.update(guard.candidates)
                if subshells:
                    subshells[-1].outputs.update(nested)
            if operator in ("|", "&") or previous == "|":
                changed = active
            success = bounded(changed + (success if previous == "||" else []))
            failure = bounded(active + (failure if previous == "&&" else []))
            previous = operator

        if not control_known or truncated:
            evidence.empty_outputs.clear()
        if hardlinks and not removes_entries:
            transfers = [item for i, item in enumerate(transfers) if i not in hardlinks]
        return targets, transfers, truncated

    @classmethod
    def _detect_from_powershell(
        cls, tokens: list[str], cwd: str, transfers: list[ShellTransfer]
    ) -> list[tuple[str, MutationOp]] | None:
        """Extract targets from PowerShell file-writing cmdlets.

        The generic POSIX token parse corrupts unquoted Windows paths such
        as ``D:\\repo\\file.txt`` because backslash is an escape there.
        This PowerShell-specific pass uses ``shlex``'s non-POSIX mode for
        cmdlets whose names identify the command as PowerShell.
        """
        if not tokens:
            return None

        tokens = cls._drop_powershell_call_operator(tokens)
        if not tokens:
            return None

        cmd = os.path.basename(tokens[0]).lower()
        if cmd not in cls._POWERSHELL_CMDS:
            return None

        args = tokens[1:]
        if cmd in cls._POWERSHELL_CONTENT_CMDS:
            return cls._detect_powershell_content_targets(args, cwd)
        if cmd in cls._POWERSHELL_DELETE_CMDS:
            paths = cls._powershell_named_values(args, cls._POWERSHELL_PATH_PARAMS)
            if not paths:
                paths = cls._powershell_positional_args(args, cls._POWERSHELL_VALUE_PARAMS)
            return cls._powershell_path_targets(paths, cwd, MutationOp.DELETE)
        if cmd in cls._POWERSHELL_MOVE_CMDS or cmd in cls._POWERSHELL_COPY_CMDS:
            return cls._detect_powershell_transfer_targets(args, cwd, cmd in cls._POWERSHELL_MOVE_CMDS, transfers)
        if cmd in cls._POWERSHELL_CREATE_CMDS:
            return cls._detect_powershell_create_targets(args, cwd)
        return []

    @classmethod
    def _drop_powershell_call_operator(cls, tokens: list[str]) -> list[str]:
        """Remove a leading PowerShell call operator from parsed tokens."""
        first = tokens[0]
        if first == "&":
            return tokens[1:]
        if first.startswith("&") and len(first) > 1:
            return [cls._strip_powershell_quotes(first[1:]), *tokens[1:]]
        return tokens

    @classmethod
    def _detect_powershell_content_targets(cls, args: list[str], cwd: str) -> list[tuple[str, MutationOp]]:
        """Extract targets from Set-Content/Add-Content/Out-File."""
        paths = cls._powershell_named_values(args, cls._POWERSHELL_PATH_PARAMS)
        if not paths:
            paths = cls._powershell_positional_args(args, cls._POWERSHELL_VALUE_PARAMS)[:1]
        return cls._powershell_path_targets(paths, cwd, MutationOp.MODIFY)

    @classmethod
    def _detect_powershell_transfer_targets(
        cls, args: list[str], cwd: str, move: bool, transfers: list[ShellTransfer]
    ) -> list[tuple[str, MutationOp]]:
        """Extract transfer evidence and independent scan targets."""
        src_paths = cls._powershell_named_values(args, cls._POWERSHELL_PATH_PARAMS)
        dst_paths = cls._powershell_named_values(args, cls._POWERSHELL_DESTINATION_PARAMS)
        positionals = cls._powershell_positional_args(args, cls._POWERSHELL_VALUE_PARAMS)
        src_raw, dst_raw = cls._powershell_source_destination(src_paths, dst_paths, positionals)
        if not dst_raw:
            return []
        if not src_raw:
            # A pipeline can supply the source. Observe the destination
            # without claiming that any particular file was transferred.
            return cls._powershell_path_targets([dst_raw], cwd, MutationOp.CREATE)
        dst = cls._resolve_shell_path(cwd, dst_raw)
        src = cls._resolve_shell_path(cwd, src_raw)
        literal = any(cls._powershell_param(arg)[0] == "-literalpath" for arg in args)
        return cls._transfer_targets(src, dst, dst_raw, move, transfers, not literal and glob.has_magic(src_raw))

    @classmethod
    def _detect_powershell_create_targets(cls, args: list[str], cwd: str) -> list[tuple[str, MutationOp]]:
        """Extract targets from New-Item."""
        paths = cls._powershell_named_values(args, cls._POWERSHELL_PATH_PARAMS)
        names = cls._powershell_named_values(args, cls._POWERSHELL_NAME_PARAMS)
        if paths and names:
            paths = [os.path.join(path, name) for path in paths for name in names if path and name]
        if not paths:
            paths = names[:1] or cls._powershell_positional_args(args, cls._POWERSHELL_VALUE_PARAMS)[:1]
        return cls._powershell_path_targets(paths, cwd, MutationOp.CREATE)

    @staticmethod
    def _powershell_source_destination(
        src_paths: list[str],
        dst_paths: list[str],
        positionals: list[str],
    ) -> tuple[str, str]:
        """Resolve PowerShell source/destination from named and positional args."""
        src_raw = src_paths[0] if src_paths else positionals[0] if positionals else ""
        if dst_paths:
            dst_raw = dst_paths[0]
        elif src_paths:
            dst_raw = positionals[0] if positionals else ""
        else:
            dst_raw = positionals[1] if len(positionals) >= 2 else ""
        return src_raw, dst_raw

    @classmethod
    def _powershell_named_values(cls, args: list[str], param_names: frozenset[str]) -> list[str]:
        """Return values supplied to the named PowerShell parameters."""
        values: list[str] = []
        i = 0
        while i < len(args):
            token = args[i]
            param, inline_value = cls._powershell_param(token)
            if param in param_names:
                if inline_value is not None:
                    values.append(inline_value)
                elif i + 1 < len(args) and not cls._looks_like_powershell_param(args[i + 1]):
                    values.append(args[i + 1])
                    i += 1
            i += 1
        return values

    @classmethod
    def _powershell_positional_args(cls, args: list[str], value_params: frozenset[str]) -> list[str]:
        """Return positional args, skipping values of known value-taking params."""
        consuming_params = (
            value_params
            | cls._POWERSHELL_PATH_PARAMS
            | cls._POWERSHELL_DESTINATION_PARAMS
            | cls._POWERSHELL_NAME_PARAMS
        )
        positionals: list[str] = []
        i = 0
        while i < len(args):
            token = args[i]
            param, inline_value = cls._powershell_param(token)
            if param:
                if (
                    inline_value is None
                    and param in consuming_params
                    and i + 1 < len(args)
                    and not cls._looks_like_powershell_param(args[i + 1])
                ):
                    i += 1
                i += 1
                continue
            positionals.append(token)
            i += 1
        return positionals

    @classmethod
    def _powershell_path_targets(cls, paths: list[str], cwd: str, op: MutationOp) -> list[tuple[str, MutationOp]]:
        """Resolve non-empty PowerShell path tokens to mutation targets."""
        return [(cls._resolve_shell_path(cwd, path), op) for path in paths if path]

    @staticmethod
    def _resolve_shell_path(cwd: str, path: str) -> str:
        """Resolve a parsed shell path relative to the command cwd."""
        return os.path.normpath(os.path.join(cwd, path))

    @staticmethod
    def _resolve_file_path(cwd: str, path: str) -> str:
        """Resolve a file operand without lexically collapsing '..' across symlinks."""
        joined = os.path.join(cwd, path)
        if ".." not in Path(joined).parts:
            return os.path.normpath(joined)
        stripped = joined.rstrip(os.sep)
        if os.sep != "/":
            stripped = stripped.rstrip("/")
        parent, name = os.path.split(stripped)
        if name in ("", ".", ".."):
            return os.path.realpath(joined)
        try:
            return os.path.join(os.path.realpath(parent), name)
        except OSError, ValueError:
            return os.path.normpath(joined)

    @staticmethod
    def _strip_powershell_quotes(token: str) -> str:
        """Remove one layer of PowerShell-style single/double quotes."""
        if len(token) >= 2 and token[0] == token[-1] and token[0] in {"'", '"'}:
            return token[1:-1]
        return token

    @staticmethod
    def _looks_like_powershell_param(token: str) -> bool:
        return token.startswith("-") and len(token) > 1

    @classmethod
    def _powershell_param(cls, token: str) -> tuple[str, str | None]:
        """Split a PowerShell parameter token into name and inline value."""
        if not cls._looks_like_powershell_param(token):
            return "", None
        for sep in (":", "="):
            name, found, value = token.partition(sep)
            if found:
                return name.lower(), cls._strip_powershell_quotes(value)
        return token.lower(), None

    @classmethod
    def _detect_from_command(
        cls,
        cmd: str,
        args: list[str],
        cwd: str,
        transfers: list[ShellTransfer],
        posix_segment: str | None,
    ) -> list[tuple[str, MutationOp]]:
        """Extract mutation targets from a parsed command + args."""
        results: list[tuple[str, MutationOp]] = []
        # Empty operands (e.g. the BSD sed -i '' suffix) never name the cwd.
        file_args = [a for a in args if a and not a.startswith("-")]

        if cmd in cls._DELETE_CMDS:
            results.extend((cls._resolve_file_path(cwd, f), MutationOp.DELETE) for f in cls._transfer_operands(args))

        elif cmd in cls._MOVE_CMDS or cmd in cls._COPY_CMDS:
            file_args = cls._transfer_operands(args)
            if len(file_args) < 2:
                return []
            dst = cls._resolve_file_path(cwd, file_args[-1])
            dst_raw = file_args[-1]
            masks = cls._transfer_operands(cls._glob_masks(posix_segment, args))
            for argument, mask in zip(file_args[:-1], masks[:-1], strict=True):
                pattern = glob.has_magic(mask)
                if pattern and argument != mask:
                    argument = "".join(glob.escape(c) if c != m else c for c, m in zip(argument, mask, strict=True))
                move = cmd in cls._MOVE_CMDS
                src = os.path.join(cwd, argument)
                contents = not move and (
                    os.path.basename(src.rstrip(os.sep + "/")) == "."
                    or (get_platform().is_macos and src.endswith(os.sep))
                )
                resolved_src = os.path.normpath(src) if pattern else cls._resolve_file_path(cwd, argument)
                results.extend(cls._transfer_targets(resolved_src, dst, dst_raw, move, transfers, pattern, contents))
            return list(dict.fromkeys(results))

        elif cmd in cls._CREATE_CMDS:
            if cmd == "touch":
                file_args = _touch_operands(args) or file_args
            results.extend((cls._resolve_file_path(cwd, f), MutationOp.CREATE) for f in file_args)

        elif cmd in cls._MODIFY_CMDS:
            results.extend((cls._resolve_file_path(cwd, f), MutationOp.MODIFY) for f in file_args)

        return results

    @staticmethod
    def _glob_masks(segment: str | None, args: list[str]) -> list[str]:
        # shlex removes quoting. Mask only quoted metacharacters in
        # a parallel parse so mixed words retain their active globs.
        if segment and args and glob.has_magic(segment):
            masked = re.sub(_QUOTED, lambda m: re.sub(r"[*?[]", "_", m[0]), segment)
            with contextlib.suppress(ValueError):
                return shlex.split(masked)[-len(args) :]
        return args

    @staticmethod
    def _transfer_operands(args: list[str]) -> list[str]:
        """Normalize mv/cp target-directory syntax to sources followed by destination."""
        operands = []
        directory = None
        tokens = iter(args)
        for token in tokens:
            if token == "--":
                operands.extend(tokens)
                break
            if token in ("--target-directory", "--suffix"):
                value = next(tokens, None)
                if token == "--target-directory":
                    directory = value
            elif token.startswith("--target-directory="):
                directory = token.partition("=")[2]
            elif len(token) > 1 and token.startswith("-") and not token.startswith("--"):
                # A value-taking option consumes the rest of its cluster
                # or the next token. A suffix can itself contain "t".
                for index, flag in enumerate(token[1:], 1):
                    if flag in ("t", "S"):
                        value = token[index + 1 :] or next(tokens, None)
                        if flag == "t":
                            directory = value
                        break
            elif token == "-" or not token.startswith("-"):
                operands.append(token)
        if directory:
            operands.append(os.path.join(directory, ""))
        return operands

    @classmethod
    def _transfer_targets(
        cls,
        src: str,
        dst: str,
        dst_raw: str,
        move: bool,
        transfers: list[ShellTransfer],
        pattern: bool,
        contents: bool = False,
    ) -> list[tuple[str, MutationOp]]:
        destination_op = MutationOp.MOVE if move else MutationOp.CREATE
        results = [(dst, destination_op)]
        if move and not pattern:
            results.append((src, MutationOp.DELETE))
        transfers.append(ShellTransfer(src, dst, pattern, move, contents))
        if not pattern and not contents and (dst_raw.endswith(("/", os.sep)) or os.path.isdir(dst)):
            # Back up the existing child before overwriting it.
            inner = os.path.normpath(os.path.join(dst, os.path.basename(src)))
            if inner != dst:
                results.append((inner, destination_op))
        return results

    @staticmethod
    def _strip_redirects(
        segment: str,
        cwd: str,
        targets: list[tuple[str, MutationOp]],
        windows_paths: bool,
        input_paths: set[str],
    ) -> str:
        """Keep output targets but never feed a redirect to mv/cp as an operand."""
        if ">" not in segment and "<" not in segment:
            return segment

        def replace(match: re.Match[str]) -> str:
            raw = match["target"]
            if raw is None:
                return match[0]  # Quoted or escaped text
            op = match["op"]
            if not raw.startswith("&"):
                try:
                    # A PowerShell path uses backslashes as separators.
                    filename = (
                        ShellMutationDetector._strip_powershell_quotes(raw)
                        if windows_paths or re.match(r"""^["']?(?:[A-Za-z]:\\|\\\\)""", raw)
                        else shlex.split(raw)[0]
                    )
                except ValueError, IndexError:
                    filename = raw
                if op.endswith("<>"):
                    if filename:
                        targets.append((ShellMutationDetector._resolve_file_path(cwd, filename), MutationOp.MODIFY))
                    return " "
                if "<" in op:
                    # A redirected input may expose an edit to an earlier
                    # file-tool output. Never treat it as a writer.
                    if not windows_paths and op in ("<", "0<") and filename and not glob.has_magic(filename):
                        input_paths.add(ShellMutationDetector._resolve_file_path(cwd, filename))
                    return " "
                # Bash also uses >& for a file when redirecting both output streams.
                if op.endswith(">&") and (
                    windows_paths or op not in (">&", "1>&") or re.fullmatch(r"[0-9]+-?|-", filename)
                ):
                    return " "
                if filename:
                    targets.append((ShellMutationDetector._resolve_file_path(cwd, filename), MutationOp.MODIFY))
            return " "

        quoted = _WINDOWS_QUOTED if windows_paths else _QUOTED
        return re.sub(
            rf"""{quoted}|(?P<op>(?:(?<!\S)(?:\d+|&))?(?:<>|>[>|&]?|<{{1,3}}))\s*(?P<target>(?:{quoted}|[^\s<>'"\\])+)""",
            replace,
            segment,
        )
