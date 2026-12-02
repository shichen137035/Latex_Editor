---
name: companion-commands
description: Create or edit standalone LaTeX command previews as dividers, placeholders, or spacers.
---

# Command Previews

Use `companion-blocks` for environment or heading previews. Use a bound project workflow for LaTeX macros, packages, document edits, inline citations, or math rendering.

## Read and patch one definition

Discover `customization.commands.list/read/upsert` and read the relevant schemas. Read an entry when updating or reusing it. Use `global` for app-wide changes. `project` requires a project bound to the conversation.

- Create with `mode: "create"`, an unused lowercase `id`, and `patch.match`, such as `{ "kind": "command", "name": "researchbreak" }`. Match names contain letters or `@` without the leading backslash. Set the requested `label` or `labels`.
- Update with the exact `id`, `mode: "update"`, `expectedRevision` from the latest read, and only changed fields in `patch`. Keep built-in matches fixed and enabled command names unique. Use `enabled: false` to disable recognition. On conflict, read current state and prepare a fresh plan.

## Choose presentation and verify

Choose `divider`, `placeholder`, or `spacer` for `display`. For `placement`, `nested` stays inside the current heading, `trailing` places a terminal command outside it, and `independent` ends implicit chapter or section ownership. Explicit LaTeX wrappers still apply.

Prefer six-digit hex `color` seeds, such as `#168895`, with `colorMode: "adaptive"`. Use `fixed` when requested.

Plan and apply through the gateway under the active approval mode. Verify the saved definition, report the command and scope, and retain the operation ID for Undo. If the capability is unavailable, guide the user to the Preview commands manager.
