/**
 * Public model catalogs, reduced to the one fact a route shape cannot supply:
 * which thinking levels this specific model actually accepts.
 *
 * A gateway's `/models` listing carries ids and nothing about reasoning, and a
 * route's existing `reasoningEfforts` are a convention the operator copied from
 * one model to the next — so a model that only takes `low|medium|high` still
 * gets offered `xhigh` and `max`. models.dev and OpenRouter both publish the
 * per-model effort list; this module reads them, distills them to an id → levels
 * index, and caches the distilled form so a page load does not re-download 7 MB.
 *
 * Catalogs are advisory. Nothing here throws into a sync: a failed download with
 * no cache yields `undefined` and the caller keeps its route-shape fallback.
 *
 * @module dsh-model-autosync/catalog
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Effort levels the pi-ai schema accepts, in declaration order. */
export const WIRE_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Catalog names that mean "thinking off" rather than a level of their own. */
const OFF_ALIASES = new Set(['none', 'off', 'disabled', 'false'])

/** Catalog defaults; every field is overridable from the plugin config. */
export const DEFAULT_CATALOG = {
  enabled: true,
  ttlHours: 168,
  modelsDevURL: 'https://models.dev/api.json',
  openrouterURL: 'https://openrouter.ai/api/v1/models',
  cacheDir: undefined,
  timeoutMs: 20000,
}

/**
 * Normalize the plugin's `catalog` block.
 * @param {any} raw - configured value.
 * @returns {typeof DEFAULT_CATALOG} the config with defaults applied.
 */
export function normalizeCatalogConfig(raw) {
  const value = raw === null || typeof raw !== 'object' ? {} : raw
  const out = { ...DEFAULT_CATALOG }
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled
  if (Number.isFinite(value.ttlHours)) out.ttlHours = value.ttlHours > 0 ? value.ttlHours : DEFAULT_CATALOG.ttlHours
  if (typeof value.modelsDevURL === 'string' && value.modelsDevURL.length > 0) out.modelsDevURL = value.modelsDevURL
  if (typeof value.openrouterURL === 'string' && value.openrouterURL.length > 0) out.openrouterURL = value.openrouterURL
  if (typeof value.cacheDir === 'string' && value.cacheDir.length > 0) out.cacheDir = value.cacheDir
  if (Number.isFinite(value.timeoutMs)) out.timeoutMs = value.timeoutMs > 0 ? value.timeoutMs : DEFAULT_CATALOG.timeoutMs
  return out
}

/**
 * Turn a catalog's effort spellings into wire levels, dropping what this build
 * cannot dispatch and collapsing `none` into `off`.
 * @param {unknown} values - whatever a catalog listed.
 * @returns {string[]} accepted levels, in declaration order.
 */
export function toWireLevels(values) {
  if (!Array.isArray(values)) return []
  const seen = new Set()
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    const value = raw.trim().toLowerCase()
    if (value.length === 0) continue
    seen.add(OFF_ALIASES.has(value) ? 'off' : value)
  }
  return WIRE_LEVELS.filter((level) => seen.has(level))
}

/**
 * Build the `reasoningEfforts` map a model should carry.
 *
 * `off` is the disable switch the schema wants valueless, so it maps to `null`;
 * every other level travels verbatim, which is what the installed routes already
 * do (`low: "low"`).
 *
 * @param {string[]} levels - accepted wire levels.
 * @returns {Record<string, string | null> | undefined} the map, or undefined when the model offers no switch.
 */
export function effortMapFromLevels(levels) {
  const usable = Array.isArray(levels) ? levels.filter((level) => WIRE_LEVELS.includes(level) && level !== 'off') : []
  if (usable.length === 0) return undefined
  const map = {}
  if (levels.includes('off')) map.off = null
  for (const level of usable) map[level] = level
  return map
}

/** Pick the effort option out of one models.dev `reasoning_options` array. */
function modelsDevLevels(options) {
  if (!Array.isArray(options)) return undefined
  for (const option of options) {
    if (option === null || typeof option !== 'object') continue
    const values = toWireLevels(option.values)
    if (values.length > 0) return values
  }
  return undefined
}

/**
 * Distill models.dev's document: one entry per model id, merged across every
 * provider that republishes it.
 *
 * The same id appears under dozens of providers with occasional disagreement, so
 * the value set the most providers agree on wins; ties prefer the higher tier
 * count, which is the more permissive (and therefore usable) reading.
 *
 * @param {any} document - parsed `api.json`.
 * @returns {Map<string, {reasoning: boolean, levels: string[]}>} the index.
 */
export function distillModelsDev(document) {
  const tally = new Map()
  for (const provider of Object.keys(document ?? {})) {
    const models = document[provider]?.models
    if (models === null || typeof models !== 'object') continue
    for (const [id, model] of Object.entries(models)) {
      if (typeof id !== 'string' || id.length === 0) continue
      const levels = modelsDevLevels(model?.reasoning_options)
      const reasoning = model?.reasoning === true
      if (!reasoning && levels === undefined) continue
      const votes = tally.get(id) ?? new Map()
      const key = levels === undefined ? 'reasoning-only' : levels.join('|')
      votes.set(key, (votes.get(key) ?? 0) + 1)
      if (!tally.has(id)) tally.set(id, votes)
    }
  }
  const index = new Map()
  for (const [id, votes] of tally) {
    let best
    for (const [key, count] of votes) {
      const levels = key === 'reasoning-only' ? [] : key.split('|')
      const candidate = { levels, count }
      if (best === undefined || candidate.count > best.count || (candidate.count === best.count && levels.length > best.levels.length)) {
        best = candidate
      }
    }
    index.set(id, { reasoning: true, levels: best.levels })
  }
  return index
}

/**
 * Distill OpenRouter's `/models` payload, which states `supported_efforts`
 * concretely and covers models models.dev has not catalogued yet.
 * @param {any} payload - parsed response body.
 * @returns {Map<string, {reasoning: boolean, levels: string[]}>} the index.
 */
export function distillOpenRouter(payload) {
  const index = new Map()
  const rows = Array.isArray(payload?.data) ? payload.data : []
  for (const row of rows) {
    if (typeof row?.id !== 'string') continue
    const bare = row.id.includes('/') ? row.id.slice(row.id.lastIndexOf('/') + 1) : row.id
    const reasoning = row.reasoning
    if (reasoning === null || typeof reasoning !== 'object') continue
    const levels = toWireLevels(reasoning.supported_efforts)
    if (levels.length === 0) continue
    const previous = index.get(bare)
    // A richer level set from any reseller is a better guess than a poorer one.
    if (previous === undefined || levels.length > previous.levels.length) index.set(bare, { reasoning: true, levels })
  }
  return index
}

/** Cache file layout version; a mismatch rebuilds instead of reading. */
const CACHE_VERSION = 1

/**
 * Read the distilled cache.
 * @param {string} file - cache path.
 * @returns {{refreshedAt: number, models: Record<string, {reasoning: boolean, levels: string[]}>, failed?: string} | undefined} parsed cache.
 */
export function readCache(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed?.version !== CACHE_VERSION || typeof parsed.models !== 'object' || parsed.models === null) return undefined
    return { refreshedAt: Number(parsed.refreshedAt) || 0, models: parsed.models, failed: parsed.failed }
  } catch {
    return undefined
  }
}

/** Persist the distilled cache atomically; a failure only costs a re-download. */
export function writeCache(file, { refreshedAt, models, failed }) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, refreshedAt, failed, models }), 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** Where the distilled cache lives when the operator names no directory. */
export function defaultValueCacheDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'cache', 'model-autosync')
}

/**
 * Fetch one JSON document with a hard timeout.
 * @param {string} url - absolute URL.
 * @param {number} timeoutMs - budget.
 * @returns {Promise<any>} the parsed body.
 */
async function fetchJson(url, timeoutMs) {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`${new URL(url).host} answered HTTP ${response.status}`)
  return await response.json()
}

/**
 * Load the effort catalog, preferring a warm cache and refreshing it in the
 * background when it is stale but still readable.
 *
 * @param {object} options - inputs.
 * @param {object} options.config - normalized plugin config.
 * @param {AbortSignal} [options.signal] - caller cancellation.
 * @param {{warn: Function, debug: Function}} [options.logger] - plugin logger.
 * @returns {Promise<{index: Map<string, {reasoning: boolean, levels: string[]}>, origin: string, refreshedAt: number, warning?: string}>} the index.
 */
export async function loadCatalog({ config, signal, logger }) {
  const catalog = normalizeCatalogConfig(config.catalog)
  const empty = { index: new Map(), origin: 'none', refreshedAt: 0 }
  if (!catalog.enabled) return empty

  const file = join(catalog.cacheDir ?? defaultValueCacheDir(), 'catalog.json')
  const ttl = catalog.ttlHours * 3600 * 1000
  const cached = readCache(file)
  const fresh = cached !== undefined && Date.now() - cached.refreshedAt < ttl
  if (fresh) {
    return { index: new Map(Object.entries(cached.models)), origin: 'cache', refreshedAt: cached.refreshedAt }
  }

  const sources = []
  const models = new Map()
  const failures = []
  const deadline = AbortSignal.timeout(catalog.timeoutMs * 4)
  const combined = signal === undefined ? deadline : AbortSignal.any([signal, deadline])

  const attempt = async (name, url, distill) => {
    try {
      const document = await fetchJson(url, catalog.timeoutMs)
      const index = distill(document)
      if (index.size === 0) throw new Error('catalog contained no effort information')
      for (const [id, value] of index) {
        const previous = models.get(id)
        // models.dev wins ties: it is first-party for most vendors and states effort types explicitly.
        if (previous === undefined || value.levels.length > previous.levels.length) models.set(id, value)
      }
      sources.push(`${name}:${index.size}`)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      failures.push(`${name} failed (${reason})`)
      logger?.warn?.(`model-autosync: ${name} catalog unavailable: ${reason}`)
    }
  }

  if (!combined.aborted) {
    await attempt('models.dev', catalog.modelsDevURL, distillModelsDev)
    await attempt('openrouter', catalog.openrouterURL, distillOpenRouter)
  }

  if (models.size > 0) {
    const refreshedAt = Date.now()
    writeCache(file, { refreshedAt, models: Object.fromEntries(models), failed: failures.join('; ') || undefined })
    return { index: models, origin: `network:${sources.join(',')}`, refreshedAt }
  }

  if (cached !== undefined) {
    return {
      index: new Map(Object.entries(cached.models)),
      origin: 'stale-cache',
      refreshedAt: cached.refreshedAt,
      warning: failures.join('; '),
    }
  }

  return { ...empty, warning: failures.join('; ') || 'catalog disabled by a failed download' }
}

/**
 * Look a model up in the distilled index, accepting the id the gateway lists
 * (`claude-sonnet-5-5`) and the vendor-prefixed spelling a catalog may use.
 *
 * @param {Map<string, {reasoning: boolean, levels: string[]}>} index - catalog index.
 * @param {string} modelId - id from the endpoint listing.
 * @returns {{reasoning: boolean, levels: string[]} | undefined} what the catalog claims.
 */
export function lookupModel(index, modelId) {
  if (!(index instanceof Map) || typeof modelId !== 'string') return undefined
  const direct = index.get(modelId)
  if (direct !== undefined) return direct
  const bare = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : undefined
  if (bare !== undefined) {
    const hit = index.get(bare)
    if (hit !== undefined) return hit
  }
  // Batch/tee variants are separate ids upstream but share the base model's levels.
  const suffix = modelId.includes(':') ? modelId.slice(0, modelId.lastIndexOf(':')) : undefined
  if (suffix !== undefined) return index.get(suffix)
  return undefined
}
