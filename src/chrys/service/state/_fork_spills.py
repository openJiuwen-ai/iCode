# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Rebind platform-written tool notices to verified copies before publishing a fork."""

from __future__ import annotations

import hashlib
import logging
import os
import re
import shutil
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from io import TextIOWrapper
from pathlib import Path
from typing import Any

from chrys.foundation.models.history_markers import HistoryMarkerKind, dropped_records_heading, read_last_words_record
from chrys.foundation.platform import get_platform
from chrys.foundation.platform.files import (
    atomic_write_owner_only_text,
    secure_open_owner_only,
    secure_open_owner_verified_binary,
    secure_open_regular_binary,
    surrogate_safe_text,
    validate_link_free_parent,
)
from chrys.foundation.text.tokenizer import MixedLanguageTokenizer, tokens_from_units
from chrys.foundation.tool_execution_stamp import execution_stamp_from_metadata
from chrys.foundation.tool_kinds import is_extension_kind
from chrys.foundation.tool_result_metadata import TOOL_RESULT_FACTS_KEY
from chrys.foundation.trajectory.metadata import read_analytics_item_id
from chrys.foundation.util.session_ids import SESSION_SHORT_ID_LEN, normalized_session_id
from chrys.kernel import (
    GROUP_ANNOTATION_KEY,
    GROUP_ID_KEY,
    SUMMARIZED_BY_SUMMARY_ID_KEY,
    SUMMARY_OF_GROUP_IDS_KEY,
    Content,
)
from chrys.kernel.compaction import GROUP_TOKEN_COUNT_KEY, GROUP_TOKEN_ESTIMATOR_VERSION_KEY
from chrys.service.context.compaction.spill import (
    CATALOG_KIND_GROUP,
    PER_RECORD_CAP_BYTES,
    catalog_live_records,
    finalize_fork_archives,
    owned_record_relative_path,
    render_result_section,
)
from chrys.service.tools.spill import SPILL_NOTICE_PATTERN, TOOL_RESULTS_DIR_NAME

logger = logging.getLogger(__name__)

_NAME = re.compile(r"(shell|skill|mcp|extension)_[0-9a-f]{8}\.txt")
_LEGACY_MARKER = re.compile(
    r"\[\.\.\.truncated (?:[0-9]+ lines|~[0-9]+ chars) \(estimated [0-9]+ tokens total\)\.\.\.\]\n"
    r"(?:\[[0-9]+ further text items omitted\.\]\n)?\Z"
)
_UNAVAILABLE = "[Saved output unavailable in this fork.]"


def spill_copy_function(
    root: Path, copy_file: Callable[[str, str], str], *, legacy_import: bool = False
) -> Callable[[str, str], str]:
    """Keep Windows spill copies readable by the same owner-verified reader as the originals."""
    if not get_platform().is_windows:
        return copy_file

    source_root = root.resolve()

    def copy(source: str, destination: str) -> str:
        relative = Path(source).relative_to(root)
        output = relative.parent == Path(TOOL_RESULTS_DIR_NAME) and _NAME.fullmatch(relative.name)
        if not output and not owned_record_relative_path(relative):
            return copy_file(source, destination)
        # Plain copies can be owned by Administrators under an elevated token.
        # Compaction records were themselves written with plain os.open, and
        # migration imports old stores. Only native tool outputs require a user owner.
        path = source_root / relative
        if output and not legacy_import:
            try:
                stream = secure_open_owner_verified_binary(path)
            except OSError:
                logger.warning("Omitting unverifiable tool output from fork: %s", relative.name)
                return destination
        else:
            validate_link_free_parent(path)
            stream = secure_open_regular_binary(path)
        with stream:
            fd = secure_open_owner_only(Path(destination), write=True, create=True)
            with os.fdopen(fd, "wb") as target:
                shutil.copyfileobj(stream, target)
        return destination

    return copy


@dataclass(frozen=True, slots=True)
class _ArchivedResult:
    """Locate a saved result without retaining a second copy of the entire history."""

    offset: int
    length: int
    digest: bytes
    replacement: str

    @classmethod
    def from_content(cls, content: dict[str, Any], notice: str, replacement: str) -> _ArchivedResult | None:
        try:
            result = Content.from_dict(content)
            stamp = execution_stamp_from_metadata(result.additional_properties)
            section = surrogate_safe_text(render_result_section(result, stamp))
        except AttributeError, TypeError, ValueError:
            # A malformed historical item cannot prove ownership of an archive section.
            return None
        offset = section.find(notice)
        if offset < 0:
            return None
        return cls(offset, len(section), hashlib.sha256(section.encode()).digest(), replacement)

    def matches(self, text: str, position: int) -> bool:
        start = position - self.offset
        end = start + self.length
        return (
            start >= 0
            and text.startswith("Outcome: `", start)
            and text.startswith("\n\n", end)
            and hashlib.sha256(text[start:end].encode()).digest() == self.digest
        )


def _invalidate_estimate(group: dict[str, Any]) -> None:
    group.pop(GROUP_TOKEN_COUNT_KEY, None)
    group.pop(GROUP_TOKEN_ESTIMATOR_VERSION_KEY, None)


class ForkSpills:
    """Use the staged directory for checks, the published directory for model-visible pointers."""

    def __init__(self, parent: Path, staged: Path, destination: Path) -> None:
        self._parent = parent.resolve()
        self._staged = staged.resolve() / TOOL_RESULTS_DIR_NAME
        self._destination = destination.resolve() / TOOL_RESULTS_DIR_NAME
        self._verified: dict[str, str | None] = {}
        self._counts: dict[str, tuple[str, str]] = {}
        self._notices: dict[tuple[str, str], _ArchivedResult] = {}

    def _target(self, name: str) -> str | None:
        if name not in self._verified:
            try:
                with secure_open_owner_verified_binary(self._staged / name):
                    self._verified[name] = surrogate_safe_text(str(self._destination / name))
            except OSError:
                self._verified[name] = None
        return self._verified[name]

    def _matches_copy(self, name: str, notice: re.Match[str]) -> bool:
        # Old forks can name an ancestor beyond the single stored parent.
        # Verify the surviving copy against both counts in the original
        # notice. Read once per artifact, with bounded memory and no newline
        # conversion, always from staging and never from the historical path.
        if name not in self._counts:
            lines, units = 1, 0
            tokenizer = MixedLanguageTokenizer()
            try:
                with (
                    secure_open_owner_verified_binary(self._staged / name) as raw,
                    TextIOWrapper(raw, encoding="utf-8", errors="surrogateescape", newline="") as stream,
                ):
                    while chunk := stream.read(65536):
                        lines += chunk.count("\n")
                        units += tokenizer.count_token_units(chunk)
            except OSError:
                return False
            self._counts[name] = str(lines), str(tokens_from_units(units))
        return self._counts[name] == (notice["lines"], notice["tokens"])

    def rewrite(self, messages: Iterable[dict[str, Any]], *, manifest: object, inherited: bool) -> None:
        notes: list[dict[str, Any]] = []
        excerpts: dict[str, str] = {}
        summaries: list[tuple[str, dict[str, Any], dict[str, Any]]] = []
        pointers: dict[str, dict[str, str]] = {}
        for message in messages:
            contents = message.get("contents")
            if not isinstance(contents, list):
                continue
            props = message.get("additional_properties")
            if isinstance(props, dict) and HistoryMarkerKind.LAST_WORDS_RECORD_KEY in props:
                notes.append(props)
            group = props.get(GROUP_ANNOTATION_KEY) if isinstance(props, dict) else None
            if not isinstance(group, dict):
                group = {}
            if message.get("role") == "assistant" and isinstance(group.get(SUMMARY_OF_GROUP_IDS_KEY), list):
                item_id = read_analytics_item_id(props)
                if item_id:
                    summaries.extend(
                        (f"tool_summary_{item_id}", content, group)
                        for content in contents
                        if isinstance(content, dict) and content.get("type") == "text"
                    )
            if message.get("role") != "tool":
                continue
            summary_id = group.get(SUMMARIZED_BY_SUMMARY_ID_KEY)
            for content in contents:
                if not isinstance(content, dict) or content.get("type") != "function_result":
                    continue
                relocated = self._rewrite_result(content, group_id=group.get(GROUP_ID_KEY), inherited=inherited)
                if relocated:
                    old, new = relocated
                    if old != new:
                        _invalidate_estimate(group)
                    marker = f" [full output: {old}]"
                    replacement = f" [full output: {new}]" if new else f" {_UNAVAILABLE}"
                    excerpts[marker] = replacement
                    if isinstance(summary_id, str):
                        pointers.setdefault(summary_id, {})[marker] = replacement

        if excerpts:
            self._rewrite_excerpts(notes, manifest, excerpts)

        # A compaction summary precedes its originals. Only rewrite pointers
        # proved by those originals, never assistant prose or tool arguments.
        for summary_id, content, group in summaries:
            text = content.get("text")
            if not isinstance(text, str) or not text.startswith("[Tool call: "):
                continue
            for marker, replacement in pointers.get(summary_id, {}).items():
                text = re.sub(re.escape(marker) + r"(?=; |\]$)", lambda _, value=replacement: value, text)
            if text != content["text"]:
                content["text"] = text
                _invalidate_estimate(group)

    def _rewrite_excerpts(self, notes: list[dict[str, Any]], manifest: object, pointers: dict[str, str]) -> None:
        # Older LAST_WORDS renderers folded whitespace in the path as well
        # as in the body. Only repair a folded spelling with a unique source.
        aliases: dict[str, str | None] = {}
        for original, replacement in pointers.items():
            folded = " " + " ".join(original.split())
            aliases[folded] = replacement if folded not in aliases else None

        def replace_suffix(text: str) -> str:
            body, separator, rest = text.rpartition(" [full output: ")
            marker = separator + rest
            return body + (pointers.get(marker) or aliases.get(marker) or marker)

        if isinstance(manifest, list):
            for entry in manifest:
                if isinstance(entry, dict) and isinstance(entry.get("excerpt"), str):
                    entry["excerpt"] = replace_suffix(entry["excerpt"])

        # Leave the progress note and quoted markers before the appendix untouched.
        root = self._destination.parent
        for props in notes:
            record = read_last_words_record(props)
            if not record or not record.records_dir or " [full output: " not in record.text:
                continue
            before, heading, appendix = record.text_in(root).rpartition(
                dropped_records_heading(record.records_dir, root)
            )
            if heading:
                lines = appendix.split("\n")
                props[HistoryMarkerKind.LAST_WORDS_RECORD_KEY]["text"] = (
                    before
                    + heading
                    + "\n".join(replace_suffix(line) if line.startswith("    excerpt: ") else line for line in lines)
                )

    def rewrite_archives(self) -> None:
        """Update staged results once, after all histories have been visited."""
        if not self._notices:
            return
        root = self._staged.parent
        try:
            records = catalog_live_records(root)
        except OSError:
            logger.warning("Skipping unreadable fork spill catalog", exc_info=True)
            return
        sizes: dict[str, int] = {}
        for record in records:
            if record.kind != CATALOG_KIND_GROUP:
                continue
            path = root / record.relative_path
            try:
                with secure_open_owner_verified_binary(path) as stream:
                    data = stream.read(PER_RECORD_CAP_BYTES + 1)
                if len(data) > PER_RECORD_CAP_BYTES:
                    continue
                text = data.decode("utf-8")
            except OSError, UnicodeError:
                continue
            # Headings can occur anywhere in tool output. Verify the *whole*
            # rendered result against the original structured tool message.
            header = re.match(r"# Dropped context record\n\n- Record ID: `[^\n]+`\n- Group ID: `([^\n]+)`\n", text)
            if not header:
                continue
            edits: dict[str, tuple[int, int, str] | None] = {}
            for match in SPILL_NOTICE_PATTERN.finditer(text):
                source = self._notices.get((header[1], match[0]))
                if source and source.matches(text, match.start()):
                    # A second identical result could be a verbatim quotation.
                    edits[match[0]] = None if match[0] in edits else (*match.span(), source.replacement)
            updated = text
            for edit in reversed(edits.values()):
                if edit:
                    start, end, replacement = edit
                    updated = updated[:start] + replacement + updated[end:]
            if updated != text:
                # copytree preserves read-only modes. catalog_live_records
                # checked this private directory for links.
                if not get_platform().is_windows and not path.parent.stat().st_mode & 0o200:
                    path.parent.chmod(0o700)
                atomic_write_owner_only_text(path, updated)
                size = path.stat().st_size
                if size != record.bytes:
                    sizes[record.relative_path] = size
        if records:
            finalize_fork_archives(root, sizes)

    def _rewrite_result(
        self, content: dict[str, Any], *, group_id: object, inherited: bool
    ) -> tuple[str, str | None] | None:
        props = content.get("additional_properties")
        facts = props.get(TOOL_RESULT_FACTS_KEY) if isinstance(props, dict) else None
        if not isinstance(facts, dict) or facts.get("truncated") is not True or facts.get("withheld") is not False:
            return None
        # 'items' is canonical. 'result' mirrors its text in the JSON
        # envelope, so both need the same edit before the next restore.
        fields = [(content, "result")]
        items = content.get("items")
        if isinstance(items, list):
            fields.extend((item, "text") for item in items if isinstance(item, dict) and item.get("type") == "text")

        edits: list[tuple[dict[str, Any], str, re.Match[str]]] = []
        for field, key in fields:
            text = field.get(key)
            if not isinstance(text, str):
                continue
            for match in SPILL_NOTICE_PATTERN.finditer(text):
                if not self._owned_notice(match, facts, inherited=inherited):
                    continue
                # One spill per result. Two different candidates, or two
                # occurrences in a single field, are ambiguous in old saves
                # (e.g. a tool quoting a previous result including its marker).
                if edits and (edits[-1][0] is field or edits[0][2][0] != match[0]):
                    return None
                edits.append((field, key, match))
        if not edits:
            return None

        old = edits[0][2]["path"]
        new = self._target(Path(old).name)
        notice = edits[0][2][0]
        replacement = notice.replace(old, new, 1) if new else _UNAVAILABLE
        if (
            isinstance(group_id, str)
            and (group_id, notice) not in self._notices
            and (source := _ArchivedResult.from_content(content, notice, replacement))
        ):
            self._notices[group_id, notice] = source
        for field, key, match in edits:
            text = match.string
            field[key] = text[: match.start()] + replacement + text[match.end() :]
        return old, new

    def _owned_notice(self, match: re.Match[str], facts: dict[str, Any], *, inherited: bool) -> bool:
        old = Path(match["path"])
        parsed = _NAME.fullmatch(old.name)
        if not parsed or not old.is_absolute() or old.parent.name != TOOL_RESULTS_DIR_NAME or ".." in old.parts:
            return False
        if "spill_name" in facts:
            # A migration may have moved the storage root. Only the name
            # written by this invocation participates in the local lookup.
            return facts["spill_name"] == old.name

        # Older writers recorded the tool kind and truncation but no basename.
        # Require the matching writer and its immediately preceding truncation
        # marker (plus the optional MCP omission footer), in a bounded window.
        kind = facts.get("kind")
        if isinstance(kind, str) and is_extension_kind(kind):
            kind = "extension"
        if kind != parsed[1] or not _LEGACY_MARKER.search(match.string, max(0, match.start() - 160), match.start()):
            return False
        session = old.parent.parent.name
        if session == self._parent.name:
            return True
        return (
            inherited
            and len(session) == SESSION_SHORT_ID_LEN
            and normalized_session_id(session) is not None
            and (self._target(old.name) is None or self._matches_copy(old.name, match))
        )
