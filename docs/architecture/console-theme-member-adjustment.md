---
feature_ids: [F190]
topics: [console-theme, pdl, mcp-admission]
doc_kind: architecture
created: 2026-12-17
updated: 2026-12-17
mcp_admission_status: accepted
mcp_admission_ref: "file:docs/architecture/console-theme-member-adjustment.md"
mcp_admission_claims:
  - ref: "file:docs/architecture/console-theme-member-adjustment.md"
    toolName: cat_cafe_theme_inspect
    resourceFamily: console-theme
    boundaryKind: resource-entry
    decision: accepted
  - ref: "file:docs/architecture/console-theme-member-adjustment.md"
    toolName: cat_cafe_theme_edit
    resourceFamily: console-theme
    boundaryKind: resource-entry
    decision: accepted
  - ref: "file:docs/architecture/console-theme-member-adjustment.md"
    toolName: cat_cafe_theme_activate
    resourceFamily: console-theme
    boundaryKind: resource-entry
    decision: accepted
---

# Members adjust the console theme from a conversation

This admits exactly `cat_cafe_theme_inspect`, `cat_cafe_theme_edit` and
`cat_cafe_theme_activate` in the `console-theme` family (`resource-entry`).

**Owner and storage.** The owner's console theme documents already live in the
owner's preferences (`userPreferences.consoleThemes[ownerUserId]`, written by the
console through `/api/config/console-themes`). These tools read and write the same
document through callback routes (`/api/callbacks/console-theme*`). The owner is the
authenticated invocation's user; it cannot be supplied in the request.

**The structure the console renders.** The server does not parse theme packages.
After boot, the console publishes the baseline it renders — the theme package's
slots and layout tree as the engine sees them (localized, fragments expanded,
built-in inserts included, plugin inserts excluded), the tab regions, the views
with a popup and the read-only themes — to
`POST /api/config/console-themes/baseline`, stored per owner and package
(`userPreferences.consoleThemeBaselines[ownerUserId][pack]`). Edits and the
`structure` section work on that baseline, so a copied theme's `base` is exactly
what the console's `pdlBaseFill` would record. If a package has never been
published, the tools answer 409 and ask the owner to open the console with it once.

**Same rules as the console.** `theme_edit` takes entry operations only
(`move` / `open` / `hide`). The server applies them copy-on-write the way the theme
calculator does (`pdlDocEdit`: a read-only theme is copied into a custom theme that
becomes active; the first edit of a slot records its original in `base`), and refuses
what the console refuses (`pdlDropWhy`, `pdlOpenRebind`: declared move range, row
scope, page-only slots, the brand slot, forced container open rules, essential
entries, popup-less views, open targets outside `calcOpenTargets`). A member edit
reads, applies and saves in one synchronous step, so it cannot lose a concurrent
save. Stored documents are validated on every write, browser or member.

**Effect.** Every save emits `console_theme_changed` to the owner's sockets; open
consoles read the document back and apply it without a reload (switching to another
theme package still reloads, as in the console). Nothing is deleted: the owner can
switch back to any theme.

**Not covered.** Plugin entries exist only in the browser (inserted at runtime) and
are not addressable. Theme package install / removal and palette, style or token
edits stay in the console.
