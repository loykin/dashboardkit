import { setVisible } from './dom.ts'
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createElement, StrictMode, useEffect } from 'react'
import { act, cleanup, render, renderHook } from '@testing-library/react'
import { createDashboardEngine, tableRowsToQueryResult } from '@loykin/dashboardkit'
import type {
  Annotation,
  CoreEngineAPI,
  DashboardDatasourceAdapter,
  DashboardDatasourceContext,
  DashboardInput,
  PanelInput,
} from '@loykin/dashboardkit'
import {
  DashboardGrid,
  useAnnotations,
  useDashboardConfig,
  useLoadDashboard,
  usePanel,
  usePanelDraftEditor,
  useVariable,
} from '@loykin/dashboardkit/react'

afterEach(cleanup)

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)))

function panel(id: string, extra: Partial<PanelInput> = {}): PanelInput {
  return {
    id,
    type: 'table',
    gridPos: { x: 0, y: 0, w: 6, h: 4 },
    dataRequests: [{ id: 'main', uid: 'ds', type: 'test', query: 'static' }],
    ...extra,
  }
}

function dashboard(patch: Partial<DashboardInput> = {}): DashboardInput {
  return { schemaVersion: 1, id: 'd', title: 'D', panels: [], ...patch }
}

function setup(adapter: Partial<DashboardDatasourceAdapter> = {}) {
  const calls: DashboardDatasourceContext[] = []
  const engine = createDashboardEngine({
    datasourceAdapter: {
      async query(_request, context) {
        calls.push(context)
        return tableRowsToQueryResult({ columns: [{ name: 'v' }], rows: [[calls.length]] })
      },
      ...adapter,
    },
  })
  return { engine, calls }
}

function Grid({ engine, editable = false }: { engine: CoreEngineAPI; editable?: boolean }) {
  return createElement(DashboardGrid, {
    engine,
    editable,
    width: 1200,
    children: ({ panelId, loading, rawData, ref }) =>
      createElement('section', { ref, 'data-panel': panelId }, loading ? 'loading' : String(rawData?.length ?? 'empty')),
  })
}

const panelText = (root: Element) =>
  Object.fromEntries([...root.querySelectorAll('[data-panel]')].map((el) => [el.getAttribute('data-panel'), el.textContent]))

test('DashboardGrid renders loaded panels and follows config changes', async () => {
  const { engine } = setup()
  engine.load(dashboard({ panels: [panel('a')] }))
  const { container } = render(createElement(Grid, { engine }))
  await settle()
  assert.deepEqual(panelText(container), { a: '1' })

  await act(() => engine.addPanel(panel('b', { gridPos: { x: 6, y: 0, w: 6, h: 4 } })))
  assert.deepEqual(panelText(container), { a: '1', b: '1' })

  await act(() => engine.removePanel('a'))
  assert.deepEqual(panelText(container), { b: '1' })
})

test('DashboardGrid renders one panel per repeat value', async () => {
  const { engine } = setup()
  engine.load(dashboard({
    variables: [{ name: 'c', type: 'custom', multi: true, options: { values: 'x,y' }, defaultValue: ['x', 'y'] }],
    panels: [panel('r', { repeat: 'c' })],
  }))
  const { container } = render(createElement(Grid, { engine }))
  await settle()
  assert.deepEqual(panelText(container), { r: '1', r__repeat__1: '1' })

  act(() => engine.setVariable('c', ['x']))
  await settle()
  assert.deepEqual(panelText(container), { r: '1' })
})

test('a panel outside the viewport is not refreshed until it is visible again', async () => {
  const { engine, calls } = setup()
  engine.load(dashboard({ panels: [panel('a')] }))
  const { container } = render(createElement(Grid, { engine }))
  await settle()
  const element = container.querySelector('[data-panel=a]')!

  act(() => setVisible(element, false))
  await act(() => engine.refreshAll())
  assert.equal(calls.length, 1)

  act(() => setVisible(element, true))
  await settle()
  assert.equal(calls.length, 2)
})

test('a panel that becomes visible again is queried only if its result is outdated', async () => {
  const { engine, calls } = setup()
  engine.load(dashboard({
    variables: [{ name: 'env', type: 'custom', options: { values: 'a,b' } }],
    panels: [panel('a', { dataRequests: [{ id: 'main', uid: 'ds', type: 'test', query: '$env' }] })],
  }))
  const { container } = render(createElement(Grid, { engine }))
  await settle()
  const element = container.querySelector('[data-panel=a]')!
  const whileHidden = async (change: () => unknown) => {
    calls.length = 0
    act(() => setVisible(element, false))
    await act(async () => { await change() })
    await settle()
    assert.equal(calls.length, 0)
    act(() => setVisible(element, true))
    await settle()
    return calls.length
  }

  assert.equal(await whileHidden(() => {}), 0)
  assert.equal(await whileHidden(() => engine.setVariable('env', 'b')), 1)
  assert.equal(await whileHidden(() => engine.refreshPanel('a')), 1)
  assert.equal(await whileHidden(() => engine.refreshAll()), 1)
  assert.equal(await whileHidden(() => {}), 0)
})

test('scrolling a loading panel out and back keeps its request', async () => {
  const signals: Array<AbortSignal | undefined> = []
  let respond!: () => void
  const gate = new Promise<void>((resolve) => { respond = resolve })
  const { engine } = setup({
    async query(_request, context) {
      signals.push(context.signal)
      await gate
      return tableRowsToQueryResult({ columns: [{ name: 'v' }], rows: [[1]] })
    },
  })
  engine.load(dashboard({ panels: [panel('a')] }))
  const { container } = render(createElement(Grid, { engine }))
  await settle()
  const element = container.querySelector('[data-panel=a]')!
  act(() => setVisible(element, false))
  act(() => setVisible(element, true))
  await settle()
  await act(async () => respond())
  await settle()
  assert.deepEqual(signals.map((s) => s?.aborted), [false])
  assert.equal(engine.getPanel('a')?.loading, false)
  assert.notEqual(engine.getPanel('a')?.data, null)
})

test('leaving and returning with a stable config completes every panel', async () => {
  const { engine } = setup()
  const config = dashboard({ panels: [panel('a')] })
  function Page() {
    useLoadDashboard(engine, config)
    useEffect(() => () => engine.abortAll(), [])
    return createElement(Grid, { engine })
  }
  render(createElement(StrictMode, null, createElement(Page))).unmount()
  const { container } = render(createElement(StrictMode, null, createElement(Page)))
  await settle()
  assert.deepEqual(panelText(container), { a: '1' })
})

test('useVariable follows and sets the value, and forgets a removed variable', async () => {
  const { engine } = setup()
  engine.load(dashboard({ variables: [{ name: 'v', type: 'custom', options: { values: 'a,b' } }] }))
  const { result } = renderHook(() => useVariable(engine, 'v'))
  await settle()
  assert.equal(result.current.value, 'a')
  assert.deepEqual(result.current.options.map((o) => o.value), ['a', 'b'])

  act(() => result.current.setValue('b'))
  assert.equal(result.current.value, 'b')

  await act(() => engine.removeVariable('v'))
  assert.equal(result.current.value, '')
  assert.deepEqual(result.current.options, [])
})

test('usePanel follows the panel id it is given', async () => {
  const { engine } = setup()
  engine.load(dashboard({ panels: [panel('a'), panel('empty', { dataRequests: [] })] }))
  await settle()
  const { result, rerender } = renderHook(({ id }) => usePanel(engine, id), { initialProps: { id: 'a' } })
  assert.ok(result.current.rawData)
  rerender({ id: 'empty' })
  assert.equal(result.current.rawData, null)
  rerender({ id: 'missing' })
  assert.equal(result.current.rawData, null)
})

test('useDashboardConfig re-renders with every config change', async () => {
  const { engine } = setup()
  const { result } = renderHook(() => useDashboardConfig(engine))
  const before = result.current
  assert.equal(before, null)

  act(() => engine.load(dashboard({ title: 'One' })))
  assert.equal(result.current?.title, 'One')
  await act(() => engine.updateDashboard({ title: 'Two' }))
  assert.equal(result.current?.title, 'Two')
  await act(() => engine.addPanel(panel('a')))
  assert.deepEqual(result.current?.panels.map((p) => p.id), ['a'])
  assert.equal(result.current, engine.getConfig())
})

test('usePanelDraftEditor keeps the draft local until it is applied', async () => {
  const { engine } = setup()
  engine.load(dashboard({ panels: [panel('a', { title: 'Old' })] }))
  await settle()
  const { result } = renderHook(() => usePanelDraftEditor(engine, 'a'))
  act(() => result.current.setDraft({ title: 'New' }))
  assert.equal(engine.getConfig()?.panels[0]?.title, 'Old')
  await act(() => result.current.apply())
  assert.equal(engine.getConfig()?.panels[0]?.title, 'New')
})

test('useAnnotations loads after the config, uses its time range, and drops outdated responses', async () => {
  const pending: Array<{ from: string | undefined; resolve: (a: Annotation[]) => void }> = []
  const { engine } = setup({
    queryAnnotations: (_query, context) => new Promise((resolve) => {
      pending.push({ from: context.timeRange?.raw?.from, resolve })
    }),
  })
  const { result, rerender } = renderHook(({ from }) => useAnnotations(engine, { from, to: 'now' }), {
    initialProps: { from: 'now-1h' },
  })
  act(() => engine.load(dashboard({ annotations: [{ id: 'n', name: 'n', datasourceUid: 'ds', query: 'q' }] })))
  await settle()
  rerender({ from: 'now-6h' })
  await settle()
  assert.deepEqual(pending.map((p) => p.from), ['now-1h', 'now-6h'])

  await act(async () => pending[1]!.resolve([{ time: 6 }]))
  await act(async () => pending[0]!.resolve([{ time: 1 }]))
  assert.deepEqual(result.current.annotations.map((a) => a.time), [6])
  assert.equal(result.current.loading, false)
})
