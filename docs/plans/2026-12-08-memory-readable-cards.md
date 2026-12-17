---
tips_exempt: "2026-12-08: improves the existing six-category memory browser without adding an entry or new user workflow; explanatory person/event empty states are shown in place."
---

# Readable memory cards

Accepted-Source-Ref: thread_owned_bf1f19bea7aff55da109c160017920987c779cf1#0001796785621296-000080-9f2cca66
Accepted-Revision: 0001796785621296-000080-9f2cca66
Task: 0001796739304775-000120-4df3e953

The operator accepted the six-category redesign and asked 砚砚 to implement it.
The approved work is `work:7dee31545da991907c5b318ef33102c164f265ac140ff49f917482f153526a5a`, revision 1.
The implementation handoff is message `0001796739347873-000122-93bc7629` in the same thread.
The original design approval is message `0001796739181070-000118-12b9b4b5`.
The operator's 2026-12-09 source-ownership correction is the accepted source above.

Architecture cell: memory; owner-page-action
Map delta: none
Why: extend existing owner data projections while retaining the current services,
visibility gates, actions and navigation stack. Memory layouts belong to the
independent Yuki's Nest source and release, rather than the bundled default theme.

## Behavior and package contract

The host projects readable profile sections, taste quotations and dimensions,
entity aliases, event context and grouped matter summaries into the existing
memory browser. It hides idle empty deferred-person clues while preserving
pending, failed and retained results. Person and event empty states explain
their sources. Native rows retain their distinguishing record titles; card
headings are projected separately as `card.title` for themes that consume them.

The companion Yuki's Nest 0.5.30 candidate places list/graph beside search and gives
all six categories counted tabs, warm reading cards and responsive styles.
Unknown counts stay unknown; incomplete pages show a lower bound such as `20+`.
Counts describe the owner list scope (including retained archived records), not
a fabricated global total. Matter queries filter the global owner management list;
the current thread groups the admitted items without hiding archived/unavailable records.

Owner grouping uses existing `matter.project` permission checks for this bounded
catalog page (default 12, protocol maximum 30), with no read-usage event or new
plugin protocol field. The plugin's owner catalog intentionally has no thread
parameter; owner grouping therefore belongs in this Host display adapter. Each
visible page is grouped after authorization and retains the catalog's cursor/order.
Callback directories keep their existing invocation-scoped grouping.

The Host uses the plugin's existing `matter.catalog` and `matter.project` calls.
A failed projection, missing page or revision mismatch leaves only the item's
identity, lifecycle status and unavailable marker. Siblings keep their order
and the page keeps its cursor. Explicit access rejections and failure of the
catalog itself still go through the route's normal error handling.

Matter filtering owns `CS.m.matterQuery`, separate from global memory search
`CS.m.q`. The existing default theme keeps its directory input and its global
search form. Yuki's Nest binds its single matters search to the directory input
without a global form; other views retain the original global search binding.

Both owner-card detail entrances use the native `memOpen` action, which keeps
the originating region and navigation stack. The companion theme supplies its
readable row while retaining native actions and its older recall/search adapters.

The theme is developed and archived independently under
`fix-workspace/themes/yukis-nest`; the frozen 0.5.26 archives remain unchanged.
Import the matching theme release with this host capability: its count/card bindings depend on
the new projection. Existing imports remain compatible because the original
generic row and owner action arguments are retained.

## Theme source and release flow

Develop layout, spacing, typography, surfaces and card templates in the local
Yuki's Nest source. Its `views/memory-workbench.yaml` carries the memory view,
matters view and readable row; the standalone ZIP must supply them without
requiring edits to the Host's bundled default templates.

The normal flow is local Yuki's Nest upgrade, reviewed release publication,
then an explicit decision to adopt that released version as the Host default.
The bundled `default` is a versioned release consumer. It is not the source for
developing a new Yuki's Nest design. This PR leaves its template and CSS unchanged;
it does not publish a release or upgrade the default. Necessary owner data,
read-only preview, native interaction and generic localization contracts remain
Host responsibilities.

## Source visibility and observations

Profile and event list previews are opt-in browser reads (`preview=true`).
Their source links use the same authorization projection as detail reads.
The event route passes only validated filters to `event.view.list` and requests
`event.view.source` with the session owner, event ID and returned revision.
The profile route uses the current proposal reader and checks provenance for
the listed revision. No embedded memory store is needed for either route.
Raw event coordinates are never converted directly to navigable links. Failed
or invisible provenance does not hide the memory content. Missing profile read
observations remain unknown, rather than displaying zero. List previews create
no new read-usage events. Callback consumers retain the existing list behavior.

## Verification and review focus

The real Next/PDL browser journey uses isolated synthetic owner data and a
temporary theme installation; it never reads or writes the running instance.
It covers native profile/event titles and independent directory/global search,
all card types, honest counts, unified theme matter search, three layer
states, 320/380/460px panes, expanded view, light/dark, detail/search/source/back,
failed forget/retry with a stable request ID, successful forget stack removal,
and empty/error/retained deferred-person scan windows. Run once natively and
once with `MEMORY_THEME_PACKAGE` pointing at the companion ZIP.

API coverage lives in `packages/api/test/memory/owner-card-previews.test.js`
and `packages/api/test/memory/matter-owner-directory.test.js`.
Projection tests are `memory-cards.test.ts` and `matters-catalog.test.ts`.
API tests import dist: build shared and API before running them. Unset inherited
`NODE_ENV=production` when installing dependencies or invoking browser/Vitest tests.

Review should focus on source authorization, partial/unknown counts, context
changes and pagination, and retention of native panel detail/back/forget behavior.
The thread's evidence directory holds the exact theme/source digests, browser
results, screenshots and the quality-gate report. Independent technical and
designer visual verdicts remain required; this note does not assert approval,
merge or deployment.
