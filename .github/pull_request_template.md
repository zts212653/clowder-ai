## PR Type

<!-- Check one -->
- [ ] 🐛 **Patch** — Bug fix, typo, test gap (no Feature Doc needed)
- [ ] ✨ **Feature** — New capability or behavior change (requires Feature Doc)
- [ ] 📋 **Protocol** — Rules, skills, workflow changes (the doc IS the contribution)

## Related Issue

<!-- Link the GitHub Issue. Use "Closes #XX" for auto-close, or "Refs #XX" for reference. -->

Closes #

## Feature Doc (Feature PRs only)

<!-- Link to the Feature Doc. Maintainers assign F-numbers — see CONTRIBUTING.md. -->
<!-- Example: docs/features/F115-multi-platform-deploy.md -->

## What

<!-- What did you change? List key files and modifications. -->

## Why

<!-- Why this change? Constraints, risks, goals. -->

## Tradeoff

<!-- What alternatives were considered? Why not those? -->

## Test Evidence

<!-- How was this tested? Paste relevant output. -->

```
pnpm check                                    # result
pnpm lint                                     # result
pnpm --filter @cat-cafe/api run test:public   # result
```

## AC Checklist (Feature PRs only)

<!-- Copy Acceptance Criteria from the Feature Doc and check off completed items. -->
<!-- - [x] AC 1: description (evidence: test / screenshot) -->
<!-- - [ ] AC 2: description (Phase 2 scope) -->

## Host Kernel Admission Gate (Required for Host Code PRs)

> Spec: [`docs/architecture/host-kernel-whitepaper.md`](docs/architecture/host-kernel-whitepaper.md) (§4.1–§4.2) | Roadmap: #2286

- [ ] **Plugin-first / Neutral Expansion**: Confirmed this cannot live in `clowder-ai-plugins`; if extending Host, followed §4.1 3-step funnel and added only plugin-neutral primitives.
- [ ] **Zero Named Plugin / Vendor Branching**: No concrete plugin ID, vendor name, or vertical business branch added to Host core, plugin framework, or frontend shell.
- [ ] **Transition-Debt Exit Contract (if applicable)**: Any temporary bridge / dual-run compatibility layer declares ① exit trigger, ② cleanup tracking issue (`#...`), and ③ latest cleanup milestone.
- [ ] **Test Placement & Guard Hygiene**: New regression tests live in the owning module test directory (no new root `packages/api/test/{fNNN,prNNN,issueNNN}-*` patch files), and no new top-level `packages/api/src/domains/*` directory was added without architecture approval.
