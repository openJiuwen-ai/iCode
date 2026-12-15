# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Workspace groups leave blank rows that neither mouse nor keyboard selects; the mouse lights what a click acts on."""

from __future__ import annotations

from datetime import timedelta

import pytest
from textual.events import Click, MouseMove
from textual.widgets import Tooltip, Tree

from chrys.app.tui.widgets.sidebar.workspaces import _LOAD_FAILED, SavedWorkspaceSession, WorkspacePanel
from chrys.service.workspaces.registry import WorkspaceRegistry
from tests.support.tui_helpers import (
    WidgetApp,
    cache_workspace_page,
    click_when_settled,
    resize_when_settled,
    wait_for_workspace_tree,
    workspace_tree_cell,
    workspace_tree_line,
)
from tests.support.waiting import wait_for

pytestmark = pytest.mark.usefixtures("frozen_earlier_heap")


def _folder(tmp_path, name: str) -> str:
    folder = tmp_path / name
    folder.mkdir()
    return str(folder)


async def test_workspace_group_spacing_is_blank_and_skips_mouse_and_keyboard(tmp_path):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    first = registry.create("First", _folder(tmp_path, "first"))
    second = registry.create("Second", _folder(tmp_path, "second"))
    panel = WorkspacePanel()
    async with WidgetApp(lambda: panel).run_test(size=(60, 30)) as pilot:
        panel.set_session(None, None, "chat", "Chat", registry=registry)
        panel._workspaces = registry.snapshot().workspaces
        panel._collapsed.update((first.id, second.id, "__unspecified__"))
        panel._render_rows()
        tree = panel.query_one(Tree)
        await wait_for_workspace_tree(pilot, tree)

        def visible_text():
            return [tree.render_line(index).text.strip() for index in range(len(tree.root.children))]

        assert [bool(line) for line in visible_text()] == [True, False, True, False, True]
        assert {segment.style for segment in tree.render_line(1)} == {tree.rich_style}
        tree.focus()
        tree.cursor_line = 0
        await pilot.press("down")
        assert tree.cursor_line == 2
        await pilot.press("down")
        assert tree.cursor_line == 4
        await pilot.press("up")
        assert tree.cursor_line == 2
        await pilot.hover(tree, offset=(2, 1))
        assert tree.hover_line == -1
        await click_when_settled(pilot, tree, offset=(2, 1))
        assert tree.cursor_line == 2
        await pilot.press("enter")
        assert [bool(line) for line in visible_text()] == [True, False, True, True, False, True]


async def _draw(pilot, panel: WorkspacePanel, registry: WorkspaceRegistry, workspace, limit: int) -> Tree[str]:
    """Sixteen chats in one group, ``limit`` of them drawn."""
    now = panel._current_since
    rows = [SavedWorkspaceSession(f"s{i}", f"标题 🫠 {i}", now - timedelta(days=i + 1)) for i in range(16)]
    key = "__unspecified__" if workspace is None else workspace.id
    panel.set_session(workspace, None, "chat", "Chat", registry=registry)
    panel._session_limits[key] = limit
    cache_workspace_page(panel, registry.snapshot().workspaces, {key: rows}, render=True)
    tree = panel.query_one(Tree)
    await wait_for_workspace_tree(pilot, tree)
    await wait_for(lambda: panel._rows_width == tree.scrollable_content_region.width, pilot=pilot)
    return tree


def _lit(panel: WorkspacePanel, tree: Tree[str]) -> set[tuple[str, int]]:
    """The painted cells on the hover band, as (row, column)."""
    band = panel.get_component_rich_style("workspace--hover").bgcolor
    region = tree.content_region
    strips = panel.screen._compositor.render_strips()
    lit: set[tuple[str, int]] = set()
    for y in range(region.height):
        x = 0
        for segment in strips[region.y + y].crop(region.x, region.right):
            end = x + segment.cell_length
            if segment.style is not None and segment.style.bgcolor == band:
                row = str(tree.get_node_at_line(y + tree.scroll_offset.y).data)
                lit.update((row, column) for column in range(x, end))
            x = end
    return lit


async def _hover(pilot, tree: Tree[str], data: str, x: int) -> None:
    await pilot.hover(tree, offset=workspace_tree_cell(tree, x, workspace_tree_line(tree, data)))


@pytest.mark.usefixtures("settled_pointer_steps")
async def test_hover_lights_exactly_the_cells_whose_click_does_the_same(tmp_path):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    work = registry.create("工作区 🫠", _folder(tmp_path, "work"))
    empty = registry.create("Empty", _folder(tmp_path, "empty"))
    group, page = f"__workspace__:{work.id}", f"__page__:{work.id}"
    panel = WorkspacePanel()
    sent: list[str] = []

    class App(WidgetApp):
        def on_workspace_panel_new_session_requested(self, _event: WorkspacePanel.NewSessionRequested) -> None:
            sent.append("new")

        def on_workspace_panel_edit_requested(self, _event: WorkspacePanel.EditRequested) -> None:
            sent.append("edit")

        def on_workspace_panel_session_selected(self, _event: WorkspacePanel.SessionSelected) -> None:
            sent.append("open")

    async with App(lambda: panel).run_test(size=(26, 30)) as pilot:
        tree = await _draw(pilot, panel, registry, work, 10)
        # Unspecified is drawn only with a chat in it.
        panel._saved["__unspecified__"] = [SavedWorkspaceSession("other", "Other", panel._current_since)]
        panel._render_rows()
        await pilot.pause()

        async def try_cell(data: str, x: int) -> tuple[set[int], str | None]:
            """The lit columns with the mouse on a cell, and what a click there does."""
            await _hover(pilot, tree, data, x)
            cells = _lit(panel, tree)
            assert {row for row, _ in cells} <= {data}
            await click_when_settled(pilot, tree, offset=workspace_tree_cell(tree, x, workspace_tree_line(tree, data)))
            paged = {15: "more", 5: "less"}.get(panel._session_limits[work.id])
            done = sent[0] if sent else "fold" if panel._collapsed else paged
            sent.clear()
            panel._session_limits[work.id] = 10
            panel._collapsed.clear()
            panel._render_rows()
            await pilot.pause()
            return {x for _, x in cells}, done

        width = tree.content_region.width
        # The scrollbar's column past the rows is no part of them.
        rows = panel._rows_width
        assert rows == width - 1
        for data, acts in (
            (group, {"fold", "new", "edit", None}),
            ("__unspecified__", {"fold", "new", None}),
            (page, {"more", "less", None}),
        ):
            cells = [await try_cell(data, x) for x in range(width)]
            assert {done for _, done in cells} == acts
            for lit, done in cells:
                assert lit == {x for x, (_, other) in enumerate(cells) if done is not None and other == done}
                # A workspace's row is three blocks, its name's, "+" and "✎" to the end; Unspecified's is two.
                assert not lit or lit == set(range(min(lit), max(lit) + 1))
            assert cells[rows] == (set(), None)
        for x in (0, 4, rows - 1, rows):
            assert await try_cell("s3", x) == ((set(range(rows)), "open") if x < rows else (set(), None))
            # The open chat, the blank between groups and "No sessions" act on nothing.
            for data in ("chat", "__workspace_spacer__", f"__workspace_empty__:{empty.id}"):
                assert await try_cell(data, x) == (set(), None)
        # Also as the mouse goes on into that column along the row, and back.
        for x, lit in ((4, {*range(rows)}), (rows, set()), (4, {*range(rows)})):
            await _hover(pilot, tree, "s3", x)
            assert _lit(panel, tree) == {("s3", cell) for cell in lit}

        # The keyboard cursor does not cover it: a lit cell still says what a click there does.
        tree.focus()
        for data, x in (("s3", 4), (group, 1), (page, panel._link_spans[page][0][1][0])):
            tree.cursor_line = -1
            await _hover(pilot, tree, data, x)
            lit = _lit(panel, tree)
            tree.cursor_line = workspace_tree_line(tree, data)
            await pilot.pause()
            assert _lit(panel, tree) == lit != set()


@pytest.mark.parametrize(
    "text",
    [
        pytest.param("工作区", id="cjk"),
        pytest.param("😀", id="emoji"),
        pytest.param("❤\ufe0f", id="emoji-vs16"),
        pytest.param("👨\u200d👩\u200d👧", id="zwj"),
        pytest.param("🇨🇳", id="flag"),
        pytest.param("🫠", id="new-wide"),
        pytest.param("so\u00adft", id="soft-hyphen"),
        pytest.param("e\u0301", id="combining"),
    ],
)
@pytest.mark.parametrize("repeat", [1, 12])
async def test_hover_blocks_start_and_end_on_the_cells_drawn(tmp_path, text, repeat):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    work = registry.create(text * repeat, _folder(tmp_path, "work"))
    group = f"__workspace__:{work.id}"
    panel = WorkspacePanel()
    async with WidgetApp(lambda: panel).run_test(size=(26, 30)) as pilot:
        tree = await _draw(pilot, panel, registry, work, 5)
        rows = [SavedWorkspaceSession("s", text * repeat, panel._current_since - timedelta(days=1))]
        cache_workspace_page(panel, registry.snapshot().workspaces, {work.id: rows}, render=True)
        await wait_for(lambda: tree.virtual_size.height == len(tree.root.children), pilot=pilot)
        width = panel._rows_width
        line = tree.render_line(workspace_tree_line(tree, group))
        drawn = [line.crop(x, x + 1).text for x in range(width)]
        new, edit = drawn.index("+") - 1, drawn.index("✎") - 1
        blocks = [(group, 0, new), (group, new, edit), (group, edit, width), ("s", 0, width)]
        for data, start, end in blocks:
            for x in (start, end - 1):
                await _hover(pilot, tree, data, x)
                assert _lit(panel, tree) == {(data, cell) for cell in range(start, end)}


async def test_hover_follows_the_mouse_between_two_links_of_a_row_and_out(tmp_path):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    page = "__page__:__unspecified__"
    panel = WorkspacePanel()
    async with WidgetApp(lambda: panel).run_test(size=(60, 30)) as pilot:
        tree = await _draw(pilot, panel, registry, None, 10)
        (_, more), (_, less) = panel._link_spans[page]
        for start, end in (more, less, more):
            await _hover(pilot, tree, page, start)
            assert _lit(panel, tree) == {(page, x) for x in range(start, end)}
        await pilot.hover(offset=(0, pilot.app.size.height - 1))
        await wait_for(lambda: not _lit(panel, tree), pilot=pilot)


async def test_a_row_that_takes_the_hovered_line_is_not_lit_until_the_mouse_moves(tmp_path):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    panel = WorkspacePanel()
    async with WidgetApp(lambda: panel).run_test(size=(60, 30)) as pilot:
        tree = await _draw(pilot, panel, registry, None, 10)
        await _hover(pilot, tree, "s2", 4)
        assert {row for row, _ in _lit(panel, tree)} == {"s2"}
        rows = panel._saved["__unspecified__"][:]
        # Another row takes the line, or the list ends before it; then the same row is back on the line.
        for drawn in (rows[1:], rows[:2]):
            for shown in (drawn, rows):
                panel._saved["__unspecified__"][:] = shown
                panel._render_rows()
                await pilot.pause()
                assert _lit(panel, tree) == set()
            await _hover(pilot, tree, "s3", 5)
            assert {row for row, _ in _lit(panel, tree)} == {"s3"}


async def test_the_hint_of_the_load_error_goes_with_its_row(tmp_path):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    panel = WorkspacePanel()
    async with WidgetApp(lambda: panel).run_test(size=(18, 30), tooltips=True) as pilot:
        tree = await _draw(pilot, panel, registry, None, 5)
        hint = panel.screen.query_one(Tooltip)
        # On the row, and on the scrollbar's column, where nothing of a row too long for the page is drawn.
        for x in (2, panel._rows_width):
            panel._registry_error = _LOAD_FAILED.bind()
            panel._render_rows()
            await wait_for(lambda: tree.virtual_size.height == len(tree.root.children), pilot=pilot)
            line = len(tree.root.children) - 1
            assert tree.render_line(line).text[: panel._rows_width].startswith("Could not")
            assert tree.render_line(line).text[panel._rows_width :] == " "
            await pilot.hover(tree, offset=workspace_tree_cell(tree, x, line))
            await wait_for(lambda: hint.display, pilot=pilot)
            # The next read fails too.
            panel._render_rows()
            await pilot.pause()
            assert hint.display
            assert str(hint.content) == "Could not load workspaces."
            panel._registry_error = None
            panel._render_rows()
            await wait_for(lambda: not hint.display, pilot=pilot)
            assert tree.tooltip is None


async def test_rows_moving_under_a_still_mouse_drop_the_highlight_and_the_hint(tmp_path):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    work = registry.create("Work", _folder(tmp_path, "work"))
    group = f"__workspace__:{work.id}"
    panel = WorkspacePanel()
    async with WidgetApp(lambda: panel).run_test(size=(60, 8), tooltips=True) as pilot:
        tree = await _draw(pilot, panel, registry, work, 15)
        edit, end = panel._link_spans[group][-1][1]
        hint = panel.screen.query_one(Tooltip)
        await _hover(pilot, tree, group, edit)
        await wait_for(lambda: hint.display, pilot=pilot)
        assert str(hint.content) == "Edit"
        tree.scroll_to(y=1, animate=False)
        await wait_for(lambda: tree.scroll_offset.y == 1 and not hint.display, pilot=pilot)
        await _hover(pilot, tree, "s3", 4)
        assert {row for row, _ in _lit(panel, tree)} == {"s3"}
        # Still on screen, but no longer under the mouse.
        tree.scroll_to(y=3, animate=False)
        await wait_for(lambda: tree.scroll_offset.y == 3, pilot=pilot)
        await pilot.pause()
        assert _lit(panel, tree) == set()

        tree.scroll_home(animate=False)
        await wait_for(lambda: tree.scroll_offset.y == 0, pilot=pilot)
        # Straight from the scrollbar too, whose own leave comes after the move onto the row.
        await pilot.hover(tree.vertical_scrollbar, offset=(0, 0))
        assert _lit(panel, tree) == set()
        await _hover(pilot, tree, group, edit)
        assert _lit(panel, tree) == {(group, x) for x in range(edit, end)}
        # And there and back at once, when the tree's own leave comes after the move back.
        row = panel.app.mouse_position
        for x in (tree.vertical_scrollbar.region.x, row.x):
            panel.app.post_message(MouseMove(None, x, row.y, 0, 0, 0, False, False, False))
        await pilot.pause()
        assert _lit(panel, tree) == {(group, x) for x in range(edit, end)}
        await wait_for(lambda: hint.display, pilot=pilot)
        # The marks keep to the right edge as the page grows, so "+" is now under the mouse.
        await resize_when_settled(pilot, 63, 8)
        await wait_for(lambda: panel._rows_width == tree.scrollable_content_region.width > 57, pilot=pilot)
        await pilot.pause()
        assert _lit(panel, tree) == set()
        assert tree.tooltip is None
        assert not hint.display


@pytest.mark.parametrize("change", ["narrower", "shorter"])
async def test_a_click_in_the_scrollbars_column_opens_nothing_if_the_page_changes_before_it_is_handled(
    tmp_path, change
):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    panel = WorkspacePanel()
    opened: list[str] = []

    class App(WidgetApp):
        def on_workspace_panel_session_selected(self, event: WorkspacePanel.SessionSelected) -> None:
            opened.append(event.session_id)

    async with App(lambda: panel).run_test(size=(60, 30)) as pilot:
        tree = await _draw(pilot, panel, registry, None, 5)
        # Few enough for the last chat to be the last row.
        del panel._saved["__unspecified__"][3:]
        panel._render_rows()
        await wait_for(lambda: tree.virtual_size.height == len(tree.root.children), pilot=pilot)
        assert str(tree.root.children[-1].data) == "s2"
        offset = workspace_tree_cell(tree, panel._rows_width, workspace_tree_line(tree, "s2"))
        at = tree.region.offset + offset
        await pilot.mouse_down(tree, offset=offset)
        # What the click acts on is read as it is sent; the tree takes it after the change.
        click = Click(tree, *offset, 0, 0, 1, False, False, False, *at, panel.screen.get_style_at(*at))
        if change == "narrower":
            await resize_when_settled(pilot, 58, 30)
            assert not tree.region.contains(*at)
        else:
            panel._saved["__unspecified__"].pop()
            panel._render_rows()
            await wait_for(lambda: tree.virtual_size.height == len(tree.root.children) <= offset[1], pilot=pilot)
        tree.post_message(click)
        await pilot.pause()
        assert opened == []
        # The same click on a row that is still there opens it.
        await click_when_settled(pilot, tree, offset=workspace_tree_cell(tree, 4, workspace_tree_line(tree, "s1")))
        await wait_for(lambda: opened == ["s1"], pilot=pilot)


async def test_a_rename_that_moves_a_rows_symbols_drops_the_hover_only_where_another_is_under_the_mouse(tmp_path):
    registry = WorkspaceRegistry(tmp_path / "workspaces.json")
    folder = _folder(tmp_path, "work")
    work = registry.create("A", folder)
    other_folder = _folder(tmp_path, "other")
    other_id = registry.create("B", other_folder).id
    group = f"__workspace__:{work.id}"
    panel = WorkspacePanel()
    async with WidgetApp(lambda: panel).run_test(size=(18, 30), tooltips=True) as pilot:
        tree = await _draw(pilot, panel, registry, work, 10)
        hint = panel.screen.query_one(Tooltip)
        spans = dict(panel._link_spans[group])
        assert list(spans) == ["new_session", "edit"]

        async def rename(name: str, other: str = "B") -> None:
            registry.update(work.id, name=name, primary=folder)
            registry.update(other_id, name=other, primary=other_folder)
            cache_workspace_page(panel, registry.snapshot().workspaces, panel._saved, render=True)
            await pilot.pause()

        # A name too long for both symbols keeps only "+", in the place of "✎".
        for x, before, after in (
            (spans["new_session"][0], {*range(*spans["new_session"])}, set()),
            (spans["edit"][0], {*range(*spans["edit"])}, set()),
            (1, {*range(spans["new_session"][0])}, {*range(spans["edit"][0])}),
        ):
            await _hover(pilot, tree, group, x)
            assert _lit(panel, tree) == {(group, cell) for cell in before}
            if not after:
                await wait_for(lambda: hint.display, pilot=pilot)
            await rename("A workspace with a long name")
            assert dict(panel._link_spans[group]) == {"new_session": spans["edit"]}
            assert _lit(panel, tree) == {(group, cell) for cell in after}
            assert not hint.display
            # "+" is lit again as the mouse reaches its new place, straight from the old one.
            await _hover(pilot, tree, group, spans["edit"][0])
            assert _lit(panel, tree) == {(group, cell) for cell in range(*spans["edit"])}
            await rename("A")
            await pilot.hover(offset=(1, 28))

        # Another row's rename, or one more workspace, leaves the row under the mouse as it was, and its hint.
        await _hover(pilot, tree, group, spans["edit"][0])
        await wait_for(lambda: hint.display, pilot=pilot)
        await rename("A", "Another workspace with a long name")
        registry.create("C", _folder(tmp_path, "third"))
        rows = tree.virtual_size.height
        await rename("A", "Another workspace with a long name")
        await wait_for(lambda: tree.virtual_size.height > rows, pilot=pilot)
        assert _lit(panel, tree) == {(group, x) for x in range(*spans["edit"])}
        assert hint.display
        assert str(hint.content) == "Edit"

        # Folding changes the row's arrow, and its name stays under the mouse.
        await _hover(pilot, tree, group, 1)
        lit = _lit(panel, tree)
        await click_when_settled(pilot, tree, offset=workspace_tree_cell(tree, 1, workspace_tree_line(tree, group)))
        assert panel._collapsed == {work.id}
        assert _lit(panel, tree) == lit != set()
