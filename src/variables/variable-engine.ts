import type { StoreApi } from 'zustand/vanilla'
import { createStore } from 'zustand/vanilla'
import { buildVariableDAG, defaultTemplateAdapter } from '../query'
import type { TemplateAdapter } from '../query'
import type {
  AuthContext,
  DashboardConfig,
  DashboardStateStore,
  DataRequestConfig,
  VariableConfig,
  VariableOption,
  VariableReadiness,
  VariableResolveContext,
  VariableState,
  VariableTypePluginDef,
} from '../schema'
import { buildCtxBuiltins, resolveTimeRange } from './variable-context'
import { createMissingDashboardDatasourceAdapter } from '../datasources'
import { stableJson } from '../utils/stable-json'
import type { DashboardDatasourceAdapter } from '../datasources'

export const ALL_OPTION_VALUE = '$__all'

export interface VariableEngineOptions {
  variableTypes: ReadonlyArray<VariableTypePluginDef>
  datasourceAdapter?: DashboardDatasourceAdapter
  stateStore: DashboardStateStore
  getAuthContext: () => AuthContext
  getDashboardConfig: () => DashboardConfig | null
  authorizeVariableQuery?: (
    cfg: DashboardConfig,
    vcfg: VariableConfig,
    request: DataRequestConfig,
  ) => Promise<void>
  templateAdapter?: Pick<TemplateAdapter, 'parseRefs'>
  /** Time range for queries and builtins. Defaults to the state store time range. */
  getTimeRange?: () => { from: string; to: string } | undefined
}

/** A running resolution of several variables. Neither promise rejects. */
export interface VariableResolution {
  /** Settles when the variable is resolved, has failed, or did not need to be resolved */
  settled(name: string): Promise<void>
  done: Promise<{
    /** The names whose value changed */
    changed: string[]
    /** `changed`, and the names that started or stopped failing */
    affected: string[]
  }>
}

export interface VariableEngine {
  registerType(def: VariableTypePluginDef): void
  registerEngineVariable(config: VariableConfig): void
  /** Throws CircularDependencyError if these variables could not be loaded. Changes nothing. */
  validate(variables: VariableConfig[], engineVariable?: VariableConfig): void
  /**
   * Returns the names that have to be resolved. With `reuse`, variables that were
   * resolved with the same definition keep their options and are left out.
   */
  load(variables: VariableConfig[], options?: { reuse?: boolean }): string[]
  /**
   * Resolves the `force` variables (default: all) and every variable that depends on
   * one that changed, including the `changed` ones. Independent variables run at the
   * same time.
   */
  resolve(plan?: { force?: Iterable<string>; changed?: Iterable<string> }): VariableResolution
  /** Aborts running resolutions. Unfinished variables go back to `idle`. */
  stop(): void
  refresh(): Promise<string[]>
  refreshOne(name: string): Promise<boolean>
  refreshDownstream(changedNames: string[]): Promise<string[]>
  /** Current values: the stored one, or the default while nothing is stored. */
  getValues(): Record<string, string | string[]>
  /** Error messages of the variables whose last resolution failed. Default: all variables */
  getFailures(names?: Iterable<string>): Record<string, string>
  /** `getValues()` as sent to a datasource, with `$__all` expanded */
  getVariables(): Record<string, string | string[]>
  getBuiltins(timeRange?: { from: string; to: string }): Record<string, string>
  getState(): Record<string, VariableState>
  getVariableReadiness(names: readonly string[]): VariableReadiness
  subscribe(listener: () => void): () => void
  getSortedNames(): string[]
}

export function defaultVariableValue(v: VariableConfig): string | string[] {
  return v.defaultValue ?? (v.multi ? [] : '')
}

// Stores such as the URL cannot tell "a" from ["a"], or "" from [].
function normalizeVariableValue(v: VariableConfig, value: string | string[]): string | string[] {
  if (!v.multi) return Array.isArray(value) ? (value[0] ?? '') : value
  const values = Array.isArray(value) ? value : [value]
  return values.length === 1 && values[0] === '' ? [] : values
}

export function variableFailedError(name: string, message: string): Error {
  return Object.assign(new Error(`Variable "${name}" failed: ${message}`), { name: 'VariableFailedError' })
}

// Everything that affects the resolution of a variable
function definitionKey({ label: _label, hide: _hide, ...definition }: VariableConfig): string {
  return stableJson(definition)
}

export function valuesEqual(
  a: string | string[] | undefined,
  b: string | string[] | undefined,
): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])
  }
  return a === b
}

export function requestRefs(
  request: Partial<Pick<DataRequestConfig, 'query' | 'options'>> | undefined,
  templateAdapter: Pick<TemplateAdapter, 'parseRefs'>,
): string[] {
  if (!request) return []
  const queryText = request.query !== undefined ? JSON.stringify(request.query) : '{}'
  const optionsText = request.options !== undefined ? JSON.stringify(request.options) : '{}'
  return [...new Set([...templateAdapter.parseRefs(queryText).refs, ...templateAdapter.parseRefs(optionsText).refs])]
}

function requestRefText(request: DataRequestConfig): string {
  const queryText = request.query !== undefined ? JSON.stringify(request.query) : '{}'
  const optionsText = request.options !== undefined ? JSON.stringify(request.options) : '{}'
  return `${queryText}\n${optionsText}`
}

// ─── Sort ──────────────────────────────────────────────────────────────────────

function sortOptions(options: VariableOption[], sort: VariableConfig['sort']): VariableOption[] {
  if (!sort || sort === 'none') return options
  const sorted = [...options]
  switch (sort) {
    case 'alphaAsc':  return sorted.sort((a, b) => a.label.localeCompare(b.label))
    case 'alphaDesc': return sorted.sort((a, b) => b.label.localeCompare(a.label))
    case 'numericAsc':  return sorted.sort((a, b) => parseFloat(a.value) - parseFloat(b.value))
    case 'numericDesc': return sorted.sort((a, b) => parseFloat(b.value) - parseFloat(a.value))
    default: return sorted
  }
}

// ─── Value selection ───────────────────────────────────────────────────────────

export function chooseVariableValue(
  config: VariableConfig,
  current: string | string[] | undefined,
  options: VariableOption[],
): string | string[] {
  const optionValues = new Set(options.map((o) => o.value))

  if (config.multi) {
    const curArr = Array.isArray(current) ? current : current ? [current] : []
    const validCurrent = curArr.filter((v) => optionValues.has(v))
    if (validCurrent.length > 0) return validCurrent

    const defaultArr = Array.isArray(config.defaultValue)
      ? config.defaultValue
      : config.defaultValue ? [config.defaultValue] : []
    const validDefault = defaultArr.filter((v) => optionValues.has(v))
    if (validDefault.length > 0) return validDefault

    return options[0] ? [options[0].value] : []
  }

  const curStr = Array.isArray(current) ? (current[0] ?? '') : (current ?? '')
  if (curStr && optionValues.has(curStr)) return curStr

  const defaultStr = Array.isArray(config.defaultValue)
    ? (config.defaultValue[0] ?? '')
    : (config.defaultValue ?? '')
  if (defaultStr && optionValues.has(defaultStr)) return defaultStr

  return options[0]?.value ?? ''
}

// ─── Engine ────────────────────────────────────────────────────────────────────

export function createVariableEngine(options: VariableEngineOptions): VariableEngine {
  const vtMap = new Map(options.variableTypes.map((v) => [v.id, v]))
  const datasourceAdapter = options.datasourceAdapter ?? createMissingDashboardDatasourceAdapter()
  const templateAdapter = options.templateAdapter ?? defaultTemplateAdapter

  let sortedVarNames: string[] = []
  let variableConfigs: VariableConfig[] = []
  let engineScopedConfigs: VariableConfig[] = []

  // The latest resolution per variable. A newer one, stop(), or load() aborts it, and
  // a response that arrives afterwards is discarded.
  const latestRuns = new Map<string, AbortController>()

  // Result of the last finished resolution: an error message, or null for success.
  // Unlike the status, it stays while the variable is loading again.
  const outcomes = new Map<string, string | null>()

  // Variables whose selection was made for other values of the variables they depend on
  const outdatedSelections = new Set<string>()

  // Replaced by stop() and load(), so that running resolve() calls start nothing more
  let session = Symbol('session')

  function abortRuns(): void {
    session = Symbol('session')
    for (const run of latestRuns.values()) run.abort()
    latestRuns.clear()
  }

  function startRun(name: string): AbortController {
    latestRuns.get(name)?.abort()
    const run = new AbortController()
    latestRuns.set(name, run)
    return run
  }

  const getTimeRange = options.getTimeRange ?? (() => options.stateStore.getSnapshot().timeRange)

  // Values are not kept here. The state store owns them, see storedValue().
  type ResolutionState = Omit<VariableState, 'value'>
  const store: StoreApi<Record<string, ResolutionState>> = createStore<Record<string, ResolutionState>>(() => ({}))

  function storedValue(vcfg: VariableConfig): string | string[] | undefined {
    const value = options.stateStore.getSnapshot().variables[vcfg.name]
    return value === undefined ? undefined : normalizeVariableValue(vcfg, value)
  }

  function currentValue(vcfg: VariableConfig): string | string[] {
    return storedValue(vcfg) ?? normalizeVariableValue(vcfg, defaultVariableValue(vcfg))
  }

  function getValues(): Record<string, string | string[]> {
    return Object.fromEntries(variableConfigs.map((v) => [v.name, currentValue(v)]))
  }

  function getFailures(names: Iterable<string> = outcomes.keys()): Record<string, string> {
    return Object.fromEntries([...names].flatMap((name) => {
      const error = outcomes.get(name)
      return error ? [[name, error]] : []
    }))
  }

  function datasourceContext(signal: AbortSignal) {
    const cfg = options.getDashboardConfig()
    const dashboard = cfg ? { id: cfg.id, title: cfg.title } : { id: '', title: '' }
    const timeRange = getTimeRange()
    return {
      variables: expandedVariables(),
      ...(timeRange !== undefined ? { timeRange: resolveTimeRange(timeRange) } : {}),
      authContext: options.getAuthContext(),
      builtins: buildCtxBuiltins(timeRange, dashboard),
      signal,
    }
  }

  // Dashboard variables take precedence over engine-scoped ones with the same name
  function planVariables(
    dashboardVars: VariableConfig[],
    engineVars: VariableConfig[],
  ): { configs: VariableConfig[]; order: string[] } {
    const dashboardNames = new Set(dashboardVars.map((v) => v.name))
    const configs = [...engineVars.filter((v) => !dashboardNames.has(v.name)), ...dashboardVars]
    const order = buildVariableDAG(
      configs.map((v) => ({
        name: v.name,
        ...(v.dataRequest ? { query: requestRefText(v.dataRequest) } : {}),
      })),
      { templateAdapter },
    )
    return { configs, order }
  }

  function withEngineVariable(cfg: VariableConfig): VariableConfig[] {
    return engineScopedConfigs.some((v) => v.name === cfg.name)
      ? engineScopedConfigs.map((v) => v.name === cfg.name ? cfg : v)
      : [...engineScopedConfigs, cfg]
  }

  // Expands $__all to allValue or array of concrete option values for datasource use
  function expandedVariables(): Record<string, string | string[]> {
    const raw = getValues()
    const state = store.getState()
    const result: Record<string, string | string[]> = {}

    for (const [name, value] of Object.entries(raw)) {
      const vcfg = variableConfigs.find((v) => v.name === name)
      const isAll =
        value === ALL_OPTION_VALUE ||
        (Array.isArray(value) && value.length === 1 && value[0] === ALL_OPTION_VALUE)

      if (vcfg?.includeAll && isAll) {
        if (vcfg.allValue !== undefined) {
          result[name] = vcfg.allValue
        } else {
          result[name] = (state[name]?.options ?? [])
            .filter((o) => o.value !== ALL_OPTION_VALUE)
            .map((o) => o.value)
        }
      } else {
        result[name] = value
      }
    }

    return result
  }

  function selectValue(
    vcfg: VariableConfig,
    vtDef: VariableTypePluginDef,
    resolvedOptions: VariableOption[],
  ): string | string[] {
    const current = currentValue(vcfg)
    if (vcfg.keepSelection) {
      const isSelected = storedValue(vcfg) !== undefined || vcfg.defaultValue !== null
      if (isSelected && (current.length === 0 || !outdatedSelections.has(vcfg.name))) return current
    }
    if (!vcfg.multi && typeof current === 'string' && vtDef.acceptsValue?.(current, vcfg)) return current
    return chooseVariableValue(vcfg, current, resolvedOptions)
  }

  async function resolveOne(name: string): Promise<boolean> {
    const vcfg = variableConfigs.find((v) => v.name === name)
    if (!vcfg) return false

    const run = startRun(name)
    const isLatest = () => latestRuns.get(name) === run

    store.setState((s) => ({
      ...s,
      [name]: { ...s[name]!, loading: true, error: null, status: 'loading' },
    }))

    let changed = false
    try {
      const vtDef = vtMap.get(vcfg.type)
      if (!vtDef) throw new Error(`Unknown variable type: ${vcfg.type}`)

      // Without the value of a parent, the options would be wrong
      const failures = Object.entries(getFailures(requestRefs(vcfg.dataRequest, templateAdapter)))
      if (failures[0]) throw variableFailedError(...failures[0])

      const cfg = options.getDashboardConfig()
      const dashboard = cfg ? { id: cfg.id, title: cfg.title } : { id: '', title: '' }

      if (vcfg.dataRequest) {
        await datasourceAdapter.validateRequest?.(vcfg.dataRequest, datasourceContext(run.signal))
        if (cfg) await options.authorizeVariableQuery?.(cfg, vcfg, vcfg.dataRequest)
        if (!isLatest()) return false
      }

      const resolveCtx: VariableResolveContext = {
        builtins: buildCtxBuiltins(getTimeRange(), dashboard),
        variables: expandedVariables(),
        dashboard,
        authContext: options.getAuthContext(),
        queryVariableOptions(request) {
          if (!datasourceAdapter.metricFindQuery) {
            return Promise.reject(new Error('The datasource adapter does not implement metricFindQuery'))
          }
          return datasourceAdapter.metricFindQuery(request, datasourceContext(run.signal))
        },
      }

      let resolvedOptions = await vtDef.resolve(vcfg, vcfg.options, resolveCtx)
      if (!isLatest()) return false

      // P4-2: sort before injecting All
      resolvedOptions = sortOptions(resolvedOptions, vcfg.sort)

      // P4-1: inject All option at top after sort
      if (vcfg.includeAll) {
        resolvedOptions = [{ label: 'All', value: ALL_OPTION_VALUE }, ...resolvedOptions]
      }

      // P1-2: choose valid value from resolved options
      // (re-read the state: the user may have selected a value in the meantime)
      const newValue = selectValue(vcfg, vtDef, resolvedOptions)
      outcomes.set(name, null)
      outdatedSelections.delete(name)

      if (!valuesEqual(currentValue(vcfg), newValue)) {
        options.stateStore.setPatch({ variables: { [name]: newValue } })
        changed = true
      }

      store.setState((s) => ({
        ...s,
        [name]: { ...s[name]!, options: resolvedOptions, loading: false, error: null, status: 'success' },
      }))
    } catch (e) {
      if (!isLatest()) return false
      const error = e instanceof Error ? e.message : String(e)
      outcomes.set(name, error || 'variable resolution failed')
      store.setState((s) => ({
        ...s,
        [name]: { ...s[name]!, loading: false, error, status: 'error' },
      }))
    }

    return changed
  }

  function resolve({ force = sortedVarNames, changed = [] }: {
    force?: Iterable<string>
    changed?: Iterable<string>
  } = {}): VariableResolution {
    const forced = new Set(force)
    const alreadyChanged = new Set(changed)
    const currentSession = session
    const changedNames = new Set<string>()
    const affectedNames = new Set<string>()
    const tasks = new Map<string, Promise<void>>()

    // Forced variables are loading from the start, also while they wait for a parent
    store.setState((s) => {
      const next = { ...s }
      for (const name of forced) {
        if (next[name]) next[name] = { ...next[name], loading: true, error: null, status: 'loading' }
      }
      return next
    })

    // Sorted order puts the tasks of all parents in place first
    for (const name of sortedVarNames) {
      const request = variableConfigs.find((v) => v.name === name)?.dataRequest
      const parents = requestRefs(request, templateAdapter).filter((ref) => tasks.has(ref))
      const parentTasks = parents.map((ref) => tasks.get(ref))
      tasks.set(name, (async () => {
        await Promise.all(parentTasks)
        if (session !== currentSession) return

        const parentChanged = parents.some((ref) => alreadyChanged.has(ref) || changedNames.has(ref))
        // A selection that changed together with the parent was made for its new value
        if (parentChanged && !alreadyChanged.has(name)) outdatedSelections.add(name)
        if (!forced.has(name) && !parentChanged && !parents.some((ref) => affectedNames.has(ref))) return

        const hadFailed = Boolean(outcomes.get(name))
        if (await resolveOne(name)) changedNames.add(name)
        if (changedNames.has(name) || Boolean(outcomes.get(name)) !== hadFailed) affectedNames.add(name)
      })())
    }

    return {
      async settled(name) { await tasks.get(name) },
      done: Promise.all(tasks.values()).then(() => ({ changed: [...changedNames], affected: [...affectedNames] })),
    }
  }

  return {
    registerType(def) {
      vtMap.set(def.id, def)
    },

    registerEngineVariable(cfg) {
      engineScopedConfigs = withEngineVariable(cfg)
    },

    validate(dashboardVars, engineVariable) {
      planVariables(dashboardVars, engineVariable ? withEngineVariable(engineVariable) : engineScopedConfigs)
    },

    load(dashboardVars, { reuse = false } = {}) {
      const { configs, order } = planVariables(dashboardVars, engineScopedConfigs)
      abortRuns()

      const previous = store.getState()
      const definitions = new Map(variableConfigs.map((v) => [v.name, definitionKey(v)]))
      const reused = new Set(reuse
        ? configs.filter((v) => previous[v.name]?.status === 'success' && definitions.get(v.name) === definitionKey(v)).map((v) => v.name)
        : [])
      variableConfigs = configs
      sortedVarNames = order
      for (const name of [...outcomes.keys()]) if (!reused.has(name)) outcomes.delete(name)
      for (const name of [...outdatedSelections]) if (!reuse || !order.includes(name)) outdatedSelections.delete(name)

      store.setState(Object.fromEntries(configs.map((v): [string, ResolutionState] => [
        v.name,
        {
          name: v.name,
          type: v.type,
          // The previous options stay until the new ones arrive
          options: (reuse && previous[v.name]?.options) || [],
          loading: false,
          error: null,
          status: reused.has(v.name) ? 'success' : 'idle',
        },
      ])), true)
      return order.filter((name) => !reused.has(name))
    },

    resolve,

    stop() {
      abortRuns()
      store.setState((s) => Object.fromEntries(
        Object.entries(s).map(([name, state]) => [
          name,
          state.loading ? { ...state, loading: false, status: 'idle' as const } : state,
        ]),
      ), true)
    },

    async refresh() {
      return (await resolve().done).changed
    },

    refreshOne(name) {
      return resolveOne(name)
    },

    async refreshDownstream(changedNames) {
      return (await resolve({ force: [], changed: changedNames }).done).changed
    },

    getValues,

    getFailures,

    getVariables() {
      return expandedVariables()
    },

    getBuiltins(timeRange = getTimeRange()) {
      const cfg = options.getDashboardConfig()
      const dashboard = cfg ? { id: cfg.id, title: cfg.title } : { id: '', title: '' }
      return buildCtxBuiltins(timeRange, dashboard)
    },

    getState() {
      const state = store.getState()
      return Object.fromEntries(
        variableConfigs.map((v) => [
          v.name,
          { ...state[v.name]!, value: currentValue(v) },
        ]),
      )
    },

    getVariableReadiness(names) {
      const state = store.getState()
      const waiting: string[] = []
      const errors: Record<string, string> = {}

      for (const name of names) {
        const variable = state[name]
        if (!variable) {
          waiting.push(name)
          continue
        }
        if (variable.status === 'error' || variable.error) {
          errors[name] = variable.error ?? 'variable resolution failed'
          continue
        }
        if (variable.status !== 'success') {
          waiting.push(name)
        }
      }

      return {
        ready: waiting.length === 0 && Object.keys(errors).length === 0,
        waiting,
        errors,
      }
    },

    subscribe(listener) {
      return store.subscribe(listener)
    },

    getSortedNames() {
      return [...sortedVarNames]
    },
  }
}

export type { VariableOption }
