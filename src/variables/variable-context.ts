import { parseTimeRange } from '../query/time-utils'
import { buildBuiltinMap } from './builtins'
import type { BuiltinVariable } from './builtins'

export interface ResolvedTimeRange {
  from: string
  to: string
  /** The original expressions, such as "now-6h" */
  raw: { from: string; to: string }
}

// Every datasource context and builtin gets its time range from here.
// Unparseable input is passed through.
export function resolveTimeRange(raw: { from: string; to: string }): ResolvedTimeRange {
  try {
    const { from, to } = parseTimeRange(raw)
    return { from: from.toISOString(), to: to.toISOString(), raw }
  } catch {
    return { from: raw.from, to: raw.to, raw }
  }
}

export function buildCtxBuiltins(
  timeRange: { from: string; to: string } | undefined,
  dashboard: { id: string; title: string },
  extraBuiltins: BuiltinVariable[] = [],
): Record<string, string> {
  return buildBuiltinMap(
    {
      timeRange: resolveTimeRange(timeRange ?? { from: 'now', to: 'now' }),
      dashboard,
    },
    extraBuiltins,
  )
}

export function flattenVariables(
  variables: Record<string, string | string[]>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(variables).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v]),
  )
}
