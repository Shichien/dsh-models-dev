/**
 * Turn a listing into the next `providers` config.
 *
 * Everything here is pure: no services, no clock, no writing. `index.js` reads
 * the stored config, asks each gateway what it serves, and hands both to
 * {@link planSync}; the result is either identical to the input (nothing to do,
 * no reload) or the value to hand to `configEditor.edit`.
 *
 * Two invariants make this safe to run on every page load:
 *
 * - Existing model entries are never touched. Their order, hand-tuned names,
 *   context windows and reasoning maps survive verbatim — a sync only appends
 *   ids the gateway advertises and the config does not know yet.
 * - Ids are deduplicated per gateway group, so a model that already lives in
 *   one route of a group is never added to a sibling route.
 *
 * @module dsh-model-autosync/merge
 */
import {
  DEFAULT_EFFORTS,
  DEFAULT_FAMILY_RULES,
  DEFAULT_NON_REASONING,
  FAMILY_OF_API,
  FAMILIES,
  classifyModel,
  isReasoningModel,
} from './families.js'
import { effortMapFromLevels, lookupModel, normalizeCatalogConfig, toWireLevels, WIRE_LEVELS } from './catalog.js'

/** Route-probe order: the chat-completions route lists the widest catalog. */
const PROBE_ORDER = ['completions', 'responses', 'anthropic']

/** `input` modalities the harness schema accepts today. */
const MODALITIES = new Set(['text', 'image'])

/** Accepted `overrides` values; anything else is a configuration error. */
const OVERRIDE_VALUES = new Set([...FAMILIES, 'skip'])

/**
 * Fill in defaults and validate the operator-facing config.
 * @param {object} [config] - raw `config` from the profile patch.
 * @returns {object} normalized config; throws on a value the sync cannot honor.
 */
export function normalizeConfig(config = {}) {
  const families = {}
  for (const family of FAMILIES) {
    const rules = config.families?.[family] ?? DEFAULT_FAMILY_RULES[family]
    if (!Array.isArray(rules) || rules.some((rule) => typeof rule !== 'string')) {
      throw new Error(`model-autosync: families.${family} must be a list of id substrings`)
    }
    families[family] = rules.map((rule) => rule.toLowerCase())
  }
  const overrides = {}
  for (const [id, value] of Object.entries(config.overrides ?? {})) {
    if (!OVERRIDE_VALUES.has(value)) {
      throw new Error(`model-autosync: overrides["${id}"] must be one of ${[...OVERRIDE_VALUES].join(', ')}`)
    }
    overrides[id] = value
  }
  const reasoningFor = {}
  for (const [family, efforts] of Object.entries(config.reasoningFor ?? {})) {
    if (!FAMILIES.includes(family)) throw new Error(`model-autosync: reasoningFor.${family} is not a family`)
    if (efforts !== false && (typeof efforts !== 'object' || efforts === null)) {
      throw new Error(`model-autosync: reasoningFor.${family} must be a level→wire map or false`)
    }
    reasoningFor[family] = efforts
  }
  const effortOverrides = {}
  for (const [id, levels] of Object.entries(config.effortOverrides ?? {})) {
    const normalized = toWireLevels(levels)
    if (normalized.length === 0) {
      throw new Error(`model-autosync: effortOverrides["${id}"] must list levels from ${WIRE_LEVELS.join(', ')}`)
    }
    effortOverrides[id] = normalized
  }
  return {
    enabled: config.enabled !== false,
    dryRun: config.dryRun === true,
    syncOnStartup: config.syncOnStartup !== false,
    syncOnPageOpen: config.syncOnPageOpen !== false,
    minIntervalMs: positive(config.minIntervalMs, 60_000),
    startupDelayMs: positive(config.startupDelayMs, 5_000),
    discoveryTimeoutMs: positive(config.discoveryTimeoutMs, 20_000),
    settingsNamespace: typeof config.settingsNamespace === 'string' ? config.settingsNamespace : undefined,
    onlyProviders: Array.isArray(config.onlyProviders) ? config.onlyProviders.filter((name) => typeof name === 'string') : undefined,
    reasoning: config.reasoning !== false,
    reasoningFor,
    effortOverrides,
    catalog: normalizeCatalogConfig(config.catalog),
    families,
    overrides,
    nonReasoning: Array.isArray(config.nonReasoning)
      ? config.nonReasoning.filter((needle) => typeof needle === 'string').map((needle) => needle.toLowerCase())
      : DEFAULT_NON_REASONING,
    includeInput: config.includeInput !== false,
  }
}

/**
 * Find the operator's explicit level list for a model id.
 *
 * A key ending in `-` is a prefix, which is how a whole family is pinned at
 * once (`"gemini-3.1-": ["low", "medium", "high"]`).
 *
 * @param {string} id - model id.
 * @param {Record<string, string[]>} effortOverrides - normalized overrides.
 * @returns {string[] | undefined} the levels, when one applies.
 */
export function overrideEfforts(id, effortOverrides) {
  const exact = effortOverrides?.[id]
  if (exact !== undefined) return exact
  let best
  for (const [key, levels] of Object.entries(effortOverrides ?? {})) {
    if (!key.endsWith('-')) continue
    if (!id.startsWith(key)) continue
    if (best === undefined || key.length > best.key.length) best = { key, levels }
  }
  return best?.levels
}

/**
 * Recognize a gateway alias that bakes an effort into the id.
 *
 * A gateway that cannot change `reasoning_effort` per request ships one id per
 * level instead — `gemini-4-hydrogen-xhigh` is hydrogen pinned at xhigh. Such an
 * id offers exactly one choice, so it gets a single-level map rather than the
 * route's full shape; otherwise picking `low` on the `-xhigh` alias would lie.
 *
 * @param {string} id - model id.
 * @param {Map<string, {reasoning: boolean, levels: string[]}>} [index] - catalog index.
 * @returns {{base: string, level: string} | undefined} the alias split, when the base is catalogued.
 */
export function effortAlias(id, index) {
  if (!(index instanceof Map)) return undefined
  let best
  for (const level of WIRE_LEVELS) {
    if (level === 'off') continue
    for (const separator of ['-', '.', '_']) {
      const suffix = `${separator}${level}`
      if (!id.endsWith(suffix)) continue
      const base = id.slice(0, -suffix.length)
      if (base.length === 0) continue
      if (!index.has(base)) continue
      if (best === undefined || base.length > best.base.length) best = { base, level }
    }
  }
  return best
}

/**
 * Decide the reasoning map for one discovered model.
 *
 * The order is deliberate: a hand-written pin outranks everything, then what a
 * public catalog says this exact model accepts, and only then the route's
 * existing shape — which is a convention, not a capability, and routinely
 * offers `xhigh`/`max` to models that would reject them.
 *
 * @param {string} id - model id.
 * @param {object} context - resolution inputs.
 * @param {object} context.config - normalized config.
 * @param {any} context.profile - target route profile.
 * @param {string} context.family - target family.
 * @param {Map<string, {reasoning: boolean, levels: string[]}>} [context.index] - catalog index.
 * @returns {{efforts: Record<string, string | null> | false | undefined, source: string}} the map and where it came from.
 */
export function resolveEfforts(id, { config, profile, family, index }) {
  const pinned = overrideEfforts(id, config.effortOverrides)
  if (pinned !== undefined) return { efforts: effortMapFromLevels(pinned) ?? false, source: 'override' }

  if (!isReasoningModel(id, config)) return { efforts: false, source: 'non-reasoning' }

  const alias = effortAlias(id, index)
  if (alias !== undefined) return { efforts: { [alias.level]: alias.level }, source: 'alias' }

  const claim = lookupModel(index, id)
  if (claim !== undefined) {
    const efforts = claim.reasoning === false ? false : effortMapFromLevels(claim.levels)
    if (efforts !== undefined) return { efforts, source: 'catalog' }
    // The catalog knows the id but publishes no level list: keep the route shape.
  }
  return { efforts: reasoningShape(profile, family, config), source: 'route' }
}

/** Coerce a config number to a positive integer, falling back to `fallback`. */
function positive(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback
}

/**
 * Group providers that share one gateway.
 *
 * A group is identified by endpoint host plus credential reference: `apig`,
 * `apig-anthropic` and `apig-responses` are the same gateway serving three
 * protocols, so one listing feeds all three routes. Providers with no
 * `baseURL` cannot be listed and are dropped.
 *
 * @param {Record<string, any>} providers - stored providers dict.
 * @returns {Array<{key: string, host: string, apiKeyEnv: string, members: string[], targets: Record<string, string>, probe?: {api: string, baseURL: string}}>} groups.
 */
export function analyzeProviders(providers) {
  const buckets = new Map()
  for (const [name, profile] of Object.entries(providers ?? {})) {
    if (profile === null || typeof profile !== 'object') continue
    if (typeof profile.baseURL !== 'string' || profile.baseURL.length === 0) continue
    let host
    try {
      host = new URL(profile.baseURL).host
    } catch {
      host = profile.baseURL
    }
    const apiKeyEnv = typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv : ''
    const key = `${host}|${apiKeyEnv}`
    if (!buckets.has(key)) {
      buckets.set(key, { key, host, apiKeyEnv, members: [], targets: {}, probe: undefined })
    }
    const group = buckets.get(key)
    group.members.push(name)
    const family = FAMILY_OF_API[profile.api]
    if (family !== undefined && group.targets[family] === undefined) group.targets[family] = name
  }
  for (const group of buckets.values()) group.probe = probeOf(group, providers)
  return [...buckets.values()]
}

/** The one route a group is interrogated through, if it has a listable protocol. */
function probeOf(group, providers) {
  for (const family of PROBE_ORDER) {
    const name = group.targets[family]
    if (name === undefined) continue
    const profile = providers[name]
    if (profile !== null && typeof profile === 'object' && typeof profile.baseURL === 'string' && profile.baseURL.length > 0) {
      return { api: profile.api, baseURL: profile.baseURL }
    }
  }
  return undefined
}

/**
 * The reasoning map a newly discovered model should carry.
 *
 * A gateway's own routes already state the shape the operator prefers — the
 * `apig` route sends `medium: high` while the Anthropic route sends the levels
 * verbatim — so the most common existing shape wins, and only a route with no
 * declared map falls back to {@link DEFAULT_EFFORTS}.
 *
 * @param {any} profile - target provider profile, possibly mutated in place.
 * @param {string} family - target family.
 * @param {object} config - normalized config.
 * @returns {Record<string, string | null> | undefined} the map, or undefined for a non-reasoning route.
 */
export function reasoningShape(profile, family, config) {
  const explicit = config.reasoningFor[family]
  if (explicit === false) return undefined
  if (explicit !== undefined) return { ...explicit }
  const tally = new Map()
  for (const model of Array.isArray(profile?.models) ? profile.models : []) {
    const efforts = model?.reasoningEfforts
    if (efforts === null || typeof efforts !== 'object') continue
    const serialized = stableStringify(efforts)
    const seen = tally.get(serialized) ?? { efforts, count: 0 }
    seen.count += 1
    tally.set(serialized, seen)
  }
  let best
  for (const candidate of tally.values()) if (best === undefined || candidate.count > best.count) best = candidate
  return best === undefined ? { ...DEFAULT_EFFORTS[family] } : { ...best.efforts }
}

/**
 * Build the config entry for one discovered model.
 * @param {{id: string, name?: string, contextWindow?: number, maxTokens?: number, inputModalities?: string[]}} model - one listing row.
 * @param {Record<string, string | null> | undefined} efforts - reasoning map, or undefined to omit the field.
 * @param {object} config - normalized config.
 * @returns {Record<string, unknown>} a `models` entry accepted by the pi-ai schema.
 */
export function buildModelEntry(model, efforts, config) {
  const entry = { id: model.id, name: model.name ?? model.id }
  if (Number.isFinite(model.contextWindow) && model.contextWindow > 0) {
    entry.contextWindow = Math.floor(model.contextWindow)
  }
  if (Number.isFinite(model.maxTokens) && model.maxTokens > 0) {
    entry.maxTokens = Math.floor(model.maxTokens)
  }
  if (config.includeInput && Array.isArray(model.inputModalities)) {
    const input = model.inputModalities.filter((modality) => MODALITIES.has(modality))
    if (input.length > 0) entry.input = input
  }
  if (efforts === false) {
    // The catalog (or a non-reasoning id rule) says this model has no switch;
    // `false` is the schema's way of stating that without a level map.
    entry.reasoningEfforts = false
  } else if (efforts !== undefined) {
    // Keep the profile's declared order: off/minimal/low/medium/high/xhigh/max.
    const ordered = {}
    for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      if (level in efforts) ordered[level] = efforts[level]
    }
    entry.reasoningEfforts = ordered
  }
  return entry
}

/**
 * Derive the providers dict that the gateway's listing implies.
 *
 * @param {object} input - inputs.
 * @param {Record<string, any>} input.providers - current providers dict.
 * @param {Array<{group: object, models: Array<any>, error?: string}>} input.groups - one discovery result per group from {@link analyzeProviders}.
 * @param {object} input.config - normalized config.
 * @param {{index?: Map<string, {reasoning: boolean, levels: string[]}>}} [input.catalog] - effort catalog from `loadCatalog`.
 * @returns {{providers: Record<string, any>, report: {changed: boolean, groups: Array<any>, skipped: Array<any>}}} the next dict and what changed.
 */
export function planSync({ providers, groups, config, catalog }) {
  const next = clone(providers ?? {})
  /** Every appended entry, so the caller can persist the delta instead of the whole dict. */
  const additions = []
  const effortSources = { override: 0, catalog: 0, alias: 0, route: 0, 'non-reasoning': 0 }
  const report = { changed: false, additions, groups: [], skipped: [], effortSources, catalog: catalog?.origin ?? 'none' }
  for (const { group, models, error } of groups) {
    const managed = config.onlyProviders === undefined || group.members.some((name) => config.onlyProviders.includes(name))
    const row = {
      group: group.key,
      host: group.host,
      targets: group.targets,
      discovered: Array.isArray(models) ? models.length : 0,
      added: {},
      error,
    }
    report.groups.push(row)
    if (!managed) {
      row.skipped = 'not in onlyProviders'
      continue
    }
    if (error !== undefined || !Array.isArray(models) || models.length === 0) continue

    const known = new Set()
    for (const name of group.members) {
      const profile = next[name]
      for (const model of Array.isArray(profile?.models) ? profile.models : []) {
        if (typeof model?.id === 'string') known.add(model.id)
      }
    }

    for (const family of FAMILIES) {
      const targetName = group.targets[family]
      const candidates = models.filter((model) => typeof model?.id === 'string' && classifyModel(model.id, config) === family)
      if (candidates.length === 0) continue
      if (targetName === undefined) {
        for (const model of candidates) {
          report.skipped.push({ id: model.id, reason: `gateway ${group.host} has no ${family} route` })
        }
        continue
      }
      const profile = next[targetName]
      if (profile === null || typeof profile !== 'object') continue
      if (!Array.isArray(profile.models)) profile.models = []
      const added = []
      for (const model of candidates) {
        if (known.has(model.id)) continue
        known.add(model.id)
        const { efforts, source } = resolveEfforts(model.id, { config, profile, family, index: catalog?.index })
        effortSources[source] = (effortSources[source] ?? 0) + 1
        const entry = buildModelEntry(model, efforts, config)
        profile.models.push(entry)
        additions.push({ provider: targetName, model: entry })
        added.push(model.id)
        report.changed = true
      }
      if (added.length > 0) row.added[targetName] = added
    }
  }
  return { providers: next, report }
}

/**
 * Merge the bundle layer under the profile layer, provider by provider.
 *
 * A provider present in the profile layer replaces its inherited namesake
 * wholesale, which is exactly how the Loader resolves the section; models
 * arrays are rebuilt by the operator, never merged field by field.
 *
 * @param {Record<string, any>} [inherited] - values from the bundle layer.
 * @param {Record<string, any>} [override] - values from the profile layer.
 * @returns {Record<string, any>} the effective providers dict.
 */
export function mergeProviderLayers(inherited, override) {
  return { ...(inherited ?? {}), ...(override ?? {}) }
}

/**
 * Serialize with sorted keys, so two structurally equal configs never look
 * different and the sync can skip a pointless reload.
 * @param {unknown} value - any JSON-shaped value.
 * @returns {string} canonical JSON.
 */
export function stableStringify(value) {
  return JSON.stringify(canonical(value))
}

/** Recursively sort object keys so `stableStringify` is order-insensitive. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== 'object') return value
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = canonical(value[key])
  return out
}

/** JSON round-trip clone: the config is JSON-shaped, and this drops shared references. */
function clone(value) {
  return JSON.parse(JSON.stringify(value ?? {}))
}
