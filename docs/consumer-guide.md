# DashboardKit consumer guide

> Read this when: building or reviewing an application that installs `@loykin/dashboardkit`.

Reference this file from the application's own `AGENTS.md`
(`node_modules/@loykin/dashboardkit/docs/consumer-guide.md`). AI tools do not reliably look inside
`node_modules`. API details are in the package `README.md`; this guide states the rules.

## Who owns what

| Concern | Owner |
|---|---|
| Dashboard config after `load()` | Engine |
| Variable values, time range, refresh interval | `DashboardStateStore` |
| Panel data, loading and error state | Engine |
| Datasource access, credentials, query text | Application adapter |
| Panel rendering, panel chrome, editor UI, persistence | Application |

Do not copy engine-owned state into `useState` or a global store. Two copies drift apart. Read it with
the hooks from `@loykin/dashboardkit/react`: `useDashboardConfig`, `usePanel`, `useVariable`.

## Setup

```tsx
// dashboard-engine.ts — one engine per dashboard session
export const stateStore = createBrowserDashboardStateStore()
export const engine = createDashboardEngine({ datasourceAdapter, panels, stateStore })

// DashboardPage.tsx
function DashboardPage({ config }: { config: DashboardInput }) {
  useLoadDashboard(engine, config)
  useEffect(() => () => engine.abortAll(), [])
  return <DashboardGrid engine={engine}>{renderPanel}</DashboardGrid>
}
```

- **Do** create the engine outside render, or in `useState(() => …)`. An engine created during render
  loses its cache and subscriptions on every render.
- **Do** pass a stable `config` reference: module constant, query cache result or `useMemo`. `load()`
  skips a reference it has already loaded, and a new object reloads the dashboard.
- **Do** import `@loykin/dashboardkit/styles` once. Panels overlap without it.
- **Do** call `abortAll()` when the user leaves the dashboard and `destroy()` when the engine is no
  longer needed. A destroyed engine cannot be reused.
- **Do** give the grid a parent with a definite width. `DashboardGrid` measures it.

## Datasource adapter

```ts
const datasourceAdapter: DashboardDatasourceAdapter = {
  async query(request, { variables, timeRange, signal }) {
    const res = await fetch('/api/query', {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queryId: request.query, options: request.options, variables, timeRange }),
    })
    if (!res.ok) throw new Error(`Query failed: ${res.status}`)
    return tableRowsToQueryResult(await res.json())
  },
}
```

- **Do** pass `signal` to every request. The engine aborts superseded queries, and without the signal
  they keep running on the backend.
- **Do** throw on failure. The message becomes the panel's `error`. An empty result reads as "no data".
- **Do** use `timeRange.from` and `timeRange.to`, which are ISO 8601 in every adapter method. The original
  expression (`now-6h`) is in `timeRange.raw`.
- **Don't** build SQL with `interpolate()`. Variable values come from the URL and are untrusted. Send
  them as parameters and bind them on the backend.
- **Don't** put credentials in `options` or in the config. The config is saved and shared.
- **Do** implement `metricFindQuery` if dashboards use `query` variables, and `queryAnnotations` if they use
  annotations. Without them the variable has status `error`, and `annotation-error` is emitted.
- **Do** expect several `metricFindQuery` calls at the same time. Independent variables load in parallel.
- **Do** return an unsubscribe function from `subscribe()`. When an adapter defines `subscribe` and
  returns nothing for a request, the engine queries that request with `query()`. One panel can mix both.

## Panels

- **Do** put data shaping in `transform` and drawing in `viewer`. `transform` runs once per result,
  `viewer` on every render.
- **Do** handle `loading`, `error` and empty data in every viewer. Keep showing existing `data` while
  `loading` is true, or auto refresh flashes the panel.
- **Do** attach `ref` from the render props to the panel root. It enables viewport virtualization:
  a panel outside the viewport is not refreshed until it scrolls into view. Scrolling alone does not
  query again.
- **Do** read options through `applyOptionDefaults(schema, options)`. Saved configs may lack fields
  added later.
- **Don't** fetch inside a viewer. The request would bypass variables, authorization, caching and
  cancellation.

## Variables

- **Do** reference a variable as `$name` or `${name}` in the panel title, `dataRequests[].query`,
  `dataRequests[].options` or `options`. The engine reads dependencies from there, and a panel that
  does not reference a variable is not refreshed when it changes.
- **Do** pass a `templateAdapter` ([README](../README.md#template-adapter)) if queries use another syntax,
  such as `{{ name }}` rendered by the backend. Otherwise the engine finds no references: panels keep
  showing data for the previous value, without an error.
- **Do** set a `defaultValue`. Every panel waits for a variable that has no value yet.
- **Do** set `keepSelection` if users may clear a variable or open links with values that are no longer
  listed. Otherwise such a selection is replaced.
- **Do** expect panels to show an error, and not to be queried, while a variable they reference has failed.
- **Do** choose the type by how the value is constrained:

| Value | Type |
|---|---|
| One of a list from the backend | `query` |
| One of a fixed list | `custom` |
| Free text | `textbox` |
| Fixed | `constant` |
| Time range / refresh interval controlled as a variable | `datetime` / `refresh` |

- **Do** define `acceptsValue` on a custom type for free-form input. Without it, a value outside the
  resolved options is replaced.
- **Do** set `refreshOnTimeRangeChange` on a `query` variable whose options depend on the time range.
- **Don't** create circular references. `load()`, `addVariable()` and `updateVariable()` throw
  `CircularDependencyError` and leave the current dashboard unchanged.
- **Do** expect `request.query` in `metricFindQuery` to be a string, array, object or undefined, as
  written in the config.

## State changes

| To change | Call |
|---|---|
| A variable | `engine.setVariable(name, value)` or `useVariable().setValue` |
| Time range or refresh interval | `stateStore.setPatch({ timeRange })`, `stateStore.setPatch({ refresh })` |
| Panels, variables, metadata | `addPanel`, `updatePanel`, `removePanel`, `addVariable`, `updateVariable`, `updateDashboard` |

- **Don't** mutate the object returned by `getConfig()`. Subscribers are not notified.
- **Do** save `engine.getConfig()`. Do not save `getPanelInstances()`, which contains repeated copies.
- **Do** pass `{ refresh: false }` for layout-only updates. Requests in flight continue.
- **Do** call `load()` with the whole config if the application keeps the document itself, for example after
  a save or an undo. With the same `id`, only what changed is queried. It is not a refresh: use
  `refreshAll()` for that.
- **Don't** read current values from `stateStore.getSnapshot()`. It lacks everything the user has not
  selected. Use the engine or the hooks.

## Refresh and cache

- Without `cacheTtlMs`, `refreshAll()` and auto refresh query the datasource every time.
- **Do** set `cacheTtlMs` for expensive queries, and keep it shorter than the refresh interval.
  Otherwise ticks within the TTL show cached data.
- **Do** call `refreshPanel(id)` for a manual reload button on a panel. It ignores the TTL.
- `dashboard.refresh` only stores the interval. **Do** create `createAutoRefreshAddon(engine)`, call
  `start()` on mount and `stop()` on unmount.

## Authorization

- `authorize` and `permissions` decide whether the client sends a query. **Do** enforce the same rules
  on the backend, because a user can call it directly.
- Compare `request.datasourceUid`, `request.panel?.id`, `request.variable?.name` and
  `request.annotation?.id`. To block a datasource everywhere, check `datasource:query`, which runs for
  every kind of query.

## Checklist

- [ ] The engine is created once and the config reference is stable.
- [ ] The adapter forwards `signal`, throws on failure and binds variables as parameters.
- [ ] Every viewer handles loading, error and empty data.
- [ ] Every variable a panel uses appears as `$name` in its request, title or options.
- [ ] Opening a copied URL restores the variables and the time range.
- [ ] Leaving and returning to the dashboard leaves no panel loading.
- [ ] The backend enforces permissions.
