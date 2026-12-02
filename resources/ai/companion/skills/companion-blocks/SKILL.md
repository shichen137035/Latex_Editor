---
name: companion-blocks
description: Create or edit visual block definitions for LaTeX environments and headings.
---

# Block Previews

Use for block recognition and appearance. Document edits use project block tools. Standalone dividers, placeholders and spacers use `companion-commands`.

## Read and patch one definition

Discover `customization.blocks.list/read/upsert` and read the relevant schemas. Search the catalog, then read the chosen definition. Use `global` for app-wide changes. `project` requires a project bound to the conversation.

- Create with `mode: "create"`, an unused `id`, an existing `baseId` with the right family and renderer, a new `patch.match`, and the requested `label` or `labels`. Match names omit the leading backslash. Use `{ "kind": "latex-environment", "name": "researchnote" }` for environments and `{ "kind": "command", "command": "researchheading" }` for headings.
- Update with the exact `id`, `mode: "update"`, `expectedRevision` from the latest read, and only changed fields in `patch`. Keep built-in matches fixed and enabled matches unique. Use `enabled: false` to disable recognition. On conflict, read current state and prepare a fresh plan.

## Preserve rendering and source semantics

Preserve heading hierarchy, nesting, and source editing unless the request changes them. Use supported renderers and registered handlers. Lists use `renderer: "list"` with `blockHandler: "builtin.list"`. Inspect the relevant options for typography, lists, figures, or tables.

Prefer `style.colorMode: "adaptive"` with `baseColor`. Use fixed role colors when requested.

Plan and apply through the gateway under the active approval mode. Verify the saved definition and retain the operation ID for Undo.

Use the bound project's source tools for LaTeX definitions, packages, or document edits. Report only checks actually performed. If the capability is unavailable, guide the user to the Block environments manager.
