# Engine state and async work

> Read this when: changing `src/core/engine.ts` or `src/variables/variable-engine.ts`.
> Parent: [architecture.md](../architecture.md)

Variables, panels and state changes overlap in time. After every `await`, the user may have changed a
variable, moved a panel or opened another dashboard. Unless noted, the rules below are covered by
`test/runtime-regressions.test.ts`.

## State writes

- **Do** write to the state store from the engine through `writeEngineState()`. It marks only that write
  as the engine's own. A direct `stateStore.setPatch()` is handled as a user change and starts another
  refresh.
- **Don't** suppress state store events across an `await`. User changes made in that window would be
  lost.

- **Do** read current values with `readState()` or `varEngine.getValues()`. The store lacks unselected
  values ([decisions/0002](../decisions/0002-defaults-are-not-written-to-state.md)), and a URL store cannot
  tell `"a"` from `["a"]`, so a raw value may not have the shape the config declares.
- **Don't** keep a copy of a variable value, and don't write a default to the store.
- **Do** call `announceStateChange()` after a config change as well. A new default changes the state.
- **Do** validate input completely before changing state: `DashboardConfigSchema.parse()`, then
  `varEngine.validate()`. A rejected `load()` or edit leaves the engine as it was.

## After an await

- **Do** check that the work still applies before writing its result:

| Work | Check |
|---|---|
| Anything that belongs to the loaded dashboard | `const isCurrentLoad = trackLoad()` before, `isCurrentLoad()` after |
| Resolving one variable | `isLatest()` in `resolveOne()` |
| Starting the next variable of a `resolve()` | `session` in the variable engine |
| A panel query or stream | `isCurrentRun(panelId, run)` or `assertCurrentRun(panelId, run)` |

- **Do** read the state again after the `await`. A snapshot taken before it is outdated.

## Panel runs

A `PanelRun` in `panelRuns` holds everything that belongs to the latest execution of a panel: its abort
controller, inputs, status and stream subscriptions. A finished run stays with the status `done`, so that
a later load can tell whether the panel already shows the right data. A failed run is removed.

- **Do** add per-execution state to `PanelRun`. A separate map keyed by panel id has to be cleaned up on
  every path that replaces or removes a panel, and one is always missed.
- **Do** end runs with `stopPanels()`. It aborts, unsubscribes and settles the loading state together.
- **Do** stop a run only when its result is obsolete. `panelDataConfig()` decides this for config
  changes. A layout change keeps requests and streams alive.
- **Do** let the run tell whether a panel needs a query. A refresh of an inactive panel ends its run, and
  `setPanelActive()` then queries only a panel without a run for the current inputs. **Don't** add a flag
  for "outdated".
- **Do** include every input that affects the result in the cache key (`cacheKey()`) and in `inputs` in
  `buildPanelQueryContext()`.

## Loading

- **Do** resolve several variables with one `varEngine.resolve()` call. Separate calls query a shared
  dependent more than once.
- **Do** end `refreshDashboard()` with every panel showing data for the current inputs. The adapter receives
  all variables, also those the panel does not reference.
- **Do** make new background work stop on `abortAll()` and continue on the next `load()` of the same config.
- **Do** report a missing adapter method or an unknown plugin type as an error on the variable, panel or
  annotation that needs it. An empty result looks like valid data.

- **Don't** send a request that references a failed variable. Check with `findFailedVariable()`. After a
  resolution, use `affected` rather than `changed` to find what to query: a variable can recover without
  changing its value.

## Cache

- **Do** treat `refreshAll()` as a request for new data. Only `cacheTtlMs` allows a cached answer
  ([decisions/0001](../decisions/0001-refresh-queries-unless-ttl.md)).
- **Do** keep one result per request, so that the cache cannot grow with the values a user tries.

## Variables

- **Do** decide with `acceptsValue` whether a type keeps a value outside its options. **Don't** test for
  type ids in the variable engine.
- **Do** build `$__` builtins from the time range the request uses, including the `datetime` variable and
  explicit ranges.
- **Do** resolve time ranges with `resolveTimeRange()`, so panels, variables and annotations receive the
  same `from`, `to` and `raw`.
- **Do** parse refresh intervals with `parseRefreshInterval()`. The `refresh` variable and the auto-refresh
  addon have to accept the same values.
