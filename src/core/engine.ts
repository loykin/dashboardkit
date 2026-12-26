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
import { parseTimeRange } from '../query'
import { applyTransforms } from '../transforms'
import type { TransformPluginDef } from '../transforms'
import { validateOptionSchema } from '../schema'
import { createMemoryDashboardStateStore } from './state'
import type {
  PanelPluginDef,
  CoreEngineAPI,
  CreateDashboardEngineOptions,
} from '../schema'
import { builtinVariableTypes, createVariableEngine, defaultVariableValue } from '../variables'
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

  const panelAbortControllers = new Map<string, AbortController>()
  // Inputs of the in-flight request per panel, to tell whether it is still current
  const panelRequestInputs = new Map<string, string>()
  // Panels to query again once their in-flight request, started with other inputs, ends
  const panelsToRerun = new Set<string>()
  // Panels cut off by abortAll(), queried again when the same config is loaded again
  const interruptedPanels = new Set<string>()
  const panelSubscriptions = new Map<string, () => void>()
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

  let lastDashboardSnapshot: DashboardStateSnapshot = stateStore.getSnapshot()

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
    lastDashboardSnapshot = stateStore.getSnapshot()
  }

  // Incremented by load() and destroy(). Async work started for an earlier
  // dashboard stops as soon as it notices the change.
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

  // The state store owns variable values; the variable engine owns options and status.
  function publishVariables(): void {
    const values = stateStore.getSnapshot().variables
    store.setState({
      variables: Object.fromEntries(
        Object.entries(varEngine.getState()).map(([name, state]) => [
          name,
          { ...state, value: values[name] ?? state.value },
        ]),
      ),
    })
  }

  varEngine.subscribe(() => {
    publishVariables()
  })

  // ─── Cache helpers ────────────────────────────────────────────────────────────

  function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
    if (value && typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      return `{${entries.join(',')}}`
    }
    return JSON.stringify(value)
  }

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

  function buildCrossFilterVariables(): Record<string, string | string[]> {
    const merged: Record<string, string | string[]> = {}
    for (const filters of panelSelections.values()) Object.assign(merged, filters)
    return merged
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

    store.setState((s) => {
      const panels = { ...s.panels }
      for (const id of Object.keys(panels)) {
        if (!nextIds.has(id)) {
          panelAbortControllers.get(id)?.abort()
          panelAbortControllers.delete(id)
          panelSubscriptions.get(id)?.()
          panelSubscriptions.delete(id)
          delete panels[id]
        }
      }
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
      const queryText = request.query !== undefined ? JSON.stringify(request.query) : '{}'
      const optionsText = request.options !== undefined ? JSON.stringify(request.options) : '{}'
      for (const ref of templateAdapter.parseRefs(queryText).refs) refs.add(ref)
      for (const ref of templateAdapter.parseRefs(optionsText).refs) refs.add(ref)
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

  function valuesEqual(a: string | string[] | undefined, b: string | string[] | undefined): boolean {
    if (Array.isArray(a) || Array.isArray(b)) {
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])
    }
    return a === b
  }

  function mirrorDashboardSnapshot(snapshot: DashboardStateSnapshot) {
    store.setState((s) => {
      const cfg = s.config
      const variables = { ...s.variables }
      for (const [name, state] of Object.entries(variables)) {
        const vcfg = cfg?.variables.find((v) => v.name === name)
        variables[name] = {
          ...state,
          value: snapshot.variables[name] ?? (vcfg ? defaultVariableValue(vcfg) : state.value),
        }
      }
      return { variables, timeRange: snapshot.timeRange, refresh: snapshot.refresh }
    })
  }

  function changedVariableNames(prev: DashboardStateSnapshot, next: DashboardStateSnapshot): string[] {
    const names = new Set([...Object.keys(prev.variables), ...Object.keys(next.variables)])
    return [...names].filter((name) => !valuesEqual(prev.variables[name], next.variables[name]))
  }

  function buildDefaultStatePatch(cfg: DashboardConfig): DashboardStatePatch {
    const snapshot = stateStore.getSnapshot()
    const variables: Record<string, string | string[] | undefined> = {}
    for (const v of cfg.variables) {
      if (snapshot.variables[v.name] === undefined) {
        variables[v.name] = defaultVariableValue(v)
      }
    }
    return {
      ...(Object.keys(variables).length > 0 ? { variables } : {}),
      ...(snapshot.timeRange === undefined && cfg.timeRange !== undefined ? { timeRange: cfg.timeRange } : {}),
      ...(snapshot.refresh === undefined ? { refresh: cfg.refresh } : {}),
    }
  }

  function buildMissingVariableDefaultsPatch(cfg: DashboardConfig): DashboardStatePatch {
    const snapshot = stateStore.getSnapshot()
    const variables: Record<string, string | string[] | undefined> = {}
    for (const v of cfg.variables) {
      if (snapshot.variables[v.name] === undefined) {
        variables[v.name] = defaultVariableValue(v)
      }
    }
    return Object.keys(variables).length > 0 ? { variables } : {}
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
    const isCurrentLoad = trackLoad()
    const defaultPatch = buildMissingVariableDefaultsPatch(nextConfig)
    if (Object.keys(defaultPatch).length > 0) writeEngineState(defaultPatch)

    varEngine.load(nextConfig.variables)
    publishVariables()
    const changed = await varEngine.refresh(isCurrentLoad)
    if (!isCurrentLoad()) return
    syncPanelInstances()

    for (const name of changed) {
      const value = stateStore.getSnapshot().variables[name]
      if (value !== undefined) emit({ type: 'variable-changed', name, value })
    }

    clearCache()
    emit({ type: 'config-changed', config: nextConfig })
    if (options.refresh) await refreshAllPanels()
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

  function isCurrentPanelRequest(panelId: string, controller: AbortController): boolean {
    return panelAbortControllers.get(panelId) === controller && !controller.signal.aborted
  }

  function assertCurrentPanelRequest(panelId: string, controller: AbortController): void {
    if (!isCurrentPanelRequest(panelId, controller)) {
      throw abortError()
    }
  }

  function abortError(): Error {
    return Object.assign(new Error('AbortError'), { name: 'AbortError' })
  }

  // Without supersede, an in-flight request is left to finish. If it was started
  // with other inputs its result is outdated, so the panel is queried again after it.
  function startPanelRequest(panelId: string, inputs: string, supersede: boolean): AbortController | null {
    const existing = panelAbortControllers.get(panelId)
    if (existing) {
      if (!supersede) {
        if (panelRequestInputs.get(panelId) !== inputs) panelsToRerun.add(panelId)
        return null
      }
      existing.abort()
    }
    panelRequestInputs.set(panelId, inputs)
    panelsToRerun.delete(panelId)
    interruptedPanels.delete(panelId)
    const controller = new AbortController()
    panelAbortControllers.set(panelId, controller)
    return controller
  }

  function cancelPanel(panelId: string): void {
    panelAbortControllers.get(panelId)?.abort()
    panelAbortControllers.delete(panelId)
    panelSubscriptions.get(panelId)?.()
    panelSubscriptions.delete(panelId)
  }

  // A cancelled request never reports back, so its loading state is cleared here.
  function markPanelsIdle(panelIds: string[]): void {
    store.setState((s) => {
      const panels = { ...s.panels }
      for (const id of panelIds) {
        if (panels[id]) panels[id] = { ...panels[id], loading: false, streaming: false }
      }
      return { panels }
    })
  }

  // Whether a config change makes the data requested by a panel obsolete.
  // Layout, title, and similar changes do not.
  function panelDataConfigChanged(prev: PanelConfig, next: PanelConfig): boolean {
    const dataConfig = (panel: PanelConfig) =>
      stableJson([panel.type, panel.dataRequests, panel.permissions, panel.repeat ?? null])
    return dataConfig(prev) !== dataConfig(next)
  }

  function abortPanelRequests(): void {
    for (const ctrl of panelAbortControllers.values()) ctrl.abort()
    panelAbortControllers.clear()
    for (const unsub of panelSubscriptions.values()) unsub()
    panelSubscriptions.clear()
  }

  // Converts a raw time range (possibly relative like "now-1h") to ISO 8601.
  // Preserves the original expressions in the `raw` field for plugins that need them.
  function resolveTimeRange(
    tr: { from: string; to: string },
  ): { from: string; to: string; raw: { from: string; to: string } } {
    try {
      const now = new Date()
      const parsed = parseTimeRange(tr, now)
      return { from: parsed.from.toISOString(), to: parsed.to.toISOString(), raw: tr }
    } catch {
      return { from: tr.from, to: tr.to, raw: tr }
    }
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
      return decodeDatetime(stateStore.getSnapshot().variables[datetimeVarName])
    }
    return stateStore.getSnapshot().timeRange
  }

  function buildPanelQueryContext(instance: PanelRuntimeInstance) {
    const tr = getEffectiveTimeRange()
    // cross-filter sits between global vars and repeat-instance overrides
    const effectiveVariables = { ...buildCtxVariables(), ...buildCrossFilterVariables(), ...(instance.variablesOverride ?? {}) }
    return { tr, variables: effectiveVariables }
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
  ): QueryResult[] | null {
    const now = Date.now()
    const results: QueryResult[] = []
    for (const request of activeRequests) {
      const key = cacheKey(panelId, request.id, request.uid, JSON.stringify(request), variables, tr)
      const cached = cache.get(key)
      if (!cached) return null
      const ttl = effectiveCacheTtlMs(request)
      if (ttl !== undefined && now - cached.timestamp > ttl) {
        // Stale entry: still serve stale data when staleWhileRevalidate is set
        if (!request.staleWhileRevalidate) return null
      }
      results.push({ ...cached.value, requestId: request.id })
    }
    return results
  }

  function applyPanelData(panelId: string, data: unknown, rawData: QueryResult[]): void {
    store.setState((s) => ({
      panels: { ...s.panels, [panelId]: { ...s.panels[panelId]!, data, rawData, loading: false, error: null } },
    }))
    emit({ type: 'panel-data', panelId, data })
  }

  function applyPanelError(panelId: string, error: string): void {
    store.setState((s) => ({
      panels: { ...s.panels, [panelId]: { ...s.panels[panelId]!, loading: false, error } },
    }))
    emit({ type: 'panel-error', panelId, error })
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
    instance: PanelRuntimeInstance,
    activeRequests: DataRequestConfig[],
    variables: Record<string, string | string[]>,
    tr: { from: string; to: string } | undefined,
    controller: AbortController,
  ): Promise<QueryResult[]> {
    return Promise.all(
      activeRequests.map(async (request) => {
        const key = cacheKey(panelId, request.id, request.uid, JSON.stringify(request), variables, tr)
        const result = await datasourceAdapter.query(
          request,
          buildDatasourceContext(cfg, panelId, request.id, variables, tr, controller.signal),
        )
        assertCurrentPanelRequest(panelId, controller)
        setCache(key, { panelId, requestId: request.id, datasourceUid: request.uid, value: result, ttlMs: effectiveCacheTtlMs(request) })
        return { ...result, requestId: request.id }
      }),
    )
  }

  function startPanelStream(
    panelId: string,
    cfg: DashboardConfig,
    instance: PanelRuntimeInstance,
    activeRequests: DataRequestConfig[],
    variables: Record<string, string | string[]>,
    tr: { from: string; to: string } | undefined,
  ): boolean {
    // Cancel any previous subscription for this panel
    panelSubscriptions.get(panelId)?.()
    panelSubscriptions.delete(panelId)

    const unsubscribeFns: Array<() => void> = []
    const streamControllers: AbortController[] = []
    const latestResults: (QueryResult | null)[] = activeRequests.map(() => null)

    store.setState((s) => ({
      panels: { ...s.panels, [panelId]: { ...s.panels[panelId]!, loading: true, streaming: true, error: null } },
    }))

    activeRequests.forEach((request, i) => {
      const controller = new AbortController()
      streamControllers.push(controller)
      const unsub = datasourceAdapter.subscribe?.(
        request,
        buildDatasourceContext(cfg, panelId, request.id, variables, tr, controller.signal),
        (result) => {
          latestResults[i] = { ...result, requestId: request.id }
          if (latestResults.some((r) => r === null)) return
          const results = latestResults as QueryResult[]
          const panelDef = panelMap.get(instance.config.type)
          const pipelined = panelDef?.transforms?.length ? applyTransforms(results, panelDef.transforms, transformRegistry) : results
          const data = panelDef?.transform ? panelDef.transform(pipelined) : pipelined
          store.setState((s) => ({
            panels: { ...s.panels, [panelId]: { ...s.panels[panelId]!, data, rawData: results, loading: false, error: null } },
          }))
          emit({ type: 'panel-data', panelId, data })
        },
        (error) => {
          applyPanelError(panelId, error.message)
        },
      )
      if (!unsub) return
      unsubscribeFns.push(unsub)
    })

    if (unsubscribeFns.length > 0) {
      panelSubscriptions.set(panelId, () => {
        for (const ctrl of streamControllers) ctrl.abort()
        for (const fn of unsubscribeFns) fn()
      })
      return true
    } else {
      for (const ctrl of streamControllers) ctrl.abort()
      store.setState((s) => ({
        panels: { ...s.panels, [panelId]: { ...s.panels[panelId]!, streaming: false } },
      }))
      return false
    }
  }

  // ─── Panel Query Execution ────────────────────────────────────────────────────

  async function executePanel(panelId: string, opts: { supersede?: boolean } = {}): Promise<void> {
    const cfg = store.getState().config
    if (!cfg) return
    const instance = findPanelInstance(panelId)
    if (!instance) return
    const pcfg = instance.config

    if (!store.getState().panels[panelId]?.active) return

    const activeRequests = pcfg.dataRequests.filter((r) => !r.hide)
    if (activeRequests.length === 0) return

    const { variables, tr } = buildPanelQueryContext(instance)
    const inputs = stableJson([activeRequests, variables, tr ?? null])
    const controller = startPanelRequest(panelId, inputs, opts.supersede !== false)
    if (!controller) return

    try {
      for (const request of activeRequests) {
        await ensurePanelDataRequestAuthorized(cfg, pcfg, request, request.uid)
      }
      assertCurrentPanelRequest(panelId, controller)

      // Use streaming when the adapter exposes subscription support.
      if (datasourceAdapter.subscribe) {
        if (startPanelStream(panelId, cfg, instance, activeRequests, variables, tr)) return
      }

      const cached = readPanelCache(panelId, activeRequests, variables, tr)
      if (cached) {
        assertCurrentPanelRequest(panelId, controller)
        const panelDef = panelMap.get(pcfg.type)
        const pipelined = panelDef?.transforms?.length ? applyTransforms(cached, panelDef.transforms, transformRegistry) : cached
        applyPanelData(panelId, panelDef?.transform ? panelDef.transform(pipelined) : pipelined, cached)
        // stale-while-revalidate: trigger background refresh when cache was served stale
        const isStale = activeRequests.some((r) => {
          const ttl = effectiveCacheTtlMs(r)
          if (ttl === undefined) return false
          const entry = cache.get(cacheKey(panelId, r.id, r.uid, JSON.stringify(r), variables, tr))
          return entry && Date.now() - entry.timestamp > ttl
        })
        if (isStale) {
          void (async () => {
            invalidatePanelCache([panelId])
            await executePanel(panelId)
          })()
        }
        return
      }

      store.setState((s) => ({
        panels: { ...s.panels, [panelId]: { ...s.panels[panelId]!, loading: true, error: null, streaming: false } },
      }))
      emit({ type: 'panel-loading', panelId })

      const results = await fetchPanelRequests(panelId, cfg, instance, activeRequests, variables, tr, controller)

      assertCurrentPanelRequest(panelId, controller)
      const panelDef = panelMap.get(pcfg.type)
      const pipelined = panelDef?.transforms?.length ? applyTransforms(results, panelDef.transforms, transformRegistry) : results
      applyPanelData(panelId, panelDef?.transform ? panelDef.transform(pipelined) : pipelined, results)
    } catch (e) {
      if (!isCurrentPanelRequest(panelId, controller) || isAbortError(e)) return
      applyPanelError(panelId, e instanceof Error ? e.message : String(e))
    } finally {
      if (panelAbortControllers.get(panelId) === controller) {
        panelAbortControllers.delete(panelId)
        panelRequestInputs.delete(panelId)
        if (panelsToRerun.delete(panelId)) void executePanel(panelId)
      }
    }
  }

  async function refreshAllPanels(opts: { supersede?: boolean } = {}): Promise<void> {
    await Promise.all(store.getState().panelInstances.map((p) => executePanel(p.id, opts)))
  }

  // ─── Variable refresh ─────────────────────────────────────────────────────────

  async function refreshVariables({
    emitChanges,
    supersedePanels = true,
  }: {
    emitChanges: boolean
    supersedePanels?: boolean
  }): Promise<void> {
    const isCurrentLoad = trackLoad()
    const changed = await varEngine.refresh(isCurrentLoad)
    if (!isCurrentLoad()) return
    syncPanelInstances()

    if (emitChanges) {
      const snapshot = stateStore.getSnapshot()
      for (const name of changed) {
        const value = snapshot.variables[name]
        if (value !== undefined) emit({ type: 'variable-changed', name, value })
      }
    }

    await refreshAllPanels({ supersede: supersedePanels })
  }

  async function refreshVariableNames(names: string[], isActive: () => boolean): Promise<string[]> {
    const requested = new Set(names)
    const changed: string[] = []
    for (const name of varEngine.getSortedNames()) {
      if (!isActive()) break
      if (!requested.has(name)) continue
      if (await varEngine.refreshOne(name)) changed.push(name)
    }
    return changed
  }

  async function refreshTimeRangeVariables(cfg: DashboardConfig): Promise<string[]> {
    const names = cfg.variables
      .filter((variable) => variable.refreshOnTimeRangeChange)
      .map((variable) => variable.name)
    if (names.length === 0) return []

    const isCurrentLoad = trackLoad()
    const directChanged = await refreshVariableNames(names, isCurrentLoad)
    const downstreamChanged = directChanged.length > 0
      ? await varEngine.refreshDownstream(directChanged, isCurrentLoad)
      : []
    if (!isCurrentLoad()) return []
    syncPanelInstances()
    return [...new Set([...directChanged, ...downstreamChanged])]
  }

  // ─── Snapshot change handler ──────────────────────────────────────────────────

  async function handleDashboardSnapshotChange(snapshot: DashboardStateSnapshot): Promise<void> {
    const cfg = store.getState().config
    const prev = lastDashboardSnapshot
    lastDashboardSnapshot = snapshot
    mirrorDashboardSnapshot(snapshot)
    if (!cfg) return

    const isCurrentLoad = trackLoad()
    const changedVars = changedVariableNames(prev, snapshot)
    const datetimeVarName = findDatetimeVarName()
    const refreshVarName = findRefreshVarName()
    const datetimeVarChanged = datetimeVarName != null && changedVars.includes(datetimeVarName)
    const timeChanged =
      datetimeVarChanged ||
      prev.timeRange?.from !== snapshot.timeRange?.from ||
      prev.timeRange?.to !== snapshot.timeRange?.to
    const refreshChanged =
      (refreshVarName != null && changedVars.includes(refreshVarName)) ||
      prev.refresh !== snapshot.refresh

    for (const name of changedVars) {
      const value = snapshot.variables[name]
      if (value !== undefined) emit({ type: 'variable-changed', name, value })
    }
    if (refreshChanged) {
      const effectiveRefresh = refreshVarName
        ? (() => { const v = snapshot.variables[refreshVarName]; return Array.isArray(v) ? v[0] : v })()
        : snapshot.refresh
      if (effectiveRefresh !== undefined) emit({ type: 'refresh-changed', refresh: effectiveRefresh })
    }
    if (timeChanged) {
      const effectiveRange = datetimeVarName
        ? decodeDatetime(snapshot.variables[datetimeVarName])
        : snapshot.timeRange
      if (effectiveRange) emit({ type: 'time-range-changed', range: effectiveRange })
      clearCache()
    }

    const timeRangeChangedVars = timeChanged ? await refreshTimeRangeVariables(cfg) : []
    if (!isCurrentLoad()) return
    for (const name of timeRangeChangedVars) {
      const value = stateStore.getSnapshot().variables[name]
      if (value !== undefined) emit({ type: 'variable-changed', name, value })
    }

    if (changedVars.length > 0) {
      const downstreamChanged = await varEngine.refreshDownstream(changedVars, isCurrentLoad)
      if (!isCurrentLoad()) return

      syncPanelInstances()
      const affectedVars = [...new Set([...changedVars, ...downstreamChanged])]
      for (const name of downstreamChanged) {
        const value = stateStore.getSnapshot().variables[name]
        if (value !== undefined) emit({ type: 'variable-changed', name, value })
      }
      const affected = [...new Set(affectedVars.flatMap((name) => panelsReferencingVar(name)))]
      invalidatePanelCache(affected)
      await Promise.all(affected.map((panelId) => executePanel(panelId)))
    }

    if (timeChanged && isCurrentLoad()) {
      await api.refreshAll()
    }
  }

  // ─── Public API ───────────────────────────────────────────────────────────────

  const api: CoreEngineAPI = {
    // P2-1: load with optional state policy
    load(config: DashboardInput, loadOptions?: DashboardLoadOptions) {
      const { statePolicy = 'preserve', state: explicitState, force = false } = loadOptions ?? {}

      // Skip if this exact config object was already loaded and force is not set.
      // Prevents accidental reloads when a React page component remounts (e.g. on navigation).
      if (!force && config === lastLoadedInput && store.getState().config !== null) {
        for (const id of [...interruptedPanels]) void executePanel(id)
        return
      }

      // Reject invalid input before touching any state
      const parsed = DashboardConfigSchema.parse(config)
      varEngine.validate(parsed.variables)
      lastLoadedInput = config

      loadGeneration += 1
      abortPanelRequests()
      interruptedPanels.clear()
      panelSelections.clear()

      if (statePolicy === 'replace-dashboard-variables') {
        writeEngineState({
          variables: Object.fromEntries(
            parsed.variables.map((v) => [v.name, defaultVariableValue(v) as string | string[]]),
          ),
        })
      }

      if (explicitState) {
        writeEngineState(explicitState)
      }

      if (statePolicy === 'preserve' && !explicitState) {
        const defaultPatch = buildDefaultStatePatch(parsed)
        if (Object.keys(defaultPatch).length > 0) writeEngineState(defaultPatch)
      } else {
        // always fill in any vars still missing after explicit patches
        const defaultPatch = buildDefaultStatePatch(parsed)
        if (Object.keys(defaultPatch).length > 0) writeEngineState(defaultPatch)
      }

      const snapshot = stateStore.getSnapshot()
      lastDashboardSnapshot = snapshot

      const initPanels: Record<string, PanelState> = {}
      for (const p of parsed.panels) initPanels[p.id] = defaultPanelState(p.id)

      store.setState({
        config: parsed,
        variables: {},
        panels: initPanels,
        panelInstances: [],
        timeRange: snapshot.timeRange,
        refresh: snapshot.refresh,
        authContext: store.getState().authContext,
      })

      varEngine.load(parsed.variables)
      publishVariables()
      syncPanelInstances()
      clearCache()
      emit({ type: 'config-changed', config: parsed })

      void refreshVariables({ emitChanges: false, supersedePanels: false })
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

    refreshVariables() { return refreshVariables({ emitChanges: true }) },

    // P1-1: refresh a single variable and cascade downstream
    async refreshVariable(name) {
      if (!store.getState().config || !store.getState().variables[name]) return false

      const isCurrentLoad = trackLoad()
      const directChanged = await varEngine.refreshOne(name)
      const downstreamChanged = directChanged
        ? await varEngine.refreshDownstream([name], isCurrentLoad)
        : []
      if (!isCurrentLoad()) return false
      syncPanelInstances()

      const anyChanged = directChanged || downstreamChanged.length > 0
      if (anyChanged) {
        const allChanged = directChanged ? [name, ...downstreamChanged] : downstreamChanged
        for (const changedName of allChanged) {
          const value = stateStore.getSnapshot().variables[changedName]
          if (value !== undefined) emit({ type: 'variable-changed', name: changedName, value })
        }
        const affected = [...new Set(allChanged.flatMap((n) => panelsReferencingVar(n)))]
        invalidatePanelCache(affected)
        await Promise.all(affected.map((panelId) => executePanel(panelId)))
      }

      return anyChanged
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
      await refreshAllPanels()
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
      if (refresh || panelDataConfigChanged(currentPanel, nextPanel)) {
        for (const id of affectedIds) cancelPanel(id)
        markPanelsIdle(affectedIds)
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

      for (const id of affectedIds) {
        cancelPanel(id)
        panelSelections.delete(id)
      }
      panelSelections.delete(panelId)

      const nextConfig = DashboardConfigSchema.parse({
        ...cfg,
        panels: cfg.panels.filter((p) => p.id !== panelId),
      })

      commitPanelConfig(nextConfig)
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
        const val = stateStore.getSnapshot().variables[refreshVarName]
        return Array.isArray(val) ? val[0] : val
      }
      return stateStore.getSnapshot().refresh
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

      if (refresh) {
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
              const annotations = await datasourceAdapter.queryAnnotations?.(aq, {
                dashboardId: cfg.id,
                panelId: '',
                requestId: aq.id,
                variables: varEngine.getVariables(),
                authContext: authCtx,
                ...(resolvedTr ? { timeRange: resolvedTr } : {}),
                builtins: varEngine.getBuiltins(tr),
              }) ?? []
              const annotationColor = aq.color
              return annotations.map((a): Annotation => ({
                ...a,
                source: aq,
                ...(a.color === undefined && annotationColor !== undefined ? { color: annotationColor } : {}),
              }))
            } catch {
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
      const ids = new Set([...panelAbortControllers.keys(), ...panelSubscriptions.keys()])
      abortPanelRequests()
      for (const id of ids) interruptedPanels.add(id)
      markPanelsIdle([...ids])
    },

    destroy() {
      loadGeneration += 1
      abortPanelRequests()
      listeners.clear()
      unsubscribeStateStore()
    },
  }

  const unsubscribeStateStore = stateStore.subscribe((snapshot) => {
    if (engineWriteDepth > 0) {
      lastDashboardSnapshot = snapshot
      mirrorDashboardSnapshot(snapshot)
      return
    }
    void handleDashboardSnapshotChange(snapshot)
  })

  ;(api as CoreEngineAPI & { _store: StoreApi<EngineStore> })._store = store

  return api
}
