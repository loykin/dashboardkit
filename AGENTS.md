# DashboardKit agent guide

`@loykin/dashboardkit` is a headless TypeScript dashboard runtime with an optional React adapter. The
engine owns the loaded config, resolves variables, runs panel queries and expands panel instances.
The host application owns layout chrome, panels, editor UI, datasources and persistence.

This file only points into `docs/`; rules live there. [docs/README.md](docs/README.md) explains the
layout and where new text belongs.

| Before you… | Read |
|---|---|
| Build an application on DashboardKit | [docs/consumer-guide.md](docs/consumer-guide.md) |
| Decide where a change belongs, or touch more than one folder under `src/` | [docs/architecture.md](docs/architecture.md) |
| Start any change, run the playground or build | [docs/playbooks/development.md](docs/playbooks/development.md) |
| Change `src/core/engine.ts` or `src/variables/variable-engine.ts` | [docs/playbooks/engine-state.md](docs/playbooks/engine-state.md) |
| Add or change an export, schema field, plugin contract or entrypoint | [docs/playbooks/public-api.md](docs/playbooks/public-api.md) |
| Add tests, or call a change done | [docs/playbooks/testing.md](docs/playbooks/testing.md) |
| Reverse or work around a past choice | [docs/decisions/](docs/decisions/) |
| Change user-visible behaviour | the matching section of [README.md](README.md), same change |

Working notes (plans, reports, scratch) go in `.working/` (gitignored), never in `docs/` or the repo
root.
