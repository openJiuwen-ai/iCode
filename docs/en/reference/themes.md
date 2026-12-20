# Theme File Reference

iCode supports custom YAML theme files to style the TUI. This page documents the file format, color fields, and loading rules. To edit themes interactively, see [Customize themes](../guides/configuration/themes.md).

## File Location and Naming

Place theme files directly in the following directory (create it if needed; subdirectories are ignored):

| Platform | Directory |
| --- | --- |
| macOS / Linux | `~/.chrys/themes/` |
| Windows | `%APPDATA%\chrys\themes\` |

Theme files must use the `.yaml` or `.yml` extension. Use UTF-8 encoding.

The filename without its extension becomes the theme name. Theme names must:

* Start with an ASCII letter or digit and contain only ASCII letters, digits, dots, underscores, and hyphens.
* Not collide with a built-in theme name (case-insensitive), including `chrys`, `chrys-legacy`, `chrys-ansi`, built-in Textual themes (such as `nord` and `textual-dark`), and the retired name `chrys-dark`.

If both `.yaml` and `.yml` exist for the same name, `.yaml` takes precedence.

After adding or editing a theme file, run `/reload` (while idle with the theme editor closed) or restart iCode, then press **F9** to select it or set `ui.theme` in [settings](settings.md). Edits to the active theme take effect immediately. Deleting the active theme's file falls back to `chrys` without clearing your saved selection, so restoring the file brings it back.

## File Format

Example dark theme (`icode-ocean.yaml`):

```yaml
# Overall palette
primary: "#5c9ded"
secondary: "#7aa2c7"
accent: "#70c1b3"
warning: "#e5b567"
error: "#e57373"
success: "#81c784"
dark: true
background: "#18212b"
foreground: "#e6edf3"
surface: "#202c38"
panel: "#263442"

# Colors for specific areas
variables:
  footer-background: "#18212b"
  footer-foreground: "#e6edf3"
  input-selection-background: "#5c9ded 35%"
  markdown-block-background: "#202c38"
```

`primary` is the only required field; omitted colors are derived per [Default Color Rules](#default-color-rules).

## Configuration Fields

A theme file has two parts:

* **Top-level fields** define the overall palette.
* **`variables`** sets colors and styles for specific UI elements (must map strings to strings).

Unknown top-level fields cause the theme to be skipped.

### Overall Palette

| Purpose | Field | Description |
| --- | --- | --- |
| Primary color | `primary` | Main identifying color for headings and emphasized backgrounds |
| Secondary color | `secondary` | Elements that stand apart from `primary` |
| Accent color | `accent` | Sparing highlights that contrast with `primary` and `secondary` |
| Status colors | `warning`, `error`, `success` | Background, border, and text colors for warning, error, and success states |
| Overall background | `background` | Default background outside widgets |
| Default text | `foreground` | Should remain readable on `background`, `surface`, and `panel` |
| Widget background | `surface` | Default background for widgets |
| Panel color | `panel` | Visually separates secondary panels from main content |
| Dark/light mode | `dark` | `true` for dark mode, `false` for light mode; affects omitted backgrounds and derived shades |
| ANSI mode | `ansi` | Defaults to `false`. Set to `true` to use terminal ANSI colors (`ansi_red`, `ansi_default`, etc.) from the terminal palette; ignores `surface` and `panel` (kept transparent) |

Color fields must be strings. Quote hex values (e.g. `"#5c9ded"`); `"rgb(92, 157, 237)"` and named colors like `"red"` are also accepted. Top-level fields support `"rgba(92, 157, 237, 0.35)"` but not percentage suffixes like `"#5c9ded 35%"`. Do not leave fields empty or set them to `null`—omit unused fields instead.

### Buttons, Footer, Selection, and Cursor

Place these fields under `variables`. RGB values under `variables` accept percentage opacity suffixes (e.g. `"#5c9ded 35%"`); `ansi_*` colors ignore opacity.

| Purpose | Field |
| --- | --- |
| Button text | `button-flat-foreground` |
| Button hover text and background | `button-hover-foreground`, `button-hover-background` |
| Disabled button text and background | `button-disabled-foreground`, `button-disabled-background` |
| Footer background and text | `footer-background`, `footer-foreground` |
| Footer shortcut key background and text | `footer-key-background`, `footer-key-foreground` |
| Input selection background | `input-selection-background` |
| Block cursor background and text | `block-cursor-background`, `block-cursor-foreground` |
| Block cursor text style | `block-cursor-text-style` |

Omitted button colors use theme defaults. `block-cursor-text-style` accepts Textual text styles such as `"bold"` (default), `"italic"`, `"underline"`, `"reverse"`, or `"none"`.

### Borders, Widgets, and Content Areas

Also placed under `variables`:

| Field | Default when omitted | Affected elements |
| --- | --- | --- |
| `border-color` | Each area's default | Unifies standard borders (message, warning, and error borders keep their colors; button borders follow button backgrounds) |
| `tool-group-title-color` | `warning` | Tool call group titles |
| `user-message-background` | `foreground` at 6% opacity (`chrys` and `chrys-legacy`: `#262626`) | Background of your chat messages; ANSI themes use the terminal background |
| `control-background`, `control-background-muted` | `surface` | Widget backgrounds and muted backgrounds |
| `control-disabled-background` | `background` | Disabled widget backgrounds |
| `control-foreground-muted` | `text-disabled` | Muted widget text |
| `overlay-background` | `panel` | Tooltip and notification backgrounds |
| `markdown-block-background` | `surface` | Markdown blockquotes and fenced code blocks |
| `hatch-color` | `foreground` at 15% opacity | Diagonal hatching in empty-state areas |

Set scrollbar colors with `scrollbar`, `scrollbar-hover`, and `scrollbar-active`. Use `scrollbar-background` for the track across all states, and optionally override hover/drag tracks with `scrollbar-background-hover` and `scrollbar-background-active`.

## Default Color Rules

For non-ANSI themes, omitted fields fall back to these defaults (ANSI themes use the terminal palette instead):

| Omitted field | Value used |
| --- | --- |
| `dark` | `true` (dark mode) |
| `secondary`, `accent`, `warning` | Same as `primary` |
| `error`, `success` | Same as `secondary` |
| `background` | `#121212` (dark) / `#efefef` (light) |
| `foreground` | Inverse of `background` |
| `surface` | `#1e1e1e` (dark) / `#f5f5f5` (light) |
| `panel` | Blended from `surface`, `primary`, and dark/light mode |

Optional top-level tuning fields:

| Field | Description |
| --- | --- |
| `luminosity_spread` | Controls how far generated light and dark shades diverge from base colors (default `0.15`) |
| `boost` | Color string used in dark mode when `panel` is omitted to adjust generated panel brightness and hover highlight; ignored in light mode or when `panel` is set |

## Loading Failures

If a theme file has malformed YAML, misses `primary`, includes unknown top-level fields, or uses invalid style values, iCode shows a warning and skips it (keeping the current screen theme on `/reload`, or falling back to `chrys` otherwise) without overwriting your saved selection. Fix the file and run `/reload` or restart iCode to retry.
