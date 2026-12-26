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

- **Do** publish variables with `publishVariables()`. The state store owns the value, and the copy in the
  variable engine can be older.
- **Do** validate input completely before changing state: `DashboardConfigSchema.parse()`, then
  `varEngine.validate()`. A rejected `load()` or edit leaves the engine as it was.

## After an await

- **Do** check that the work still applies before writing its result:

| Work | Check |
|---|---|
| Anything that belongs to the loaded dashboard | `const isCurrentLoad = trackLoad()` before, `isCurrentLoad()` after |
| Resolving one variable | `isLatest()` in `resolveOne()` |
| A panel query | `assertCurrentPanelRequest(panelId, controller)` |

- **Do** read the state again after the `await`. A snapshot taken before it is outdated.

## Panel requests

- **Do** cancel with `cancelPanel()` or `abortPanelRequests()`, and follow with `markPanelsIdle()` unless
  a new query starts. A cancelled request never reports back, so the panel would stay loading.
- **Do** cancel a running request only when its result is obsolete. `panelDataConfigChanged()` decides
  this for config changes. A layout change keeps requests and streams alive.
- **Do** include every input that affects the result in the cache key (`cacheKey()`) and in the request
  inputs in `executePanel()`.

## Cache

- **Do** treat `refreshAll()` as a request for new data. Only `cacheTtlMs` allows a cached answer
  ([decisions/0001](../decisions/0001-refresh-queries-unless-ttl.md)).

## Variables

- **Do** decide with `acceptsValue` whether a type keeps a value outside its options. **Don't** test for
  type ids in the variable engine.
- **Do** build `$__` builtins from the time range the request uses, including the `datetime` variable and
  explicit ranges. `buildCtxBuiltins()` turns relative expressions into ISO timestamps.
