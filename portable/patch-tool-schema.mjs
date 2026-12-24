// Usage: node portable/patch-tool-schema.mjs <upstream-root | @deepseek-ai directory> [--check]
// Why: Gemini-compatible gateways can reject an entire declaration list when an enum
// includes booleans or numbers. Editing createMcpToolDefinition weakens every route.
// Transform only the adapter's final copy, after tool projection and model selection.
// DSH_GEMINI_SCHEMA_MODELS adds comma-separated exact model aliases, including proxy IDs.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

export function dshBuildRouteSchemas(request, freeze) {
  if (!request.tools?.length) return request
  const model = request.model
  const aliases = globalThis.process?.env?.DSH_GEMINI_SCHEMA_MODELS
  if (!/(?:^|[/])gemini(?:[-.]|$)/i.test(model)
    && !aliases?.split(',').some(alias => alias.trim() !== '' && alias.trim() === model)) return request

  // Only visit schema positions. A property named enum and enum-like keys in
  // examples/defaults are ordinary data. Reuse all unaffected subtrees.
  const maps = new Set(['properties', 'patternProperties', 'dependentSchemas', 'definitions', '$defs', 'dependencies'])
  const children = new Set([
    'items', 'prefixItems', 'contains', 'additionalItems', 'additionalProperties', 'unevaluatedProperties',
    'unevaluatedItems', 'propertyNames', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else', 'contentSchema',
  ])
  function visit(node, map = false) {
    if (!node || typeof node !== 'object') return node
    let copy
    for (const [key, value] of Object.entries(node)) {
      if (!map && key === 'enum' && Array.isArray(value) && value.some(item => typeof item !== 'string')) {
        copy ??= { ...node }
        delete copy.enum
        continue
      }
      if (!map && !Array.isArray(node) && !maps.has(key) && !children.has(key)) continue
      const next = visit(value, !map && maps.has(key))
      if (next !== value) {
        copy ??= Array.isArray(node) ? node.slice() : { ...node }
        copy[key] = next
      }
    }
    return copy ?? node
  }
  let tools
  for (const [index, tool] of request.tools.entries()) {
    const parameters = visit(tool.parameters)
    if (parameters === tool.parameters) continue
    tools ??= request.tools.slice()
    tools[index] = { ...tool, parameters }
  }
  if (!tools) return request
  const result = { ...request, tools }
  return Object.isFrozen(request) ? freeze(result) : result
}

const from = 'dispatch(this.forAdapter(projectedOptions, adapter))'
const to = 'dispatch(dshBuildRouteSchemas(this.forAdapter(projectedOptions, adapter), deepFreeze))'
const helper = dshBuildRouteSchemas.toString().replaceAll('\r\n', '\n')

export function patchRoute(source) {
  const text = source.replaceAll('\r\n', '\n')
  if (text.includes('dshBuildRouteSchemas')) {
    if (countOccurrences(text, helper) !== 1 || countOccurrences(text, to) !== 1 || text.includes(from)) {
      throw new Error('patch-tool-schema: partial or duplicate route patch')
    }
    return source
  }
  const changed = applyEditsToText(text, [{ name: 'adapter dispatch', from, to }], 'patch-tool-schema', 'dsh-llm').text
  const output = `${changed.trimEnd()}\n${helper}\n`
  return source.includes('\r\n') ? output.replaceAll('\n', '\r\n') : output
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(process.argv[2] ?? '.')
  const dir = existsSync(join(root, 'packages', 'llm')) ? 'packages/llm/llm' : 'dsh-llm'
  const file = join(root, dir, 'lib/index.js')
  const before = readFileSync(file, 'utf8')
  const after = patchRoute(before)
  if (after !== before) {
    if (process.argv[3] === '--check') throw new Error('patch-tool-schema: missing route patch')
    writeFileSync(file, after)
  }
  console.log('patch-tool-schema: ' + (before === after ? 'verified' : 'patched'))
}
