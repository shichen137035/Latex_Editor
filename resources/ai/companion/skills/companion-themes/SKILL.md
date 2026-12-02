---
name: companion-themes
description: Create or switch TeXWeave interface themes and tune adaptive block and command colors.
---

# Companion Themes

## Choose, create, or activate a theme

- Find an existing theme with `themes.list` and switch using its ID in `settings.theme.set`. Use `settings.theme.get` to check the current selection.
- To customize a user theme, use `themes.read` for its CSS. Keep unrelated rules and save a named copy with `themes.create`. Built-in themes expose metadata. Use the token recipe below to create a derivative.
- Creation saves a new theme. If the user also requests activation, plan a separate global `settings.theme.set` with the new ID. Follow the current approval mode. Verify the saved CSS or active setting as applicable. Activation supports Undo. The Theme manager can remove unused custom themes.

Report the theme name, ID, and whether it is active. Claim a visual check only after inspecting the rendered interface. If the required action is unavailable, direct the user to Settings → Appearance → Theme.

## Write local CSS

Use `:root` and set `color-scheme`. The app applies the CSS when the assigned theme ID is active. For dark themes, update surfaces and their text roles together, including toolbars, forms, and preview editors. Keep normal text contrast at least 4.5:1 and controls distinguishable. Prefer existing fonts and sizes. Use up to 256 KiB of local CSS, with no imports, URLs, external fonts, or scripts.

Adapt these tokens to the requested palette.

```css
:root {
  color-scheme: light;
  --color-bg-app: #edf5fb;
  --color-bg-app-top: #f8fcff;
  --color-bg-app-bottom: #e5f1fa;
  --color-bg-panel: #ffffff;
  --color-bg-toolbar: #f6faff;
  --color-bg-subtle: #edf4fa;
  --color-bg-hover: #dfedf8;
  --color-primary: #1679b4;
  --color-primary-strong: #105b8c;
  --color-accent: #168895;
  --color-link: var(--color-primary-strong);
  --color-link-hover: var(--color-primary);
  --color-text-primary: #183047;
  --color-text-secondary: #4c657a;
  --color-text-muted: #647a8d;
  --color-border: #ccdde9;
  --color-border-strong: #91adc2;
  --color-success: #187a53;
  --color-warning: #8e6515;
  --color-error: #b43c4a;
  --color-status-bg: #105b8c;
  --color-status-text: #f4faff;
  --shadow-panel: 0 6px 22px #19466917;
  --env-border-default: #46607830;
  --env-border-hover: #46607860;
  --env-border-selected: var(--color-primary);
  --semantic-color-mode: auto;
  --semantic-chroma-scale: 1;
  --semantic-accent-contrast: 3;
  --semantic-text-contrast: 4.5;
  --semantic-fill-mix: .04;
  --semantic-label-mix: .1;
  --semantic-border-mix: .24;
}
```

Tune the semantic parameters to adapt block and command colors across the theme. Preserve user color profiles, which can override these parameters. Use fixed role colors when explicitly requested.
