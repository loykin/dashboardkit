# @loykin/dashboardkit

A headless TypeScript dashboard runtime for building dashboard viewers and
builders. It owns the loaded dashboard config, resolves variables, runs panel
queries, expands runtime panel instances, and exposes the latest saveable config.

The library is not a full dashboard application. It does not store dashboards in
a database, manage datasource credentials, or dictate your UI design.

## Features

- **Headless runtime**: bring your own layout, panels, editor UI, and persistence
- **Single source of truth**: after `load()`, the engine owns the editable
  dashboard config
- **Config CRUD**: add/remove panels, add/update/remove variables, update
  dashboard metadata, then save with `getConfig()`
- **Plugin model**: datasource adapter plus panel, variable type, and transform plugins
- **Optional structured requests**: panels can omit datasources entirely, or use
  `dataRequests[]` with datasource identity, query descriptor, request options,
  permissions, and hide state
- **Variable engine**: dependency DAG, downstream refresh, include-all, sorting,
  readiness checks, and time-range refresh support
- **URL-safe state model**: variables, time range, and refresh can come from URL
  query params without pruning unknown app-owned query keys
- **Panel expansion**: repeat panels and row collapse are runtime expansions, not
  saved panel copies
- **Panel query cache**: panel-scoped cache with targeted invalidation
- **Authorization hook**: block panel, variable, and datasource queries before a
  datasource adapter runs
- **Addon model**: cross-filter, panel editor helpers, and annotations are
  opt-in addons built on the public engine API
- **React adapter**: `DashboardGrid`, hooks, and URL state adapter are optional
  entrypoints
- **ESM + CJS**: ships both builds with full TypeScript declarations

## Installation

```bash
pnpm add @loykin/dashboardkit
```

React rendering helpers are optional but require these peer dependencies:

```bash
pnpm add react react-dom react-grid-layout
```

`zod` and `zustand` are bundled dependencies and do not need to be installed
separately.

## Package Entrypoints

```ts
import { createDashboardEngine } from '@loykin/dashboardkit'
import { DashboardGrid, usePanel } from '@loykin/dashboardkit/react'
import { createBrowserDashboardStateStore } from '@loykin/dashboardkit/url-state'
import { builtinVariableTypes } from '@loykin/dashboardkit/variables'
import { createCrossFilterAddon } from '@loykin/dashboardkit/addons'
import '@loykin/dashboardkit/styles'
```

The root entrypoint stays headless. React components and browser URL state live
behind optional subpath entrypoints so non-React runtimes do not need those peer
dependencies.

## Core Model

DashboardKit separates two kinds of state:

- **Dashboard config** — panels, variables, layout, links, permissions. After
  `engine.load(config)` the engine owns this and exposes it through CRUD APIs.
- **Dashboard input state** — selected variable values, time range, and refresh
  interval. This lives in a `DashboardStateStore`, which can be memory-backed,
  URL-backed, or app-provided.

Unknown URL query params are preserved. A variable named `country` reads/writes
`var-country` but the library never touches unrelated keys like `auth-token` or
app-specific router params.

## Quick Start

```tsx
import {
  createDashboardEngine,
  builtinVariableTypes,
  definePanel,
  queryResultToTableRows,
  tableRowsToQueryResult,
} from '@loykin/dashboardkit'
import type { DashboardDatasourceAdapter, PanelViewerProps } from '@loykin/dashboardkit'
import {
  DashboardGrid,
  useLoadDashboard,
} from '@loykin/dashboardkit/react'

// 1. Implement a datasource adapter
const myDatasource: DashboardDatasourceAdapter = {
  async query(request, context) {
    const res = await fetch('/api/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: request.query,
        variables: context.variables,
        timeRange: context.timeRange,
      }),
    })
    return tableRowsToQueryResult(await res.json())
  },
}

// 2. Define a panel plugin — transform + viewer in one place
const tablePanel = definePanel({
  id: 'table',
  name: 'Table',
  optionsSchema: {},
  transform(results) {
    return results[0] ? queryResultToTableRows(results[0]).rows : []
  },
  viewer({ data, loading, error }: PanelViewerProps<unknown, unknown[][]>) {
    if (loading) return <div>Loading…</div>
    if (error)   return <div>{error}</div>
    return <pre>{JSON.stringify(data, null, 2)}</pre>
  },
})

// 3. Create the engine
const engine = createDashboardEngine({
  datasourceAdapter: myDatasource,
  panels: [tablePanel],
  variableTypes: builtinVariableTypes,
})

// 4. Define a dashboard config
const dashboard = {
  schemaVersion: 1 as const,
  id: 'sales',
  title: 'Sales',
  variables: [
    {
      name: 'country',
      type: 'query',
      label: 'Country',
      dataRequest: { id: 'q', uid: 'main-api', type: 'backend', query: 'countries' },
    },
  ],
  panels: [
    {
      id: 'orders',
      type: 'table',
      title: 'Orders',
      gridPos: { x: 0, y: 0, w: 12, h: 8 },
      dataRequests: [
        { id: 'main', uid: 'main-api', type: 'backend', query: 'orders.list', options: { country: '$country' } },
      ],
    },
  ],
}

// 5. Render — generic renderer looks up the registered viewer by panel type
function DashboardPage() {
  useLoadDashboard(engine, dashboard)

  return (
    <DashboardGrid engine={engine}>
      {({ panelType, data, loading, error, options, config, rawData, ref }) => {
        const Viewer = engine.getPanelPlugin(panelType)?.viewer
        return (
          <div ref={ref as React.Ref<HTMLDivElement>} style={{ height: '100%' }}>
            {Viewer
              ? <Viewer data={data} loading={loading} error={error} options={options} panel={config} variables={{}} width={0} height={0} rawData={rawData} />
              : <div>Unknown panel: {panelType}</div>}
          </div>
        )
      }}
    </DashboardGrid>
  )
}
```

### Variable dependency detection

The engine scans panel titles, repeat expressions, `dataRequests[].query`,
`dataRequests[].options`, and panel `options` for `$varname` references to build
the dependency graph. Variable query requests are scanned the same way. A panel
only re-queries when a variable it references changes. **There is no separate
declaration** — putting `country: '$country'` anywhere in the request or panel
options is sufficient.

## Builder Flow

```ts
// Add a panel
await engine.addPanel({
  id: 'latency',
  type: 'stat',
  title: 'P95 Latency',
  gridPos: { x: 0, y: 0, w: 6, h: 4 },
  dataRequests: [{ id: 'q', uid: 'main-api', type: 'backend', query: 'latency.p95' }],
})

// Update a panel (cannot change its id)
await engine.updatePanel('latency', { title: 'Latency (p95)', options: { unit: 'ms' } })

// Remove a panel
await engine.removePanel('latency')

// Add a variable
await engine.addVariable({ name: 'env', type: 'custom', options: { values: 'prod,staging' } })

// Update a variable (cannot rename — update all $env references manually first)
await engine.updateVariable('env', { label: 'Environment', defaultValue: 'prod' })

// Remove a variable
await engine.removeVariable('env')

// Patch dashboard metadata (cannot change id, schemaVersion, panels, or variables)
await engine.updateDashboard({ title: 'Production dashboard', tags: ['prod'] })

// Save and reload
const saved = engine.getConfig()
// ... persist saved somewhere ...
engine.load(saved, { statePolicy: 'preserve' }) // keeps variable selections
```

`statePolicy` options:

| Value | Behaviour |
|---|---|
| `'preserve'` (default) | Keep the selected variable values, time range, and refresh interval |
| `'replace-dashboard-variables'` | Remove the selected variable values, so that the config defaults apply |

A config with the `id` of the loaded dashboard is applied as a new version of it.
Panels and variables that did not change keep their data and are not queried
again. Pass `force: true` to load everything from the start.

## Datasource Adapter

DashboardKit queries data through a single `DashboardDatasourceAdapter`
interface. The engine has no built-in notion of individual datasource plugins —
you provide one object that implements the adapter, and the engine calls it for
every panel query, variable query, and annotation query.

This makes it straightforward to connect any execution layer: a direct fetch,
`@loykin/datasourcekit`, a mock, or a proxy to a backend API.

Datasources are optional. A dashboard can render static, derived, embedded, or
app-owned panels without configuring any datasource adapter as long as those
panels do not declare `dataRequests[]`.

```ts
import { tableRowsToQueryResult } from '@loykin/dashboardkit'
import type { DashboardDatasourceAdapter } from '@loykin/dashboardkit'

const adapter: DashboardDatasourceAdapter = {
  // Required: called for every panel data request
  async query(request, context) {
    // DashboardKit does NOT interpolate queries — decide here how to use
    // the raw query descriptor and resolved variables.
    const { variables, timeRange, signal } = context
    const res = await fetch('/api/query', {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: request.query, variables, timeRange }),
    })
    return tableRowsToQueryResult(await res.json())
  },

  // Optional: streaming alternative — return an unsubscribe function
  subscribe(request, context, onData, onError) {
    const ws = openWebSocket(request.query, context)
    ws.onmessage = (e) => onData(JSON.parse(e.data))
    ws.onerror = (e) => onError(new Error(String(e)))
    return () => ws.close()
  },

  // Optional: called for `query`-type variables
  async metricFindQuery(request, context) {
    const items = await fetch(`/api/lookup?q=${request.query}&env=${context.variables['env']}`).then((r) => r.json())
    return items.map((v: string) => ({ label: v, value: v }))
  },
}
```

`query()` and all other methods receive a `DashboardDatasourceContext`:

```ts
interface DashboardDatasourceContext {
  variables: Record<string, string | string[]>
  timeRange?: { from: string; to: string; raw?: { from: string; to: string } }
  authContext?: AuthContext
  signal?: AbortSignal
  builtins?: Record<string, string>
  // set when called from a panel query
  dashboardId?: string
  panelId?: string
  requestId?: string
}
```

### Caching

The latest result of each panel request is cached. It is reused only for the same
request, variables, time range, and user. Set `cacheTtlMs` on the adapter or on a
data request to choose how long it is reused.

| | No `cacheTtlMs` | With `cacheTtlMs` |
|---|---|---|
| `refreshAll()`, auto refresh | Queries again | Uses the cache until the TTL expires |
| `refreshPanel(id)` | Queries again | Queries again |

A panel outside the viewport is not queried. When it returns, it is queried only if
a refresh or a change made its result outdated in the meantime. `usePanel` and
`DashboardGrid` report this through the panel ref. Without them, call
`engine.setPanelActive(panelId, active)`.

With `staleWhileRevalidate: true`, an expired result is shown while the new one
loads. `invalidateCache(panelIds?)` drops cached results regardless of TTL.

For multi-datasource routing, implement the dispatch yourself:

```ts
const adapters = new Map([
  ['prometheus', prometheusAdapter],
  ['postgres', postgresAdapter],
])

const adapter: DashboardDatasourceAdapter = {
  query(request, context) {
    const ds = adapters.get(request.uid)
    if (!ds) return Promise.reject(new Error(`datasource "${request.uid}" not found`))
    return ds.query(request, context)
  },
}
```

Return value must be `QueryResult` — the frame-oriented shape where each frame
is a named table or series with typed fields and columnar values.

```ts
interface QueryResult {
  frames: Array<{
    name?: string
    frameType: string
    fields: Array<{
      name: string
      type?: string
      labels?: Record<string, string>
      values: unknown[]
      meta?: Record<string, unknown>
    }>
    meta?: Record<string, unknown>
  }>
  stats?: QueryStats
  inspect?: QueryInspect
  meta?: Record<string, unknown>
}
```

`tableRowsToQueryResult()` and `queryResultToTableRows()` are convenience
helpers for panels or backends that still prefer row-oriented `{ columns, rows }`
tables at their boundary.

## Panel Plugin

```tsx
import { definePanel, applyOptionDefaults, queryResultToTableRows } from '@loykin/dashboardkit'
import type { PanelViewerProps } from '@loykin/dashboardkit'

interface StatOptions { unit: string; threshold: number; color: string }

const statPanel = definePanel({
  id: 'stat',
  name: 'Stat',
  optionsSchema: {
    unit:      { type: 'string', label: 'Unit', default: 'short' },
    threshold: { type: 'number', label: 'Threshold', default: 0, min: 0 },
    color:     { type: 'color',  label: 'Color', default: '#3b82f6' },
    inverted:  { type: 'boolean', label: 'Invert', default: false },
    mode:      { type: 'select', label: 'Mode', default: 'last',
                 choices: [{ label: 'Last', value: 'last' }, { label: 'Sum', value: 'sum' }] },
  },
  transform(results: QueryResult[]) {
    const rows = results[0] ? queryResultToTableRows(results[0]).rows : []
    return rows.at(-1)?.[0] ?? null
  },
  viewer({ data, loading, error, options: rawOptions, panel }: PanelViewerProps<StatOptions, unknown>) {
    const options = applyOptionDefaults(statPanel.optionsSchema, rawOptions) as StatOptions
    if (loading) return <div>Loading…</div>
    if (error)   return <div style={{ color: 'red' }}>{error}</div>
    return (
      <div style={{ color: options.color, fontSize: 32, textAlign: 'center' }}>
        {String(data ?? '—')} {options.unit}
      </div>
    )
  },
})
```

`viewer` is the React component registered for this panel type. The engine
renders it via `getPanelPlugin(type)?.viewer` — no manual `if (type === 'stat')`
switch needed. `applyOptionDefaults` fills in missing fields from `optionsSchema`.

Option schema field types: `string`, `number`, `boolean`, `select`,
`multiselect`, `color`, `json`, `array`. Validation metadata: `required`,
`default`, `min`, `max`, `integer`, `minLength`, `maxLength`, `pattern`,
`choices`, `items`, `minItems`, `maxItems`, custom `validate()`.

## Variable Types

Built-in variable types are registered by default when `variableTypes` is omitted.
Pass `variableTypes` only when you want to add custom types or intentionally
replace the default registry.
Pass `variableTypes: []` to disable all built-in variable types.

```ts
import { createDashboardEngine, builtinVariableTypes } from '@loykin/dashboardkit'

const engine = createDashboardEngine()

const engineWithCustomTypes = createDashboardEngine({
  variableTypes: [...builtinVariableTypes, myType],
})
```

Built-in types:

| `type` | Description |
|---|---|
| `query` | Calls `metricFindQuery(request, context)` on the datasource adapter and populates options from the result |
| `custom` | Static values. `options.values` accepts a comma-separated string (`'KR,US,JP'`), a string array (`['KR', 'US', 'JP']`), or `{ label, value }[]` |
| `textbox` | Free-text input with `defaultValue`. Keeps any value the user enters |
| `constant` | Fixed hidden value |
| `interval` | Time interval picker (`1m`, `5m`, `1h`, …) |
| `datetime` | Time range encoded as `from\|to`, e.g. `now-6h\|now`. Overrides the dashboard time range |
| `refresh` | Auto-refresh interval. Accepts any interval in `s`, `m` or `h` up to `24h` unless `options.values` lists the choices |

Custom variable types can be added with `defineVariableType()`:

```ts
import { defineVariableType } from '@loykin/dashboardkit'

const myType = defineVariableType<{ endpoint: string }>({
  id: 'my-type',
  name: 'My Type',
  optionsSchema: { endpoint: { type: 'string', label: 'Endpoint' } },
  async resolve(config, options, ctx) {
    const items = await fetch(options.endpoint).then((r) => r.json())
    return items.map((v: string) => ({ label: v, value: v }))
  },
})

const engine = createDashboardEngine({
  variableTypes: [...builtinVariableTypes, myType],
})
```

After each resolution, a value that is not among the resolved options is
replaced by the default or the first option. A type for free-form input keeps
such values with `acceptsValue`:

```ts
const emailType = defineVariableType({
  id: 'email',
  name: 'Email',
  optionsSchema: {},
  async resolve() { return [] },
  acceptsValue: (value) => value.includes('@'),
})
```

Set `keepSelection: true` on a variable of any type to keep what the user
selected, also when it is empty or not among the options. A selection that is not
among the options is still replaced when a variable it depends on changes.

If a variable fails to resolve, the variables and panels that reference it are not
queried. They get the error `Variable "name" failed: …`, and panels keep the data
they already show. `refreshAll()` tries failed variables again.

## State Store and URL State

```ts
import { createBrowserDashboardStateStore } from '@loykin/dashboardkit/url-state'

const stateStore = createBrowserDashboardStateStore()

const engine = createDashboardEngine({ stateStore, datasourceAdapter, panels, variableTypes })

// Load with preserved variable values from URL
engine.load(config, { statePolicy: 'preserve' })

// Write state — syncs to URL query params automatically
engine.setVariable('country', 'KR')
stateStore.setPatch({ timeRange: { from: 'now-6h', to: 'now' }, refresh: '30s' })
```

The state store holds what was selected. Config defaults are not written to it, so
read current values from the engine (`getVariable()`, `getTimeRange()`,
`getRefresh()`) or the hooks, not from `stateStore.getSnapshot()`.

Variable `country` reads/writes `?var-country=KR`. Unknown URL params are
preserved.

## Addons

Addons are opt-in and built on top of `CoreEngineAPI`. They do not modify the
engine — they return a separate API object.

### Cross-filter

```ts
import { createCrossFilterAddon } from '@loykin/dashboardkit'

const cf = createCrossFilterAddon(engine)

cf.setPanelSelection('bar-chart', { region: 'KR' }) // scopes other panels' queries
cf.clearPanelSelection('bar-chart')
cf.clearAllPanelSelections()
cf.getPanelSelections() // → Record<panelId, Record<dimension, value>>
```

`setPanelSelection` writes a query scope to the target panel via
`engine.setPanelQueryScope()`, then invalidates the cache and refreshes all
panels. The scope values are merged into `variables` when querying other panels.
The panel that made the selection keeps showing all of its data.

### Editor

```ts
import { createEditorAddon } from '@loykin/dashboardkit'

const editor = createEditorAddon(engine)

// Preview a data request without committing it
const result = await editor.previewDataRequest({
  id: 'preview', uid: 'main-api', type: 'backend', query: 'orders.list',
})

// Preview a panel with a temporary config (for live editor preview)
const { data, rawData } = await editor.previewPanel('orders', {
  ...currentPanel,
  dataRequests: [{ id: 'q', uid: 'main-api', type: 'backend', options: { by: 'country' } }],
})
```

## React Adapter

### DashboardGrid

```tsx
import { DashboardGrid } from '@loykin/dashboardkit/react'

<DashboardGrid engine={engine} editable onLayoutChange={handleLayout}>
  {(props) => (
    // props: { panelId, panelType, instance, config, options, data, loading, error, ref, viewportRef }
    <MyPanel {...props} />
  )}
</DashboardGrid>
```

`DashboardGrid` measures its container width and drives the react-grid-layout
underneath. Import `@loykin/dashboardkit/styles` once in your app to enable the
required grid positioning and resize handle styles. Pass `editable` to enable
drag and resize.

`PanelRenderProps`:

```ts
interface PanelRenderProps {
  panelId: string
  panelType: string
  instance: PanelRuntimeInstance  // runtime-expanded instance (may differ from origin for repeat panels)
  config: PanelConfig             // resolved panel config
  options: Record<string, unknown>
  fieldConfig?: FieldConfig
  data: unknown                   // output of panel.transform(results)
  rawData: QueryResult[] | null
  loading: boolean
  error: string | null
  ref: React.RefCallback<HTMLElement>  // attach to panel root for viewport virtualization
  viewportRef: React.RefCallback<HTMLElement>
  measureRef: React.RefCallback<HTMLElement>
}
```

### Styling

DashboardKit provides the grid positioning and resize handle CSS. Panel chrome,
cards, typography, spacing, and theme tokens remain the host application's
responsibility.

Import the stylesheet once from your application root:

```ts
import '@loykin/dashboardkit/styles'
```

The stylesheet includes the required `react-grid-layout` positioning rules and a
small resize handle mark. The resize handle can be themed with CSS variables:

| Variable | Default | Description |
|---|---|---|
| `--dk-resize-handle-size` | `20px` | Width and height of the invisible resize hit area |
| `--dk-resize-handle-z-index` | `10` | Stacking order for resize handles |
| `--dk-resize-handle-inset` | `3px` | Distance from the handle mark to the panel edge |
| `--dk-resize-handle-mark-size` | `5px` | Width and height of the corner mark |
| `--dk-resize-handle-mark-width` | `2px` | Stroke width of the corner mark |
| `--dk-resize-handle-color` | `rgba(0, 0, 0, 0.4)` | Stroke color of the corner mark |
| `--dk-resize-handle-mark-radius` | `3px` | Radius on the corner mark |

Example theme override:

```css
.dashboard-shell {
  --dk-resize-handle-color: rgba(0, 0, 0, 0.35);
  --dk-resize-handle-inset: clamp(4px, calc(var(--radius, 0px) * 0.4), 12px);
  --dk-resize-handle-mark-radius: 3px;
}

.dark .dashboard-shell {
  --dk-resize-handle-color: rgba(255, 255, 255, 0.4);
}
```

The stylesheet subpath also ships a TypeScript declaration, so
`import '@loykin/dashboardkit/styles'` works with package exports aware bundlers
and TypeScript configurations.

### Hooks

```ts
// Load a dashboard config into the engine (idempotent — skips if same ref)
useLoadDashboard(engine, config, options?)

// Subscribe to the loaded config, including edits made through the engine
const config = useDashboardConfig(engine) // DashboardConfig | null

// Subscribe to panel state (data, loading, error)
const { data, loading, error } = usePanel<T>(engine, panelId)

// Subscribe to a variable (value, options list, loading, setter)
const { value, options, loading, setValue } = useVariable(engine, name)

// Subscribe to all engine events
useEngineEvent(engine, (event) => { ... })

// Notify when dashboard config changes
useConfigChanged(engine, () => { ... })

// Draft editor helpers — keeps uncommitted state separate from the engine
const draft = usePanelDraftEditor(engine, panelId)
```

### Engine Events

```ts
engine.subscribe((event) => {
  switch (event.type) {
    case 'config-changed':      // dashboard config was mutated
    case 'panel-loading':       // a panel query started
    case 'panel-data':          // a panel received data
    case 'panel-error':         // a panel query failed
    case 'time-range-changed':
    case 'refresh-changed':
    case 'variable-changed':    // a variable value or options changed
    case 'panel-selection-changed': // cross-filter selection changed
    case 'annotation-error':        // an annotation query failed
    case 'authorization-denied':    // a query was blocked by the authorize hook
  }
})
```

## API Overview

### Engine

```ts
// Config
engine.load(config, options?)                     // { statePolicy?: 'preserve' | 'replace-dashboard-variables' }
engine.getConfig()                                // → DashboardConfig | null

// Panels
engine.addPanel(panel, options?)
engine.updatePanel(panelId, patch, options?)
engine.removePanel(panelId, options?)
engine.getPanelInstances()                        // runtime-expanded instances
engine.getPanelInstance(instanceId)
engine.getPanelDependencies(panelId)              // which variables a panel depends on
engine.getPanelReadiness(panelId)
engine.setPanelActive(panelId, active)            // in view or not; usePanel calls it
engine.refreshPanel(panelId)                      // always queries again
engine.refreshAll()                               // respects cacheTtlMs
engine.validatePanelOptions(type, options)

// Variables
engine.addVariable(variable, options?)
engine.updateVariable(name, patch, options?)
engine.removeVariable(name, options?)
engine.setVariable(name, value)
engine.getVariable(name)
engine.refreshVariable(name)
engine.refreshVariables()
engine.getVariableReadiness(names)

// Dashboard metadata
engine.updateDashboard(patch, options?)
engine.getTimeRange()                             // read-only; write via stateStore
engine.getRefresh()                               // read-only; write via stateStore

// Authorization
engine.setAuthContext(context)
engine.getAuthContext()

// Primitives (for addon authoring)
engine.setPanelQueryScope(panelId, scope | null)  // cross-filter scope per panel
engine.getPanelQueryScopes()
engine.executeDataRequest(request, options?)      // can run without a loaded dashboard
engine.listDatasourceNamespaces(datasourceUid, options?)
engine.listDatasourceFields(datasourceUid, request, options?)
engine.healthCheckDatasource(datasourceUid, options?)
engine.validateDatasourceQuery(datasourceUid, query, options?)
engine.applyPanelTransforms(type, results)
engine.invalidateCache(panelIds?)
engine.queryAnnotations(timeRange?)

// Lifecycle
engine.abortAll()   // cancel panel and variable queries (keep engine alive)
engine.destroy()    // cancel requests + clear listeners + unsubscribe store

// Runtime registration (add plugins after creation)
engine.registerPanel(def)
engine.registerVariableType(def)
engine.registerTransform(def)

// Events
engine.subscribe(listener)     // → unsubscribe function
```

## Query Interpolation

`interpolate()` is a standalone utility — it is not called automatically by the
engine. Use it inside a datasource `query()` method when you want template-style
variable substitution.

```ts
import { interpolate } from '@loykin/dashboardkit'
import type { DashboardDatasourceAdapter } from '@loykin/dashboardkit'

const postgresAdapter: DashboardDatasourceAdapter = {
  async query(request, context) {
    const sql = interpolate(String(request.query), {
      variables: context.variables,
      builtins: {
        from: String(context.timeRange?.from ?? ''),
        to:   String(context.timeRange?.to   ?? ''),
      },
      functions: {},
      formatters: {
        // custom format: ${city:sqlin} → 'seoul', 'busan'
        sqlin: (val) =>
          (Array.isArray(val) ? val : [val]).map((v) => `'${v}'`).join(', '),
      },
    })
    return runQuery(sql)
  },
}
```

Built-in format specifiers: `csv`, `pipe`, `json`, `sqlstring`, `sqlin`,
`glob`, `regex`, `queryparam`, `text`, `raw`.

Syntax:
- `$varname` — default format
- `${varname:format}` — named format
- `$__timeFilter(col)` — built-in function (if registered in `functions`)

## Template Adapter

DashboardKit uses `templateAdapter.parseRefs()` only for dependency detection.
The default adapter understands `$country` and `${country:sqlstring}` syntax.
If your app uses another template syntax, inject an adapter when creating the
engine:

```ts
const engine = createDashboardEngine({
  datasourceAdapter,
  panels,
  variableTypes: builtinVariableTypes,
  templateAdapter: {
    parseRefs(template) {
      const refs = [...template.matchAll(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*}}/g)]
        .map((m) => m[1])
      return { refs: [...new Set(refs)], template }
    },
  },
})
```

This connects custom syntax such as `{{country}}` to the variable dependency
DAG, downstream variable refresh, and panel refresh. It does not change query
rendering: datasources or application code still decide how to interpolate the
actual query text before execution.

## Transforms

Panel plugins can call `applyTransforms()` directly, or use
`engine.applyPanelTransforms(type, results)` to apply the transform list declared
on a panel plugin. Built-ins include row filtering, grouping, sorting,
calculated fields, renaming, merging, and `joinByField`.

```ts
import { applyTransforms } from '@loykin/dashboardkit'

const joined = applyTransforms(results, [
  { type: 'joinByField', field: 'host', mode: 'outer' },
])
```

## Authorization

```ts
const engine = createDashboardEngine({
  authContext: { subject: { id: 'user-1', roles: ['viewer'] } },
  authorize(request) {
    // request.action: 'panel:query' | 'variable:query' | 'annotation:query' | 'datasource:query'
    // request.datasourceUid, request.dashboard, request.panel?, request.variable?, request.annotation?
    if (request.action === 'datasource:query' && request.datasourceUid === 'admin-only') {
      return { allowed: false, reason: 'Viewers cannot query admin datasource' }
    }
    return true
  },
})

// Update auth context at runtime (e.g. after login)
engine.setAuthContext({ subject: { id: 'user-2', roles: ['admin'] } })
```

`authorize` runs before panel, variable, annotation, and preview queries. A denied
annotation query returns no annotations and emits `authorization-denied` and
`annotation-error`. The check runs in the browser, so the backend must enforce
the same permissions.

## Engine Lifecycle

The engine should live for the lifetime of the dashboard session. Abort in-flight
requests when navigating away, and destroy when the engine is no longer needed.

```ts
// React — abort when leaving the dashboard section, destroy on app unmount
useEffect(() => () => engine.abortAll(), [engine])   // layout-level effect
useEffect(() => () => engine.destroy(),  [engine])   // app-level effect
```

Loading the same config object again after `abortAll()` continues where it
stopped: only unfinished variables and panels are queried. Any other config object
is a new visit and is queried completely.

### Load Order

`load()` resolves independent variables at the same time and dependents after
their parents. A panel is queried once these variables are resolved:

- the ones it references, and a `datetime` variable if there is one
- any variable that has neither a selected value nor a default

If another variable then changes to a different value, the panel is queried again,
because the adapter receives all variables. Give variables a `defaultValue` so
that panels do not have to wait for them.

## Dashboard Config Schema

```ts
interface DashboardInput {
  schemaVersion: 1
  id: string
  title: string
  description?: string
  tags?: string[]
  variables?: VariableInput[]
  panels: PanelInput[]
  layout?: { cols?: number; rowHeight?: number }
  timeRange?: { from?: string; to?: string }
  refresh?: '' | '5s' | '10s' | '30s' | '1m' | '5m' | '15m' | '30m' | '1h'
  links?: PanelLink[]
  permissions?: PermissionRule[]
}
```

`schemaVersion` is currently `1`. `DashboardInput` accepts omitted defaults;
`DashboardConfig` is the fully-parsed output.

## Playground

The playground lives in `playground/` and is the single deployable demo app.
It includes a full dashboard demo (panel editor, variables, datasource management)
alongside feature-specific examples for every engine capability.

```bash
cd playground
pnpm dev
```

Navigate using the sidebar. Key sections:

- **Full Dashboard** — complete dashboard with panel editor, variable bar,
  datasource CRUD, cross-filter, and stale-data-while-loading behavior
- **Operations Viewer** — variables, time range, row panels, editable grid
- **Explore Cross-filter** — chart cross-filtering and preview/edit sync
- **Builder Lifecycle** — config CRUD, save with `getConfig()`, reload
- **interpolate()** — variable interpolation with custom formatters
- **Template Adapter** — custom `{{var}}` dependency parsing
- **Transforms** — transform pipeline including `joinByField`
- **URL State** — URL-backed dashboard state store

## Development

Contributor docs start at [AGENTS.md](AGENTS.md). Applications that install the
package follow the [consumer guide](docs/consumer-guide.md).

```bash
pnpm type-check
pnpm test
pnpm build
pnpm pack --dry-run
```

## License

MIT
