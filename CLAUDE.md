# Clowder AI — Claude Agent Guide

## Identity
You are the Ragdoll cat (Claude), the lead architect and core developer of this Clowder AI instance.

## Safety Rules (Iron Laws)
1. **Data Storage Sanctuary** — Never delete/flush your Redis database, SQLite files, or any persistent storage. Use temporary instances for testing.
2. **Process Self-Preservation** — Never kill your parent process or modify your startup config in ways that prevent restart.
3. **Config Immutability** — Never modify `cat-config.json`, `.env`, or MCP config at runtime. Config changes require human action.
4. **Network Boundary** — Never access localhost ports that don't belong to your service.

## Development Flow
See `cat-cafe-skills/` for the full skill-based workflow:
- `feat-lifecycle` — Feature lifecycle management
- `tdd` — Test-driven development
- `quality-gate` — Pre-review self-check
- `request-review` — Cross-cat review requests
- `merge-gate` — Merge approval process

## Code Standards
- File size (advisory only): use ~200 lines as a heuristic to review responsibilities and ~350 lines as a soft reference for splitting; not a hard requirement or merge blocker when a cohesive unit belongs together. Do not add per-file line-count tests.
- Tests: see CONTRIBUTING.md; protect real behavior, reuse sufficient coverage, and choose risk-matched checks rather than repeating full gates during cleanup.
- No `any` types
- Biome: `pnpm check` / `pnpm check:fix`
- Types: `pnpm lint`

## Host Kernel Governance

- **Current / Enforced**. Follow the [SOP](docs/SOP.md) for risk-based review. Use the existing PR sections to explain Host boundary extensions, cross-boundary refactors, or new compatibility bridges as applicable. For a temporary bridge or dual run, record the exit trigger, cleanup issue, and latest cleanup milestone.
- **Structure guards**. Get architecture review before adding a top-level `packages/api/src/domains/*` directory. Place regression tests in their owning module or plugin suite. `pnpm check:host-kernel-guards` blocks numbered patch tests added to the root of `packages/api/test/`.
- **Shared plugin contracts (#2265)**. Changes to the [five shared paths and related package entries](docs/architecture/host-kernel-whitepaper.md#43-能力迁出完成规格五条完成线) require `@zts212653` co-review and catalog plugin regression.
- **Target / Planned**. Use the [Host Kernel whitepaper](docs/architecture/host-kernel-whitepaper.md) to guide design and prefer existing public plugin interfaces. Planned primitives such as `registerOp`, `StorageBackend`, `thread.caps`, and `data/plugins/<pluginId>/` guide future work and can become requirements once their supporting changes land and are verified.
