# Architecture

> Read this when: deciding where a change belongs, or before changing more than one folder under `src/`.

## Modules

| Module | Owns | Must not |
|---|---|---|
| `src/schema/` | Zod schemas, inferred types, plugin and engine contracts, option validation | Contain runtime behaviour |
| `src/core/engine.ts` | Loaded config, panel state, panel queries, cache, events, public engine API | Import React |
| `src/core/state.ts`, `src/adapters/url-state.ts` | `DashboardStateStore` implementations: memory and URL | Know about panels or config |
| `src/core/authorization.ts` | Permission rules and the `authorize` hook | Run queries |
| `src/core/auto-refresh.ts` | Refresh timer, on top of the public engine API | Reach into engine internals |
| `src/variables/` | Variable types, option resolution, value selection, `$__` builtins | Query panels |
| `src/query/` | `$name` parsing, `interpolate()`, dependency graph, time expressions | Keep state |
| `src/panels/expansion.ts` | Runtime instances: repeat and row collapse | Change the saved config |
| `src/transforms/` | Pure functions over `QueryResult[]` | Keep state |
| `src/addons/` | Cross-filter, editor preview, layout, annotations | Use anything outside `CoreEngineAPI` |
| `src/hooks/`, `src/panels/DashboardGrid.tsx` | React adapter | Be imported by the root entrypoint |
| `packages/datasourcekit/` | Workspace package for datasource execution, used by the bridge tests | Know about dashboards |

React adapters subscribe to the engine's internal store with `useEngineState()`
(`src/internal/use-engine-state.ts`). Nothing else reads the store.

## State

| State | Lives in | Written by |
|---|---|---|
| Dashboard config | Engine store | `load()` and the CRUD methods |
| Selected variable values, time range, refresh | `DashboardStateStore` | Application, and the engine when it selects a first option or replaces an invalid value |
| Current values: selected, else the config default | Derived by `readState()` | Nobody |
| Variable options and status | Variable engine | Variable resolution |
| Panel instances | Engine store, derived from config and variables | `syncPanelInstances()` |
| Panel data | Engine store | `executePanel()` |
| Latest execution of each panel, and its inputs | `panelRuns` in the engine | `beginRun()`, `stopPanels()` |
| Cross-filter selections | Engine memory, never saved | `setPanelQueryScope()` |

## Flow of a variable change

```
setVariable(name, value)
  → stateStore.setPatch
  → handleStateChange                 compare with the last handled state
      → varEngine.resolve             resolve dependents, in parallel where possible
      → syncPanelInstances            repeat panels may change
      → executePanel                  panels that reference a changed variable
          → authorize → subscribe, or cache, or query → transform → panel state
```

`load()` and `refreshVariables()` run `refreshDashboard()`, which resolves variables in parallel and queries
each panel once the variables it waits for are ready. The rules are in
[README: Load Order](../README.md#load-order). A config with the loaded `id` goes through `loadNewVersion()`,
which keeps unchanged results ([decisions/0003](decisions/0003-same-id-is-a-new-version.md)).

## Entrypoints

| Import | File |
|---|---|
| `@loykin/dashboardkit` | `src/index.ts` (no React) |
| `/react` | `src/react.ts` |
| `/url-state` | `src/adapters/url-state.ts` |
| `/variables` | `src/variables-entrypoint.ts` |
| `/addons` | `src/addons-entrypoint.ts` |
| `/styles` | `src/styles.css` |
