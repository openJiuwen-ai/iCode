# Customize themes

Use the theme editor to adjust TUI colors with live preview. This guide covers editing an existing theme, saving your own theme, undoing changes, and deleting user themes.

Edits preview live but are not saved automatically—click **Save** to write them to a theme file for future sessions. To author YAML files directly or look up color fields, see the [Theme file reference](../../reference/themes.md).

## Open the editor

1. Press **F9**, or click `f9 Themes` in the footer, to open the theme list.
2. Select "Edit themes…" at the bottom to open the editor beside the main interface.
3. Pick a theme to edit from the dropdown at the top (this changes the editing target without changing your applied theme).

The conversation stays visible beside the editor so you can inspect how colors affect text, tool cards, and controls. While the editor is open, switching the applied theme via F9, `/theme`, or Settings is disabled; close the editor first to switch themes.

## Adjust and preview colors

Colors are grouped under headings such as `Colors`, `Buttons`, and `Borders` and identified by field name (for example `primary` or `background`).

1. Click a color swatch to open the color picker.
2. Standard themes offer `RGB / HSV` and "256 colors"; ANSI themes offer `ANSI` (rendered using your terminal palette) and "256 colors".
3. Click "Confirm" to keep the adjustment, or click "Cancel" / press **Esc** to discard changes made in the color picker.

Background and panel fields (`background`, `surface`, `panel`, and `boost`) must remain opaque and do not support transparency.

## Undo and reset

| Action | Result |
| --- | --- |
| "Restore" in the color picker | Restores the value from when you opened the picker |
| "Undo" / "Redo" in the editor | Undoes or redoes confirmed edits |
| "↺" beside a changed field | Resets that field to its value when loaded into the editor |
| "Reset all" | Resets all fields to their values when loaded into the editor |

## Save a theme

1. Click "Save" in the editor.
2. Enter a theme name and click "Save". Once saved, the theme is applied immediately and remembered.

Naming rules:

- Up to 100 characters, starting with an ASCII letter or digit, containing only ASCII letters, digits, `.`, `_`, and `-`, and not ending with `.`.
- Omit `.yaml` / `.yml` extensions.
- Edits to built-in themes must be saved under a new name. For user themes, an exact match (including case) overwrites the original file; a new name saves a separate file (duplicate checks are case-insensitive).

## Close the editor or switch editing targets

If you have unsaved edits when switching targets or clicking "Close", iCode asks whether to discard them. Closing the editor restores the currently applied theme.

## Delete a user theme

Select a user theme at the top of the editor, click "Delete", and confirm to remove the file and any unsaved edits (built-in themes cannot be deleted). Deleting the currently applied theme falls back to the default `chrys` theme.
