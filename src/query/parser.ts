import type { BuiltinFunction } from '../variables'

// ─── Parser Output Types ────────────────────────────────────────────────────────

export interface TemplateToken {
  kind: 'variable' | 'builtin-var' | 'builtin-func'
  raw: string // full original token (used to locate the substitution position)
  name: string // variable name or function name
  format?: string // format specifier (only for variable tokens)
  args?: string[] // function arguments (only for builtin-func tokens)
}

export interface RefParseResult {
  refs: string[] // deduplicated variable names for DAG edge construction
  template: string // original template string
}

export interface TemplateAdapter {
  parseRefs(template: string): RefParseResult
}

export interface ParseResult extends RefParseResult {
  tokens: TemplateToken[] // list of found tokens (in order)
}

// ─── Tokenizer ──────────────────────────────────────────────────────────────────

// $name, ${name}, or ${name:format}
const TOKEN_RE = /\$(?:([a-zA-Z_][a-zA-Z0-9_]*)|\{([a-zA-Z_][a-zA-Z0-9_]*)(?::([a-zA-Z]+))?})/g
// A plain name of this form is a builtin. The first group is its name without "__".
const BUILTIN_NAME_RE = /^__([a-zA-Z][a-zA-Z0-9]*)$/

/**
 * Extract all tokens from a template string.
 * builtin-var / builtin-func are NOT included in refs (they are not DAG nodes).
 */
export function parseRefs(template: string): ParseResult {
  const tokens: TemplateToken[] = []
  const lastParen = template.lastIndexOf(')')
  const re = new RegExp(TOKEN_RE)

  // One pass over the template. Function arguments are found with indexOf() and then
  // skipped, so that the time stays linear for any input.
  let m: RegExpExecArray | null
  while ((m = re.exec(template)) !== null) {
    const [raw, plain, braced, format] = m
    if (plain === undefined) {
      tokens.push({ kind: 'variable', raw, name: braced!, format })
      continue
    }
    const builtin = BUILTIN_NAME_RE.exec(plain)?.[1]
    if (builtin === undefined) {
      tokens.push({ kind: 'variable', raw, name: plain })
      continue
    }
    const open = re.lastIndex
    if (template[open] !== '(' || lastParen < open) {
      tokens.push({ kind: 'builtin-var', raw, name: builtin })
      continue
    }
    const close = template.indexOf(')', open)
    re.lastIndex = close + 1
    tokens.push({
      kind: 'builtin-func',
      raw: template.slice(m.index, close + 1),
      name: builtin,
      args: template.slice(open + 1, close).split(',').map((arg) => arg.trim()).filter(Boolean),
    })
  }

  const refs = [...new Set(tokens.filter((t) => t.kind === 'variable').map((t) => t.name))]

  return { tokens, refs, template }
}

// ─── Interpolator ───────────────────────────────────────────────────────────────

export type VariableFormatter = (value: string | string[], varName: string) => string

export interface InterpolateContext {
  variables: Record<string, string | string[]> // user-defined variables
  builtins: Record<string, string> // built-in variables ($__from, etc.)
  functions: Record<string, BuiltinFunction> // built-in functions ($__timeFilter, etc.)
  formatters?: Record<string, VariableFormatter> // custom format specifiers
}

/**
 * Replace all tokens in the template string with values from ctx.
 */
export function interpolate(template: string, ctx: InterpolateContext): string {
  const { tokens } = parseRefs(template)
  let result = ''
  let cursor = 0

  // Tokens are in template order. Positions are looked up in the template, never in
  // the output, so inserted values are not substituted again.
  for (const token of tokens) {
    const idx = template.indexOf(token.raw, cursor)

    let replacement: string

    if (token.kind === 'variable') {
      const val = ctx.variables[token.name]
      if (val === undefined || val === null) {
        replacement = ''
      } else if (token.format) {
        const custom = ctx.formatters?.[token.format]
        replacement = custom ? custom(val, token.name) : applyFormat(val, token.format, token.name)
      } else {
        replacement = Array.isArray(val) ? val.join(',') : val
      }
    } else if (token.kind === 'builtin-var') {
      const val = ctx.builtins[token.name]
      if (val === undefined) {
        console.warn(`[dashboardkit] Unknown built-in variable: $__${token.name}`)
        replacement = ''
      } else {
        replacement = val
      }
    } else {
      // builtin-func
      const fn = ctx.functions[token.name]
      if (!fn) {
        // If function is not found, keep the original token as-is (do not throw)
        replacement = token.raw
      } else {
        const builtinCtx = {
          timeRange: {
            from: ctx.builtins['fromISO'] ?? '',
            to: ctx.builtins['toISO'] ?? '',
          },
          dashboard: { id: '', title: ctx.builtins['dashboard'] ?? '' },
        }
        replacement = fn.call(token.args ?? [], builtinCtx)
      }
    }

    result += template.slice(cursor, idx) + replacement
    cursor = idx + token.raw.length
  }

  return result + template.slice(cursor)
}

export function interpolateVariables(
  template: string,
  variables: Record<string, string | string[]>,
  builtins: Record<string, string> = {},
  formatters: Record<string, VariableFormatter> = {},
): string {
  return interpolate(template, { variables, builtins, functions: {}, formatters })
}

export const defaultTemplateAdapter: TemplateAdapter = {
  parseRefs,
}

// ─── Format Specifiers ──────────────────────────────────────────────────────────

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * varName is used as the URL key in queryparam format.
 */
function applyFormat(value: string | string[], format: string, varName: string): string {
  const arr = Array.isArray(value) ? value : [value]
  switch (format) {
    case 'csv':
      return arr.join(',')
    case 'sqlstring':
      return arr.map((v) => `'${v.replace(/'/g, "''")}'`).join(',')
    case 'sqlin':
      return `(${arr.map((v) => `'${v.replace(/'/g, "''")}'`).join(',')})`
    case 'json':
      return JSON.stringify(arr)
    case 'regex':
      return arr.map(escapeRegex).join('|')
    case 'pipe':
      return arr.join('|')
    case 'glob':
      return `{${arr.join(',')}}`
    case 'raw':
      return arr.join(',')
    case 'text':
      // Using VariableOption.label requires the caller to pass a label array.
      // Return value as-is here (labels need separate tracking at resolve time).
      return arr.join(',')
    case 'queryparam':
      return arr.map((v) => `${varName}=${encodeURIComponent(v)}`).join('&')
    default:
      return arr.join(',') // unknown format → csv fallback
  }
}
