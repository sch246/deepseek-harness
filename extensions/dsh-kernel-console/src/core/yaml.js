/**
 * Safe YAML parser for Cordis `cordis.yml` / `cordis.patch.yml` documents.
 *
 * Uses `js-yaml` resolved from the DSH engine checkout (avoiding any npm
 * dependency inside @local/dsh-kernel-console) with a custom schema that
 * preserves `!!js` scalar tags as `{ __dshJsExpr: true, source: '...' }`
 * WITHOUT executing arbitrary JavaScript.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DEFAULT_ENGINE_ROOT } from './constants.js'

const yamlCache = new Map()

export function isJsExprMarker(value) {
  return Boolean(value && typeof value === 'object' && value.__dshJsExpr === true)
}

function loadJsYaml(engineRoot = DEFAULT_ENGINE_ROOT) {
  const key = path.resolve(engineRoot)
  if (yamlCache.has(key)) return yamlCache.get(key)

  const candidates = [
    path.join(key, 'node_modules/js-yaml/dist/js-yaml.js'),
    path.join(key, 'node_modules/js-yaml/index.js'),
    path.join(key, 'package.json'),
  ]

  let jsYaml = null
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    try {
      const req = createRequire(candidate)
      jsYaml = candidate.endsWith('package.json') ? req('js-yaml') : req(candidate)
      break
    } catch {
      // try next candidate
    }
  }

  if (!jsYaml) {
    throw new Error(
      `Unable to resolve js-yaml from engine root ${key}. Ensure the DSH engine node_modules exist.`,
    )
  }

  const jsTagType = new jsYaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    construct(data) {
      return {
        __dshJsExpr: true,
        source: String(data ?? ''),
      }
    },
  })

  const customJsTagType = new jsYaml.Type('!js', {
    kind: 'scalar',
    construct(data) {
      return {
        __dshJsExpr: true,
        source: String(data ?? ''),
      }
    },
  })

  const schema = jsYaml.DEFAULT_SCHEMA.extend([jsTagType, customJsTagType])
  const entry = { jsYaml, schema }
  yamlCache.set(key, entry)
  return entry
}

/**
 * Parse a Cordis YAML document safely without evaluating `!!js` expressions.
 */
export function parseCordisYaml(content, { engineRoot = DEFAULT_ENGINE_ROOT, filePath = '<memory>' } = {}) {
  const { jsYaml, schema } = loadJsYaml(engineRoot)
  try {
    return jsYaml.load(content, { schema, filename: filePath })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`Failed to parse Cordis YAML (${filePath}): ${message}`)
  }
}

export function readCordisYamlFile(filePath, options = {}) {
  const raw = fs.readFileSync(filePath, 'utf8')
  return parseCordisYaml(raw, { ...options, filePath })
}
