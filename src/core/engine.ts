import { createStore } from 'zustand/vanilla'
import type { StoreApi } from 'zustand/vanilla'
import { defaultTemplateAdapter } from '../query'
import type {
  Annotation,
  AnnotationQuery,
  DashboardConfig,
  DashboardInput,
  DashboardLoadOptions,
  DashboardPatchInput,
  DataRequestConfig,
  DataRequestInput,
  VariableConfig,
  VariableInput,
  VariableState,
  PanelConfig,
  PanelInput,
  PanelState,
  PanelDependencyInfo,
  PanelReadiness,
  QueryResult,
  EngineEvent,
  AuthContext,
  DashboardStatePatch,
  DashboardStateSnapshot,
  DashboardStateWriteOptions,
  PanelRuntimeInstance,
  PanelExpander,
} from '../schema'
import { DashboardConfigSchema, DataRequestSchema, VariableConfigSchema } from '../schema'
import { applyTransforms } from '../transforms'
import type { TransformPluginDef } from '../transforms'
import { validateOptionSchema } from '../schema'
import { createMemoryDashboardStateStore } from './state'
import type {
  PanelPluginDef,
  CoreEngineAPI,
  CreateDashboardEngineOptions,
} from '../schema'
import { builtinVariableTypes, createVariableEngine } from '../variables'
import { resolveTimeRange } from '../variables/variable-context'
import { requestRefs, valuesEqual, variableFailedError } from '../variables/variable-engine'
import { stableJson } from '../utils/stable-json'
import { createAuthorization } from './authorization'
import { buildBasePanelInstances, buildPanelExpanders } from '../panels'
import { createMissingDashboardDatasourceAdapter } from '../datasources'
import type { DashboardDatasourceAdapter } from '../datasources'

// ─── Internal Store Shape ───────────────────────────────────────────────────────

interface EngineStore {
  config: DashboardConfig | null
  variables: Record<string, VariableState>
  panels: Record<string, PanelState>
  panelInstances: PanelRuntimeInstance[]
  timeRange: { from: string; to: string } | undefined
  refresh: string | undefined
  authContext: AuthContext
}

// ─── Panel Cache ────────────────────────────────────────────────────────────────

interface PanelCacheEntry {
  panelId: string
  requestId: string
  datasourceUid: string
  value: QueryResult
  timestamp: number
  /** undefined: reused only until the next refreshAll() */
  ttlMs: number | undefined
}

// The latest execution of a panel. Everything that belongs to one execution lives
// here, so replacing or removing the run ends all of it.
interface PanelRun {
  controller: AbortController
  /** Everything the result depends on, see buildPanelQueryContext() */
  inputs: string
  /** pending: until the queries settle. streaming: subscribed. done: the panel shows its result */
  status: 'pending' | 'streaming' | 'done'
  /** The inputs changed while pending: run again afterwards */
  rerun: boolean
  unsubscribe: Array<() => void>
}

// ─── Engine Implementation ──────────────────────────────────────────────────────

// Decodes a datetime variable value ("now-1h|now") into { from, to }
const DATETIME_SEP = '|'

function decodeDatetime(val: string | string[] | undefined): { from: string; to: string } | undefined {
  const str = Array.isArray(val) ? val[0] : val
  if (!str) return undefined
  const sepIdx = str.indexOf(DATETIME_SEP)
  if (sepIdx === -1) return undefined
  const from = str.slice(0, sepIdx)
  const to = str.slice(sepIdx + 1)
  return from && to ? { from, to } : undefined
}

export function createDashboardEngine(options: CreateDashboardEngineOptions = {}): CoreEngineAPI {
  const {
    panels: panelDefs = [],
    datasourceAdapter: configuredDatasourceAdapter,
    variableTypes: vtDefs = builtinVariableTypes,
    panelExpanders: customPanelExpanders = [],
    stateStore = createMemoryDashboardStateStore(),
    authContext = {},
    templateAdapter: configuredTemplateAdapter,
    authorize: customAuthorize,
  } = options

  const templateAdapter = configuredTemplateAdapter ?? defaultTemplateAdapter
  const datasourceAdapter: DashboardDatasourceAdapter =
    configuredDatasourceAdapter ?? createMissingDashboardDatasourceAdapter()
  const panelMap = new Map<string, PanelPluginDef>(panelDefs.map((p) => [p.id, p]))
  const transformRegistry = new Map<string, TransformPluginDef>()

  // P0-3: metadata-based cache + secondary index by panelId
  const cache = new Map<string, PanelCacheEntry>()
  const cacheKeysByPanelId = new Map<string, Set<string>>()

  const panelRuns = new Map<string, PanelRun>()
  const panelExpanders: PanelExpander[] = buildPanelExpanders(customPanelExpanders)

  // Phase E: cross-filter — panel-scoped variable overrides, engine memory only
  const panelSelections = new Map<string, Record<string, string | string[]>>()

  // Tracks the last config input reference passed to load().
  // Used to skip redundant reloads when the same object reference is passed again
  // (e.g. when a React page component remounts due to navigation).
  let lastLoadedInput: DashboardInput | null = null

  const listeners = new Set<(e: EngineEvent) => void>()
  const emit = (e: EngineEvent) => listeners.forEach((l) => l(e))

  const store = createStore<EngineStore>(() => ({
    config: null,
    variables: {},
    panels: {},
    panelInstances: [],
    timeRange: undefined,
    refresh: undefined,
    authContext,
  }))

  // The current state: what the store holds, and config defaults for the rest. The
  // defaults are never written to the store, so a URL contains only selections.
  function readState(): DashboardStateSnapshot {
    const stored = stateStore.getSnapshot()
    const { config } = store.getState()
    const timeRange = stored.timeRange ?? config?.timeRange
    const refresh = stored.refresh ?? config?.refresh
    return {
      variables: { ...stored.variables, ...varEngine.getValues() },
      ...(timeRange !== undefined ? { timeRange } : {}),
      ...(refresh !== undefined ? { refresh } : {}),
    }
  }

  // The engine's own state writes must not be handled as user changes. Only the
  // write itself is marked, so a user change made while variables are resolving
  // is still processed.
  let engineWriteDepth = 0

  function writeEngineState(patch: DashboardStatePatch, writeOptions?: DashboardStateWriteOptions): void {
    engineWriteDepth += 1
    try {
      stateStore.setPatch(patch, writeOptions)
    } finally {
      engineWriteDepth -= 1
    }
    lastState = readState()
  }

  // Set by abortAll(). Loading the same config again then finishes the missing work.
  let suspended = false

  // The running refreshDashboard(), so that a config edit can take over its work
  let activeRefresh: symbol | null = null

  // Incremented by load(), abortAll(), destroy(), and variable edits. Async work that
  // was started before stops as soon as it notices the change.
  let loadGeneration = 0

  function trackLoad(): () => boolean {
    const generation = loadGeneration
    return () => generation === loadGeneration
  }

  // ─── Authorization ────────────────────────────────────────────────────────────

  const auth = createAuthorization({
    getAuthContext: () => store.getState().authContext,
    ...(customAuthorize && { authorize: customAuthorize }),
    onDenied(action, resourceId, reason) {
      emit({ type: 'authorization-denied', action, resourceId, reason })
    },
  })

  // ─── Variable Engine ──────────────────────────────────────────────────────────

  const varEngine = createVariableEngine({
    variableTypes: vtDefs,
    datasourceAdapter,
    templateAdapter,
    stateStore: { ...stateStore, setPatch: writeEngineState },
    getTimeRange: () => getEffectiveTimeRange(),
    getAuthContext: () => store.getState().authContext,
    getDashboardConfig: () => store.getState().config,
    authorizeVariableQuery: ensureVariableDataRequestAuthorized,
  })

  // The state that was last handled. Changes are detected against it.
  let lastState = readState()

  function publishState(): void {
    const { timeRange, refresh } = readState()
    store.setState({ variables: varEngine.getState(), timeRange, refresh })
  }

  function emitVariableChanges(names: Iterable<string>): void {
    const { variables } = readState()
    for (const name of names) {
      const value = variables[name]
      if (value !== undefined) emit({ type: 'variable-changed', name, value })
    }
  }

  varEngine.subscribe(publishState)

  // ─── Cache helpers ────────────────────────────────────────────────────────────

  function cacheKey(
    panelId: string,
    requestId: string,
    dsUid: string,
    dataRequestJson: string,
    variables: Record<string, string | string[]>,
    tr?: { from: string; to: string },
  ): string {
    const authKey = store.getState().authContext.subject?.id ?? 'anonymous'
    return `${panelId}::${requestId}::${dsUid}::${authKey}::${dataRequestJson}::${stableJson(variables)}::${tr?.from ?? ''}::${tr?.to ?? ''}`
  }

  function setCache(key: string, entry: Omit<PanelCacheEntry, 'timestamp'>): void {
    const full: PanelCacheEntry = { ...entry, timestamp: Date.now() }
    cache.set(key, full)
    let keys = cacheKeysByPanelId.get(entry.panelId)
    if (!keys) {
      keys = new Set()
      cacheKeysByPanelId.set(entry.panelId, keys)
    }
    keys.add(key)
  }

  function clearCache(): void {
    cache.clear()
    cacheKeysByPanelId.clear()
  }

  // An explicit refresh must reach the datasource unless a TTL says otherwise.
  function dropCacheWithoutTtl(): void {
    for (const [key, entry] of cache) {
      if (entry.ttlMs !== undefined) continue
      cache.delete(key)
      cacheKeysByPanelId.get(entry.panelId)?.delete(key)
    }
  }

  function invalidatePanelCache(panelIds: string[]): void {
    for (const pid of panelIds) {
      const keys = cacheKeysByPanelId.get(pid)
      if (!keys) continue
      for (const key of keys) cache.delete(key)
      cacheKeysByPanelId.delete(pid)
    }
  }

  // ─── Authorization helpers ────────────────────────────────────────────────────

  async function ensurePanelDataRequestAuthorized(
    cfg: DashboardConfig,
    pcfg: PanelConfig,
    dataRequest: DataRequestConfig,
    datasourceUid: string,
  ): Promise<void> {
    const permissions = [...cfg.permissions, ...pcfg.permissions, ...dataRequest.permissions]
    await auth.ensureAuthorized({ action: 'panel:query', dashboard: cfg, panel: pcfg, dataRequest, datasourceUid, permissions })
    await auth.ensureAuthorized({ action: 'datasource:query', dashboard: cfg, panel: pcfg, dataRequest, datasourceUid, permissions })
  }

  async function ensureVariableDataRequestAuthorized(
    cfg: DashboardConfig,
    vcfg: VariableConfig,
    dataRequest: DataRequestConfig,
  ): Promise<void> {
    const permissions = [...cfg.permissions, ...vcfg.permissions, ...dataRequest.permissions]
    await auth.ensureAuthorized({ action: 'variable:query', dashboard: cfg, variable: vcfg, dataRequest, datasourceUid: dataRequest.uid, permissions })
    await auth.ensureAuthorized({ action: 'datasource:query', dashboard: cfg, variable: vcfg, dataRequest, datasourceUid: dataRequest.uid, permissions })
  }

  async function ensureAnnotationQueryAuthorized(cfg: DashboardConfig, annotation: AnnotationQuery): Promise<void> {
    const request = { dashboard: cfg, annotation, datasourceUid: annotation.datasourceUid, permissions: cfg.permissions }
    await auth.ensureAuthorized({ action: 'annotation:query', ...request })
    await auth.ensureAuthorized({ action: 'datasource:query', ...request })
  }

  async function ensurePreviewDataRequestAuthorized(
    cfg: DashboardConfig,
    dataRequest: DataRequestConfig,
    pcfg?: PanelConfig,
  ): Promise<void> {
    const permissions = pcfg
      ? [...cfg.permissions, ...pcfg.permissions, ...dataRequest.permissions]
      : [...cfg.permissions, ...dataRequest.permissions]
    await auth.ensureAuthorized({
      action: 'datasource:query',
      dashboard: cfg,
      ...(pcfg ? { panel: pcfg } : {}),
      dataRequest,
      datasourceUid: dataRequest.uid,
      permissions,
    })
  }

  // ─── Panel instance helpers ───────────────────────────────────────────────────

  function buildCtxVariables(): Record<string, string | string[]> {
    return varEngine.getVariables()
  }

  // A selection filters every panel except the one it was made in, which keeps
  // showing all of its choices.
  function buildCrossFilterVariables(instance: PanelRuntimeInstance): Record<string, string | string[]> {
    const merged: Record<string, string | string[]> = {}
    for (const [sourceId, filters] of panelSelections) {
      if (sourceId !== instance.id && sourceId !== instance.originId) Object.assign(merged, filters)
    }
    return merged
  }

  function clearSelections(panelIds: Iterable<string>): void {
    for (const panelId of [...panelIds]) {
      if (panelSelections.delete(panelId)) emit({ type: 'panel-selection-changed', panelId, selection: null })
    }
  }

  function buildPanelInstances(): PanelRuntimeInstance[] {
    const cfg = store.getState().config
    if (!cfg) return []
    return panelExpanders.reduce(
      (instances, expander) => expander.expand(instances, { dashboard: cfg, variables: buildCtxVariables() }),
      buildBasePanelInstances(cfg),
    )
  }

  function defaultPanelState(id: string): PanelState {
    return { id, data: null, rawData: null, loading: false, error: null, width: 0, height: 0, active: true, streaming: false }
  }

  function syncPanelInstances(): void {
    const nextInstances = buildPanelInstances()
    const nextIds = new Set(nextInstances.map((p) => p.id))
    const removedIds = Object.keys(store.getState().panels).filter((id) => !nextIds.has(id))
    stopPanels(removedIds)

    store.setState((s) => {
      const panels = { ...s.panels }
      for (const id of removedIds) delete panels[id]
      for (const instance of nextInstances) {
        panels[instance.id] ??= defaultPanelState(instance.id)
      }
      return { panelInstances: nextInstances, panels }
    })
  }

  function findPanelInstance(instanceId: string): PanelRuntimeInstance | undefined {
    return store.getState().panelInstances.find((p) => p.id === instanceId)
  }

  // P0-1: shared helper for exact variable reference detection
  function collectPanelRefs(panel: PanelConfig): Set<string> {
    const refs = new Set<string>()
    if (panel.title) {
      for (const ref of templateAdapter.parseRefs(panel.title).refs) refs.add(ref)
    }
    if (panel.repeat) refs.add(panel.repeat)
    for (const request of panel.dataRequests) {
      for (const ref of requestRefs(request, templateAdapter)) refs.add(ref)
    }
    const panelOptionsText = panel.options !== undefined ? JSON.stringify(panel.options) : '{}'
    for (const ref of templateAdapter.parseRefs(panelOptionsText).refs) refs.add(ref)
    return refs
  }

  function panelRefsVar(instance: PanelRuntimeInstance, varName: string): boolean {
    return collectPanelRefs(instance.config).has(varName)
  }

  function getPanelDependenciesForInstance(instance: PanelRuntimeInstance): PanelDependencyInfo {
    const directVariables = [...collectPanelRefs(instance.config)]
    return { directVariables, requiredVariables: directVariables }
  }

  function panelsReferencingVar(varName: string): string[] {
    return store.getState().panelInstances
      .filter((instance) => panelRefsVar(instance, varName))
      .map((instance) => instance.id)
  }

  // ─── State sync helpers ───────────────────────────────────────────────────────

  function changedVariableNames(prev: DashboardStateSnapshot, next: DashboardStateSnapshot): string[] {
    const names = new Set([...Object.keys(prev.variables), ...Object.keys(next.variables)])
    return [...names].filter((name) => !valuesEqual(prev.variables[name], next.variables[name]))
  }

  function panelValidationError(message: string): Error {
    return Object.assign(new Error(message), { name: 'PanelValidationError' })
  }

  function panelNotFoundError(panelId: string): Error {
    return Object.assign(
      new Error(`Panel "${panelId}" is not an origin panel id or does not exist`),
      { name: 'PanelNotFoundError' },
    )
  }

  function variableValidationError(message: string): Error {
    return Object.assign(new Error(message), { name: 'VariableValidationError' })
  }

  function variableNotFoundError(name: string): Error {
    return Object.assign(
      new Error(`Variable "${name}" does not exist`),
      { name: 'VariableNotFoundError' },
    )
  }

  function dashboardValidationError(message: string): Error {
    return Object.assign(new Error(message), { name: 'DashboardValidationError' })
  }

  function assertOriginPanelId(cfg: DashboardConfig, panelId: string): PanelConfig {
    const panel = cfg.panels.find((p) => p.id === panelId)
    if (!panel) throw panelNotFoundError(panelId)
    return panel
  }

  function commitPanelConfig(nextConfig: DashboardConfig): void {
    store.setState((s) => ({
      config: s.config ? nextConfig : null,
    }))
    syncPanelInstances()
    emit({ type: 'config-changed', config: nextConfig })
  }

  async function reloadVariablesAfterConfigChange(
    nextConfig: DashboardConfig,
    options: { refresh: boolean },
  ): Promise<void> {
    // The edit reloads all variables. A refresh it interrupts would leave panels unqueried.
    const refresh = options.refresh || activeRefresh !== null
    loadGeneration += 1
    const isCurrentLoad = trackLoad()

    varEngine.load(nextConfig.variables)
    clearCache()
    emit({ type: 'config-changed', config: nextConfig })
    const { changedVars } = announceStateChange(lastState)

    if (refresh) {
      await refreshDashboard({ changed: changedVars, emitChanges: true })
      return
    }
    const { changed } = await varEngine.resolve({ changed: changedVars }).done
    if (!isCurrentLoad()) return
    syncPanelInstances()
    emitVariableChanges(changed)
  }

  // Validates first, so a rejected edit leaves the config unchanged.
  async function commitVariableConfig(
    nextConfig: DashboardConfig,
    options: { refresh: boolean },
  ): Promise<void> {
    varEngine.validate(nextConfig.variables)
    store.setState({ config: nextConfig })
    await reloadVariablesAfterConfigChange(nextConfig, options)
  }

  // Applies another version of the loaded dashboard. Panels and variables whose
  // definition and inputs are the same keep their results and running queries.
  function loadNewVersion(current: DashboardConfig, next: DashboardConfig, previousState: DashboardStateSnapshot): void {
    const nextPanels = new Map(next.panels.map((panel) => [panel.id, panel]))
    const obsolete = store.getState().panelInstances
      .filter(({ originId }) => {
        const before = current.panels.find((panel) => panel.id === originId)
        const after = nextPanels.get(originId)
        return !before || !after || panelDataConfig(current, before) !== panelDataConfig(next, after)
      })
      .map((instance) => instance.id)
    stopPanels(obsolete)
    invalidatePanelCache(obsolete)

    store.setState({ config: next })
    const unresolved = varEngine.load(next.variables, { reuse: true })
    syncPanelInstances()
    clearSelections([...panelSelections.keys()].filter((id) => !findPanelInstance(id) && !nextPanels.has(id)))
    emit({ type: 'config-changed', config: next })

    const { changedVars, timeChanged } = announceStateChange(previousState)
    void refreshDashboard({
      variables: [...unresolved, ...(timeChanged ? variablesUsingTimeRange() : [])],
      changed: changedVars,
      emitChanges: true,
      supersedePanels: false,
    })
  }

  function assertDashboardPatchAllowed(patch: DashboardPatchInput): void {
    const raw = patch as Record<string, unknown>
    for (const key of ['schemaVersion', 'id', 'panels', 'variables']) {
      if (Object.prototype.hasOwnProperty.call(raw, key)) {
        throw dashboardValidationError(`updateDashboard cannot change ${key}`)
      }
    }
  }

  // ─── Panel execution helpers ──────────────────────────────────────────────────

  function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError'
  }

  function isCurrentRun(panelId: string, run: PanelRun): boolean {
    return panelRuns.get(panelId) === run && !run.controller.signal.aborted
  }

  function assertCurrentRun(panelId: string, run: PanelRun): void {
    if (!isCurrentRun(panelId, run)) throw abortError()
  }

  function abortError(): Error {
    return Object.assign(new Error('AbortError'), { name: 'AbortError' })
  }

  // Without supersede, a run with the same inputs is kept, also when it is done. One
  // with other inputs is replaced, but not before its pending queries have settled.
  function beginRun(panelId: string, inputs: string, supersede: boolean): PanelRun | null {
    const existing = panelRuns.get(panelId)
    if (existing && !supersede) {
      existing.rerun = existing.inputs !== inputs
      if (existing.status === 'pending' || !existing.rerun) return null
    }
    if (existing) endRun(existing)
    const run: PanelRun = { controller: new AbortController(), inputs, status: 'pending', rerun: false, unsubscribe: [] }
    panelRuns.set(panelId, run)
    return run
  }

  function endRun(run: PanelRun): void {
    if (run.status !== 'done') run.controller.abort()
    for (const unsubscribe of run.unsubscribe.splice(0)) unsubscribe()
  }

  // A stopped run never reports back, so the panel state is settled here.
  function stopPanels(panelIds: string[]): void {
    for (const id of panelIds) {
      const run = panelRuns.get(id)
      if (run) endRun(run)
      panelRuns.delete(id)
    }
    store.setState((s) => {
      const panels = { ...s.panels }
      for (const id of panelIds) {
        if (panels[id]) panels[id] = { ...panels[id], loading: false, streaming: false }
      }
      return { panels }
    })
  }

  // The part of the config that the data of a panel depends on. Layout, title, and
  // display options do not belong to it.
  function panelDataConfig(cfg: DashboardConfig, panel: PanelConfig): string {
    return stableJson([panel.type, panel.dataRequests, panel.permissions, panel.repeat ?? null, cfg.permissions])
  }

  function findDatetimeVarName(): string | undefined {
    return store.getState().config?.variables.find((v) => v.type === 'datetime')?.name
  }

  function findRefreshVarName(): string | undefined {
    return store.getState().config?.variables.find((v) => v.type === 'refresh')?.name
  }

  function getEffectiveTimeRange(): { from: string; to: string } | undefined {
    const datetimeVarName = findDatetimeVarName()
    if (datetimeVarName) {
      return decodeDatetime(readState().variables[datetimeVarName])
    }
    return readState().timeRange
  }

  // A request must not run with a variable that failed to resolve: it would be sent
  // with an empty or outdated value. `overrides` supply a value of their own.
  function findFailedVariable(
    requests: Array<{ query?: DataRequestConfig['query'] }>,
    overrides: Record<string, unknown> = {},
  ): Error | null {
    const refs = requests.flatMap((request) => requestRefs(request, templateAdapter)).filter((ref) => !(ref in overrides))
    const failure = Object.entries(varEngine.getFailures(refs))[0]
    return failure ? variableFailedError(...failure) : null
  }

  function buildPanelQueryContext(cfg: DashboardConfig, instance: PanelRuntimeInstance) {
    const tr = getEffectiveTimeRange()
    // cross-filter sits between global vars and repeat-instance overrides
    const overrides = { ...buildCrossFilterVariables(instance), ...(instance.variablesOverride ?? {}) }
    const effectiveVariables = { ...buildCtxVariables(), ...overrides }
    const activeRequests = instance.config.dataRequests.filter((r) => !r.hide)
    const failedVariable = findFailedVariable(activeRequests, overrides)
    const inputs = stableJson([panelDataConfig(cfg, instance.config), effectiveVariables, tr ?? null, failedVariable?.message ?? null])
    return { activeRequests, tr, variables: effectiveVariables, failedVariable, inputs }
  }

  function buildDatasourceOperationContext(options: {
    variablesOverride?: Record<string, string | string[]>
    timeRange?: { from: string; to: string }
    authContext?: AuthContext
    builtins?: Record<string, string>
  } = {}) {
    const cfg = store.getState().config
    const tr = options.timeRange ?? (cfg ? getEffectiveTimeRange() : undefined)
    return {
      variables: cfg ? { ...buildCtxVariables(), ...(options.variablesOverride ?? {}) } : { ...(options.variablesOverride ?? {}) },
      authContext: options.authContext ?? store.getState().authContext,
      ...(tr !== undefined ? { timeRange: resolveTimeRange(tr) } : {}),
      builtins: options.builtins ?? varEngine.getBuiltins(tr),
    }
  }

  function effectiveCacheTtlMs(request: DataRequestConfig): number | undefined {
    if (request.cacheTtlMs !== undefined) return request.cacheTtlMs
    return datasourceAdapter.cacheTtlMs
  }

  function readPanelCache(
    panelId: string,
    activeRequests: DataRequestConfig[],
    variables: Record<string, string | string[]>,
    tr: { from: string; to: string } | undefined,
  ): { results: QueryResult[]; stale: boolean } | null {
    const now = Date.now()
    let stale = false
    const results: QueryResult[] = []
    for (const request of activeRequests) {
      const key = cacheKey(panelId, request.id, request.uid, JSON.stringify(request), variables, tr)
      const cached = cache.get(key)
      if (!cached) return null
      const ttl = effectiveCacheTtlMs(request)
      if (ttl !== undefined && now - cached.timestamp > ttl) {
        // Stale entry: still serve stale data when staleWhileRevalidate is set
        if (!request.staleWhileRevalidate) return null
        stale = true
      }
      results.push({ ...cached.value, requestId: request.id })
    }
    return { results, stale }
  }

  function patchPanel(panelId: string, patch: Partial<PanelState>): void {
    store.setState((s) => ({ panels: { ...s.panels, [panelId]: { ...s.panels[panelId]!, ...patch } } }))
  }

  function applyPanelResults(instance: PanelRuntimeInstance, rawData: QueryResult[]): void {
    const panelDef = panelMap.get(instance.config.type)
    const pipelined = panelDef?.transforms?.length ? applyTransforms(rawData, panelDef.transforms, transformRegistry) : rawData
    const data = panelDef?.transform ? panelDef.transform(pipelined) : pipelined
    patchPanel(instance.id, { data, rawData, loading: false, error: null })
    emit({ type: 'panel-data', panelId: instance.id, data })
  }

  function applyPanelError(panelId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    patchPanel(panelId, { loading: false, error: message })
    emit({ type: 'panel-error', panelId, error: message })
  }

  function buildDatasourceContext(
    cfg: DashboardConfig,
    panelId: string,
    requestId: string,
    variables: Record<string, string | string[]>,
    tr: { from: string; to: string } | undefined,
    signal: AbortSignal,
  ) {
    return {
      dashboardId: cfg.id,
      panelId,
      requestId,
      variables,
      authContext: store.getState().authContext,
      ...(tr !== undefined ? { timeRange: resolveTimeRange(tr) } : {}),
      signal,
      builtins: varEngine.getBuiltins(tr),
    }
  }

  async function fetchPanelRequests(
    panelId: string,
    cfg: DashboardConfig,
    activeRequests: DataRequestConfig[],
    variables: Record<string, string | string[]>,
    tr: { from: string; to: string } | undefined,
    run: PanelRun,
  ): Promise<QueryResult[]> {
    return Promise.all(
      activeRequests.map(async (request) => {
        const key = cacheKey(panelId, request.id, request.uid, JSON.stringify(request), variables, tr)
        const result = await datasourceAdapter.query(
          request,
          buildDatasourceContext(cfg, panelId, request.id, variables, tr, run.controller.signal),
        )
        assertCurrentRun(panelId, run)
        setCache(key, { panelId, requestId: request.id, datasourceUid: request.uid, value: result, ttlMs: effectiveCacheTtlMs(request) })
        return { ...result, requestId: request.id }
      }),
    )
  }

  // ─── Panel Query Execution ────────────────────────────────────────────────────

  // Each request is streamed if the adapter subscribes to it and queried otherwise.
  // The panel gets data once every request has a result.
  async function executePanel(panelId: string, opts: { supersede?: boolean } = {}): Promise<void> {
    const cfg = store.getState().config
    if (!cfg) return
    const instance = findPanelInstance(panelId)
    if (!instance) return
    const pcfg = instance.config

    const panelState = store.getState().panels[panelId]
    if (!panelState?.active) return

    const { activeRequests, variables, tr, failedVariable, inputs } = buildPanelQueryContext(cfg, instance)
    if (activeRequests.length === 0) {
      stopPanels([panelId])
      if (panelState.rawData !== null || panelState.error !== null) {
        patchPanel(panelId, { data: null, rawData: null, error: null })
        emit({ type: 'panel-data', panelId, data: null })
      }
      return
    }

    if (failedVariable) {
      stopPanels([panelId])
      applyPanelError(panelId, failedVariable)
      return
    }

    const run = beginRun(panelId, inputs, opts.supersede !== false)
    if (!run) return

    const results = new Map<DataRequestConfig, QueryResult>()
    let started = false
    const publish = () => {
      if (!started || results.size < activeRequests.length) return
      applyPanelResults(instance, activeRequests.map((r) => ({ ...results.get(r)!, requestId: r.id })))
    }

    try {
      for (const request of activeRequests) {
        await ensurePanelDataRequestAuthorized(cfg, pcfg, request, request.uid)
      }
      assertCurrentRun(panelId, run)

      const queried = activeRequests.filter((request) => {
        const unsubscribe = datasourceAdapter.subscribe?.(
          request,
          buildDatasourceContext(cfg, panelId, request.id, variables, tr, run.controller.signal),
          (result) => {
            if (!isCurrentRun(panelId, run)) return
            results.set(request, result)
            try {
              publish()
            } catch (e) {
              applyPanelError(panelId, e)
            }
          },
          (error) => {
            if (isCurrentRun(panelId, run)) applyPanelError(panelId, error)
          },
        )
        if (unsubscribe) run.unsubscribe.push(unsubscribe)
        return !unsubscribe
      })
      const streaming = queried.length < activeRequests.length
      if (streaming) run.status = 'streaming'

      const cached = readPanelCache(panelId, queried, variables, tr)
      if (streaming || !cached) {
        patchPanel(panelId, { loading: true, error: null, streaming })
        emit({ type: 'panel-loading', panelId })
      }

      const fetched = cached?.results ?? await fetchPanelRequests(panelId, cfg, queried, variables, tr, run)
      assertCurrentRun(panelId, run)
      queried.forEach((request, i) => results.set(request, fetched[i]!))
      started = true
      publish()

      // stale-while-revalidate: the stale result is on screen, now query again
      if (cached?.stale) {
        invalidatePanelCache([panelId])
        run.rerun = true
      }
    } catch (e) {
      if (!isCurrentRun(panelId, run) || isAbortError(e)) return
      stopPanels([panelId])
      applyPanelError(panelId, e)
    } finally {
      if (isCurrentRun(panelId, run)) {
        if (run.status === 'pending') run.status = 'done'
        if (run.rerun) void executePanel(panelId)
      }
    }
  }

  async function refreshPanelsReferencing(names: string[]): Promise<void> {
    const panelIds = [...new Set(names.flatMap(panelsReferencingVar))]
    invalidatePanelCache(panelIds)
    await Promise.all(panelIds.map((panelId) => executePanel(panelId)))
  }

  async function refreshAllPanels(opts: { supersede?: boolean } = {}): Promise<void> {
    await Promise.all(store.getState().panelInstances.map((p) => executePanel(p.id, opts)))
  }

  // ─── Variable refresh ─────────────────────────────────────────────────────────

  // Variables a panel waits for before its first query: the ones it references, a
  // datetime variable, which sets the time range, and any that have no value yet,
  // because the adapter receives all variables and would see an empty one.
  function requiredVariables(panel: PanelConfig): string[] {
    const unset = Object.values(varEngine.getState()).filter((v) => v.value.length === 0).map((v) => v.name)
    const datetimeVarName = findDatetimeVarName()
    return [...collectPanelRefs(panel), ...unset, ...(datetimeVarName ? [datetimeVarName] : [])]
  }

  // Resolves variables (default: all) and queries each panel as soon as the ones it
  // waits for are ready. A panel is queried again if another variable then changes.
  async function refreshDashboard({ variables, changed: alreadyChanged = [], emitChanges, supersedePanels = true }: {
    variables?: string[]
    /** Variables whose value has changed before, so that their dependents follow */
    changed?: string[]
    emitChanges: boolean
    supersedePanels?: boolean
  }): Promise<void> {
    const cfg = store.getState().config
    if (!cfg) return

    const refresh = Symbol('refresh')
    activeRefresh = refresh
    const isCurrentLoad = trackLoad()
    const resolution = varEngine.resolve({ changed: alreadyChanged, ...(variables ? { force: variables } : {}) })

    const startedWith = new Map<string, string>()
    const start = (instances: PanelRuntimeInstance[]) => Promise.all(
      instances.map((instance) => {
        const { inputs } = buildPanelQueryContext(cfg, instance)
        if (startedWith.get(instance.id) === inputs) return
        startedWith.set(instance.id, inputs)
        return executePanel(instance.id, { supersede: supersedePanels })
      }),
    )

    const panels = cfg.panels.map(async (panel) => {
      await Promise.all(requiredVariables(panel).map(resolution.settled))
      if (!isCurrentLoad()) return
      if (panel.repeat) syncPanelInstances()
      await start(store.getState().panelInstances.filter((instance) => instance.originId === panel.id))
    })

    const { changed } = await resolution.done
    if (!isCurrentLoad()) return
    syncPanelInstances()
    if (emitChanges) emitVariableChanges(changed)
    // Panels whose inputs changed after their first query, and instances that only
    // exist now, such as those of a custom expander
    await Promise.all([...panels, start(store.getState().panelInstances)])

    if (activeRefresh === refresh) activeRefresh = null
  }

  // ─── State change handler ─────────────────────────────────────────────────────

  // Publishes the current state and reports what differs from `prev`
  function announceStateChange(prev: DashboardStateSnapshot): { changedVars: string[]; timeChanged: boolean } {
    const next = readState()
    lastState = next
    publishState()

    const changedVars = changedVariableNames(prev, next)
    const datetimeVarName = findDatetimeVarName()
    const refreshVarName = findRefreshVarName()
    const timeChanged =
      (datetimeVarName != null && changedVars.includes(datetimeVarName)) ||
      prev.timeRange?.from !== next.timeRange?.from ||
      prev.timeRange?.to !== next.timeRange?.to
    const refreshChanged =
      (refreshVarName != null && changedVars.includes(refreshVarName)) ||
      prev.refresh !== next.refresh

    emitVariableChanges(changedVars)
    const refresh = api.getRefresh()
    if (refreshChanged && refresh !== undefined) emit({ type: 'refresh-changed', refresh })
    if (timeChanged) {
      const range = getEffectiveTimeRange()
      if (range) emit({ type: 'time-range-changed', range })
      clearCache()
    }
    return { changedVars, timeChanged }
  }

  function variablesUsingTimeRange(): string[] {
    return (store.getState().config?.variables ?? []).filter((v) => v.refreshOnTimeRangeChange).map((v) => v.name)
  }

  // Brings variables and panels up to date with the state. Returns whether all
  // panels were queried.
  async function handleStateChange(): Promise<boolean> {
    if (!store.getState().config) {
      lastState = readState()
      publishState()
      return false
    }

    const { changedVars, timeChanged } = announceStateChange(lastState)
    if (!timeChanged && changedVars.length === 0) return false

    const isCurrentLoad = trackLoad()
    const force = timeChanged ? variablesUsingTimeRange() : []
    const { changed, affected } = await varEngine.resolve({ force, changed: changedVars }).done
    if (!isCurrentLoad()) return false

    syncPanelInstances()
    emitVariableChanges(changed)

    if (timeChanged) {
      await refreshAllPanels()
      return true
    }
    await refreshPanelsReferencing([...changedVars, ...affected])
    return false
  }

  // ─── Public API ───────────────────────────────────────────────────────────────

  const api: CoreEngineAPI = {
    // P2-1: load with optional state policy
    load(config: DashboardInput, loadOptions?: DashboardLoadOptions) {
      const { statePolicy = 'preserve', state: explicitState, force = false } = loadOptions ?? {}

      // Skip if this exact config object was already loaded and force is not set.
      // Prevents accidental reloads when a React page component remounts (e.g. on navigation).
      if (!force && config === lastLoadedInput && store.getState().config !== null) {
        if (suspended) {
          suspended = false
          // Settled variables are kept, and panels with a cached result are not queried
          const unfinished = Object.values(varEngine.getState()).filter((v) => v.status !== 'success').map((v) => v.name)
          void refreshDashboard({ variables: unfinished, emitChanges: true, supersedePanels: false })
        }
        return
      }

      // Reject invalid input before touching any state
      const parsed = DashboardConfigSchema.parse(config)
      varEngine.validate(parsed.variables)

      const current = store.getState().config
      const isNewVersion = !force && !suspended && current?.id === parsed.id
      const previousState = readState()
      lastLoadedInput = config
      loadGeneration += 1
      suspended = false

      // Without a stored value, the config default applies
      if (statePolicy === 'replace-dashboard-variables') {
        writeEngineState({ variables: Object.fromEntries(parsed.variables.map((v) => [v.name, undefined])) })
      }
      if (explicitState) writeEngineState(explicitState)

      if (current && isNewVersion) {
        loadNewVersion(current, parsed, previousState)
        return
      }

      stopPanels([...panelRuns.keys()])
      store.setState({ config: parsed, panels: {}, panelInstances: [] })
      varEngine.load(parsed.variables)
      lastState = readState()
      syncPanelInstances()
      clearCache()
      emit({ type: 'config-changed', config: parsed })
      clearSelections(panelSelections.keys())

      void refreshDashboard({ emitChanges: false, supersedePanels: false })
    },

    getConfig() { return store.getState().config },
    getVariable(name) { return store.getState().variables[name] },

    async registerVariable(def: VariableInput, options = {}) {
      const { refresh = false } = options
      const parsed = VariableConfigSchema.parse(def)
      const cfg = store.getState().config
      varEngine.validate(cfg?.variables ?? [], parsed)
      varEngine.registerEngineVariable(parsed)
      if (cfg) await reloadVariablesAfterConfigChange(cfg, { refresh })
    },

    async addVariable(variable: VariableInput, options = {}) {
      const { refresh = true } = options
      const cfg = store.getState().config
      if (!cfg) return

      if (cfg.variables.some((v) => v.name === variable.name)) {
        throw variableValidationError(`Variable "${variable.name}" already exists`)
      }

      const nextConfig = DashboardConfigSchema.parse({
        ...cfg,
        variables: [...cfg.variables, variable],
      })

      await commitVariableConfig(nextConfig, { refresh })
    },

    async updateVariable(name, patch, options = {}) {
      const { refresh = true } = options
      const cfg = store.getState().config
      if (!cfg) return

      const current = cfg.variables.find((v) => v.name === name)
      if (!current) throw variableNotFoundError(name)

      const nextVariableInput: VariableInput = typeof patch === 'function'
        ? patch(current)
        : { ...current, ...patch }

      if (nextVariableInput.name !== name) {
        throw variableValidationError('updateVariable cannot rename variable')
      }

      const nextConfig = DashboardConfigSchema.parse({
        ...cfg,
        variables: cfg.variables.map((v) => v.name === name ? nextVariableInput : v),
      })

      await commitVariableConfig(nextConfig, { refresh })
    },

    async removeVariable(name, options = {}) {
      const { refresh = true } = options
      const cfg = store.getState().config
      if (!cfg) return

      if (!cfg.variables.some((v) => v.name === name)) throw variableNotFoundError(name)

      const nextConfig = DashboardConfigSchema.parse({
        ...cfg,
        variables: cfg.variables.filter((v) => v.name !== name),
      })

      await commitVariableConfig(nextConfig, { refresh })
    },

    setVariable(name, value) {
      if (!store.getState().variables[name]) return
      stateStore.setPatch({ variables: { [name]: value } })
    },

    refreshVariables() { return refreshDashboard({ emitChanges: true }) },

    // P1-1: refresh a single variable and cascade downstream
    async refreshVariable(name) {
      if (!store.getState().config || !store.getState().variables[name]) return false

      const isCurrentLoad = trackLoad()
      const { changed, affected } = await varEngine.resolve({ force: [name] }).done
      if (!isCurrentLoad()) return false
      syncPanelInstances()

      emitVariableChanges(changed)
      await refreshPanelsReferencing(affected)

      return changed.length > 0
    },

    getVariableReadiness(names) { return varEngine.getVariableReadiness(names) },
    getPanel(panelId) { return store.getState().panels[panelId] },
    getPanelInstances() { return [...store.getState().panelInstances] },
    getPanelInstance(panelId) { return findPanelInstance(panelId) },
    getPanelDependencies(panelId) {
      const instance = findPanelInstance(panelId)
      return instance ? getPanelDependenciesForInstance(instance) : null
    },
    getPanelReadiness(panelId): PanelReadiness | null {
      const instance = findPanelInstance(panelId)
      const dependencies = instance ? getPanelDependenciesForInstance(instance) : null
      if (!dependencies) return null
      const readiness = varEngine.getVariableReadiness(dependencies.requiredVariables)
      return {
        ready: readiness.ready,
        waitingVariables: readiness.waiting,
        variableErrors: readiness.errors,
      }
    },

    async refreshPanel(panelId) {
      invalidatePanelCache([panelId])
      await executePanel(panelId)
    },

    async refreshAll() {
      dropCacheWithoutTtl()
      // Panels are blocked while a variable they need has failed, so try it again
      const failed = Object.keys(varEngine.getFailures())
      if (failed.length > 0) await refreshDashboard({ variables: failed, emitChanges: true })
      else await refreshAllPanels()
    },

    async addPanel(panel, options = {}) {
      const { refresh = true } = options
      const cfg = store.getState().config
      if (!cfg) return

      if (cfg.panels.some((p) => p.id === panel.id)) {
        throw panelValidationError(`Panel "${panel.id}" already exists`)
      }

      const nextConfig = DashboardConfigSchema.parse({
        ...cfg,
        panels: [...cfg.panels, panel],
      })

      commitPanelConfig(nextConfig)

      const affectedIds = store.getState().panelInstances
        .filter((inst) => inst.originId === panel.id)
        .map((inst) => inst.id)

      if (refresh) await Promise.all(affectedIds.map((id) => executePanel(id)))
    },

    // P3-1: update a single panel config without full dashboard reload
    async updatePanel(panelId, patch, options = {}) {
      const { refresh = true, invalidateCache = true } = options
      const cfg = store.getState().config
      if (!cfg) return

      const currentPanel = assertOriginPanelId(cfg, panelId)
      const nextPanelInput: PanelInput = typeof patch === 'function'
        ? patch(currentPanel)
        : { ...currentPanel, ...patch }

      if (nextPanelInput.id !== panelId) {
        throw panelValidationError('updatePanel cannot change panel id')
      }

      const nextConfig = DashboardConfigSchema.parse({
        ...cfg,
        panels: cfg.panels.map((p) => p.id === panelId ? nextPanelInput : p),
      })

      const nextPanel = assertOriginPanelId(nextConfig, panelId)

      commitPanelConfig(nextConfig)

      const affectedIds = store.getState().panelInstances
        .filter((inst) => inst.originId === panelId)
        .map((inst) => inst.id)

      // Keep running requests and streams when only the layout or display changed.
      if (refresh || panelDataConfig(cfg, currentPanel) !== panelDataConfig(nextConfig, nextPanel)) {
        stopPanels(affectedIds)
      }

      if (invalidateCache) invalidatePanelCache(affectedIds)
      if (refresh) await Promise.all(affectedIds.map((id) => executePanel(id)))
    },

    async removePanel(panelId, options = {}) {
      const { refresh = false, invalidateCache = true } = options
      const cfg = store.getState().config
      if (!cfg) return

      assertOriginPanelId(cfg, panelId)

      const affectedIds = store.getState().panelInstances
        .filter((inst) => inst.originId === panelId)
        .map((inst) => inst.id)

      const nextConfig = DashboardConfigSchema.parse({
        ...cfg,
        panels: cfg.panels.filter((p) => p.id !== panelId),
      })

      commitPanelConfig(nextConfig)
      clearSelections([...affectedIds, panelId])
      if (invalidateCache) invalidatePanelCache(affectedIds)
      if (refresh) await refreshAllPanels()
    },

    validatePanelOptions(type, options, validationOptions) {
      const panelDef = panelMap.get(type)
      if (!panelDef) {
        return {
          valid: false,
          errors: [{ path: ['type'], message: `panel type "${type}" is not registered` }],
        }
      }
      return validateOptionSchema(panelDef.optionsSchema, options, [], validationOptions)
    },

    validateDataRequest(request) {
      const parsed = DataRequestSchema.safeParse(request)
      if (parsed.success) return { valid: true, errors: [] }

      return {
        valid: false,
        errors: parsed.error.issues.map((issue) => ({
          path: issue.path.map(String),
          message: issue.message,
        })),
      }
    },

    getTimeRange() {
      return getEffectiveTimeRange()
    },
    getRefresh() {
      const refreshVarName = findRefreshVarName()
      if (refreshVarName) {
        const val = readState().variables[refreshVarName]
        return Array.isArray(val) ? val[0] : val
      }
      return readState().refresh
    },

    async updateDashboard(patch, options = {}) {
      const { refresh = false } = options
      const cfg = store.getState().config
      if (!cfg) return

      assertDashboardPatchAllowed(patch)

      const nextConfig = DashboardConfigSchema.parse({
        ...cfg,
        ...patch,
      })

      commitPanelConfig(nextConfig)

      // A new default time range applies at once if the user has not selected one
      const allQueried = await handleStateChange()
      if (refresh && !allQueried) {
        clearCache()
        await refreshAllPanels()
      }
    },

    setAuthContext(context) {
      store.setState({ authContext: context })
      clearCache()
      void api.refreshVariables()
    },

    getAuthContext() { return store.getState().authContext },

    // ─── Kernel primitives ──────────────────────────────────────────────────────

    setPanelQueryScope(panelId, scope) {
      if (scope === null) {
        if (!panelSelections.has(panelId)) return
        panelSelections.delete(panelId)
        emit({ type: 'panel-selection-changed', panelId, selection: null })
      } else {
        panelSelections.set(panelId, scope)
        emit({ type: 'panel-selection-changed', panelId, selection: scope })
      }
    },

    getPanelQueryScopes() {
      const result: Record<string, Record<string, string | string[]>> = {}
      for (const [panelId, filters] of panelSelections) result[panelId] = { ...filters }
      return result
    },

    async executeDataRequest(request: DataRequestInput, options = {}) {
      const {
        panelId,
        variablesOverride = {},
        timeRange: explicitTimeRange,
        authContext: explicitAuthContext,
        builtins: explicitBuiltins,
        signal: callerSignal,
      } = options
      const cfg = store.getState().config
      if (!cfg && panelId) throw new Error('panel context requires a loaded dashboard')

      const parsedRequest = DataRequestSchema.parse(request)
      const panelInstance = cfg && panelId ? findPanelInstance(panelId) : undefined
      const panelConfig = panelInstance?.config
      const effectiveVariables = cfg ? { ...buildCtxVariables(), ...variablesOverride } : { ...variablesOverride }
      const tr = explicitTimeRange ?? (cfg ? getEffectiveTimeRange() : undefined)

      const controller = new AbortController()
      if (callerSignal) {
        if (callerSignal.aborted) throw abortError()
        callerSignal.addEventListener('abort', () => controller.abort(), { once: true })
      }

      if (cfg) await ensurePreviewDataRequestAuthorized(cfg, parsedRequest, panelConfig)
      if (controller.signal.aborted) throw abortError()
      const failedVariable = cfg && findFailedVariable([parsedRequest], variablesOverride)
      if (failedVariable) throw failedVariable

      const result = await datasourceAdapter.query(parsedRequest, {
        dashboardId: cfg?.id ?? '',
        panelId: panelId ?? '',
        requestId: parsedRequest.id,
        variables: effectiveVariables,
        authContext: explicitAuthContext ?? store.getState().authContext,
        ...(tr !== undefined ? { timeRange: resolveTimeRange(tr) } : {}),
        signal: controller.signal,
        builtins: explicitBuiltins ?? varEngine.getBuiltins(tr),
      })
      return { ...result, requestId: parsedRequest.id }
    },

    applyPanelTransforms(type, results) {
      const panelDef = panelMap.get(type)
      if (!panelDef?.transforms?.length) return results
      return applyTransforms(results, panelDef.transforms, transformRegistry)
    },

    getPanelPlugin(type) {
      return panelMap.get(type)
    },

    listDatasourceNamespaces(datasourceUid, options = {}) {
      return datasourceAdapter.listNamespaces?.(
        datasourceUid,
        buildDatasourceOperationContext(options),
      ) ?? Promise.resolve([])
    },

    listDatasourceFields(datasourceUid, request, options = {}) {
      return datasourceAdapter.listFields?.(
        datasourceUid,
        request,
        buildDatasourceOperationContext(options),
      ) ?? Promise.resolve([])
    },

    healthCheckDatasource(datasourceUid, options = {}) {
      return datasourceAdapter.healthCheck?.(
        datasourceUid,
        buildDatasourceOperationContext(
          options.authContext !== undefined ? { authContext: options.authContext } : {},
        ),
      ) ?? Promise.resolve({ ok: false, message: 'healthCheck not supported' })
    },

    validateDatasourceQuery(datasourceUid, query, options = {}) {
      return datasourceAdapter.validateQuery?.(
        datasourceUid,
        query,
        buildDatasourceOperationContext(options),
      ) ?? Promise.resolve({ valid: true })
    },

    invalidateCache(panelIds?) {
      if (panelIds) {
        invalidatePanelCache(panelIds)
      } else {
        clearCache()
      }
    },

    async queryAnnotations(timeRange?: { from: string; to: string }): Promise<Annotation[]> {
      const cfg = store.getState().config
      if (!cfg || cfg.annotations.length === 0) return []

      const tr = timeRange ?? getEffectiveTimeRange()
      const resolvedTr = tr ? resolveTimeRange(tr) : undefined
      const authCtx = store.getState().authContext

      const results = await Promise.all(
        cfg.annotations
          .filter((aq) => !aq.hide)
          .map(async (aq) => {
            try {
              await ensureAnnotationQueryAuthorized(cfg, aq)
              if (!datasourceAdapter.queryAnnotations) {
                throw new Error('The datasource adapter does not implement queryAnnotations')
              }
              const failedVariable = findFailedVariable([aq])
              if (failedVariable) throw failedVariable
              const annotations = await datasourceAdapter.queryAnnotations(aq, {
                dashboardId: cfg.id,
                panelId: '',
                requestId: aq.id,
                variables: varEngine.getVariables(),
                authContext: authCtx,
                ...(resolvedTr ? { timeRange: resolvedTr } : {}),
                builtins: varEngine.getBuiltins(tr),
              })
              const annotationColor = aq.color
              return annotations.map((a): Annotation => ({
                ...a,
                source: aq,
                ...(a.color === undefined && annotationColor !== undefined ? { color: annotationColor } : {}),
              }))
            } catch (e) {
              emit({ type: 'annotation-error', annotationId: aq.id, error: e instanceof Error ? e.message : String(e) })
              return [] as Annotation[]
            }
          }),
      )

      return results.flat()
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    // ─── Runtime Registration ───────────────────────────────────────────────────
    registerPanel(def) {
      panelMap.set(def.id, def)
    },

    registerVariableType(def) {
      varEngine.registerType(def)
    },

    registerTransform(def) {
      transformRegistry.set(def.type, def)
    },

    abortAll() {
      loadGeneration += 1
      suspended = true
      varEngine.stop()
      stopPanels([...panelRuns.keys()])
    },

    destroy() {
      loadGeneration += 1
      varEngine.stop()
      stopPanels([...panelRuns.keys()])
      listeners.clear()
      unsubscribeStateStore()
    },
  }

  const unsubscribeStateStore = stateStore.subscribe(() => {
    if (engineWriteDepth > 0) {
      lastState = readState()
      publishState()
      return
    }
    void handleStateChange()
  })

  ;(api as CoreEngineAPI & { _store: StoreApi<EngineStore> })._store = store

  return api
}
