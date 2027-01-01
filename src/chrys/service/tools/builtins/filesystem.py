# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Workspace tools — read_file, write_file, edit_file.

Approval for ``write_file`` and ``edit_file`` is handled by
``ApprovalMiddleware`` (a ``FunctionMiddleware``); the tool layer itself never
pauses for approval.

Shell execution tools are in shell.py as instance tools.
"""

from __future__ import annotations

import codecs
import contextlib
import logging
import os
import secrets
import stat
import sys
import tempfile
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Any

from pydantic import Field

from chrys.foundation.errors import format_exception_log_summary
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import (
    publish_file_no_replace,
    replace_with_retry,
    secure_open_regular_binary,
    surrogate_safe_text,
    unlink_with_retry,
)
from chrys.foundation.platform.paths import resolve_existing_path, resolve_workspace_path
from chrys.foundation.text.images import MAX_IMAGE_BYTES, ImageProcessingError, load_image_file
from chrys.foundation.text.lines import iter_line_spans, normalize_line_endings, split_lines
from chrys.kernel import Content, FunctionTool
from chrys.service.mutations.coordination import landing_key
from chrys.service.mutations.pipeline import observe_publication
from chrys.service.tools.approval_targets import (
    ApprovedTargets,
    approved_create_only,
    approved_tmp_file,
    approved_write_path,
    check_approved_overwrite,
    file_write_target,
)
from chrys.service.tools.kinds import KIND_FILESYSTEM_READ, KIND_FILESYSTEM_WRITE, tool
from chrys.service.tools.result_metadata import tool_error
from chrys.service.tools.session_artifacts import (
    is_document_artifact_handle,
    resolve_document_image_artifact_handle,
    resolve_document_markdown_artifact_handle,
    resolve_tool_session_dir,
)
from chrys.service.tools.session_tmp import SessionTmpFile, session_tmp_candidate, session_tmp_root
from chrys.service.tools.workspace_paths import missing_base_cwd_error

if TYPE_CHECKING:
    from typing import BinaryIO

    from chrys.foundation.models.session_env import SessionEnvironment
    from chrys.foundation.text.encoding import DetectionResult

logger = logging.getLogger(__name__)

_DEFAULT_MAX_TOKENS = 10000
_DEFAULT_READ_OFFSET = 1
_DEFAULT_READ_LIMIT = 2000
_MAX_LINE_DISPLAY_CHARS = 2048
_NEW_FILE_MODE = 0o644
_NEW_EXECUTABLE_FILE_MODE = 0o755
_ATOMIC_TEMP_CREATE_ATTEMPTS = 100
_SHELL_SCRIPT_EXTENSIONS = frozenset({".sh", ".bash", ".zsh", ".fish", ".ksh", ".csh", ".tcsh", ".command"})

# Runtime Annotated aliases keep the schema flat and expose int to argument validation.
_ReadMaxTokens = Annotated[
    int,
    Field(
        ge=1,
        description=(
            f"Optional token budget for file content, estimated by iCode. Defaults to {_DEFAULT_MAX_TOKENS}. "
            "Takes priority over limit: content is truncated when this budget is reached, even with fewer lines."
        ),
    ),
]
_ReadOffset = Annotated[
    int,
    Field(
        ge=1,
        description=f"Line number to start reading from (1-indexed). Defaults to {_DEFAULT_READ_OFFSET}.",
    ),
]
_ReadLimit = Annotated[
    int,
    Field(
        ge=1,
        description=(
            f"Optional maximum number of lines to read. Defaults to {_DEFAULT_READ_LIMIT}; "
            "max_tokens may truncate earlier. Use 1 to read a long line in full, within max_tokens."
        ),
    ),
]


@dataclass(slots=True)
class FileToolPreviewError:
    """A deterministic file-tool failure discovered before execution."""

    kind: str
    message: str
    resolved_path: str = ""


@dataclass(slots=True)
class WriteFilePlan:
    """Prepared write_file operation with final in-memory content."""

    resolved_path: str
    write_content: str
    display_content: str
    before_display_content: str = ""
    overwrites_existing: bool = False
    create_only: bool = False
    content_only_reason: str = ""
    source_bytes: bytes | None = field(default=None, repr=False)


@dataclass(slots=True)
class EditFilePlan:
    """Prepared edit_file operation with before/after preview and write data."""

    resolved_path: str
    encoding: str
    decode_errors: str
    before_text: str
    after_text: str
    write_content: str
    replacements: int
    snippet: str
    source_bytes: bytes = field(repr=False)


def _new_posix_file_mode(path: str, content: str) -> int:
    extension = os.path.splitext(path)[1].lower()
    if content.startswith("#!") or extension in _SHELL_SCRIPT_EXTENSIONS:
        return _NEW_EXECUTABLE_FILE_MODE
    return _NEW_FILE_MODE


def _posix_write_mode(path: str, content: str) -> tuple[int, bool]:
    """Return requested rwx mode and whether it must exactly match an existing file."""
    try:
        # Preserve existing user/group/other rwx bits. Special bits are
        # deliberately cleared when replacing file contents.
        return stat.S_IMODE(os.stat(path).st_mode) & 0o777, True
    except OSError:
        # A dangling, looping, or inaccessible symlink was replaceable before
        # mode preservation was added. Treat every stat failure as a new-file
        # replacement and let the actual temp creation/replace report any real
        # parent-directory failure.
        return _new_posix_file_mode(path, content), False


def _open_posix_atomic_temp(parent: str, mode: int) -> tuple[int, str]:
    """Securely create a same-directory temp file with *mode* filtered by umask."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    for _ in range(_ATOMIC_TEMP_CREATE_ATTEMPTS):
        tmp_path = os.path.join(parent, f".chrys-{secrets.token_hex(12)}.tmp")
        try:
            # Unlike tempfile.mkstemp's fixed 0600, os.open applies the
            # process umask to the requested new-file mode without reading or
            # mutating that process-global setting.
            return os.open(tmp_path, flags, mode), tmp_path
        except FileExistsError:
            continue
    raise FileExistsError("failed to allocate a unique atomic-write temporary file")


def _cleanup_write_temp(path: str) -> None:
    """Cleanup must not change a successful publication or mask a write error."""
    for attempt in range(2):
        try:
            unlink_with_retry(path)
            return
        except FileNotFoundError:
            return  # An exclusive rename consumed the source.
        except OSError as exc:
            if attempt:
                logger.warning("Could not remove temporary file after write (%s)", format_exception_log_summary(exc))


def _open_write_source(path: str) -> contextlib.AbstractContextManager[BinaryIO]:
    """A draining writer must not wait for a named pipe to acquire a peer."""
    if tmp := approved_tmp_file():
        if str(tmp.path) != path and str(tmp.path) != file_write_target(path).path:
            raise ValueError("Session temporary file changed after approval.")
        return tmp.open()
    # A final symlink is read through its referent, but replaced at the entry.
    return secure_open_regular_binary(Path(path).resolve(strict=True))


def _atomic_write(
    path: str,
    content: str,
    encoding: str = "utf-8",
    errors: str = "strict",
    *,
    expected: bytes | None = None,
    create_only: bool = False,
) -> None:
    """Flush a same-directory temporary file, then publish it under the approved write policy."""
    path = approved_write_path(path)
    parent = os.path.dirname(path) or "."
    platform = get_platform()
    target_mode: int | None = None
    preserve_existing_mode = False
    if not platform.is_windows:
        target_mode, preserve_existing_mode = _posix_write_mode(path, content)

    def check_source(destination: str) -> None:
        if expected is None:
            return
        with _open_write_source(destination) as source:
            current = source.read(len(expected) + 1)
        if current != expected:
            raise OSError("File changed during editing. Read it again before retrying.")

    if tmp := approved_tmp_file():
        check_source(path)
        tmp.write(content.encode(encoding, errors), executable=bool(target_mode and target_mode & stat.S_IXUSR))
        return
    fd = None
    tmp_path = ""
    try:
        if platform.is_windows:
            fd, tmp_path = tempfile.mkstemp(dir=parent, suffix=".tmp")
        else:
            if target_mode is None:
                raise RuntimeError("A POSIX atomic write requires a target file mode.")
            fd, tmp_path = _open_posix_atomic_temp(parent, target_mode)
        with os.fdopen(fd, "w", encoding=encoding, errors=errors, newline="") as f:
            fd = None  # os.fdopen takes ownership of the fd
            f.write(content)
            f.flush()
            if preserve_existing_mode:
                # Existing modes override umask and must be restored exactly.
                # This must run while fdopen still owns an open descriptor.
                if target_mode is None:
                    raise RuntimeError("A POSIX atomic write requires a target file mode.")
                os.fchmod(f.fileno(), target_mode)
            os.fsync(f.fileno())
        destination = approved_write_path(path)
        with observe_publication(destination):
            if create_only or approved_create_only():
                # A concurrent creator must never turn a create approval into an overwrite.
                publish_file_no_replace(Path(tmp_path), Path(destination))
            else:
                replace_with_retry(tmp_path, destination, before_write=lambda: check_source(destination))
                tmp_path = ""
    finally:
        if fd is not None:
            os.close(fd)
        if tmp_path:
            _cleanup_write_temp(tmp_path)


def _bom_multibyte_encoding(raw: bytes) -> str | None:
    """Return a UTF-16/UTF-32 codec name when *raw* starts with a matching BOM."""
    if raw[:4] in (codecs.BOM_UTF32_LE, codecs.BOM_UTF32_BE):
        return "utf-32"
    if raw[:2] in (codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE):
        return "utf-16"
    return None


def _normalized_multibyte_encoding(encoding: str | None) -> str | None:
    """Return the canonical UTF-16/UTF-32 codec name for *encoding*, if any."""
    if not encoding:
        return None
    try:
        canonical = codecs.lookup(encoding).name
    except LookupError:
        return None
    if canonical in ("utf-16", "utf-16-le", "utf-16-be", "utf-32", "utf-32-le", "utf-32-be"):
        return canonical
    return None


def _opposite_endian_encoding(encoding: str) -> str | None:
    """Return the opposite-endianness UTF-16/UTF-32 codec name."""
    if encoding == "utf-16-le":
        return "utf-16-be"
    if encoding == "utf-16-be":
        return "utf-16-le"
    if encoding == "utf-32-le":
        return "utf-32-be"
    if encoding == "utf-32-be":
        return "utf-32-le"
    if encoding == "utf-16":
        return "utf-16-be" if sys.byteorder == "little" else "utf-16-le"
    if encoding == "utf-32":
        return "utf-32-be" if sys.byteorder == "little" else "utf-32-le"
    return None


def _count_text_eols(text: str) -> tuple[int, int, int]:
    crlf = text.count("\r\n")
    cr = text.count("\r") - crlf  # standalone \r only
    lf = text.count("\n") - crlf  # standalone \n only
    return crlf, cr, lf


def _count_byte_eols(raw: bytes) -> tuple[int, int, int]:
    crlf = raw.count(b"\r\n")
    cr = raw.count(b"\r") - crlf  # standalone \r only
    lf = raw.count(b"\n") - crlf  # standalone \n only
    return crlf, cr, lf


def _select_eol(crlf: int, cr: int, lf: int) -> str | None:
    if crlf >= lf and crlf >= cr and crlf > 0:
        return "\r\n"
    if cr > lf and cr > 0:
        return "\r"
    if lf > 0:
        return "\n"
    return None


def _detect_line_ending(raw: bytes, path: str = "", *, encoding: str | None = None) -> str:
    """Detect the predominant line ending in raw file bytes.

    Decodes BOM-marked UTF-16/UTF-32 payloads deterministically, and decodes
    BOM-less UTF-16/UTF-32 guesses only when NUL bytes and code-unit alignment
    support multi-byte text (checking the opposite endianness when the guessed
    endianness finds no line endings). Without a BOM or NUL bytes, falls back
    to byte-level line-ending counts so statistical mis-guesses (such as short
    GBK/CP1252/CP932 text guessed as UTF-16-BE) preserve original endings.
    Falls back to ``_default_eol_for_new_file(path)`` when the file contains no
    line endings (e.g. single-line or empty files).
    """
    bom_encoding = _bom_multibyte_encoding(raw)
    if bom_encoding is not None:
        text = raw.decode(bom_encoding, errors="replace")
        return _select_eol(*_count_text_eols(text)) or _default_eol_for_new_file(path)

    guessed = _normalized_multibyte_encoding(encoding)
    if guessed is not None and b"\x00" in raw:
        unit_size = 4 if guessed.startswith("utf-32") else 2
        if len(raw) % unit_size == 0:
            text = raw.decode(guessed, errors="replace")
            if eol := _select_eol(*_count_text_eols(text)):
                return eol
            alt = _opposite_endian_encoding(guessed)
            if alt is not None:
                try:
                    alt_text = raw.decode(alt, errors="strict")
                except UnicodeDecodeError:
                    alt_text = None
                if alt_text is not None and (alt_eol := _select_eol(*_count_text_eols(alt_text))):
                    return alt_eol
            return _default_eol_for_new_file(path)

    return _select_eol(*_count_byte_eols(raw)) or _default_eol_for_new_file(path)


# File extensions that MUST use a specific line ending regardless of platform.
_FORCE_LF_EXTENSIONS = _SHELL_SCRIPT_EXTENSIONS | frozenset(
    {
        ".py",
        ".rb",
        ".pl",
        ".php",  # interpreters with shebang
        ".yml",
        ".yaml",  # YAML is LF-only by spec
    }
)
_FORCE_CRLF_EXTENSIONS = frozenset(
    {
        ".bat",
        ".cmd",  # Windows batch
    }
)


def _default_eol_for_new_file(path: str) -> str:
    """Choose the line ending for a newly created file.

    Priority:
    1. File extension overrides (e.g. .sh → LF, .bat → CRLF)
    2. Platform default (CRLF on Windows, LF elsewhere)
    """
    ext = os.path.splitext(path)[1].lower()
    if ext in _FORCE_LF_EXTENSIONS:
        return "\n"
    if ext in _FORCE_CRLF_EXTENSIONS:
        return "\r\n"
    return os.linesep


def _decode_write_preview_before_with_encoding(raw: bytes) -> tuple[str, str, str | None]:
    """Return display-safe existing content, preview reason, and detected encoding."""
    from chrys.foundation.text.encoding import EncodingDetector

    if EncodingDetector.looks_binary(raw):
        return "", f"content-only; existing binary file ({len(raw)} bytes) not shown", None

    detector = EncodingDetector()
    detection = detector.detect_from_bytes(raw)
    if detection.is_binary:
        return "", f"content-only; existing binary file ({len(raw)} bytes) not shown", None

    encoding = detection.encoding or "utf-8"
    normalized_encoding = encoding.lower().replace("_", "-")
    decode_errors = "replace" if normalized_encoding.startswith(("utf-16", "utf-32")) else "surrogateescape"
    try:
        before_text = raw.decode(encoding, errors=decode_errors)
    except LookupError, UnicodeDecodeError:
        return "", "content-only; existing file could not be decoded", None
    return _replace_surrogate_escapes(normalize_line_endings(before_text)), "", encoding


def decode_write_preview_before(raw: bytes) -> tuple[str, str]:
    """Return display-safe existing content for overwrite approval previews."""
    before_display_content, content_only_reason, _encoding = _decode_write_preview_before_with_encoding(raw)
    return before_display_content, content_only_reason


def plan_write_file(
    path: str,
    content: str,
    overwrite: bool = False,
    *,
    base_cwd: str | None = None,
    read_referent: str | None = None,
) -> WriteFilePlan | FileToolPreviewError:
    """Prepare a ``write_file`` operation without touching the destination."""
    if is_document_artifact_handle(path):
        return FileToolPreviewError(
            kind="read_only_handle",
            message=tool_error(
                "session_artifact_handle_is_read_only",
                "session document handles are read-only; use a regular filesystem path for write_file.",
                details={"path": path},
            ),
        )
    try:
        resolved = resolve_workspace_path(path, base_cwd=base_cwd)
        # The entry is still what the write replaces. A pinned referent supplies
        # the source data independently of what the final symlink points to now.
        # A new target must still be absent at publication. A dangling
        # symlink counts as an existing entry for explicit overwrites.
        create_only = not overwrite or not os.path.lexists(resolved)
        source = read_referent if read_referent is not None else resolved
        if os.path.isdir(source):
            return FileToolPreviewError(
                kind="directory",
                message=tool_error(
                    "path_is_directory",
                    f"path is a directory, not a file — {resolved}",
                    details={"path": path, "resolved_path": resolved},
                ),
                resolved_path=resolved,
            )
        if os.path.exists(source) and not overwrite:
            return FileToolPreviewError(
                kind="exists",
                message=tool_error(
                    "file_exists",
                    f"file already exists — {resolved}. Set overwrite=true to replace it.",
                    details={"path": path, "resolved_path": resolved},
                ),
                resolved_path=resolved,
            )

        before_display_content = ""
        content_only_reason = ""
        raw = None
        overwrites_existing = overwrite and os.path.isfile(source)
        # Determine line ending: preserve existing file's style, or pick a smart default.
        if overwrites_existing:
            with _open_write_source(source) as source_file:
                raw = source_file.read()
            before_display_content, content_only_reason, detected_encoding = _decode_write_preview_before_with_encoding(
                raw
            )
            eol = _detect_line_ending(raw, resolved, encoding=detected_encoding)
        else:
            eol = _default_eol_for_new_file(resolved)

        write_content = normalize_line_endings(content)
        if eol != "\n":
            write_content = write_content.replace("\n", eol)
        return WriteFilePlan(
            resolved_path=resolved,
            write_content=write_content,
            display_content=_replace_surrogate_escapes(write_content),
            before_display_content=before_display_content,
            overwrites_existing=overwrites_existing,
            create_only=create_only,
            source_bytes=raw,
            content_only_reason=content_only_reason,
        )
    except Exception as e:
        return FileToolPreviewError(
            kind="prepare_failed",
            message=tool_error("write_failed", f"failed to write file — {e}", details={"path": path}),
        )


def _detect_source(path: str, *, editing: bool = False) -> tuple[DetectionResult, bytes | None]:
    """Read edits and approved temporary files through the same handle used for detection."""
    from chrys.foundation.text.encoding import EncodingDetector

    detector = EncodingDetector()
    if editing or approved_tmp_file() is not None:
        with _open_write_source(path) as source:
            detection = detector.detect_stream(source)
            if detection.is_binary:
                return detection, None
            source.seek(0)
            return detection, source.read()
    return detector.detect_file(Path(path)), None


def _read_file_impl(
    path: str,
    max_tokens: int = _DEFAULT_MAX_TOKENS,
    offset: int = _DEFAULT_READ_OFFSET,
    limit: int = _DEFAULT_READ_LIMIT,
    *,
    base_cwd: str | None = None,
    session_dir: Path | None = None,
) -> str:

    from chrys.foundation.text.tokenizer import MIN_UNITS_PER_CHAR, TOKEN_UNITS_PER_TOKEN, MixedLanguageTokenizer

    if type(offset) is not int or offset < 1:
        return tool_error("invalid_offset", "offset must be an integer >= 1 (the first line is 1).")
    if type(limit) is not int or limit < 1:
        return tool_error("invalid_limit", "limit must be an integer >= 1 (the maximum number of lines to read).")
    if type(max_tokens) is not int or max_tokens < 1:
        return tool_error("invalid_max_tokens", "max_tokens must be an integer >= 1 (the file content token budget).")

    missing_base = missing_base_cwd_error(path, base_cwd)
    if missing_base is not None:
        return missing_base

    tokenizer = MixedLanguageTokenizer()
    effective_path = path

    try:
        try:
            artifact_path = resolve_document_markdown_artifact_handle(path, session_dir)
        except ValueError as e:
            return tool_error(
                "invalid_session_artifact_handle",
                f"invalid session artifact handle — {surrogate_safe_text(str(e))}",
                details={"path": path},
            )
        if artifact_path is None:
            resolved = resolve_existing_path(effective_path, base_cwd=base_cwd)
        else:
            effective_path = artifact_path
            # Handles name one exact session artifact.  Do not feed them back
            # into the user-path convenience resolver: its Unicode/whitespace
            # fallbacks may select a different sibling than the handle names.
            resolved = artifact_path if os.path.exists(artifact_path) else None
        if resolved is None:
            resolved = resolve_workspace_path(effective_path, base_cwd=base_cwd)
            return tool_error(
                "file_not_found",
                f"file not found — {surrogate_safe_text(resolved)}",
                details={"path": path, "resolved_path": resolved},
            )
        display_resolved = surrogate_safe_text(resolved)
        detection, raw = _detect_source(resolved)
        if detection.is_binary:
            return tool_error(
                "binary_file",
                f"file appears to be binary — {display_resolved}",
                details={"path": path, "resolved_path": resolved},
            )
        encoding = detection.encoding or "utf-8"
        if raw is None:
            with open(resolved, encoding=encoding, errors="replace") as f:
                content = f.read()
        else:
            content = normalize_line_endings(raw.decode(encoding, errors="replace"))

        lines, total_lines = iter_line_spans(content, offset - 1, limit)
        total_chars = len(content)

        # The default offset also admits an empty file.
        if offset > max(total_lines, 1):
            return tool_error(
                "invalid_offset",
                f"offset ({offset}) is beyond the end of the file ({total_lines} lines).",
                details={"offset": offset, "total_lines": total_lines},
            )
        header = f"File: {display_resolved} ({total_lines} lines, {total_chars} chars)\n"
        # Keep fractional estimates across lines instead of rounding each line.
        remaining_units = max_tokens * TOKEN_UNITS_PER_TOKEN - tokenizer.count_token_units(header)

        output_lines: list[str] = []
        truncation_position = ""
        truncated_line_chars = 0
        full_line_hint = ""
        last_line_num = offset - 1
        next_line = offset
        long_lines: list[tuple[int, int]] = []

        for i, (start, end) in enumerate(lines):
            line_num = offset + i
            original_length = end - start
            # A single-line read can recover a long line, within the token budget.
            char_truncated = limit != 1 and original_length > _MAX_LINE_DISPLAY_CHARS
            if char_truncated:
                line = content[start : start + _MAX_LINE_DISPLAY_CHARS] + "... [truncated]"
            elif limit == 1:
                # Keep one character past the largest possible fit so an
                # oversized line still takes the normal partial-line path.
                cap = max(0, remaining_units // MIN_UNITS_PER_CHAR + 1)
                line = content[start : min(end, start + cap)]
            else:
                line = content[start:end]
            formatted = f"{line_num}|{line}\n"
            line_units = tokenizer.count_token_units(formatted)
            if line_units > remaining_units:
                truncation_position = f"before line {line_num}"
                truncated_line_chars = original_length
                if char_truncated:
                    full_line_hint = (
                        f" To read this line in full, use offset={line_num}, limit=1 "
                        "with a sufficient max_tokens budget."
                    )
                # Include a partial line instead of dropping it entirely
                if remaining_units > 0:
                    # Token density can differ along a mixed-language line.
                    # Measure the returned prefix, including its truncation marker.
                    low, high = 0, len(line)
                    while low < high:
                        mid = (low + high + 1) // 2
                        partial = f"{line_num}|{line[:mid]}... [truncated]\n"
                        if tokenizer.count_token_units(partial) <= remaining_units:
                            low = mid
                        else:
                            high = mid - 1
                    if low > 0:
                        output_lines.append(f"{line_num}|{line[:low]}... [truncated]\n")
                        truncation_position = f"at line {line_num}"
                break
            remaining_units -= line_units
            output_lines.append(formatted)
            if char_truncated:
                long_lines.append((line_num, original_length))
            last_line_num = line_num
            next_line = line_num + 1

        del lines, content  # A partially consumed iterator still holds the file text.
        result = header + "".join(output_lines)

        if long_lines:
            details = ", ".join(f"line {ln} ({length} chars)" for ln, length in long_lines)
            result += (
                f"\n[Long lines truncated to {_MAX_LINE_DISPLAY_CHARS} chars: {details}."
                f" Use offset={long_lines[0][0]}, limit=1 with a sufficient max_tokens budget to read a line in full.]"
            )

        if truncation_position:
            result += (
                f"\n[Truncated {truncation_position}, file has {total_lines} lines. "
                f"Content exceeds max_tokens={max_tokens}. "
                f"Use offset={next_line}, limit={limit} to continue reading, increasing max_tokens if needed. "
                f"Source line {next_line} has {truncated_line_chars} chars.{full_line_hint}]"
            )
        elif next_line <= total_lines:
            result += (
                f"\n[Showing lines {offset}-{last_line_num} of {total_lines}. "
                f"Use offset={next_line}, limit={limit} to continue reading if needed.]"
            )

        return result
    except FileNotFoundError:
        resolved = resolve_workspace_path(effective_path, base_cwd=base_cwd)
        return tool_error(
            "file_not_found",
            f"file not found — {surrogate_safe_text(resolved)}",
            details={"path": path, "resolved_path": resolved},
        )
    except IsADirectoryError:
        resolved = resolve_workspace_path(effective_path, base_cwd=base_cwd)
        return tool_error(
            "path_is_directory",
            f"path is a directory, not a file — {surrogate_safe_text(resolved)}",
            details={"path": path, "resolved_path": resolved},
        )
    except Exception as e:
        return tool_error("read_failed", f"failed to read file — {surrogate_safe_text(str(e))}", details={"path": path})


@tool(kind=KIND_FILESYSTEM_READ)
def read_file(
    path: Annotated[str, "Absolute or relative path to the file to read."],
    max_tokens: _ReadMaxTokens = _DEFAULT_MAX_TOKENS,
    offset: _ReadOffset = _DEFAULT_READ_OFFSET,
    limit: _ReadLimit = _DEFAULT_READ_LIMIT,
) -> str:
    """Read a text file with line numbers. For lines 10-20, use offset=10, limit=11."""
    return _read_file_impl(path, max_tokens=max_tokens, offset=offset, limit=limit)


def _view_image_impl(
    path: str,
    *,
    base_cwd: str | None = None,
    session_dir: Path | None = None,
    max_image_bytes: int = MAX_IMAGE_BYTES,
) -> list[Content]:
    missing_base = missing_base_cwd_error(path, base_cwd)
    if missing_base is not None:
        return [Content.from_text(missing_base)]
    effective_path = path
    try:
        try:
            artifact_path = resolve_document_image_artifact_handle(path, session_dir)
        except ValueError as exc:
            return [
                Content.from_text(
                    tool_error(
                        "invalid_session_artifact_handle",
                        f"invalid session artifact handle — {surrogate_safe_text(str(exc))}",
                        details={"path": path},
                    )
                )
            ]
        if artifact_path is None:
            resolved = resolve_existing_path(effective_path, base_cwd=base_cwd)
        else:
            effective_path = artifact_path
            resolved = artifact_path if os.path.exists(artifact_path) else None
        if resolved is None:
            resolved = resolve_workspace_path(effective_path, base_cwd=base_cwd)
            return [
                Content.from_text(
                    tool_error(
                        "file_not_found",
                        f"file not found — {surrogate_safe_text(resolved)}",
                        details={"path": path, "resolved_path": resolved},
                    )
                )
            ]
        source_path = Path(resolved)
        if source_path.is_dir():
            return [
                Content.from_text(
                    tool_error(
                        "path_is_directory",
                        f"path is a directory, not a file — {surrogate_safe_text(resolved)}",
                        details={"path": path, "resolved_path": resolved},
                    )
                )
            ]

        loaded = load_image_file(source_path, max_bytes=max_image_bytes)
        metadata = {
            "width": loaded.width,
            "height": loaded.height,
            "media_type": loaded.media_type,
            "size": loaded.size,
            "source_path": surrogate_safe_text(resolved),
        }
        return [Content.from_data(data=loaded.data, media_type=loaded.media_type, additional_properties=metadata)]
    except ImageProcessingError as exc:
        return [
            Content.from_text(tool_error("view_image_failed", f"failed to view image — {exc}", details={"path": path}))
        ]
    except Exception as exc:
        return [
            Content.from_text(tool_error("view_image_failed", f"failed to view image — {exc}", details={"path": path}))
        ]


@tool(kind=KIND_FILESYSTEM_READ)
def view_image(
    path: Annotated[str, "Absolute or relative path to the image file to inspect."],
) -> list[Content]:
    """Read an image file and return it as model-visible image content.

    Images the user attached to a message are already visible to you, at the
    same size this tool returns; call it for one only when it is not in the
    conversation.
    """
    return _view_image_impl(path)


_FS_WRITE_LOCKS: dict[str, threading.Lock] = {}
_FS_WRITE_LOCKS_GUARD = threading.Lock()


def _fs_write_lock(path: str, base_cwd: str | None) -> threading.Lock:
    """Return the lock that serializes mutations of *path*.

    Chrys runs sync ``FunctionTool``s through ``asyncio.to_thread``, so two
    write/edit calls in one tool batch can run concurrently in worker threads.
    ``edit_file`` (and overwrite-aware ``write_file``) is read-modify-write, so
    concurrent calls on the same file would race and lose updates. Lock per
    resolved path so same-file writes stay deterministic while distinct files
    still proceed in parallel; reads remain lock-free.
    """
    try:
        # Potential aliases share a lock. Approval checks actual directory identity.
        key = landing_key(os.path.realpath(resolve_workspace_path(path, base_cwd=base_cwd)))
    except Exception:
        key = "\x00unresolved"
    with _FS_WRITE_LOCKS_GUARD:
        lock = _FS_WRITE_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _FS_WRITE_LOCKS[key] = lock
        return lock


def _write_file_impl(
    path: str,
    content: str,
    overwrite: bool = False,
    *,
    base_cwd: str | None = None,
    dry_run: bool = False,
) -> str:
    # Checked first: a relative write would otherwise recreate the deleted
    # working directory through ``os.makedirs`` below.
    missing_base = missing_base_cwd_error(path, base_cwd)
    if missing_base is not None:
        return missing_base
    try:
        with contextlib.nullcontext() if dry_run else _fs_write_lock(path, base_cwd):
            checked_path = approved_write_path(path, base_cwd=base_cwd)
            plan = plan_write_file(checked_path, content, overwrite=overwrite, base_cwd=base_cwd)
            if isinstance(plan, FileToolPreviewError):
                return plan.message
            if dry_run:
                return ""

            check_approved_overwrite(plan.source_bytes)
            # Ensure parent directory exists
            destination = approved_write_path(plan.resolved_path)
            parent = os.path.dirname(destination)
            if parent and approved_tmp_file() is None:
                os.makedirs(parent, exist_ok=True)

            _atomic_write(destination, plan.write_content, expected=plan.source_bytes, create_only=plan.create_only)
        line_count = len(split_lines(normalize_line_endings(content)))
        return f"Written {len(content)} chars ({line_count} lines) to {surrogate_safe_text(plan.resolved_path)}."
    except Exception as e:
        return tool_error("write_failed", f"failed to write file — {e}", details={"path": path})


@tool(kind=KIND_FILESYSTEM_WRITE)
def write_file(
    path: Annotated[str, "Absolute or relative path to the file to write."],
    content: Annotated[str, "The full file content to write."],
    overwrite: Annotated[
        bool,
        "Set to true to overwrite an existing file. "
        "If false (default) and the file already exists, "
        "the write will be rejected.",
    ] = False,
) -> str:
    """Create a file and missing parent directories; set overwrite=true to replace an existing file.

    Use \\n for line breaks. Existing line endings and POSIX rwx bits are preserved.
    New files use extension/platform line endings; POSIX modes are 0644, or 0755
    for shell/shebang scripts, filtered by umask."""
    return _write_file_impl(path, content, overwrite=overwrite)


_CONTEXT_LINES = 2
# A side of the snippet longer than this shows only its first and last halves.
_MAX_SNIPPET_SIDE_LINES = 30


def _format_diff_context(content: str, match_start: int, old_string: str, new_string: str) -> str:
    """Return a before/after snippet with line numbers and surrounding context."""
    lines = split_lines(content)

    # Find which lines the old_string spans by counting newlines before the match
    prefix = content[:match_start]
    old_start_line = prefix.count("\n")
    old_end_line = old_start_line + old_string.count("\n")

    ctx_start = max(0, old_start_line - _CONTEXT_LINES)
    ctx_end = min(len(lines), old_end_line + 1 + _CONTEXT_LINES)

    # "Before" — lines from original content
    before = _snippet_side(lines, ctx_start, ctx_end)

    # "After" — apply replacement and show the same region
    after_content = content[:match_start] + new_string + content[match_start + len(old_string) :]
    after_lines = split_lines(after_content)
    new_end_line = old_start_line + new_string.count("\n")
    after_ctx_end = min(len(after_lines), new_end_line + 1 + _CONTEXT_LINES)

    after = _snippet_side(after_lines, ctx_start, after_ctx_end)

    return f"Before:\n{before}\nAfter:\n{after}"


def _snippet_side(lines: list[str], start: int, end: int) -> str:
    """Number ``lines[start:end]``, eliding the middle of a side too long to read at a glance."""
    numbered = [f"  {index + 1}|{lines[index]}" for index in range(start, end)]
    # The marker takes a line's place, so hiding a single line would save nothing.
    if len(numbered) <= _MAX_SNIPPET_SIDE_LINES + 1:
        return "\n".join(numbered)
    keep = _MAX_SNIPPET_SIDE_LINES // 2
    first_omitted = start + keep + 1
    last_omitted = end - keep
    omitted = last_omitted - first_omitted + 1
    marker = f"  [... {omitted} lines omitted ({first_omitted}-{last_omitted}) ...]"
    return "\n".join([*numbered[:keep], marker, *numbered[-keep:]])


def _replace_surrogate_escapes(text: str) -> str:
    """Return display-safe text with one output character per input character.

    This must remain length-preserving: ``plan_edit_file`` passes a raw-content
    offset to ``_format_diff_context`` for indexing the display-safe copy.
    """
    return "".join("\ufffd" if "\ud800" <= char <= "\udfff" else char for char in text)


def plan_edit_file(
    path: str,
    old_string: str,
    new_string: str,
    replace_all: bool = False,
    *,
    base_cwd: str | None = None,
    read_referent: str | None = None,
) -> EditFilePlan | FileToolPreviewError:
    """Prepare an ``edit_file`` operation in memory without writing the file."""

    if is_document_artifact_handle(path):
        return FileToolPreviewError(
            kind="read_only_handle",
            message=tool_error(
                "session_artifact_handle_is_read_only",
                "session document handles are read-only; use a regular filesystem path for edit_file.",
                details={"path": path},
            ),
        )

    # An empty old_string "matches" between every two characters: it can
    # neither name one place nor create a file.
    if not old_string:
        return FileToolPreviewError(
            kind="empty_old_string",
            message=tool_error(
                "empty_old_string",
                "old_string is empty. To create a file or replace a file's whole content, use write_file "
                "(overwrite=true for an existing file). To insert text, put an existing neighbouring line "
                "in old_string and repeat it in new_string.",
                details={"path": path},
            ),
        )

    try:
        resolved = resolve_workspace_path(path, base_cwd=base_cwd)
        # The entry is still what the write replaces. A pinned referent supplies
        # the source data independently of what the final symlink points to now.
        source = read_referent if read_referent is not None else resolved
        if not os.path.exists(source):
            return FileToolPreviewError(
                kind="missing",
                message=tool_error(
                    "file_not_found",
                    f"file not found — {resolved}",
                    details={"path": path, "resolved_path": resolved},
                ),
                resolved_path=resolved,
            )
        if os.path.isdir(source):
            return FileToolPreviewError(
                kind="directory",
                message=tool_error(
                    "path_is_directory",
                    f"path is a directory, not a file — {resolved}",
                    details={"path": path, "resolved_path": resolved},
                ),
                resolved_path=resolved,
            )

        detection, raw = _detect_source(source, editing=True)
        if detection.is_binary or raw is None:
            return FileToolPreviewError(
                kind="binary",
                message=tool_error(
                    "binary_file",
                    f"file appears to be binary — {resolved}",
                    details={"path": path, "resolved_path": resolved},
                ),
                resolved_path=resolved,
            )
        encoding = detection.encoding or "utf-8"

        original_eol = _detect_line_ending(raw, resolved, encoding=encoding)
        decode_errors = "replace" if encoding.startswith(("utf-16", "utf-32")) else "surrogateescape"
        content = normalize_line_endings(raw.decode(encoding, errors=decode_errors))

        normalized_old = normalize_line_endings(old_string)
        normalized_new = normalize_line_endings(new_string)

        if normalized_old == normalized_new:
            return FileToolPreviewError(
                kind="identical",
                message=tool_error("no_change", "old_string and new_string are identical — nothing to change."),
                resolved_path=resolved,
            )

        count = content.count(normalized_old)
        if count == 0:
            return FileToolPreviewError(
                kind="not_found",
                message=tool_error(
                    "old_string_not_found",
                    f"old_string not found in {resolved}. "
                    "Make sure the string matches exactly (including whitespace and indentation). "
                    "Do not include line number prefixes (e.g. '13|') from read_file output.",
                    details={"path": path, "resolved_path": resolved},
                ),
                resolved_path=resolved,
            )

        if not replace_all and count > 1:
            return FileToolPreviewError(
                kind="ambiguous",
                message=tool_error(
                    "ambiguous_match",
                    f"old_string appears {count} times in {resolved}. "
                    "Include more surrounding context in old_string to make the match unique, "
                    "or set replace_all=true to replace every occurrence.",
                    details={"path": path, "resolved_path": resolved, "matches": count},
                ),
                resolved_path=resolved,
            )

        match_start = content.find(normalized_old)
        display_content = _replace_surrogate_escapes(content)
        display_old = _replace_surrogate_escapes(normalized_old)
        display_new = _replace_surrogate_escapes(normalized_new)
        snippet = _format_diff_context(display_content, match_start, display_old, display_new)

        new_content = (
            content.replace(normalized_old, normalized_new)
            if replace_all
            else content.replace(normalized_old, normalized_new, 1)
        )
        write_content = new_content.replace("\n", original_eol) if original_eol != "\n" else new_content
        replacements = count if replace_all else 1
        return EditFilePlan(
            resolved_path=resolved,
            encoding=encoding,
            decode_errors=decode_errors,
            before_text=display_content,
            after_text=_replace_surrogate_escapes(new_content),
            write_content=write_content,
            replacements=replacements,
            snippet=snippet,
            source_bytes=raw,
        )
    except Exception as e:
        return FileToolPreviewError(
            kind="prepare_failed",
            message=tool_error("edit_failed", f"failed to edit file — {e}", details={"path": path}),
        )


def _edit_file_impl(
    path: str,
    old_string: str,
    new_string: str,
    replace_all: bool = False,
    *,
    base_cwd: str | None = None,
    dry_run: bool = False,
) -> str:
    missing_base = missing_base_cwd_error(path, base_cwd)
    if missing_base is not None:
        return missing_base
    try:
        with contextlib.nullcontext() if dry_run else _fs_write_lock(path, base_cwd):
            checked_path = approved_write_path(path, base_cwd=base_cwd)
            plan = plan_edit_file(checked_path, old_string, new_string, replace_all=replace_all, base_cwd=base_cwd)
            if isinstance(plan, FileToolPreviewError):
                return plan.message
            if dry_run:
                return ""

            _atomic_write(
                plan.resolved_path,
                plan.write_content,
                encoding=plan.encoding,
                errors=plan.decode_errors,
                expected=plan.source_bytes,
            )

        plural = "s" if plan.replacements != 1 else ""
        return (
            f"Replaced {plan.replacements} occurrence{plural} in {surrogate_safe_text(plan.resolved_path)}.\n"
            f"{plan.snippet}"
        )
    except Exception as e:
        return tool_error("edit_failed", f"failed to edit file — {e}", details={"path": path})


@tool(kind=KIND_FILESYSTEM_WRITE)
def edit_file(
    path: Annotated[str, "Absolute or relative path to the file to edit."],
    old_string: Annotated[
        str,
        "The exact text to find and replace. "
        "Match the file content exactly — preserve indentation (tabs/spaces) as shown "
        "by read_file. The line number prefix (e.g. '13|') is NOT part of the file "
        "content; never include it in old_string or new_string. "
        "When the text contains unicode escape sequences like \\u2192, "
        "use the actual Unicode character (e.g. →) instead of the escape "
        "sequence to avoid JSON encoding ambiguity.",
    ],
    new_string: Annotated[
        str,
        "The replacement text. "
        "Preserve the surrounding indentation style (tabs or spaces). "
        "Use actual Unicode characters instead of \\uXXXX escape sequences.",
    ],
    replace_all: Annotated[
        bool,
        "If true, replace all occurrences. If false (default), replace only "
        "one occurrence and require it to be unique.",
    ] = False,
) -> str:
    """Replace exact text; read the file first and include enough context for a unique match.

    By default old_string must occur exactly once; replace_all=true replaces every match.
    Use \\n for line breaks. Existing line endings and POSIX rwx bits are preserved."""
    return _edit_file_impl(path, old_string, new_string, replace_all=replace_all)


def uses_file_publication(function: object) -> bool:
    """Whether this writer brackets its atomic replace with observe_publication."""
    return isinstance(function, FunctionTool) and function.func in (
        write_file.func,
        edit_file.func,
        FilesystemTools.write_file.func,
        FilesystemTools.edit_file.func,
    )


class FilesystemTools:
    """Runtime-bound filesystem tools that resolve relative paths per session."""

    def __init__(
        self,
        runtime: SessionEnvironment,
        session_dir: Path | None = None,
        session_id: str = "",
        *,
        max_image_bytes: int = MAX_IMAGE_BYTES,
    ) -> None:
        self._runtime = runtime
        self.session_id = session_id
        self.tmp_root = session_tmp_root(session_dir) if session_id and session_dir else None
        self._session_alias = session_dir if self.tmp_root and str(self.tmp_root.parent) != str(session_dir) else None
        self._session_dir = resolve_tool_session_dir(
            runtime.platform.config_dir,
            session_id=session_id,
            session_dir=session_dir,
        )
        self._max_image_bytes = max_image_bytes

    def tools(self) -> list:
        """Return filesystem tools for this runtime context."""
        return [self.read_file, self.view_image, *self.write_tools()]

    def write_tools(self) -> list[FunctionTool]:
        tools = [self.write_file, self.edit_file]
        if self.tmp_root is not None:
            for writer in tools:
                writer.description += (
                    "\n\nThe session temporary path has its own POSIX permission rules. "
                    "Writes and edits set owner-only access (0600, or 0700 for executable files)."
                )
            tools.append(self.delete_session_tmp)
        return tools

    @classmethod
    def writer_of(cls, function: object) -> FilesystemTools | None:
        """The instance *function* writes with, only for built-in file mutations."""
        if not isinstance(function, FunctionTool):
            return None
        owner = function.bound_instance
        own = isinstance(owner, cls) and function.func in (
            cls.write_file.func,
            cls.edit_file.func,
            cls.delete_session_tmp.func,
        )
        return owner if own else None

    @classmethod
    def reader_of(cls, function: object) -> FilesystemTools | None:
        if not isinstance(function, FunctionTool) or function.func is not cls.read_file.func:
            return None
        owner = function.bound_instance
        return owner if isinstance(owner, cls) else None

    def is_temporary_path(self, path: object) -> bool:
        """A cheap candidate check. Only temporary_file verifies directory identity."""
        if self.tmp_root is None or not isinstance(path, str):
            return False
        absolute = resolve_workspace_path(path, base_cwd=self.working_directory)
        return session_tmp_candidate(self.tmp_root, absolute, session_alias=self._session_alias)

    def temporary_file(self, path: str) -> SessionTmpFile | None:
        if self.tmp_root is None:
            return None
        return SessionTmpFile.capture(self.tmp_root, path, self.working_directory, session_alias=self._session_alias)

    @tool(kind=KIND_FILESYSTEM_WRITE)
    def delete_session_tmp(self, path: Annotated[str, "Absolute path of one temporary file."]) -> str:
        """Remove one no-longer-needed file in this session's temporary directory. No directories or patterns."""
        try:
            with _fs_write_lock(path, self.working_directory):
                checked = approved_write_path(path, base_cwd=self.working_directory)
                target = self.temporary_file(checked)
                approved = approved_tmp_file()
                if target is None or (approved is not None and target != approved):
                    raise ValueError("Expected a file in the current session's temporary directory.")
                target.delete()
        except (OSError, ValueError) as exc:
            return tool_error("delete_failed", str(exc))
        return f"Removed {surrogate_safe_text(checked)}."

    def failure_without_writing(self, function: FunctionTool, arguments: dict[str, Any]) -> str:
        """The error a write or edit call would end in right now; empty when it would succeed.

        Like every read it takes no write lock: abandoned while it hangs, it must not hold up the next write.
        """
        impl = _edit_file_impl if function.func is FilesystemTools.edit_file.func else _write_file_impl
        return impl(**arguments, base_cwd=self._runtime.cwd, dry_run=True)

    @property
    def working_directory(self) -> str:
        return self._runtime.cwd

    def approval_targets(self, arguments: dict[str, object], *, require_resolved: bool = False) -> ApprovedTargets:
        """Resolve what a write replaces. An unresolved path covers no files."""
        path = arguments.get("path")
        if isinstance(path, str) and is_document_artifact_handle(path):
            # The tool refuses to write a session document; nothing to pin.
            return ApprovedTargets()
        try:
            if not isinstance(path, str) or not path:
                msg = "file path must be a non-empty string"
                raise ValueError(msg)
            if "\0" in path:
                msg = "file path contains a NUL character"
                raise ValueError(msg)
            return ApprovedTargets(files=(file_write_target(path, base_cwd=self._runtime.cwd),))
        except OSError, ValueError:
            if require_resolved:
                raise
            return ApprovedTargets(files=())

    @tool(kind=KIND_FILESYSTEM_READ)
    def read_file(
        self,
        path: Annotated[str, "Absolute or relative path to the file to read."],
        max_tokens: _ReadMaxTokens = _DEFAULT_MAX_TOKENS,
        offset: _ReadOffset = _DEFAULT_READ_OFFSET,
        limit: _ReadLimit = _DEFAULT_READ_LIMIT,
    ) -> str:
        """Read a text file with line numbers. For lines 10-20, use offset=10, limit=11."""
        return _read_file_impl(
            path,
            max_tokens=max_tokens,
            offset=offset,
            limit=limit,
            base_cwd=self._runtime.cwd,
            session_dir=self._session_dir,
        )

    @tool(kind=KIND_FILESYSTEM_READ)
    def view_image(
        self,
        path: Annotated[str, "Absolute or relative path to the image file to inspect."],
    ) -> list[Content]:
        """Read an image file and return it as model-visible image content.

        Images the user attached to a message are already visible to you, at the
        same size this tool returns; call it for one only when it is not in the
        conversation.
        """
        return _view_image_impl(
            path, base_cwd=self._runtime.cwd, session_dir=self._session_dir, max_image_bytes=self._max_image_bytes
        )

    @tool(kind=KIND_FILESYSTEM_WRITE)
    def write_file(
        self,
        path: Annotated[str, "Absolute or relative path to the file to write."],
        content: Annotated[str, "The full file content to write."],
        overwrite: Annotated[
            bool,
            "Set to true to overwrite an existing file. "
            "If false (default) and the file already exists, "
            "the write will be rejected.",
        ] = False,
    ) -> str:
        """Create a file and missing parent directories; set overwrite=true to replace an existing file.

        Use \\n for line breaks. Existing line endings and POSIX rwx bits are preserved.
        New files use extension/platform line endings; POSIX modes are 0644, or 0755
        for shell/shebang scripts, filtered by umask."""
        return _write_file_impl(path, content, overwrite=overwrite, base_cwd=self._runtime.cwd)

    @tool(kind=KIND_FILESYSTEM_WRITE)
    def edit_file(
        self,
        path: Annotated[str, "Absolute or relative path to the file to edit."],
        old_string: Annotated[
            str,
            "The exact text to find and replace. "
            "Match the file content exactly — preserve indentation (tabs/spaces) as shown "
            "by read_file. The line number prefix (e.g. '13|') is NOT part of the file "
            "content; never include it in old_string or new_string. "
            "When the text contains unicode escape sequences like \\u2192, "
            "use the actual Unicode character (e.g. →) instead of the escape "
            "sequence to avoid JSON encoding ambiguity.",
        ],
        new_string: Annotated[
            str,
            "The replacement text. "
            "Preserve the surrounding indentation style (tabs or spaces). "
            "Use actual Unicode characters instead of \\uXXXX escape sequences.",
        ],
        replace_all: Annotated[
            bool,
            "If true, replace all occurrences. If false (default), replace only "
            "one occurrence and require it to be unique.",
        ] = False,
    ) -> str:
        """Replace exact text; read the file first and include enough context for a unique match.

        By default old_string must occur exactly once; replace_all=true replaces every match.
        Use \\n for line breaks. Existing line endings and POSIX rwx bits are preserved."""
        return _edit_file_impl(path, old_string, new_string, replace_all=replace_all, base_cwd=self._runtime.cwd)
