import { parseTimeRange } from '../query/time-utils'
import { buildBuiltinMap } from './builtins'
import type { BuiltinVariable } from './builtins'

// Builtins are defined over ISO timestamps, so relative expressions such as
// "now-6h" must be resolved first. Unparseable input is passed through.
function resolveBuiltinTimeRange(
  timeRange: { from: string; to: string } | undefined,
): { from: string; to: string } {
  const range = timeRange ?? { from: 'now', to: 'now' }
  try {
    const { from, to } = parseTimeRange(range)
    return { from: from.toISOString(), to: to.toISOString() }
  } catch {
    return range
  }
}

export function buildCtxBuiltins(
  timeRange: { from: string; to: string } | undefined,
  dashboard: { id: string; title: string },
  extraBuiltins: BuiltinVariable[] = [],
): Record<string, string> {
  return buildBuiltinMap(
    {
      timeRange: resolveBuiltinTimeRange(timeRange),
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
