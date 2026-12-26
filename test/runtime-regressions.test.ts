import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyTransforms,
  createAutoRefreshAddon,
  createDashboardEngine,
  createMemoryDashboardStateStore,
  interpolateVariables,
  parseRefs,
  queryResultToTableRows,
  tableRowsToQueryResult,
} from '@loykin/dashboardkit'
import { createUrlQueryDashboardStateStore } from '@loykin/dashboardkit/url-state'
import type {
  CreateDashboardEngineOptions,
  DashboardDatasourceAdapter,
  DashboardDatasourceContext,
  DashboardInput,
  PanelInput,
  QueryResult,
  VariableInput,
  VariableOption,
} from '@loykin/dashboardkit'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5))
const result = (): QueryResult => tableRowsToQueryResult({ columns: [{ name: 'v' }], rows: [[1]] })
const options = (...values: string[]): VariableOption[] => values.map((value) => ({ label: value, value }))

function panel(id: string, query = 'static', extra: Partial<PanelInput> = {}): PanelInput {
  return {
    id,
    type: 'table',
    gridPos: { x: 0, y: 0, w: 6, h: 4 },
    dataRequests: [{ id: 'main', uid: 'ds', type: 'test', query }],
    ...extra,
  }
}

function dashboard(patch: Partial<DashboardInput> = {}): DashboardInput {
  return { schemaVersion: 1, id: 'd', title: 'D', panels: [], ...patch }
}

function queryVariable(name: string, query: string): VariableInput {
  return { name, type: 'query', dataRequest: { uid: 'ds', type: 'test', query } }
}

function setup(
  adapter: Partial<DashboardDatasourceAdapter> = {},
  engineOptions: CreateDashboardEngineOptions = {},
) {
  const calls: DashboardDatasourceContext[] = []
  const engine = createDashboardEngine({
    datasourceAdapter: {
      async query(_request, context) {
        calls.push(context)
        return result()
      },
      ...adapter,
    },
    ...engineOptions,
  })
  return { engine, calls }
}

// ─── 1. Refresh must reach the datasource ─────────────────────────────────────

test('refreshAll re-queries panels that have no cache TTL', async () => {
  const { engine, calls } = setup()
  engine.load(dashboard({ panels: [panel('a')] }))
  await settle()
  assert.equal(calls.length, 1)

  await engine.refreshAll()
  await engine.refreshAll()
  assert.equal(calls.length, 3)
})

test('refreshAll still serves cached results within an explicit TTL', async () => {
  const { engine, calls } = setup({ cacheTtlMs: 60_000 })
  engine.load(dashboard({ panels: [panel('a')] }))
  await settle()

  await engine.refreshAll()
  assert.equal(calls.length, 1)
})

test('auto refresh re-queries the datasource on every tick', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const flush = async () => { for (let i = 0; i < 50; i += 1) await Promise.resolve() }
  const { engine, calls } = setup()
  engine.load(dashboard({ refresh: '5s', panels: [panel('a')] }))
  await flush()
  const autoRefresh = createAutoRefreshAddon(engine)
  autoRefresh.start()

  for (let i = 0; i < 2; i += 1) {
    t.mock.timers.tick(5_000)
    await flush()
  }
  autoRefresh.stop()
  assert.equal(calls.length, 3)
})

// ─── 2. Layout changes must not cancel panel requests ─────────────────────────

test('moving a panel while it is loading keeps its request alive', async () => {
  const response = deferred<QueryResult>()
  const { engine } = setup({ query: () => response.promise })
  engine.load(dashboard({ panels: [panel('a')] }))
  await settle()
  assert.equal(engine.getPanel('a')?.loading, true)

  await engine.updatePanel('a', { gridPos: { x: 0, y: 4, w: 6, h: 4 } }, { refresh: false, invalidateCache: false })
  response.resolve(result())
  await settle()

  assert.equal(engine.getPanel('a')?.loading, false)
  assert.ok(engine.getPanel('a')?.data)
})

test('moving a streaming panel keeps its subscription', async () => {
  let unsubscribed = 0
  const { engine } = setup({
    subscribe(_request, _context, onData) {
      onData(result())
      return () => { unsubscribed += 1 }
    },
  })
  engine.load(dashboard({ panels: [panel('a')] }))
  await settle()

  await engine.updatePanel('a', { gridPos: { x: 0, y: 4, w: 6, h: 4 } }, { refresh: false })
  assert.equal(unsubscribed, 0)
})

test('changing the query with refresh: false cancels without leaving the panel loading', async () => {
  const response = deferred<QueryResult>()
  const { engine } = setup({ query: () => response.promise })
  engine.load(dashboard({ panels: [panel('a')] }))
  await settle()

  await engine.updatePanel('a', { dataRequests: [{ uid: 'ds', type: 'test', query: 'other' }] }, { refresh: false })
  assert.equal(engine.getPanel('a')?.loading, false)

  response.resolve(result())
  await settle()
  assert.equal(engine.getPanel('a')?.data, null)
})

test('loading the same config after abortAll resumes only the interrupted panels', async () => {
  const slow = deferred<QueryResult>()
  const queried: string[] = []
  let interrupted = false
  const { engine } = setup({
    query(_request, context) {
      queried.push(context.panelId!)
      return context.panelId === 'slow' && !interrupted ? slow.promise : Promise.resolve(result())
    },
  })
  const config = dashboard({ panels: [panel('fast'), panel('slow')] })
  engine.load(config)
  await settle()

  engine.abortAll()
  interrupted = true
  assert.equal(engine.getPanel('slow')?.loading, false)

  engine.load(config)
  await settle()
  assert.ok(engine.getPanel('slow')?.data)
  assert.deepEqual(queried, ['fast', 'slow', 'slow'])
})

// ─── 3. Free-form variables keep user input ───────────────────────────────────

const freeForm: Array<[string, string, string]> = [
  ['textbox', 'fallback', 'typed by user'],
  ['datetime', 'now-1h|now', 'now-24h|now'],
  ['refresh', '5s', '30s'],
]

for (const [type, defaultValue, value] of freeForm) {
  test(`${type} variable keeps a restored value on load and refresh`, async () => {
    const stateStore = createMemoryDashboardStateStore({ variables: { v: value } })
    const { engine } = setup({}, { stateStore })
    engine.load(dashboard({ variables: [{ name: 'v', type, defaultValue }] }))
    await settle()
    assert.equal(engine.getVariable('v')?.value, value)

    await engine.refreshVariables()
    assert.equal(stateStore.getSnapshot().variables['v'], value)
  })
}

test('free-form variables keep a deliberately cleared value but reject malformed ones', async () => {
  const stateStore = createMemoryDashboardStateStore({
    variables: { text: '', every: '', range: 'garbage' },
  })
  const { engine } = setup({}, { stateStore })
  engine.load(dashboard({
    variables: [
      { name: 'text', type: 'textbox', defaultValue: 'fallback' },
      { name: 'every', type: 'refresh', defaultValue: '5s' },
      { name: 'range', type: 'datetime', defaultValue: 'now-1h|now' },
    ],
  }))
  await settle()
  assert.deepEqual(stateStore.getSnapshot().variables, { text: '', every: '', range: 'now-1h|now' })
})

test('unset free-form variables fall back to the type default', async () => {
  const { engine } = setup()
  engine.load(dashboard({ variables: [{ name: 'range', type: 'datetime' }] }))
  await settle()
  assert.equal(engine.getVariable('range')?.value, 'now-1h|now')
})

test('refresh and constant variables stay within their configured values', async () => {
  const stateStore = createMemoryDashboardStateStore({ variables: { every: '5s', fixed: 'tampered' } })
  const { engine } = setup({}, { stateStore })
  engine.load(dashboard({
    variables: [
      { name: 'every', type: 'refresh', options: { values: '1m,5m' } },
      { name: 'fixed', type: 'constant', defaultValue: 'prod' },
    ],
  }))
  await settle()
  assert.deepEqual(stateStore.getSnapshot().variables, { every: '1m', fixed: 'prod' })
})

// ─── 4. Time builtins ─────────────────────────────────────────────────────────

test('time builtins resolve relative time ranges', async () => {
  const { engine, calls } = setup()
  engine.load(dashboard({ panels: [panel('a')] })) // default range: now-6h → now
  await settle()

  const builtins = calls[0]!.builtins!
  const span = Number(builtins['to']) - Number(builtins['from'])
  assert.equal(span, 6 * 3_600_000)
  assert.equal(new Date(builtins['fromISO']!).getTime(), Number(builtins['from']))
  assert.equal(builtins['interval'], '44s')
  assert.equal(builtins['intervalMs'], '44000')
})

test('time builtins follow the datetime variable', async () => {
  const { engine, calls } = setup()
  engine.load(dashboard({
    variables: [{ name: 'range', type: 'datetime', defaultValue: 'now-1h|now' }],
    panels: [panel('a')],
  }))
  await settle()

  const builtins = calls[0]!.builtins!
  assert.equal(Number(builtins['to']) - Number(builtins['from']), 3_600_000)
})

test('time builtins follow an explicit request time range', async () => {
  const { engine, calls } = setup()
  engine.load(dashboard())
  await engine.executeDataRequest(
    { uid: 'ds', type: 'test', query: 'x' },
    { timeRange: { from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' } },
  )
  assert.equal(calls[0]!.builtins!['fromISO'], '2026-01-01T00:00:00.000Z')
})

// ─── 5. Late responses must not overwrite newer state ─────────────────────────

test('switching dashboards discards variable responses from the previous one', async () => {
  const slowA = deferred<VariableOption[]>()
  const { engine, calls } = setup({
    metricFindQuery: (request) => request.query === 'A' ? slowA.promise : Promise.resolve(options('b1')),
  })
  engine.load(dashboard({ id: 'A', variables: [queryVariable('v', 'A')], panels: [panel('p', '$v')] }))
  await settle()
  engine.load(dashboard({ id: 'B', variables: [queryVariable('v', 'B')], panels: [panel('p', '$v')] }))
  await settle()
  slowA.resolve(options('a1'))
  await settle()

  assert.equal(engine.getVariable('v')?.value, 'b1')
  assert.deepEqual(engine.getVariable('v')?.options, options('b1'))
  assert.deepEqual(calls.map((c) => [c.dashboardId, c.variables['v']]), [['B', 'b1']])
})

test('a dashboard waits for its own variables even if the previous one settles first', async () => {
  const slowA = deferred<VariableOption[]>()
  const slowB = deferred<VariableOption[]>()
  const { engine, calls } = setup({
    metricFindQuery: (request) => request.query === 'A' ? slowA.promise : slowB.promise,
  })
  engine.load(dashboard({ id: 'A', variables: [queryVariable('v', 'A')], panels: [panel('p', '$v')] }))
  await settle()
  engine.load(dashboard({ id: 'B', variables: [queryVariable('v', 'B')], panels: [panel('p', '$v')] }))
  slowA.resolve(options('a1'))
  await settle()
  assert.equal(calls.length, 0)

  slowB.resolve(options('b1'))
  await settle()
  assert.deepEqual(calls.map((c) => c.variables['v']), ['b1'])
})

test('rapid variable changes keep the downstream result of the last change', async () => {
  const pending = new Map<string, ReturnType<typeof deferred<VariableOption[]>>>()
  const { engine, calls } = setup({
    metricFindQuery(_request, context) {
      const region = String(context.variables['region'])
      if (region === '1') return Promise.resolve(options('city1'))
      const response = deferred<VariableOption[]>()
      pending.set(region, response)
      return response.promise
    },
  })
  engine.load(dashboard({
    variables: [
      { name: 'region', type: 'custom', options: { values: '1,2,3' } },
      queryVariable('city', '$region'),
    ],
    panels: [panel('p', '$region $city')],
  }))
  await settle()

  engine.setVariable('region', '2')
  await settle()
  engine.setVariable('region', '3')
  await settle()
  pending.get('3')!.resolve(options('city3'))
  await settle()
  pending.get('2')!.resolve(options('city2'))
  await settle()

  assert.equal(engine.getVariable('region')?.value, '3')
  assert.equal(engine.getVariable('city')?.value, 'city3')
  assert.deepEqual(calls.at(-1)!.variables, { region: '3', city: 'city3' })
})

test('changing an unrelated variable during a downstream refresh still refreshes its panels', async () => {
  let blocked: ReturnType<typeof deferred<VariableOption[]>> | null = null
  const { engine, calls } = setup({
    metricFindQuery: () => blocked ? blocked.promise : Promise.resolve(options('city1')),
  })
  engine.load(dashboard({
    variables: [
      { name: 'region', type: 'custom', options: { values: '1,2' } },
      { name: 'env', type: 'custom', options: { values: 'dev,prod' } },
      queryVariable('city', '$region'),
    ],
    panels: [panel('p', '$env')],
  }))
  await settle()
  calls.length = 0

  blocked = deferred<VariableOption[]>()
  engine.setVariable('region', '2')
  await settle()
  engine.setVariable('env', 'prod')
  await settle()

  assert.deepEqual(calls.map((c) => c.variables['env']), ['prod'])
  blocked.resolve(options('city2'))
  await settle()
})

test('a selection made while the variable is resolving is not overwritten', async () => {
  let blocked: ReturnType<typeof deferred<VariableOption[]>> | null = null
  const { engine } = setup({
    metricFindQuery: () => blocked ? blocked.promise : Promise.resolve(options('a', 'b', 'c')),
  })
  engine.load(dashboard({ variables: [queryVariable('v', 'q')] }))
  await settle()

  blocked = deferred<VariableOption[]>()
  const refreshing = engine.refreshVariable('v')
  engine.setVariable('v', 'c')
  blocked.resolve(options('b', 'c'))
  await refreshing
  await settle()
  assert.equal(engine.getVariable('v')?.value, 'c')
})

test('a panel already in flight is re-queried when load settles different variables', async () => {
  const slow = deferred<VariableOption[]>()
  const { engine } = setup({
    metricFindQuery: () => slow.promise,
    async query(_request, context) {
      return tableRowsToQueryResult({ columns: [{ name: 'v' }], rows: [[context.variables['v']]] })
    },
  })
  engine.load(dashboard({ variables: [queryVariable('v', 'q')], panels: [panel('p', '$v')] }))
  await settle()
  void engine.refreshPanel('p') // e.g. the panel scrolls into view before variables settle
  slow.resolve(options('ready'))
  await settle()
  assert.equal(engine.getPanel('p')?.rawData?.[0]?.frames[0]?.fields[0]?.values[0], 'ready')
})

// ─── 6. The state store owns variable values ──────────────────────────────────

test('a variable keeps its new value when its dependents resolve to the same value', async () => {
  const { engine } = setup({ metricFindQuery: async () => options('same') })
  engine.load(dashboard({
    variables: [
      { name: 'region', type: 'custom', options: { values: '1,2' } },
      queryVariable('city', '$region'),
    ],
  }))
  await settle()

  engine.setVariable('region', '2')
  assert.equal(engine.getVariable('region')?.value, '2')
  await settle()
  assert.equal(engine.getVariable('region')?.value, '2')
})

// ─── 7. Interpolation ─────────────────────────────────────────────────────────

test('interpolation does not substitute inside inserted values', () => {
  assert.equal(interpolateVariables('$a|$b', { a: '1', b: '$a' }), '1|$a')
  assert.equal(interpolateVariables('$b|$a', { a: '1', b: '$a' }), '$a|1')
  assert.equal(interpolateVariables('$a $ab ${a} $a', { a: '$ab', ab: 'x' }), '$ab x $ab $ab')
})

// ─── 8–9. Rejected configs leave the engine unchanged ─────────────────────────

test('loading the same invalid config throws every time and keeps the current dashboard', async () => {
  const { engine } = setup()
  engine.load(dashboard({ id: 'current' }))
  const invalid = { ...dashboard(), id: '' }
  assert.throws(() => engine.load(invalid))
  assert.throws(() => engine.load(invalid))
  assert.equal(engine.getConfig()?.id, 'current')
})

const cyclic: VariableInput[] = [queryVariable('a', '$b'), queryVariable('b', '$a')]
const isCycleError = (error: unknown) => error instanceof Error && error.name === 'CircularDependencyError'

test('loading circular variables throws every time and keeps the current dashboard', async () => {
  const { engine, calls } = setup()
  engine.load(dashboard({ id: 'current', panels: [panel('p')] }))
  await settle()

  const invalid = dashboard({ id: 'cyclic', variables: cyclic })
  assert.throws(() => engine.load(invalid), isCycleError)
  assert.throws(() => engine.load(invalid), isCycleError)
  assert.equal(engine.getConfig()?.id, 'current')
  assert.ok(engine.getPanel('p')?.data)
  await engine.refreshAll()
  assert.equal(calls.length, 2)
})

test('variable edits that create a cycle are rejected without changing the config', async () => {
  const { engine } = setup({ metricFindQuery: async () => options('x') })
  engine.load(dashboard({ variables: [queryVariable('a', '$b')] }))
  await settle()
  const before = engine.getConfig()

  await assert.rejects(engine.addVariable(queryVariable('b', '$a')), isCycleError)
  assert.equal(engine.getConfig(), before)

  await engine.addVariable(queryVariable('b', 'static'))
  const added = engine.getConfig()
  await assert.rejects(engine.updateVariable('b', queryVariable('b', '$a')), isCycleError)
  assert.equal(engine.getConfig(), added)

  await assert.rejects(engine.registerVariable({ ...queryVariable('c', '$d') }).then(
    () => engine.registerVariable(queryVariable('d', '$c')),
  ), isCycleError)
  assert.equal(engine.getVariable('d'), undefined)
  await engine.updateVariable('b', { label: 'still editable' })
})

// ─── 10. Structured variable queries ──────────────────────────────────────────

test('query variables pass non-string queries to the adapter', async () => {
  const received: unknown[] = []
  const { engine } = setup({
    async metricFindQuery(request) {
      received.push(request.query ?? request.options)
      return options('x')
    },
  })
  const request = { uid: 'ds', type: 'test' }
  engine.load(dashboard({
    variables: [
      { name: 'object', type: 'query', dataRequest: { ...request, query: { field: 'host' } } },
      { name: 'list', type: 'query', dataRequest: { ...request, query: ['a', 'b'] } },
      { name: 'optionsOnly', type: 'query', dataRequest: { ...request, options: { field: 'host' } } },
      { name: 'blank', type: 'query', dataRequest: { ...request, query: '' } },
    ],
  }))
  await settle()
  assert.deepEqual(received, [{ field: 'host' }, ['a', 'b'], { field: 'host' }])
  assert.equal(engine.getVariable('object')?.value, 'x')
})

// ─── 11. Annotation authorization ─────────────────────────────────────────────

function annotationSetup(engineOptions: CreateDashboardEngineOptions) {
  const queried: string[] = []
  const { engine } = setup({
    async queryAnnotations(query) {
      queried.push(query.id)
      return [{ time: 1 }]
    },
  }, engineOptions)
  const annotations = ['open', 'secret'].map((id) => ({ id, name: id, datasourceUid: id, query: 'q' }))
  return { engine, queried, annotations }
}

test('annotation queries go through authorize', async () => {
  const actions: string[] = []
  const { engine, queried, annotations } = annotationSetup({
    authorize(request) {
      if (request.annotation) actions.push(request.action)
      return request.datasourceUid !== 'secret'
    },
  })
  const denied: string[] = []
  engine.subscribe((event) => { if (event.type === 'authorization-denied') denied.push(event.resourceId) })
  engine.load(dashboard({ annotations }))

  const loaded = await engine.queryAnnotations()
  assert.deepEqual(queried, ['open'])
  assert.deepEqual(loaded.map((a) => a.source?.id), ['open'])
  assert.deepEqual(denied, ['secret'])
  assert.ok(actions.includes('annotation:query') && actions.includes('datasource:query'))
})

test('dashboard permissions apply to annotation queries', async () => {
  const { engine, queried, annotations } = annotationSetup({ authContext: { subject: { id: 'u', roles: ['viewer'] } } })
  engine.load(dashboard({ annotations, permissions: [{ action: 'annotation:query', roles: ['admin'] }] }))
  assert.deepEqual(await engine.queryAnnotations(), [])
  engine.setAuthContext({ subject: { id: 'a', roles: ['admin'] } })
  assert.equal((await engine.queryAnnotations()).length, 2)
  assert.deepEqual(queried, ['open', 'secret'])
})

// ─── 12. One run per panel ────────────────────────────────────────────────────

type StreamHandlers = { push: (r: QueryResult) => void; fail: (e: Error) => void }

test('a stream cannot write to its panel after the panel is removed or replaced', async () => {
  const streams: StreamHandlers[] = []
  const { engine } = setup({
    subscribe(_request, _context, push, fail) {
      streams.push({ push, fail })
      return () => {}
    },
  })
  engine.load(dashboard({ panels: [panel('p')] }))
  await settle()
  streams[0]!.push(result())
  assert.ok(engine.getPanel('p')?.data)

  await engine.refreshPanel('p')
  streams[0]!.fail(new Error('from the old stream'))
  assert.equal(engine.getPanel('p')?.error, null)

  await engine.removePanel('p')
  for (const stream of streams) {
    stream.push(result())
    stream.fail(new Error('late'))
  }
  assert.equal(engine.getPanel('p'), undefined)
})

test('a panel combines streamed and queried requests', async () => {
  let push!: (r: QueryResult) => void
  const { engine } = setup({
    subscribe(request, _context, onData) {
      if (request.id !== 'live') return null
      push = onData
      return () => {}
    },
  })
  const request = { uid: 'ds', type: 'test', query: 'q' }
  engine.load(dashboard({
    panels: [panel('p', 'q', { dataRequests: [{ ...request, id: 'live' }, { ...request, id: 'once' }] })],
  }))
  await settle()
  assert.equal(engine.getPanel('p')?.loading, true)

  push(result())
  const state = engine.getPanel('p')
  assert.equal(state?.loading, false)
  assert.equal(state?.streaming, true)
  assert.deepEqual(state?.rawData?.map((r) => r.requestId), ['live', 'once'])
})

test('abortAll stops streams and loading the same config resumes them', async () => {
  let active = 0
  let started = 0
  const { engine } = setup({
    subscribe(_request, _context, push) {
      active += 1
      started += 1
      push(result())
      return () => { active -= 1 }
    },
  })
  const config = dashboard({ panels: [panel('p')] })
  engine.load(config)
  await settle()
  assert.equal(engine.getPanel('p')?.streaming, true)

  engine.abortAll()
  engine.abortAll()
  assert.equal(active, 0)
  assert.equal(engine.getPanel('p')?.streaming, false)

  engine.load(config)
  await settle()
  assert.deepEqual([active, started], [1, 2])
  engine.destroy()
  assert.equal(active, 0)
})

test('a stale result is shown first and then replaced by a new one', async () => {
  let value = 0
  const { engine } = setup({
    async query() {
      value += 1
      return tableRowsToQueryResult({ columns: [{ name: 'v' }], rows: [[value]] })
    },
  })
  const request = { id: 'main', uid: 'ds', type: 'test', cacheTtlMs: 1, staleWhileRevalidate: true }
  engine.load(dashboard({ panels: [panel('p', 'q', { dataRequests: [request] })] }))
  await settle()
  const shown: unknown[] = []
  engine.subscribe((event) => { if (event.type === 'panel-data') shown.push(event.data) })
  await engine.refreshAll()
  await settle()
  assert.equal(value, 2)
  assert.equal(shown.length, 2)
  assert.notDeepEqual(shown[0], shown[1])
  assert.equal(engine.getPanel('p')?.loading, false)
})

test('a failed query leaves an error and the next refresh recovers', async () => {
  let fail = true
  const { engine } = setup({
    async query() {
      if (fail) throw new Error('down')
      return result()
    },
  })
  engine.load(dashboard({ panels: [panel('p')] }))
  await settle()
  assert.equal(engine.getPanel('p')?.error, 'down')
  assert.equal(engine.getPanel('p')?.loading, false)

  fail = false
  await engine.refreshAll()
  assert.equal(engine.getPanel('p')?.error, null)
  assert.ok(engine.getPanel('p')?.data)
})

test('removing every request clears the panel data', async () => {
  const { engine } = setup()
  engine.load(dashboard({ panels: [panel('p')] }))
  await settle()
  assert.ok(engine.getPanel('p')?.data)

  await engine.updatePanel('p', { dataRequests: [] })
  assert.equal(engine.getPanel('p')?.data, null)
  assert.equal(engine.getPanel('p')?.rawData, null)
})

test('changing the datetime variable queries each panel once', async () => {
  const { engine, calls } = setup()
  engine.load(dashboard({
    variables: [{ name: 'time', type: 'datetime', defaultValue: 'now-1h|now' }],
    panels: [panel('p', '$time')],
  }))
  await settle()
  calls.length = 0
  engine.setVariable('time', 'now-6h|now')
  await settle()
  assert.equal(calls.length, 1)
})

// ─── 13. Variable values have the shape their config declares ─────────────────

function urlStore(search = '') {
  let current = search
  const store = createUrlQueryDashboardStateStore({
    adapter: { getSearch: () => current, setSearch: (next) => { current = next } },
  })
  return { store, search: () => current }
}

const multi: VariableInput = { name: 'm', type: 'custom', multi: true, options: { values: 'a,b,c' } }

test('multi variables stay arrays through a URL store', async () => {
  const { store } = urlStore('?var-m=b')
  const { engine, calls } = setup({}, { stateStore: store })
  engine.load(dashboard({ variables: [multi], panels: [panel('p', '$m')] }))
  await settle()
  assert.deepEqual(engine.getVariable('m')?.value, ['b'])
  assert.deepEqual(calls.at(-1)?.variables['m'], ['b'])

  const changes: string[] = []
  engine.subscribe((event) => { if (event.type === 'variable-changed') changes.push(event.name) })
  await engine.refreshVariables()
  assert.deepEqual(changes, [])
})

test('clearing a multi variable survives a URL store', async () => {
  const { store, search } = urlStore('?var-m=b')
  const { engine, calls } = setup({}, { stateStore: store })
  engine.load(dashboard({ variables: [{ ...multi, defaultValue: ['a'] }], panels: [panel('p', '$m')] }))
  await settle()
  engine.setVariable('m', [])
  await settle()
  assert.equal(search().includes('var-m='), true)
  assert.deepEqual(engine.getVariable('m')?.value, [])
  assert.deepEqual(calls.at(-1)?.variables['m'], [])
})

// ─── 14. One time range for every query ───────────────────────────────────────

test('variable queries receive the same resolved time range as panels', async () => {
  const ranges: DashboardDatasourceContext['timeRange'][] = []
  const { engine } = setup({
    async validateRequest(_request, context) { ranges.push(context.timeRange) },
    async metricFindQuery(_request, context) {
      ranges.push(context.timeRange)
      return options('x')
    },
  })
  engine.load(dashboard({
    timeRange: { from: 'now-1h', to: 'now' },
    variables: [
      { name: 'time', type: 'datetime', defaultValue: 'now-6h|now' },
      queryVariable('host', 'hosts'),
    ],
  }))
  await settle()
  assert.equal(ranges.length, 2)
  for (const range of ranges) {
    assert.deepEqual(range?.raw, { from: 'now-6h', to: 'now' })
    assert.equal(Date.parse(range!.to) - Date.parse(range!.from), 6 * 3_600_000)
  }
})

// ─── 15. A default is a choice, not the list of choices ───────────────────────

test('refresh and interval variables with a default still offer the standard choices', async () => {
  const { engine } = setup()
  engine.load(dashboard({
    variables: [
      { name: 'refresh', type: 'refresh', defaultValue: '30s' },
      { name: 'step', type: 'interval', defaultValue: '2m' },
      { name: 'limited', type: 'interval', options: { values: '1h,1d' }, defaultValue: '1d' },
    ],
  }))
  await settle()
  const values = (name: string) => engine.getVariable(name)?.options.map((o) => o.value)
  assert.equal(engine.getVariable('refresh')?.value, '30s')
  assert.deepEqual(values('refresh'), ['', '5s', '10s', '30s', '1m', '5m', '15m', '1h'])
  assert.equal(engine.getVariable('step')?.value, '2m')
  assert.deepEqual(values('step'), ['2m', '1m', '5m', '15m', '1h', '6h', '1d'])
  assert.deepEqual(values('limited'), ['1h', '1d'])
})

// ─── 16. Auto refresh follows the engine ──────────────────────────────────────

test('auto refresh starts when the dashboard is loaded after start()', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { engine } = setup()
  const addon = createAutoRefreshAddon(engine)
  addon.start()
  engine.load(dashboard({ refresh: '5s' }))
  assert.equal(addon.isRunning(), true)
  addon.stop()
})

test('auto refresh runs at any interval a refresh variable accepts', async () => {
  const { engine } = setup()
  engine.load(dashboard({ variables: [{ name: 'refresh', type: 'refresh' }] }))
  await settle()
  const addon = createAutoRefreshAddon(engine)
  addon.start()
  engine.setVariable('refresh', '2m')
  await settle()
  assert.equal(engine.getRefresh(), '2m')
  assert.equal(addon.isRunning(), true)
  addon.stop()
})

// ─── 17. Cross-filter selections ──────────────────────────────────────────────

test('dropping selections by load() or removePanel() notifies subscribers', async () => {
  const { engine } = setup()
  const cleared: string[] = []
  engine.subscribe((event) => {
    if (event.type === 'panel-selection-changed' && event.selection === null) cleared.push(event.panelId)
  })
  engine.load(dashboard({ panels: [panel('a'), panel('b')] }))
  engine.setPanelQueryScope('a', { x: '1' })
  await engine.removePanel('a')
  engine.setPanelQueryScope('b', { x: '1' })
  engine.load(dashboard())
  assert.deepEqual(cleared, ['a', 'b'])
})

// ─── 18. Loading waits only for what is needed ────────────────────────────────

function controlledVariables() {
  const queries = new Map<string, { resolve: (o: VariableOption[]) => void; signal: AbortSignal | undefined; count: number }>()
  const metricFindQuery: DashboardDatasourceAdapter['metricFindQuery'] = (request, context) => {
    const { promise, resolve } = deferred<VariableOption[]>()
    const key = String(request.query)
    queries.set(key, { resolve, signal: context.signal, count: (queries.get(key)?.count ?? 0) + 1 })
    return promise
  }
  return { queries, metricFindQuery }
}

test('independent variables are queried at the same time, dependents after their parents', async () => {
  const { queries, metricFindQuery } = controlledVariables()
  const { engine } = setup({ metricFindQuery })
  engine.load(dashboard({
    variables: [queryVariable('a', 'qa'), queryVariable('b', 'qb'), queryVariable('c', 'qc $a')],
  }))
  await settle()
  assert.deepEqual([...queries.keys()], ['qa', 'qb'])
  assert.equal(engine.getVariable('c')?.loading, true)

  queries.get('qa')!.resolve(options('1'))
  await settle()
  assert.deepEqual([...queries.keys()], ['qa', 'qb', 'qc $a'])
})

test('a variable with two changed parents is resolved once', async () => {
  const seen: unknown[] = []
  const { engine } = setup({
    async metricFindQuery(request, { variables }) {
      if (String(request.query).startsWith('leaf')) seen.push([variables['l'], variables['r']])
      return options(`${request.query as string}:${variables['root'] as string}`)
    },
  })
  engine.load(dashboard({
    variables: [
      { name: 'root', type: 'custom', options: { values: '1,2' } },
      queryVariable('l', 'l$root'),
      queryVariable('r', 'r$root'),
      queryVariable('leaf', 'leaf$l$r'),
    ],
  }))
  await settle()
  seen.length = 0
  engine.setVariable('root', '2')
  await settle()
  assert.deepEqual(seen, [['l$root:2', 'r$root:2']])
})

test('a panel is queried as soon as the variables it uses are resolved', async () => {
  const { queries, metricFindQuery } = controlledVariables()
  const { engine, calls } = setup({ metricFindQuery })
  engine.load(dashboard({
    variables: [
      { ...queryVariable('fast', 'fast'), defaultValue: 'x' },
      { ...queryVariable('slow', 'slow'), defaultValue: 'y' },
    ],
    panels: [
      panel('none'), panel('usesFast', '$fast'), panel('usesSlow', '$slow'),
      panel('repeated', 'q', { repeat: 'fast' }),
    ],
  }))
  const queried = () => calls.map((c) => c.panelId).sort()
  await settle()
  assert.deepEqual(queried(), ['none'])

  queries.get('fast')!.resolve(options('x'))
  await settle()
  assert.deepEqual(queried(), ['none', 'repeated', 'usesFast'])

  queries.get('slow')!.resolve(options('y'))
  await settle()
  assert.deepEqual(queried(), ['none', 'repeated', 'usesFast', 'usesSlow'])
  assert.equal(calls.at(-1)?.variables['slow'], 'y')
})

test('an adapter never keeps a result that was queried with an unresolved variable', async () => {
  const { queries, metricFindQuery } = controlledVariables()
  const { engine, calls } = setup({ metricFindQuery })
  engine.load(dashboard({
    variables: [queryVariable('unset', 'unset'), { ...queryVariable('outdated', 'outdated'), defaultValue: 'gone' }],
    panels: [panel('p')],
  }))
  await settle()
  assert.equal(calls.length, 0)

  queries.get('unset')!.resolve(options('1'))
  await settle()
  assert.deepEqual(calls.map((c) => c.variables), [{ unset: '1', outdated: 'gone' }])

  queries.get('outdated')!.resolve(options('2'))
  await settle()
  assert.deepEqual(calls.at(-1)?.variables, { unset: '1', outdated: '2' })
  assert.equal(calls.length, 2)
})

test('every panel waits for a datetime variable, which sets the time range', async () => {
  const slow = deferred<VariableOption[]>()
  const { engine, calls } = setup({}, {
    variableTypes: [{ id: 'datetime', name: 'Time', optionsSchema: {}, resolve: () => slow.promise }],
  })
  engine.load(dashboard({ variables: [{ name: 'time', type: 'datetime' }], panels: [panel('p')] }))
  await settle()
  assert.equal(calls.length, 0)
  slow.resolve(options('now-3h|now'))
  await settle()
  assert.deepEqual(calls.map((c) => c.timeRange?.raw?.from), ['now-3h'])
})

// ─── 19. abortAll stops everything, load continues it ─────────────────────────

test('abortAll cancels variable queries, and loading again finishes only what is missing', async () => {
  const { queries, metricFindQuery } = controlledVariables()
  const { engine, calls } = setup({ metricFindQuery })
  const config = dashboard({
    variables: [queryVariable('done', 'done'), { ...queryVariable('open', 'open'), defaultValue: '2' }],
    panels: [panel('p', '$done'), panel('waiting', '$open')],
  })
  engine.load(config)
  await settle()
  queries.get('done')!.resolve(options('1'))
  await settle()
  assert.deepEqual(calls.map((c) => c.panelId), ['p'])

  engine.abortAll()
  assert.equal(queries.get('open')!.signal?.aborted, true)
  assert.equal(engine.getVariable('open')?.loading, false)
  queries.get('open')!.resolve(options('late'))
  await settle()
  assert.deepEqual(engine.getVariable('open')?.options, [])
  assert.deepEqual(calls.map((c) => c.panelId), ['p'])

  engine.load(config)
  await settle()
  queries.get('open')!.resolve(options('2'))
  await settle()
  assert.equal(engine.getVariable('open')?.status, 'success')
  assert.equal(queries.get('done')!.count, 1)
  assert.deepEqual(calls.map((c) => c.panelId), ['p', 'waiting'])
})

test('a superseded variable query is aborted', async () => {
  const signals: Array<AbortSignal | undefined> = []
  const { engine } = setup({
    metricFindQuery: (_request, { signal }) => {
      signals.push(signal)
      return new Promise(() => {})
    },
  })
  engine.load(dashboard({ variables: [queryVariable('v', 'q')] }))
  await settle()
  void engine.refreshVariable('v')
  await settle()
  assert.deepEqual(signals.map((s) => s?.aborted), [true, false])
})

test('a variable edit is announced at once and does not strand waiting panels', async () => {
  const { queries, metricFindQuery } = controlledVariables()
  const { engine, calls } = setup({ metricFindQuery })
  engine.load(dashboard({ variables: [queryVariable('v', 'q')], panels: [panel('p', '$v')] }))
  await settle()

  const saved: number[] = []
  engine.subscribe((event) => { if (event.type === 'config-changed') saved.push(event.config.variables.length) })
  void engine.addVariable({ name: 'extra', type: 'textbox' }, { refresh: false })
  assert.deepEqual(saved, [2])

  await settle()
  queries.get('q')!.resolve(options('x'))
  await settle()
  assert.deepEqual(calls.map((c) => c.variables['v']), ['x'])
})

// ─── 20. Unsupported features are errors ──────────────────────────────────────

test('a query variable reports an adapter that cannot query variables', async () => {
  const { engine } = setup()
  engine.load(dashboard({ variables: [queryVariable('v', 'q')] }))
  await settle()
  assert.equal(engine.getVariable('v')?.status, 'error')
  assert.match(engine.getVariable('v')?.error ?? '', /metricFindQuery/)
})

test('an unregistered variable type is an error, not an endless wait', async () => {
  const { engine } = setup()
  engine.load(dashboard({ variables: [{ name: 'v', type: 'nope' }] }))
  await settle()
  assert.equal(engine.getVariable('v')?.status, 'error')
  assert.match(engine.getVariable('v')?.error ?? '', /nope/)
})

test('a failed annotation query is reported and does not hide the others', async () => {
  const { engine } = setup({
    async queryAnnotations(query) {
      if (query.id === 'bad') throw new Error('down')
      return [{ time: 1 }]
    },
  })
  const errors: unknown[] = []
  engine.subscribe((event) => { if (event.type === 'annotation-error') errors.push([event.annotationId, event.error]) })
  engine.load(dashboard({
    annotations: ['bad', 'good'].map((id) => ({ id, name: id, datasourceUid: 'ds', query: 'q' })),
  }))
  assert.equal((await engine.queryAnnotations()).length, 1)
  assert.deepEqual(errors, [['bad', 'down']])
})

test('annotations report an adapter that cannot query them', async () => {
  const { engine } = setup()
  const errors: string[] = []
  engine.subscribe((event) => { if (event.type === 'annotation-error') errors.push(event.error) })
  engine.load(dashboard({ annotations: [{ id: 'a', name: 'a', datasourceUid: 'ds', query: 'q' }] }))
  await engine.queryAnnotations()
  assert.match(errors[0] ?? '', /queryAnnotations/)
})

// ─── 21. Defaults are derived, the state store holds only selections ──────────

function trackedUrlStore(initial: string) {
  let search = initial
  const stateStore = createUrlQueryDashboardStateStore({
    adapter: { getSearch: () => search, setSearch: (next) => { search = next } },
  })
  return { stateStore, getSearch: () => search }
}

test('config defaults apply without being written to the state store', async () => {
  const { stateStore, getSearch } = trackedUrlStore('?tab=x')
  const { engine, calls } = setup({}, { stateStore })
  engine.load(dashboard({
    variables: [{ name: 'env', type: 'custom', options: { values: 'dev,prod' }, defaultValue: 'prod' }],
    timeRange: { from: 'now-2h', to: 'now' },
    refresh: '30s',
    panels: [panel('p', '$env')],
  }))
  await settle()
  assert.equal(getSearch(), '?tab=x')
  assert.equal(engine.getVariable('env')?.value, 'prod')
  assert.deepEqual(engine.getTimeRange(), { from: 'now-2h', to: 'now' })
  assert.equal(engine.getRefresh(), '30s')
  assert.deepEqual(calls.map((c) => [c.variables, c.timeRange?.raw]), [[{ env: 'prod' }, { from: 'now-2h', to: 'now' }]])
})

test('removing a selection from the state brings back the default', async () => {
  const stateStore = createMemoryDashboardStateStore({ variables: { env: 'dev' } })
  const { engine, calls } = setup({}, { stateStore })
  engine.load(dashboard({
    variables: [{ name: 'env', type: 'custom', options: { values: 'dev,prod' }, defaultValue: 'prod' }],
    panels: [panel('p', '$env')],
  }))
  await settle()
  stateStore.setPatch({ variables: { env: undefined } })
  await settle()
  assert.deepEqual(calls.map((c) => c.variables['env']), ['dev', 'prod'])
})

test('a new default time range applies at once unless one is selected', async () => {
  const stateStore = createMemoryDashboardStateStore()
  const { engine, calls } = setup({}, { stateStore })
  engine.load(dashboard({ timeRange: { from: 'now-1h', to: 'now' }, panels: [panel('p')] }))
  await settle()
  await engine.updateDashboard({ timeRange: { from: 'now-2h', to: 'now' } })
  assert.deepEqual(calls.map((c) => c.timeRange?.raw?.from), ['now-1h', 'now-2h'])

  stateStore.setPatch({ timeRange: { from: 'now-9h', to: 'now' } })
  await settle()
  await engine.updateDashboard({ timeRange: { from: 'now-3h', to: 'now' } })
  assert.equal(engine.getTimeRange()?.from, 'now-9h')
  assert.equal(calls.length, 3)
})

// ─── 22. keepSelection ────────────────────────────────────────────────────────

function selectionSetup(variables: Record<string, string | string[]>, city: Partial<VariableInput> = {}) {
  const stateStore = createMemoryDashboardStateStore({ variables })
  const cities: Record<string, VariableOption[]> = { KR: options('seoul', 'busan'), US: options('nyc', 'la') }
  const { engine } = setup({
    async metricFindQuery(_request, context) { return cities[String(context.variables['country'])] ?? [] },
  }, { stateStore })
  engine.load(dashboard({
    variables: [
      { name: 'country', type: 'custom', options: { values: 'KR,US' }, defaultValue: 'KR' },
      { ...queryVariable('city', '$country'), keepSelection: true, ...city },
    ],
  }))
  return engine
}

test('keepSelection keeps empty and unlisted selections', async () => {
  const cases: Array<[string | string[], Partial<VariableInput>]> = [
    [[], { multi: true }],
    [['old', 'seoul'], { multi: true }],
    ['', {}],
    ['old', {}],
  ]
  for (const [value, config] of cases) {
    const engine = selectionSetup({ city: value }, config)
    await settle()
    await engine.refreshVariables()
    assert.deepEqual(engine.getVariable('city')?.value, value)
  }
})

test('keepSelection still selects the first option while nothing is selected', async () => {
  const engine = selectionSetup({})
  await settle()
  assert.equal(engine.getVariable('city')?.value, 'seoul')
})

test('keepSelection drops a selection that belongs to another parent value', async () => {
  const engine = selectionSetup({ city: ['seoul', 'old'] }, { multi: true })
  await settle()
  engine.setVariable('country', 'US')
  // A second resolution takes over before the first one is done
  await engine.refreshVariables()
  await settle()
  assert.deepEqual(engine.getVariable('city')?.value, ['nyc'])

  engine.setVariable('city', [])
  engine.setVariable('country', 'KR')
  await settle()
  assert.deepEqual(engine.getVariable('city')?.value, [])
})

test('keepSelection keeps a selection that is set together with the parent', async () => {
  const stateStore = createMemoryDashboardStateStore()
  const { engine } = setup({ async metricFindQuery() { return options('x') } }, { stateStore })
  engine.load(dashboard({
    variables: [
      { name: 'country', type: 'custom', options: { values: 'KR,US' }, defaultValue: 'KR' },
      { ...queryVariable('city', '$country'), keepSelection: true },
    ],
  }))
  await settle()
  stateStore.setPatch({ variables: { country: 'US', city: 'linked' } })
  await settle()
  assert.equal(engine.getVariable('city')?.value, 'linked')
})

// ─── 23. A failed variable blocks what depends on it ──────────────────────────

function failingVariable() {
  const state = { fail: true, variableQueries: [] as unknown[] }
  const { engine, calls } = setup({
    async metricFindQuery(request) {
      state.variableQueries.push(request.query)
      if (request.query === 'country' && state.fail) throw new Error('down')
      return options('KR')
    },
  })
  engine.load(dashboard({
    variables: [queryVariable('country', 'country'), queryVariable('city', '$country')],
    panels: [panel('direct', '$country'), panel('indirect', '$city'), panel('other')],
  }))
  return { engine, calls, state }
}

test('a failed variable stops dependent variables and panels, and nothing else', async () => {
  const { engine, calls, state } = failingVariable()
  await settle()
  assert.deepEqual(calls.map((c) => c.panelId), ['other'])
  assert.deepEqual(state.variableQueries, ['country'])
  assert.match(engine.getPanel('direct')?.error ?? '', /"country" failed: down/)
  assert.match(engine.getPanel('indirect')?.error ?? '', /"city" failed/)
  assert.equal(engine.getPanel('direct')?.loading, false)
  await assert.rejects(engine.executeDataRequest({ uid: 'ds', type: 'test', query: '$country' }), { name: 'VariableFailedError' })
  await engine.executeDataRequest({ uid: 'ds', type: 'test', query: '$country' }, { variablesOverride: { country: 'US' } })
})

test('panels recover with the variable', async () => {
  for (const recover of ['refreshAll', 'refreshVariables', 'refreshVariable'] as const) {
    const { engine, calls, state } = failingVariable()
    await settle()
    calls.length = 0
    state.fail = false
    await (recover === 'refreshVariable' ? engine.refreshVariable('country') : engine[recover]())
    assert.deepEqual([engine.getPanel('direct')?.error, engine.getPanel('indirect')?.error], [null, null], recover)
    assert.equal(calls.filter((c) => c.panelId === 'direct').length, 1, recover)
    assert.equal(calls.filter((c) => c.panelId === 'indirect').length, 1, recover)
  }
})

test('a variable that starts to fail keeps the data and reports the error', async () => {
  const { engine, state } = failingVariable()
  state.fail = false
  await settle()
  await engine.refreshAll()
  state.fail = true
  await engine.refreshVariable('country')
  const shown = engine.getPanel('indirect')
  assert.match(shown?.error ?? '', /failed/)
  assert.notEqual(shown?.rawData, null)
})

// ─── 24. A new version of the loaded dashboard keeps what is unchanged ────────

function versionSetup() {
  const variableQueries: unknown[] = []
  const context = setup({
    async metricFindQuery(request) {
      variableQueries.push(request.query)
      return options('a', 'b')
    },
  })
  const config = dashboard({
    variables: [queryVariable('v', 'v'), queryVariable('w', '$v')],
    panels: [panel('p', '$v'), panel('q'), panel('r', '$w')],
  })
  const reset = () => { context.calls.length = 0; variableQueries.length = 0 }
  const queried = () => ({ panels: context.calls.map((c) => c.panelId), variables: [...variableQueries] })
  return { ...context, config, reset, queried }
}

test('loading an equal config queries nothing and keeps the data', async () => {
  const { engine, config, reset, queried } = versionSetup()
  engine.load(config)
  await settle()
  reset()
  const before = engine.getPanel('p')
  engine.load(structuredClone(config))
  assert.equal(engine.getPanel('p')?.rawData, before?.rawData)
  assert.deepEqual(engine.getVariable('v')?.options, options('a', 'b'))
  await settle()
  assert.deepEqual(queried(), { panels: [], variables: [] })

  engine.load(structuredClone(config), { force: true })
  await settle()
  assert.deepEqual(queried().panels.sort(), ['p', 'q', 'r'])
})

test('a new version queries only what it changes', async () => {
  const { engine, config, reset, queried } = versionSetup()
  const [p, q, r] = config.panels as [PanelInput, PanelInput, PanelInput]
  engine.load(config)
  await settle()
  reset()

  engine.load({ ...config, panels: [{ ...p, title: 'T', gridPos: { x: 6, y: 0, w: 6, h: 4 } }, panel('q', 'edited'), panel('new')] })
  await settle()
  assert.deepEqual(queried(), { panels: ['q', 'new'], variables: [] })
  assert.equal(engine.getPanel('r'), undefined)
  reset()

  // Going back must not show a result cached for the old version
  engine.load({ ...config, panels: [p, q, r] })
  await settle()
  assert.deepEqual(queried(), { panels: ['q', 'r'], variables: [] })
  reset()

  const variables = [{ ...queryVariable('v', 'v2'), defaultValue: 'b' }, queryVariable('w', '$v')]
  engine.load({ ...config, variables })
  await settle()
  assert.deepEqual(queried().variables, ['v2'])
})

test('a new version follows a changed default and time range', async () => {
  const { engine, calls } = setup()
  const config = (value: string, from: string) => dashboard({
    variables: [{ name: 'env', type: 'custom', options: { values: 'a,b' }, defaultValue: value }],
    timeRange: { from, to: 'now' },
    panels: [panel('p', '$env')],
  })
  const events: string[] = []
  engine.load(config('a', 'now-1h'))
  await settle()
  engine.subscribe((event) => events.push(event.type))
  engine.load(config('b', 'now-1h'))
  await settle()
  engine.load(config('b', 'now-2h'))
  await settle()
  assert.deepEqual(calls.map((c) => [c.variables['env'], c.timeRange?.raw?.from]), [['a', 'now-1h'], ['b', 'now-1h'], ['b', 'now-2h']])
  assert.ok(events.includes('variable-changed') && events.includes('time-range-changed'))
})

test('a new version keeps running queries of unchanged panels', async () => {
  const gate = deferred<QueryResult>()
  const signals: Record<string, AbortSignal | undefined> = {}
  const { engine } = setup({
    query(request, context) {
      signals[`${context.panelId}:${String(request.query)}`] = context.signal
      return gate.promise
    },
  })
  engine.load(dashboard({ panels: [panel('same', 'x'), panel('edited', 'old')] }))
  await settle()
  engine.load(dashboard({ panels: [panel('same', 'x'), panel('edited', 'new')] }))
  await settle()
  assert.deepEqual(Object.entries(signals).map(([key, s]) => [key, s?.aborted]), [['same:x', false], ['edited:old', true], ['edited:new', false]])
  gate.resolve(result())
  await settle()
  assert.notEqual(engine.getPanel('same')?.rawData, null)
})

test('a new version finishes the work of the one it replaces', async () => {
  const gates: Array<(value: VariableOption[]) => void> = []
  const { engine, calls } = setup({
    metricFindQuery: () => new Promise((resolve) => gates.push(resolve)),
  })
  const config = dashboard({ variables: [queryVariable('v', 'v')], panels: [panel('p', '$v')] })
  engine.load(config)
  await settle()
  engine.load({ ...config, title: 'Renamed' })
  await settle()
  gates.forEach((open) => open(options('a')))
  await settle()
  assert.deepEqual(calls.map((c) => c.variables['v']), ['a'])
})

test('a config loaded after abortAll is a new visit and queries fresh data', async () => {
  const { engine, config, reset, queried } = versionSetup()
  engine.load(config)
  await settle()
  engine.abortAll()
  reset()
  engine.load(structuredClone(config))
  await settle()
  assert.deepEqual(queried().panels.sort(), ['p', 'q', 'r'])
})

// ─── 25. One cached result per request ────────────────────────────────────────

test('the cache keeps only the latest result of a request', async () => {
  const { engine, calls } = setup({ cacheTtlMs: 60_000 })
  engine.load(dashboard({
    variables: [{ name: 'other', type: 'custom', options: { values: 'a,b' } }],
    panels: [panel('p')],
  }))
  await settle()
  const refreshWith = async (value: string) => {
    engine.setVariable('other', value)
    await settle()
    await engine.refreshAll()
  }
  await refreshWith('b')
  await refreshWith('b')
  await refreshWith('a')
  assert.deepEqual(calls.map((c) => c.variables['other']), ['a', 'b', 'a'])
})

test('a panel refreshed while inactive uses a result within its TTL when it returns', async () => {
  const { engine, calls } = setup({ cacheTtlMs: 60_000 })
  engine.load(dashboard({ panels: [panel('p')] }))
  await settle()
  engine.setPanelActive('p', false)
  await engine.refreshAll()
  engine.setPanelActive('p', true)
  await settle()
  assert.equal(calls.length, 1)
  assert.ok(engine.getPanel('p')?.data)
})

// ─── 26. Parsing time is linear ───────────────────────────────────────────────

// Backtracking over these inputs takes many seconds
test('unclosed builtin function calls are parsed in linear time', () => {
  const start = performance.now()
  const { tokens, refs } = parseRefs('$__A(' + '$__A(('.repeat(100_000) + '$env')
  assert.ok(performance.now() - start < 2_000)
  assert.equal(tokens.length, 100_002)
  assert.deepEqual(refs, ['env'])
})

test('a calculate expression with much whitespace is evaluated in linear time', () => {
  const table = tableRowsToQueryResult({ columns: [{ name: 'a' }], rows: [[1]] })
  const calculate = (expr: string) => {
    const [output] = applyTransforms([table], [{ type: 'calculate', alias: 'x', expr }])
    return queryResultToTableRows(output!).rows[0]?.[1]
  }
  const start = performance.now()
  assert.equal(calculate(`a${' '.repeat(200_000)}b`), null)
  assert.ok(performance.now() - start < 2_000)
  assert.equal(calculate('  a  +  2 '), 3)
  assert.equal(calculate('-1 * a'), -1)
})

test('template tokens keep their precedence', () => {
  const template = '$__f(a, $x) ${y:csv} $__from $__my_var $__open($z'
  assert.deepEqual(parseRefs(template).tokens.map((t) => [t.kind, t.raw]), [
    ['builtin-func', '$__f(a, $x)'],
    ['variable', '${y:csv}'],
    ['builtin-var', '$__from'],
    ['variable', '$__my_var'],
    ['builtin-var', '$__open'],
    ['variable', '$z'],
  ])
})
